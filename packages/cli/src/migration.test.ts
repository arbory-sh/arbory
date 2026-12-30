import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { unzipSync, zipSync } from "fflate";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { validateBuzzPersonaPack } from "@arbory/adapter-buzz";
import { OPENBOT_TRANSFER_FORMAT, OPENBOT_TRANSFER_MANIFEST, validateOpenBotImportZip } from "@arbory/adapter-openbot";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { AgentIdentityRegistry, buildBundle } from "@arbory/core";
import { runExport, runImport, saveBundleAuto } from "./index.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");

const tmpDirs: string[] = [];
const openServers: Server[] = [];

/** The real path: on macOS the temporary folder is `/var/...`, a link to `/private/var/...`. */
function makeTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-migrate-test-")));
  tmpDirs.push(dir);
  return dir;
}

// Commands without an explicit home must not touch the real `~/.arbory` of the machine.
let testHome = "";
beforeAll(() => {
  testHome = mkdtempSync(join(tmpdir(), "arbory-migration-home-"));
  vi.stubEnv("HOME", testHome);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(testHome, { recursive: true, force: true });
});

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((res) => srv.close(() => res()));
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

interface StoredNostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), payload]);
  }
  if (len < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, payload]);
}

async function startMockNostrRelay(): Promise<{ url: string; events: StoredNostrEvent[] }> {
  const events: StoredNostrEvent[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer();

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let payloadLen = buf[1]! & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          payloadLen = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskOffset = offset;
        if (masked) offset += 4;
        if (buf.length < offset + payloadLen) return;

        const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
        if (masked) {
          const mask = buf.subarray(maskOffset, maskOffset + 4);
          for (let i = 0; i < payload.length; i++) {
            payload[i] = payload[i]! ^ mask[i % 4]!;
          }
        }
        buf = buf.subarray(offset + payloadLen);

        if (opcode === 0x8) {
          socket.end(Buffer.from([0x88, 0x00]));
          return;
        }
        if (opcode === 0x9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
          continue;
        }
        if (opcode !== 0x1) continue;

        const msg = JSON.parse(payload.toString("utf8")) as unknown[];
        const type = msg[0];
        if (type === "EVENT") {
          const ev = msg[1] as StoredNostrEvent;
          events.push(ev);
          socket.write(encodeWsTextFrame(JSON.stringify(["OK", ev.id, true, ""])));
        } else if (type === "REQ") {
          const subId = msg[1] as string;
          const filters = msg.slice(2) as Array<{
            kinds?: number[];
            authors?: string[];
            "#d"?: string[];
            "#p"?: string[];
          }>;
          for (const ev of events) {
            const matches = filters.some((f) => {
              if (f.kinds && !f.kinds.includes(ev.kind)) return false;
              if (f.authors && !f.authors.includes(ev.pubkey)) return false;
              if (f["#d"] && !ev.tags.some((t) => t[0] === "d" && f["#d"]!.includes(t[1] ?? ""))) return false;
              if (f["#p"] && !ev.tags.some((t) => t[0] === "p" && f["#p"]!.includes(t[1] ?? ""))) return false;
              return true;
            });
            if (matches) {
              socket.write(encodeWsTextFrame(JSON.stringify(["EVENT", subId, ev])));
            }
          }
          socket.write(encodeWsTextFrame(JSON.stringify(["EOSE", subId])));
        }
      }
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  openServers.push({
    close: (cb?: (err?: Error) => void) => {
      for (const s of sockets) s.destroy();
      return server.close(cb);
    },
  } as Server);
  const addr = server.address() as { port: number };
  return { url: `ws://127.0.0.1:${addr.port}`, events };
}

function createOpenBotTransferFixture(dir: string): string {
  const enc = new TextEncoder();
  const manifest = {
    format: OPENBOT_TRANSFER_FORMAT,
    version: 1,
    source: { appVersion: "1.4.0", exportedAt: "2026-12-15T12:00:00.000Z" },
    agents: [
      {
        key: "scout",
        name: "Scout",
        title: "Research Lead",
        description: "You are Scout, a thorough market and technical researcher.",
        avatarSeed: "scout",
        avatarHue: null,
        avatar: null,
        provider: "anthropic",
        model: "claude-opus-5-5",
        reasoningEffort: "high",
        notifications: true,
        skills: ["agents/scout/skills/web-brief"],
        files: "agents/scout/files",
        routines: [],
        memories: [
          { text: "Always verify claims against primary documentation.", inclusion: "essential" },
          { text: "Deliver executive summaries under 300 words.", inclusion: "searchable" },
        ],
      },
    ],
    settings: { mcpServers: [{ name: "github-mcp" }], customProviders: [], customAgents: [], sidebarSections: [], routineFlows: [] },
    shared: null,
    signedIn: ["anthropic"],
  };

  const zipBytes = zipSync({
    [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(manifest, null, 2)),
    "agents/scout/skills/web-brief/SKILL.md": enc.encode(
      "---\nname: web-brief\ndescription: Summarize primary sources\n---\nCite every URL.\n",
    ),
    "agents/scout/files/briefing-template.md": enc.encode("# Briefing\n- Summary\n- Sources\n"),
  });
  const out = join(dir, "openbot-transfer.zip");
  writeFileSync(out, zipBytes);
  return out;
}

function createBuzzPackFixture(dir: string): { packDir: string; engramsPath: string } {
  const packDir = join(dir, "buzz-pack");
  mkdirSync(join(packDir, ".plugin"), { recursive: true });
  mkdirSync(join(packDir, "personas"), { recursive: true });
  mkdirSync(join(packDir, "skills", "code-audit"), { recursive: true });

  writeFileSync(
    join(packDir, ".plugin", "plugin.json"),
    JSON.stringify({
      id: "eng-pack",
      name: "Engineering Pack",
      version: "1.0.0",
      personas: ["personas/reviewer.persona.md"],
      pack_instructions: "instructions.md",
    }),
  );
  writeFileSync(
    join(packDir, "personas", "reviewer.persona.md"),
    `---
name: reviewer
display_name: Code Reviewer
description: Reviews pull requests for security and architecture.
model: anthropic:claude-opus-5-5
runtime: claude
skills:
  - skills/code-audit
mcp_servers:
  - name: linear
    command: npx
    args: ["-y", "linear-mcp"]
    env:
      LINEAR_API_KEY: "should-be-stripped-by-buzz-adapter"
---
You are Code Reviewer. Check security invariants before style.
`,
  );
  writeFileSync(join(packDir, "instructions.md"), "Shared engineering conventions.\n");
  writeFileSync(
    join(packDir, "skills", "code-audit", "SKILL.md"),
    "---\nname: code-audit\ndescription: Security audit checklist\n---\nVerify auth and tenant isolation.\n",
  );

  const engramsPath = join(dir, "engrams.jsonl");
  writeFileSync(
    engramsPath,
    [
      JSON.stringify({ slug: "core", profile: "Code Reviewer serving Example Labs." }),
      JSON.stringify({ slug: "mem/team/conventions", value: "Never merge without green CI." }),
      JSON.stringify({ slug: "mem/deleted/item", value: null }), // tombstone must be ignored
    ].join("\n") + "\n",
  );
  return { packDir, engramsPath };
}

describe("Cross-Platform Export, Import & Migration (OpenClaw <-> OpenBot <-> Buzz)", () => {
  it("migrates OpenBot -> Buzz Persona Pack + NIP-AP/NIP-AE AND OpenBot -> OpenClaw cleanly", async () => {
    const dir = makeTmp();
    const obZip = createOpenBotTransferFixture(dir);
    const bundleZip = join(dir, "scout.arbory.zip");

    const exported = await runExport({ from: "openbot", sourcePath: obZip, outPath: bundleZip });
    expect(exported.bundle.manifest.source.runtime).toBe("openbot");
    expect(exported.bundle.manifest.agent.display_name).toBe("Scout");

    // Import into Buzz
    const buzzOut = join(dir, "scout-buzz-pack");
    const buzzImport = await runImport({ to: "buzz", bundlePath: bundleZip, outPath: buzzOut });
    const buzzCheck = validateBuzzPersonaPack(buzzOut);
    expect(buzzCheck.valid, buzzCheck.errors.join("; ")).toBe(true);
    expect(existsSync(join(buzzOut, "skills", "web-brief", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(buzzOut, "buzz-nip-ae-engrams.jsonl"), "utf8")).toContain("primary documentation");
    expect(buzzImport.report.target_runtime).toBe("buzz");

    // Import into OpenClaw
    const ocOut = join(dir, "scout-openclaw");
    const ocImport = await runImport({ to: "openclaw", bundlePath: bundleZip, outPath: ocOut });
    expect(existsSync(join(ocOut, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(ocOut, "MEMORY.md"))).toBe(true);
    expect(existsSync(join(ocOut, "skills", "web-brief", "SKILL.md"))).toBe(true);
    expect(ocImport.report.target_runtime).toBe("openclaw");
  });

  it("migrates Buzz (Persona Pack + NIP-AE engrams) -> OpenBot ZIP AND Buzz -> OpenClaw while stripping MCP env secrets", async () => {
    const dir = makeTmp();
    const { packDir, engramsPath } = createBuzzPackFixture(dir);
    const bundleDir = join(dir, "reviewer-bundle");

    const exported = await runExport({
      from: "buzz",
      sourcePath: packDir,
      engramsPath,
      outPath: bundleDir,
    });
    expect(exported.bundle.manifest.source.runtime).toBe("buzz");
    expect(exported.bundle.manifest.agent.declared_mcp_servers).toEqual(["linear"]);
    // MCP env secret MUST be stripped
    const personaBytes = exported.bundle.blobs.get("buzz/personas/reviewer.persona.md")!;
    expect(new TextDecoder().decode(personaBytes)).not.toContain("should-be-stripped-by-buzz-adapter");
    // Tombstone engram ignored, live engram captured
    expect(exported.bundle.blobs.has("buzz/engrams/team/conventions.md")).toBe(true);
    expect(exported.bundle.blobs.has("buzz/engrams/deleted/item.md")).toBe(false);

    // Import into OpenBot ZIP
    const obOut = join(dir, "reviewer-openbot.zip");
    const obImport = await runImport({ to: "openbot", bundlePath: bundleDir, outPath: obOut });
    const obCheck = validateOpenBotImportZip(new Uint8Array(readFileSync(obOut)));
    expect(obCheck.valid, obCheck.errors.join("; ")).toBe(true);
    expect(obImport.report.target_runtime).toBe("openbot");

    // Import into OpenClaw
    const ocOut = join(dir, "reviewer-openclaw");
    await runImport({ to: "openclaw", bundlePath: bundleDir, outPath: ocOut });
    expect(existsSync(join(ocOut, "SOUL.md"))).toBe(true);
    expect(existsSync(join(ocOut, "MEMORY.md"))).toBe(true);
    expect(existsSync(join(ocOut, "memory", "engram-team-conventions.md"))).toBe(true);
    expect(existsSync(join(ocOut, "skills", "code-audit", "SKILL.md"))).toBe(true);
  });

  it("migrates OpenClaw (including learned workshop-skills) -> OpenBot ZIP and Buzz Persona Pack", async () => {
    const dir = makeTmp();
    const stateDir = join(dir, ".openclaw");
    const ws = join(stateDir, "workspace");
    const workshop = join(stateDir, "agents", "main", "agent", "workshop-skills", "auto-triage");
    mkdirSync(ws, { recursive: true });
    mkdirSync(workshop, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\nKeep responses concise.\n");
    writeFileSync(join(ws, "SOUL.md"), "# Soul\nHelpful engineer.\n");
    writeFileSync(join(ws, "MEMORY.md"), "- Uses TypeScript strict mode.\n");
    writeFileSync(join(workshop, "SKILL.md"), "---\nname: auto-triage\ndescription: Learned triage\n---\nCheck logs.\n");

    const bundleZip = join(dir, "oc-main.arbory.zip");
    await runExport({ from: "openclaw", sourcePath: stateDir, outPath: bundleZip });

    const obOut = join(dir, "oc-to-openbot.zip");
    await runImport({ to: "openbot", bundlePath: bundleZip, outPath: obOut });
    expect(validateOpenBotImportZip(new Uint8Array(readFileSync(obOut))).valid).toBe(true);

    const buzzOut = join(dir, "oc-to-buzz");
    await runImport({ to: "buzz", bundlePath: bundleZip, outPath: buzzOut });
    expect(validateBuzzPersonaPack(buzzOut).valid).toBe(true);
    expect(existsSync(join(buzzOut, "skills", "auto-triage", "SKILL.md"))).toBe(true);
  });

  it("blocks Buzz export if a Nostr nsec private key was accidentally pasted into an engram", async () => {
    const dir = makeTmp();
    const { packDir, engramsPath } = createBuzzPackFixture(dir);
    writeFileSync(
      engramsPath,
      JSON.stringify({ slug: "mem/oops", value: `My key: nsec1${"q".repeat(58)}` }) + "\n",
    );
    await expect(
      runExport({ from: "buzz", sourcePath: packDir, engramsPath, outPath: join(dir, "blocked.zip") }),
    ).rejects.toThrow(/nostr-nsec-key/i);
  });

  it("sanitizes malicious agent.name in OpenBot output filename so path stays inside outPath (#2b)", async () => {
    const dir = makeTmp();
    const outDir = join(dir, "openbot-out");
    const enc = new TextEncoder();

    const traversalBundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000099",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "evil" },
        agent: {
          name: "../../escaped",
          display_name: "Escaped Agent",
        },
        candidates: [
          {
            bundle_path: "workspace/SOUL.md",
            runtime_path: "SOUL.md",
            slot: "persona",
            bytes: enc.encode("# Soul\nHarmless content.\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const bundlePath = join(dir, "traversal.arbory.zip");
    saveBundleAuto(traversalBundle, bundlePath);

    const res = await runImport({ to: "openbot", bundlePath, outPath: outDir });
    expect(res.outPath).toBe(join(outDir, "escaped-openbot-import.zip"));
    expect(existsSync(res.outPath)).toBe(true);
    expect(existsSync(join(dir, "escaped-openbot-import.zip"))).toBe(false);
    expect(existsSync(join(dirname(dir), "escaped-openbot-import.zip"))).toBe(false);
    expect(validateOpenBotImportZip(new Uint8Array(readFileSync(res.outPath))).valid).toBe(true);
  });

  it("keeps export agent_uid stable and gives OpenClaw copies their own identity without changing the original (#12b)", async () => {
    const dir = makeTmp();
    const arboryHome = join(dir, ".arbory");
    const obZip = createOpenBotTransferFixture(dir);
    const bundleZip1 = join(dir, "scout-1.arbory.zip");
    const bundleZip2 = join(dir, "scout-2.arbory.zip");

    // Repeated OpenBot exports of the same source must preserve the same agent_uid
    const exp1 = await runExport({ from: "openbot", sourcePath: obZip, outPath: bundleZip1, arboryHome });
    const exp2 = await runExport({ from: "openbot", sourcePath: obZip, outPath: bundleZip2, arboryHome });
    expect(exp1.bundle.manifest.agent_uid).toBe(exp2.bundle.manifest.agent_uid);
    const originalUid = exp1.bundle.manifest.agent_uid;
    const registryBefore = new AgentIdentityRegistry(join(arboryHome, "identities.json")).findByUid(originalUid);
    expect(registryBefore).toBeTruthy();

    // Also check Buzz repeated export stability
    const { packDir, engramsPath } = createBuzzPackFixture(dir);
    const buzz1 = await runExport({ from: "buzz", sourcePath: packDir, engramsPath, outPath: join(dir, "b1.zip"), arboryHome });
    const buzz2 = await runExport({ from: "buzz", sourcePath: packDir, engramsPath, outPath: join(dir, "b2.zip"), arboryHome });
    expect(buzz1.bundle.manifest.agent_uid).toBe(buzz2.bundle.manifest.agent_uid);

    // Import OpenBot bundle into OpenClaw: copy gets its own uid, original registry record is unchanged
    const stateDir = join(dir, ".openclaw");
    const targetWorkspace = join(stateDir, "workspace");
    const imported = await runImport({ to: "openclaw", bundlePath: bundleZip1, outPath: targetWorkspace, arboryHome });

    const registry = new AgentIdentityRegistry(join(arboryHome, "identities.json"));
    const adapter = new OpenClawAdapter({ stateDir, identityRegistry: registry });
    const discovered = await adapter.discover({ homeDir: dir });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.agent_uid).not.toBe(originalUid);
    expect(imported.report.agent_uid).toBe(discovered[0]!.agent_uid);
    expect(registry.findByUid(originalUid)).toEqual(registryBefore);
    expect(imported.report.warnings.some((w) => w.includes(discovered[0]!.agent_uid) && w.includes("own identity"))).toBe(true);

    // CLI `arbory restore` into a stateDir that also tracks the original keeps the original unchanged
    const cliHome = join(dir, "cli-home", ".arbory");
    const cliRegistry = new AgentIdentityRegistry(join(cliHome, "identities.json"));
    const cliOriginal = cliRegistry.resolveOrCreate({
      runtime: "openbot",
      runtime_agent_id: "scout",
      workspace_path: obZip,
      preferred_uid: originalUid,
    });
    const cliStateDir = join(dir, "cli-openclaw");
    const cliWorkspace = join(cliStateDir, "workspace");
    const restoreCli = await execFileAsync(
      process.execPath,
      [CLI_BIN_PATH, "restore", bundleZip1, "--target", cliWorkspace],
      {
        env: { ...process.env, ARBORY_HOME: cliHome, HOME: dirname(cliHome) },
        timeout: 15_000,
      },
    );
    expect(restoreCli.stdout).toContain("Restored");
    expect(restoreCli.stdout).toContain("own identity");
    const cliAdapter = new OpenClawAdapter({ stateDir: cliStateDir, identityRegistry: cliRegistry });
    const cliDiscovered = await cliAdapter.discover({ homeDir: dirname(cliHome) });
    expect(cliDiscovered).toHaveLength(1);
    expect(cliDiscovered[0]!.agent_uid).not.toBe(originalUid);
    expect(cliRegistry.findByUid(originalUid)).toEqual(cliOriginal);
  });

  it("wires Buzz relay export/import via runImport/runExport and CLI env-var key flags (#14b)", async () => {
    const dir = makeTmp();
    const arboryHome = join(dir, ".arbory");
    const relay = await startMockNostrRelay();
    const { packDir, engramsPath } = createBuzzPackFixture(dir);

    const sourceBundle = join(dir, "source.arbory.zip");
    await runExport({ from: "buzz", sourcePath: packDir, engramsPath, outPath: sourceBundle, arboryHome });

    const ownerSecretKeyHex = "11".repeat(32);
    const agentSecretKeyHex = "22".repeat(32);

    // Publish via CLI `arbory import --to buzz --relay ...` reading keys strictly from env vars
    const importCli = await execFileAsync(
      process.execPath,
      [
        CLI_BIN_PATH,
        "import",
        "--to",
        "buzz",
        "--bundle",
        sourceBundle,
        "--relay",
        relay.url,
        "--owner-key-env",
        "BUZZ_OWNER_SK",
        "--agent-key-env",
        "BUZZ_AGENT_SK",
      ],
      {
        env: {
          ...process.env,
          ARBORY_HOME: arboryHome,
          HOME: dirname(arboryHome),
          BUZZ_OWNER_SK: ownerSecretKeyHex,
          BUZZ_AGENT_SK: agentSecretKeyHex,
        },
        timeout: 15_000,
      },
    );
    expect(importCli.stdout).toContain("Published to Buzz relay");
    expect(importCli.stdout).not.toContain(ownerSecretKeyHex);
    expect(importCli.stdout).not.toContain(agentSecretKeyHex);
    expect(relay.events.length).toBeGreaterThanOrEqual(2);

    // Also run programmatic import to capture agentPubkeyHex cleanly
    const progImport = await runImport({
      to: "buzz",
      bundlePath: sourceBundle,
      relayUrl: relay.url,
      ownerSecretKeyHex,
      agentSecretKeyHex,
      arboryHome,
    });
    const agentPubkeyHex = progImport.relayResult!.agentPubkeyHex;

    // Export back from relay via CLI `arbory export --from buzz --relay ...`
    const relayBundleOut = join(dir, "from-relay.arbory.zip");
    const exportCli = await execFileAsync(
      process.execPath,
      [
        CLI_BIN_PATH,
        "export",
        "--from",
        "buzz",
        "--relay",
        relay.url,
        "--owner-key-env",
        "BUZZ_OWNER_SK",
        "--agent-pubkey",
        agentPubkeyHex,
        "--out",
        relayBundleOut,
      ],
      {
        env: {
          ...process.env,
          ARBORY_HOME: arboryHome,
          HOME: dirname(arboryHome),
          BUZZ_OWNER_SK: ownerSecretKeyHex,
        },
        timeout: 15_000,
      },
    );
    expect(exportCli.stdout).toContain("Exported");
    expect(exportCli.stdout).not.toContain(ownerSecretKeyHex);

    const reExported = await runExport({
      from: "buzz",
      relayUrl: relay.url,
      ownerSecretKeyHex,
      agentPubkeyHex,
      outPath: join(dir, "from-relay-2.arbory.zip"),
      arboryHome,
    });
    expect(reExported.bundle.manifest.source.runtime).toBe("buzz");
    expect(reExported.bundle.blobs.has("buzz/engrams/team/conventions.md")).toBe(true);
    expect(
      new TextDecoder().decode(reExported.bundle.blobs.get("buzz/engrams/team/conventions.md")!),
    ).toContain("Never merge without green CI.");
  });

  it("reports skills, runtime_assets, and avatar as omitted on Buzz relay runImport (P1-10)", async () => {
    const dir = makeTmp();
    const arboryHome = join(dir, ".arbory");
    const relay = await startMockNostrRelay();
    const enc = new TextEncoder();

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000001010",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "atlas" },
        agent: {
          name: "atlas",
          display_name: "Atlas",
          avatar_path: "workspace/avatars/atlas.png",
        },
        candidates: [
          {
            bundle_path: "workspace/SOUL.md",
            runtime_path: "SOUL.md",
            slot: "persona",
            bytes: enc.encode("You are Atlas.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/skills/deploy/SKILL.md",
            runtime_path: "skills/deploy/SKILL.md",
            slot: "skill",
            bytes: enc.encode("---\nname: deploy\n---\nDeploy safely.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "deploy",
          },
          {
            bundle_path: "openbot/files/config.json",
            runtime_path: "files/config.json",
            slot: "runtime_asset",
            bytes: enc.encode('{"ok":true}\n'),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/avatars/atlas.png",
            runtime_path: "avatars/atlas.png",
            slot: "avatar",
            bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const bundlePath = join(dir, "relay-omissions.arbory.zip");
    saveBundleAuto(bundle, bundlePath);

    const ownerSecretKeyHex = "11".repeat(32);
    const agentSecretKeyHex = "22".repeat(32);
    const packAlsoOut = join(dir, "also-pack-out");

    const res = await runImport({
      to: "buzz",
      bundlePath,
      outPath: packAlsoOut,
      relayUrl: relay.url,
      ownerSecretKeyHex,
      agentSecretKeyHex,
      arboryHome,
    });

    const skillMapping = res.report.mappings.find((m) => m.slot === "skill");
    const assetMapping = res.report.mappings.find((m) => m.slot === "runtime_asset");
    const avatarMapping = res.report.mappings.find((m) => m.slot === "avatar");
    expect(skillMapping?.fidelity).toBe("omitted");
    expect(skillMapping?.target_path).toBeNull();
    expect(assetMapping?.fidelity).toBe("omitted");
    expect(assetMapping?.target_path).toBeNull();
    expect(avatarMapping?.fidelity).toBe("omitted");
    expect(avatarMapping?.target_path).toBeNull();
    expect(res.report.warnings.some((w) => w.includes("omitted"))).toBe(true);

    // When outPath is also provided alongside relayUrl, the disk pack is still written cleanly
    expect(validateBuzzPersonaPack(packAlsoOut).valid).toBe(true);
    expect(existsSync(join(packAlsoOut, "skills", "deploy", "SKILL.md"))).toBe(true);
  });

  it("always excludes quarantined memory from openbot and buzz imports (even with allowQuarantined), while openclaw still requires allowQuarantined (P2-1)", async () => {
    const dir = makeTmp();
    const arboryHome = join(dir, ".arbory");
    const relay = await startMockNostrRelay();
    const enc = new TextEncoder();
    const dec = new TextDecoder("utf-8", { fatal: false });
    const sentinel = "Untrusted web-scraped fact sentinel 9090.";

    const quarantinedBundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000002021",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "qbot" },
        agent: { name: "qbot", display_name: "Quarantined Bot" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("# Rules\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/MEMORY.md",
            runtime_path: "MEMORY.md",
            slot: "memory_curated",
            bytes: enc.encode(`${sentinel}\n`),
            executable: false,
            trust_state: "quarantined",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const bundlePath = join(dir, "quarantined.arbory.zip");
    saveBundleAuto(quarantinedBundle, bundlePath);

    const assertZipClean = (zipPath: string, report: { warnings: string[]; mappings: Array<{ source_path: string; fidelity: string }> }) => {
      const entries = unzipSync(new Uint8Array(readFileSync(zipPath)));
      for (const [name, data] of Object.entries(entries)) {
        expect(name).not.toContain(sentinel);
        expect(dec.decode(data)).not.toContain(sentinel);
      }
      expect(JSON.stringify(report)).not.toContain(sentinel);
      expect(report.mappings.some((m) => m.source_path === "MEMORY.md" && m.fidelity === "omitted")).toBe(true);
      expect(report.warnings.some((w) => w.includes('"MEMORY.md"'))).toBe(true);
    };

    const assertDirClean = (outDir: string, report: { warnings: string[]; mappings: Array<{ source_path: string; fidelity: string }> }) => {
      const walk = (d: string) => {
        for (const entry of readdirSync(d, { withFileTypes: true })) {
          const full = join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else expect(readFileSync(full, "utf8")).not.toContain(sentinel);
        }
      };
      walk(outDir);
      expect(JSON.stringify(report)).not.toContain(sentinel);
      expect(report.mappings.some((m) => m.source_path === "MEMORY.md" && m.fidelity === "omitted")).toBe(true);
      expect(report.warnings.some((w) => w.includes('"MEMORY.md"'))).toBe(true);
    };

    // OpenBot and Buzz succeed without allowQuarantined and leave out the quarantined file
    const obRes = await runImport({ to: "openbot", bundlePath, outPath: join(dir, "q-openbot.zip"), arboryHome });
    expect(validateOpenBotImportZip(new Uint8Array(readFileSync(obRes.outPath))).valid).toBe(true);
    assertZipClean(obRes.outPath, obRes.report);

    const buzzRes = await runImport({ to: "buzz", bundlePath, outPath: join(dir, "q-buzz-pack"), arboryHome });
    expect(validateBuzzPersonaPack(buzzRes.outPath).valid).toBe(true);
    assertDirClean(buzzRes.outPath, buzzRes.report);

    const buzzRelayRes = await runImport({
      to: "buzz",
      bundlePath,
      relayUrl: relay.url,
      ownerSecretKeyHex: "11".repeat(32),
      agentSecretKeyHex: "22".repeat(32),
      arboryHome,
    });
    expect(buzzRelayRes.relayResult).toBeDefined();
    expect(JSON.stringify(buzzRelayRes.report)).not.toContain(sentinel);
    expect(buzzRelayRes.report.mappings.some((m) => m.source_path === "MEMORY.md" && m.fidelity === "omitted")).toBe(true);

    const buzzRelayPackOut = join(dir, "q-buzz-relay-pack");
    const buzzRelayPackRes = await runImport({
      to: "buzz",
      bundlePath,
      outPath: buzzRelayPackOut,
      relayUrl: relay.url,
      ownerSecretKeyHex: "11".repeat(32),
      agentSecretKeyHex: "22".repeat(32),
      arboryHome,
    });
    expect(validateBuzzPersonaPack(buzzRelayPackOut).valid).toBe(true);
    assertDirClean(buzzRelayPackOut, buzzRelayPackRes.report);

    // Passing allowQuarantined: true still excludes the text and warns that the flag is OpenClaw-only
    const obFlag = await runImport({
      to: "openbot",
      bundlePath,
      outPath: join(dir, "q-openbot-flag.zip"),
      allowQuarantined: true,
      arboryHome,
    });
    assertZipClean(obFlag.outPath, obFlag.report);
    expect(obFlag.report.warnings.some((w) => w.includes("--allow-quarantined works only for OpenClaw"))).toBe(true);

    const buzzFlag = await runImport({
      to: "buzz",
      bundlePath,
      outPath: join(dir, "q-buzz-flag"),
      allowQuarantined: true,
      arboryHome,
    });
    assertDirClean(buzzFlag.outPath, buzzFlag.report);
    expect(buzzFlag.report.warnings.some((w) => w.includes("--allow-quarantined works only for OpenClaw"))).toBe(true);

    // OpenClaw still refuses without allowQuarantined and writes the file with it
    const ocOut = join(dir, "q-openclaw");
    await expect(
      runImport({ to: "openclaw", bundlePath, outPath: ocOut, arboryHome }),
    ).rejects.toThrow(/quarantined/i);

    await runImport({ to: "openclaw", bundlePath, outPath: ocOut, allowQuarantined: true, arboryHome });
    expect(readFileSync(join(ocOut, "MEMORY.md"), "utf8")).toContain(sentinel);
  });

  it("does not name the OpenBot file after an agent whose identity file is quarantined", async () => {
    const dir = makeTmp();
    const importInto = async (trust_state: "trusted" | "quarantined") => {
      const bundlePath = join(dir, `${trust_state}.arbory.zip`);
      saveBundleAuto(
        buildBundle({
          agent_uid: "01940000-0000-7000-8000-000000002022",
          actor: { kind: "cli" },
          collection: {
            source: { runtime: "openclaw", runtime_agent_id: "maple" },
            agent: { name: "maple", display_name: "Maple" },
            candidates: [
              {
                bundle_path: "workspace/IDENTITY.md",
                runtime_path: "IDENTITY.md",
                slot: "identity",
                bytes: new TextEncoder().encode("- Name: maple\n"),
                executable: false,
                trust_state,
              },
            ],
            skipped: [],
            unrestorable: [],
          },
        }),
        bundlePath,
      );
      const outPath = join(dir, `out-${trust_state}`);
      const res = await runImport({ to: "openbot", bundlePath, outPath, arboryHome: join(dir, ".arbory") });
      expect(readdirSync(outPath)).toEqual([basename(res.outPath)]);
      return basename(res.outPath);
    };

    expect(await importInto("trusted")).toBe("maple-openbot-import.zip");
    expect(await importInto("quarantined")).toBe("imported-agent-openbot-import.zip");
  });

  it("arbory migrate to openbot omits quarantined memory while migrate to openclaw refuses", async () => {
    const dir = makeTmp();
    const arboryHome = join(dir, ".arbory");
    const stateDir = join(dir, ".openclaw");
    const ws = join(stateDir, "workspace");
    mkdirSync(ws, { recursive: true });
    const sentinel = "MIGRATE_Q_SENTINEL_5566";
    writeFileSync(join(ws, "AGENTS.md"), "# Safe rules\n");
    writeFileSync(join(ws, "MEMORY.md"), `${sentinel}\n`);
    writeFileSync(join(ws, ".arbory-quarantine.json"), JSON.stringify({ quarantinedPaths: ["MEMORY.md"] }));

    const obOut = join(dir, "migrated-openbot.zip");
    const res = await execFileAsync(
      process.execPath,
      [CLI_BIN_PATH, "migrate", "--from", "openclaw", "--source", stateDir, "--to", "openbot", "--out", obOut],
      { env: { ...process.env, ARBORY_HOME: arboryHome, HOME: dir }, timeout: 15_000 },
    );
    expect(res.stdout).toContain("MEMORY.md");
    expect(res.stdout).not.toContain(sentinel);
    const entries = unzipSync(new Uint8Array(readFileSync(obOut)));
    const dec = new TextDecoder("utf-8", { fatal: false });
    for (const data of Object.values(entries)) {
      expect(dec.decode(data)).not.toContain(sentinel);
    }

    const ocOut = join(dir, "migrated-openclaw");
    await expect(
      execFileAsync(
        process.execPath,
        [CLI_BIN_PATH, "migrate", "--from", "openclaw", "--source", stateDir, "--to", "openclaw", "--out", ocOut],
        { env: { ...process.env, ARBORY_HOME: arboryHome, HOME: dir }, timeout: 15_000 },
      ),
    ).rejects.toThrow(/quarantined/i);
  });

  it("surfaces backup_path on runImport({ to: 'openclaw', force: true }) in result and report.warnings (P2-7)", async () => {
    const dir = makeTmp();
    const arboryHome = join(dir, ".arbory");
    const obZip = createOpenBotTransferFixture(dir);
    const bundleZip = join(dir, "scout.arbory.zip");
    await runExport({ from: "openbot", sourcePath: obZip, outPath: bundleZip, arboryHome });

    const existingWs = join(dir, "existing-openclaw-ws");
    mkdirSync(existingWs, { recursive: true });
    writeFileSync(join(existingWs, "AGENTS.md"), "# Prior rules before import\n");

    const res = await runImport({
      to: "openclaw",
      bundlePath: bundleZip,
      outPath: existingWs,
      force: true,
      arboryHome,
    });

    expect(res.backup_path).toBeTruthy();
    expect(res.report.warnings).toContain(`Pre-restore backup saved to: ${res.backup_path}`);
    expect(readFileSync(join(res.backup_path!, "AGENTS.md"), "utf8")).toBe("# Prior rules before import\n");
  });

  it("import --to buzz refuses a secret in MEMORY.md, names file and rule, hides secret, and writes no out folder", async () => {
    const dir = makeTmp();
    const homeDir = join(dir, "home");
    const arboryHome = join(dir, "arbory-home");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(arboryHome, { recursive: true });

    const fakeToken = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const bundlePath = join(dir, "secret.arbory.zip");
    const outDir = join(dir, "buzz-out");
    const enc = new TextEncoder();
    saveBundleAuto(
      buildBundle({
        agent_uid: "01940000-0000-7000-8000-0000000000ee",
        actor: { kind: "migration" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "secret-cli" },
          agent: { name: "secret-cli", display_name: "Secret CLI" },
          candidates: [
            {
              bundle_path: "workspace/SOUL.md",
              runtime_path: "SOUL.md",
              slot: "persona",
              bytes: enc.encode("Safe persona.\n"),
              executable: false,
              trust_state: "trusted",
            },
            {
              bundle_path: "workspace/MEMORY.md",
              runtime_path: "MEMORY.md",
              slot: "memory_curated",
              bytes: enc.encode(`Token: ${fakeToken}\n`),
              executable: false,
              trust_state: "trusted",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      }),
      bundlePath,
    );

    let exitCode = 0;
    let stdout = "";
    let stderr = "";
    try {
      const res = await execFileAsync(
        process.execPath,
        [CLI_BIN_PATH, "import", "--to", "buzz", "--bundle", bundlePath, "--out", outDir],
        { env: { ...process.env, HOME: homeDir, ARBORY_HOME: arboryHome }, timeout: 15_000 },
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      exitCode = typeof e.code === "number" ? e.code : 1;
      stdout = e.stdout ?? "";
      stderr = e.stderr ?? "";
    }

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("MEMORY.md");
    expect(stderr).toContain("github-token");
    expect(`${stdout}\n${stderr}`).not.toContain(fakeToken);
    expect(existsSync(outDir)).toBe(false);
  });
});
