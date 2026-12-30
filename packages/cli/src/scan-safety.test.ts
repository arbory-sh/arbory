import { buildBundle, type BundleManifest, type CollectedCandidateFile } from "@arbory/core";
import {
  importBundleToOpenBotZip,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
} from "@arbory/adapter-openbot";
import { unzipSync, zipSync } from "fflate";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loginWithToken,
  reconcileDaemonOnce,
  runScan,
  startDaemon,
  syncAgentWithApprovalGate,
} from "./index.js";

const execFileAsync = promisify(execFile);
const CLI_BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");

const tmpDirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((done) => s.close(() => done()));
  }
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

type Decision = "pending" | "accepted" | "declined";
interface Recorded {
  method: string;
  pathname: string;
  body: string;
}

const WEB_URL = "https://app.example.test";
/** What the built CLI suggests when `arbory` is not on the PATH. */
const RUN_CLI = `node ${CLI_BIN_PATH}`;

async function startServer(opts: {
  decision?: Decision;
  onRequest?: (req: Recorded, res: ServerResponse) => boolean;
} = {}) {
  const requests: Recorded[] = [];
  const decisions = new Map<string, Decision>();
  const states: Array<{ uid: string; body: Record<string, unknown> }> = [];
  const blobs = new Map<string, Buffer>();
  const latest = new Map<string, { manifest: BundleManifest; blobs: Record<string, string> }>();

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    const rec = { method: req.method ?? "GET", pathname, body: raw.toString("utf8") };
    requests.push(rec);
    if (opts.onRequest?.(rec, res)) return;
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (pathname === "/api/v1/machine/scan") {
      const payload = JSON.parse(rec.body) as { agents: Array<{ agent_uid: string }> };
      const discoveries = payload.agents.map((a) => {
        if (!decisions.has(a.agent_uid)) decisions.set(a.agent_uid, opts.decision ?? "pending");
        return { agent_uid: a.agent_uid, decision: decisions.get(a.agent_uid)!, sync_state: "none" };
      });
      return send(200, { discoveries, web_url: WEB_URL });
    }
    if (pathname === "/api/v1/machine/decisions") {
      return send(200, {
        decisions: [...decisions].map(([agent_uid, decision]) => ({ agent_uid, decision, decided_at: null })),
      });
    }
    const state = /^\/api\/v1\/machine\/discoveries\/([^/]+)\/state$/.exec(pathname);
    if (state) {
      states.push({ uid: state[1]!, body: JSON.parse(rec.body) as Record<string, unknown> });
      return send(200, { ok: true });
    }
    const head = /^\/api\/v1\/sync\/agents\/([^/]+)\/latest$/.exec(pathname);
    if (head) {
      const found = latest.get(head[1]!);
      return found ? send(200, found) : send(404, { error: "not_found" });
    }
    if (pathname === "/api/v1/sync/blobs/check") {
      const { digests } = JSON.parse(rec.body) as { digests: string[] };
      return send(200, { missing: digests.filter((d) => !blobs.has(d)) });
    }
    const put = /^\/api\/v1\/sync\/blobs\/([0-9a-f]{64})$/.exec(pathname);
    if (put) {
      blobs.set(put[1]!, raw);
      return send(201, { stored: true });
    }
    if (pathname === "/api/v1/sync/snapshots") {
      const { manifest } = JSON.parse(rec.body) as { manifest: BundleManifest };
      const encoded: Record<string, string> = {};
      for (const f of manifest.files) encoded[f.bundle_path] = blobs.get(f.sha256)?.toString("base64") ?? "";
      latest.set(manifest.agent_uid, { manifest, blobs: encoded });
      return send(201, { snapshot_id: manifest.snapshot_id });
    }
    return send(200, { ok: true });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, requests, decisions, states, blobs, latest };
}

const UUID1 = "11111111-2222-4333-8444-555555555555";
const UUID2 = "22222222-3333-4444-8555-666666666666";
const synthToken = () => ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");

function makeHome() {
  const root = mkdtempSync(join(tmpdir(), "arbory-safety-"));
  tmpDirs.push(root);
  const homeDir = join(root, "home");
  const arboryHome = join(root, "arbory-home");
  const openbotRoot = join(homeDir, "OpenBot");
  const openclawDir = join(homeDir, ".openclaw");
  mkdirSync(arboryHome, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const env = { OPENCLAW_STATE_DIR: openclawDir, OPENBOT_AGENTS_ROOT: openbotRoot };

  const write = (rel: string, content: string | Uint8Array): string => {
    const abs = join(homeDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return abs;
  };
  const openbot = (uuid: string, files: Record<string, string>): string => {
    for (const [p, content] of Object.entries(files)) write(`OpenBot/Agents/agent-${uuid}/${p}`, content);
    return join(openbotRoot, "Agents", `agent-${uuid}`);
  };
  const exportZip = (
    agents: Array<Record<string, unknown>>,
    files: Record<string, string> = {},
    opts: { exportedAt?: string | null; file?: string } = {},
  ): string => {
    const zipPath = join(root, opts.file ?? `export-${agents.length}-${Object.keys(files).length}.zip`);
    const entries: Record<string, Uint8Array> = {
      [OPENBOT_TRANSFER_MANIFEST]: new TextEncoder().encode(
        JSON.stringify({
          format: OPENBOT_TRANSFER_FORMAT,
          version: OPENBOT_TRANSFER_VERSION,
          source: { appVersion: "0.94.0", ...(opts.exportedAt !== undefined ? { exportedAt: opts.exportedAt } : {}) },
          agents: agents.map((a) => ({ title: "", description: "", skills: [], files: null, routines: [], memories: [], ...a })),
        }),
      ),
    };
    for (const [p, content] of Object.entries(files)) entries[p] = new TextEncoder().encode(content);
    writeFileSync(zipPath, zipSync(entries));
    return zipPath;
  };
  return { root, homeDir, arboryHome, openbotRoot, openclawDir, env, write, openbot, exportZip };
}

type Home = ReturnType<typeof makeHome>;

async function scan(home: Home, extra: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const warns: string[] = [];
  const result = await runScan({
    arboryHome: home.arboryHome,
    homeDir: home.homeDir,
    env: home.env,
    pollIntervalMs: 10,
    waitMinutes: 0.02,
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    ...extra,
  });
  return { result, logs, warns, output: [...logs, ...warns].join("\n") };
}

async function cli(home: Home, args: string[]) {
  const env = {
    ...process.env,
    HOME: home.homeDir,
    ARBORY_HOME: home.arboryHome,
    OPENCLAW_STATE_DIR: "",
    OPENCLAW_WORKSPACE_DIR: "",
    OPENCLAW_CONFIG_PATH: "",
    OPENCLAW_PROFILE: "",
    OPENBOT_AGENTS_ROOT: "",
    OPENBOT_EXPORT: "",
    BUZZ_HOME: "",
  };
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN_PATH, ...args], { env, timeout: 15_000 });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: e.code ?? 1 };
  }
}

const scanBody = (requests: Recorded[]) =>
  JSON.parse(requests.find((r) => r.pathname === "/api/v1/machine/scan")!.body) as {
    host_name: string;
    agents: Array<{ agent_uid: string; display_name: string; platform: string; coverage: Record<string, string> }>;
  };

describe("item 1: outbound free text in the scan body is secret-scanned", () => {
  it("replaces secret-bearing agent names and machine label with neutral labels, without printing the value", async () => {
    const home = makeHome();
    const token = synthToken();
    home.write(
      ".openclaw/openclaw.json",
      JSON.stringify({ agents: { entries: { alpha: { name: `Alpha ${token}`, workspace: join(home.openclawDir, "ws") } } } }),
    );
    home.write(".openclaw/ws/AGENTS.md", "# Alpha\n");
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const zip = home.exportZip([{ key: `agent-${UUID1}`, name: `Bot ${token}` }]);
    const srv = await startServer();
    loginWithToken({ server: srv.url, token: "ek_mach_item1", hostId: `host ${token}`, arboryHome: home.arboryHome });

    const { output } = await scan(home, { openbotExport: zip, noWait: true });

    const body = scanBody(srv.requests);
    expect(srv.requests[0]!.body).not.toContain(token);
    expect(body.host_name).toBe("This machine");
    const names = body.agents.map((a) => a.display_name).sort();
    expect(names[0]).toBe("OpenBot agent 11111111");
    expect(names[1]).toMatch(/^OpenClaw agent [0-9a-f]{8}$/);
    expect(output).toContain("looks like it contains a secret");
    expect(output).not.toContain(token);

    // The same holds for every request after acceptance.
    for (const uid of srv.decisions.keys()) srv.decisions.set(uid, "accepted");
    const second = await scan(home, { openbotExport: zip });
    expect(second.result.synced_uids.length).toBeGreaterThan(0);
    for (const req of srv.requests) expect(req.body).not.toContain(token);
    expect(second.output).not.toContain(token);
  });
});

describe("item 2: state updates and host status carry only fixed messages", () => {
  it("sends a fixed message by reason code and keeps redacted detail local", async () => {
    const home = makeHome();
    const token = synthToken();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const srv = await startServer({
      decision: "accepted",
      onRequest: (req, res) => {
        if (req.method !== "PUT") return false;
        res.writeHead(500);
        res.end(`boom at /home/someone/private/file.md token=${token}`);
        return true;
      },
    });
    loginWithToken({ server: srv.url, token: "ek_mach_item2", arboryHome: home.arboryHome });

    const { output } = await scan(home);

    const blocked = srv.states.find((s) => s.body.state === "blocked")!;
    expect(blocked.body.reason_code).toBe("server_rejected");
    expect(blocked.body.message).toBe("Arbory Cloud rejected the upload.");
    expect(JSON.stringify(srv.states)).not.toContain("/home/");
    expect(output).toContain("/home/someone/private/file.md");
    expect(output).not.toContain(token);
  });

  it("sends host-status detail without paths", async () => {
    const home = makeHome();
    home.write(
      ".openclaw/openclaw.json",
      JSON.stringify({ agents: { entries: { alpha: { name: "Alpha", workspace: join(home.openclawDir, "ws") } } } }),
    );
    home.write(".openclaw/ws/AGENTS.md", "# Alpha\n");
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_item2b", allowRemoteEdits: true, arboryHome: home.arboryHome });
    await scan(home);

    // A remote snapshot that adds a script waits for local approval.
    const [uid, head] = [...srv.latest][0]!;
    const script = Buffer.from("#!/bin/sh\necho hi\n");
    head.manifest = {
      ...head.manifest,
      snapshot_id: "01940000-0000-7000-8000-0000000000aa",
      parent_snapshot_id: head.manifest.snapshot_id,
      files: [
        ...head.manifest.files,
        {
          bundle_path: "workspace/skills/s/run.sh",
          runtime_path: "skills/s/run.sh",
          slot: "skill",
          sha256: createHash("sha256").update(script).digest("hex"),
          bytes: script.byteLength,
          executable: true,
          mime_type: "text/plain",
          trust_state: "trusted",
          skill_name: "s",
          engram_slug: null,
        },
      ],
    };
    head.blobs["workspace/skills/s/run.sh"] = script.toString("base64");
    srv.latest.set(uid, head);
    srv.requests.length = 0;

    await reconcileDaemonOnce({
      arboryHome: home.arboryHome,
      homeDir: home.homeDir,
      env: home.env,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    const status = JSON.parse(srv.requests.find((r) => r.pathname.endsWith("/host-status"))!.body) as {
      status: string;
      detail: string;
      pending_paths: string[];
    };
    expect(status.status).toBe("pending_approval");
    expect(status.pending_paths).toEqual(["skills/s/run.sh"]);
    expect(status.detail).toBe("1 file(s) wait for local approval.");
  });
});

describe("item 4: acceptance is checked before every content request", () => {
  async function declineAfterFirstBlob() {
    let srv: Awaited<ReturnType<typeof startServer>>;
    let declined: string | undefined;
    srv = await startServer({
      decision: "accepted",
      onRequest: (req) => {
        if (req.method === "PUT" && !declined) {
          const payload = JSON.parse(
            srv.requests.find((r) => r.pathname === "/api/v1/sync/blobs/check")!.body,
          ) as { digests: string[] };
          expect(payload.digests.length).toBeGreaterThan(1);
          declined = [...srv.decisions.keys()].sort()[0]!;
          for (const uid of srv.decisions.keys()) srv.decisions.set(uid, "declined");
        }
        return false;
      },
    });
    return srv;
  }

  function twoFileHome() {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n", "CLAUDE.md": "# Two\n", "MEMORY.md": "- three\n" });
    return home;
  }

  it("scan stops after the first blob and never commits", async () => {
    const home = twoFileHome();
    const srv = await declineAfterFirstBlob();
    loginWithToken({ server: srv.url, token: "ek_mach_item4", arboryHome: home.arboryHome });
    const { result, output } = await scan(home);
    expect(srv.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    expect(srv.requests.some((r) => r.pathname === "/api/v1/sync/snapshots")).toBe(false);
    expect(result.declined_uids).toHaveLength(1);
    expect(output).toContain("no longer accepted");
  });

  it("sync and daemon stop after the first blob and never commit", async () => {
    for (const path of ["sync", "daemon"] as const) {
      const home = twoFileHome();
      const srv = await declineAfterFirstBlob();
      loginWithToken({ server: srv.url, token: "ek_mach_item4b", arboryHome: home.arboryHome });
      await scan(home, { noWait: true });
      srv.requests.length = 0;
      if (path === "sync") {
        await expect(
          syncAgentWithApprovalGate({
            agentSelector: `agent-${UUID1}`,
            openbotRoot: home.openbotRoot,
            arboryHome: home.arboryHome,
            log: () => {},
            warn: () => {},
          }),
        ).rejects.toThrow(/declined/);
      } else {
        const results = await reconcileDaemonOnce({
          arboryHome: home.arboryHome,
          homeDir: home.homeDir,
          env: home.env,
          log: () => {},
          warn: () => {},
        });
        expect(results[0]!.skipped_unaccepted).toBe(true);
      }
      expect(srv.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
      expect(srv.requests.some((r) => r.pathname === "/api/v1/sync/snapshots")).toBe(false);
    }
  });
});

describe("item 6: coverage reports collection omissions, not policy exclusions", () => {
  it("marks a category partial or missing for size-limit and binary omissions only", async () => {
    const home = makeHome();
    const big = "x".repeat(600 * 1024);
    home.openbot(UUID1, {
      "AGENTS.md": "# One\n",
      ".agents/skills/s/SKILL.md": "---\nname: s\ndescription: s\n---\n",
      ".agents/skills/s/big.txt": big,
    });
    home.openbot(UUID2, { "AGENTS.md": big });
    home.openbot("33333333-4444-4555-8666-777777777777", {
      "AGENTS.md": "# Three\n",
      "tmp/a.txt": "a",
      "MEMORY.md.bak": "b",
      ".agents/skills/s/SKILL.md": "s",
      ".agents/skills/s/notes.bak1": "c",
    });
    const zip = home.exportZip(
      [{ key: `agent-${UUID1}`, name: "Atlas", files: `agents/agent-${UUID1}/workspace` }],
      // Random text: a repetitive file would trip the ZIP compression-ratio guard instead.
      { [`agents/agent-${UUID1}/workspace/memory/huge.md`]: randomBytes(450 * 1024).toString("base64") },
    );
    const srv = await startServer();
    loginWithToken({ server: srv.url, token: "ek_mach_item6", arboryHome: home.arboryHome });
    await scan(home, { openbotExport: zip, noWait: true });

    const byName = new Map(scanBody(srv.requests).agents.map((a) => [a.display_name, a.coverage]));
    expect(byName.get("Atlas")).toMatchObject({ skills: "partial", memories: "missing" });
    expect(byName.get("OpenBot agent 22222222")).toMatchObject({ instructions: "missing" });
    expect(byName.get("OpenBot agent 33333333")).toMatchObject({ instructions: "included", skills: "included" });
  });
});

describe("item 7: no .secrets path leaves the machine", () => {
  it("keeps .secrets out of every outbound body for folder and export sources", async () => {
    const home = makeHome();
    const ws = home.openbot(UUID1, {
      "AGENTS.md": "# One\n",
      ".secrets/token.txt": "value\n",
      ".agents/skills/s/SKILL.md": "s",
      ".agents/skills/s/.secrets/k.txt": "value\n",
    });
    expect(ws).toContain(UUID1);
    home.write(
      ".openclaw/openclaw.json",
      JSON.stringify({ agents: { entries: { alpha: { name: "Alpha", workspace: join(home.openclawDir, "ws") } } } }),
    );
    home.write(".openclaw/ws/AGENTS.md", "# Alpha\n");
    home.write(".openclaw/ws/.secrets/token.txt", "value\n");
    const zip = home.exportZip(
      [{ key: `agent-${UUID1}`, name: "Atlas", files: `agents/agent-${UUID1}/workspace` }],
      { [`agents/agent-${UUID1}/workspace/.secrets/token.txt`]: "value\n" },
    );
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_item7", arboryHome: home.arboryHome });
    const { result } = await scan(home, { openbotExport: zip });
    expect(result.synced_uids).toHaveLength(2);
    for (const req of srv.requests) expect(req.body.toLowerCase()).not.toContain(".secrets");
  });
});

describe("what scan says it will include for an OpenClaw agent", () => {
  it("counts skills and files, and lists no empty category", async () => {
    const home = makeHome();
    const full = join(home.openclawDir, "full");
    const bare = join(home.openclawDir, "bare");
    home.write(
      ".openclaw/openclaw.json",
      JSON.stringify({ agents: { entries: { alpha: { name: "Alpha", workspace: full }, beta: { name: "Beta", workspace: bare } } } }),
    );
    home.write(".openclaw/full/AGENTS.md", "# Alpha\n");
    home.write(".openclaw/full/MEMORY.md", "note\n");
    home.write(".openclaw/full/memory/2026-12-01.md", "note\n");
    home.write(".openclaw/full/skills/a/SKILL.md", "---\nname: a\ndescription: a\n---\n");
    home.write(".openclaw/full/skills/a/notes.md", "n\n");
    home.write(".openclaw/full/skills/b/SKILL.md", "---\nname: b\ndescription: b\n---\n");
    home.write(".openclaw/bare/AGENTS.md", "# Beta\n");
    const srv = await startServer();
    loginWithToken({ server: srv.url, token: "ek_mach_claw", arboryHome: home.arboryHome });
    const { output } = await scan(home, { noWait: true });

    expect(output).toMatch(/Alpha \([^)]+\): Will include: instructions, skills \(2\), memory files \(2\); 6 files, /);
    expect(output).toMatch(/Beta \([^)]+\): Will include: instructions; 1 file, /);
  });
});

describe("items 8-11: scan output", () => {
  it("ends a held-back agent with the count, name and paths, and says how to exclude a file", async () => {
    const home = makeHome();
    const ws = home.openbot(UUID1, { "AGENTS.md": "# One\n", "MEMORY.md": `token=${synthToken()}\n` });
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_item8", arboryHome: home.arboryHome });
    const { logs, output } = await scan(home);

    const last = logs[logs.length - 1]!;
    expect(last).toMatch(/Added, 1 file held back: OpenBot agent 11111111\..*\n {2}MEMORY\.md\nIncluded: instructions, 0 of 1 memory file$/);
    expect(last).toContain("Partial copy: memories and routines missing (no OpenBot export given)");
    expect(output).toContain(join(ws, ".arboryignore"));
    expect(output).toContain("for example this line:\n    MEMORY.md");
    expect(output).not.toContain("[arbory daemon]");
    expect(output).not.toContain("Blocked");
    expect(output).not.toContain("allowlist hash");
    expect(output).not.toContain(synthToken());
  });

  it("gives the reason for a partial copy, says Will include with counts, and reports Unchanged/Updated", async () => {
    const home = makeHome();
    const ws = home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    home.openbot(UUID2, { "AGENTS.md": "# Two\n" });
    const zip = home.exportZip([
      { key: `agent-${UUID1}`, name: "Atlas", memories: [{ text: "a fact", inclusion: "essential" }] },
    ]);
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_item9", arboryHome: home.arboryHome });

    const first = await scan(home, { openbotExport: zip });
    const reason = "Partial copy: memories and routines missing (this agent is not in the export).";
    expect(first.output).toMatch(/Atlas \([^)]+\): Will include: [^\n]*memories \(1\); \d+ files?, [^\n]+\./);
    expect(first.output).not.toContain("routines (0)");
    // The listing before the upload says what will be included; what was included comes after it.
    expect(first.logs.filter((l) => l.includes("Will include:") && /\bIncluded:/.test(l))).toEqual([]);
    expect(first.logs.filter((l) => l.startsWith("Added: OpenBot agent 22222222"))).toEqual([
      `Added: OpenBot agent 22222222 (openbot:agent-${UUID2}). ${reason}`,
    ]);

    const second = await scan(home, { openbotExport: zip });
    expect(second.logs[0]).toContain("Found 2 agents. Nothing waits for a decision.");
    expect(second.logs[0]).not.toContain("accept or decline");
    expect(second.output).toMatch(/Atlas \([^)]+\): Includes: /);
    expect(second.output).not.toContain("Will include:");
    expect(second.logs).toContain(`Unchanged: Atlas (openbot:agent-${UUID1}).`);
    expect(second.logs).toContain(`Unchanged: OpenBot agent 22222222 (openbot:agent-${UUID2}). ${reason}`);

    writeFileSync(join(ws, "AGENTS.md"), "# One, changed\n");
    const third = await scan(home, { openbotExport: zip });
    expect(third.logs).toContain(`Updated: Atlas (openbot:agent-${UUID1}).`);
  });
});

describe(".arboryignore covers the agent's items from the OpenBot export", () => {
  it("never uploads an ignored skill or workspace file, from the folder or from the export", async () => {
    const home = makeHome();
    const key = `agent-${UUID1}`;
    const base = `agents/${key}`;
    home.openbot(UUID1, {
      ".arboryignore": [
        "# private",
        ".agents/skills/private",
        ".claude/skills/mine/notes.md",
        ".agents/skills/child",
        "memory/journal.md",
        "CLAUDE.md",
      ].join("\n"),
      "AGENTS.md": "# One\n",
    });
    const ignored = {
      [`${base}/skills/private/SKILL.md`]: "IGNORED_PRIVATE_SKILL",
      [`${base}/skills/mine/notes.md`]: "IGNORED_NOTES",
      [`${base}/skills/pack/skills/child/SKILL.md`]: "IGNORED_PACK_CHILD",
      [`${base}/workspace/memory/journal.md`]: "IGNORED_JOURNAL",
      [`${base}/workspace/CLAUDE.md`]: "IGNORED_CLAUDE",
    };
    const zip = home.exportZip(
      [{ key, name: "Atlas", skills: [`${base}/skills/private`, `${base}/skills/mine`, `${base}/skills/pack`] }],
      {
        ...ignored,
        [`${base}/skills/mine/SKILL.md`]: "KEPT_MINE",
        [`${base}/skills/pack/SKILL.md`]: "KEPT_PACK",
        [`${base}/workspace/memory/day.md`]: "KEPT_DAY",
      },
    );
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_ignore", arboryHome: home.arboryHome });
    const { result } = await scan(home, { openbotExport: zip });

    expect(result.synced_uids).toHaveLength(1);
    const uploaded = [...srv.blobs.values()].map((b) => b.toString("utf8")).join("\n");
    for (const kept of ["KEPT_MINE", "KEPT_PACK", "KEPT_DAY"]) expect(uploaded).toContain(kept);
    for (const content of Object.values(ignored)) {
      expect(uploaded).not.toContain(content);
      for (const req of srv.requests) expect(req.body).not.toContain(content);
    }
    const [head] = [...srv.latest.values()];
    expect(head!.manifest.files.map((f) => f.runtime_path).filter((p) => p in ignored)).toEqual([]);
  });

  it("names the .arboryignore line for a held-back export file, and says when there is none", async () => {
    const home = makeHome();
    const key = `agent-${UUID1}`;
    const base = `agents/${key}`;
    const ws = home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const zip = home.exportZip([{ key, name: "Atlas", skills: [`${base}/skills/leaky`] }], {
      [`${base}/skills/leaky/SKILL.md`]: "fine\n",
      [`${base}/skills/leaky/notes.md`]: `token=${synthToken()}\n`,
    });
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_ignore2", arboryHome: home.arboryHome });
    const { output } = await scan(home, { openbotExport: zip });

    expect(output).toContain(join(ws, ".arboryignore"));
    expect(output).toContain("for example this line:\n    .agents/skills/leaky/notes.md");
    expect(output).not.toContain("cannot be excluded");

    writeFileSync(join(ws, ".arboryignore"), ".agents/skills/leaky/notes.md\n");
    const again = await scan(home, { openbotExport: zip });
    expect(again.output).not.toContain("held back");

    // The skill stays in this export: an export without a time may not remove it from the copy.
    const agentText = home.exportZip(
      [{ key, name: "Atlas", skills: [`${base}/skills/leaky`], memories: [{ text: `token=${synthToken()}` }] }],
      { [`${base}/skills/leaky/SKILL.md`]: "fine\n" },
    );
    const memories = await scan(home, { openbotExport: agentText });
    expect(memories.output).toContain(
      "Items of the OpenBot export that are not files of this agent, such as memories and agent settings, cannot be excluded with .arboryignore",
    );
  });
});

describe("a state the web app does not confirm", () => {
  const PRIVATE_DETAIL = "/srv/private/path";

  function refuseAdded(res: ServerResponse, req: Recorded): boolean {
    if (!req.pathname.endsWith("/state") || !req.body.includes('"added"')) return false;
    res.writeHead(409, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "snapshot_unknown", message: `boom at ${PRIVATE_DETAIL}` }));
    return true;
  }

  async function setup(onRequest: (req: Recorded, res: ServerResponse) => boolean, token: string) {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const srv = await startServer({ decision: "accepted", onRequest });
    loginWithToken({ server: srv.url, token, arboryHome: home.arboryHome });
    return { home, srv };
  }

  const added = (srv: Awaited<ReturnType<typeof startServer>>) =>
    srv.requests.filter((r) => r.pathname.endsWith("/state") && r.body.includes('"added"'));

  it("says so in one line instead of Added, with the server's error code", async () => {
    const { home, srv } = await setup((req, res) => refuseAdded(res, req), "ek_mach_state1");
    const { result, logs, output } = await scan(home);

    const lines = logs.filter((l) => l.includes("could not confirm the backup"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("OpenBot agent 11111111");
    expect(lines[0]).toContain("(HTTP 409 snapshot_unknown)");
    expect(logs.filter((l) => l.startsWith("Added"))).toEqual([]);
    expect(output).not.toContain(PRIVATE_DETAIL);
    expect(output).not.toContain("ek_mach_state1");
    expect(result.unconfirmed_uids).toHaveLength(1);
    expect(result.synced_uids).toEqual([]);
    // A refusal is an answer: it is not sent again.
    expect(added(srv)).toHaveLength(1);
  });

  it("makes scan, sync and daemon --once exit non-zero", async () => {
    for (const args of [["scan"], ["sync", `agent-${UUID1}`], ["daemon", "--once"]]) {
      const { home, srv } = await setup((req, res) => refuseAdded(res, req), "ek_mach_state2");
      if (args[0] !== "scan") await scan(home, { noWait: true });
      const res = await cli(home, args);
      expect(res.exitCode, `${args[0]}: ${res.stdout}${res.stderr}`).toBe(1);
      expect(`${res.stdout}${res.stderr}`).toContain("could not confirm the backup");
      expect(`${res.stdout}${res.stderr}`).not.toMatch(/^(?:Added|Sync complete)/m);
      expect(added(srv).length).toBeGreaterThan(0);
    }
  });

  it("retries a network error and reports it only when it lasts", async () => {
    let failures = 1;
    const flaky = await setup((req, res) => {
      if (!req.pathname.endsWith("/state") || !req.body.includes('"added"') || failures-- <= 0) return false;
      res.destroy();
      return true;
    }, "ek_mach_state3");
    const first = await scan(flaky.home);
    expect(first.result.unconfirmed_uids).toEqual([]);
    expect(first.logs.filter((l) => l.startsWith("Added:"))).toHaveLength(1);
    expect(added(flaky.srv)).toHaveLength(2);

    const down = await setup((req, res) => {
      if (!req.pathname.endsWith("/state") || !req.body.includes('"added"')) return false;
      res.destroy();
      return true;
    }, "ek_mach_state4");
    const second = await scan(down.home);
    expect(second.result.unconfirmed_uids).toHaveLength(1);
    expect(second.output).toContain("(network error)");
    expect(added(down.srv)).toHaveLength(3);
  });

  it("sends the last uploaded snapshot id for an unchanged agent, from scan and from sync", async () => {
    const { home, srv } = await setup(() => false, "ek_mach_state5");
    await scan(home);
    const [head] = [...srv.latest.values()];
    const uploaded = head!.manifest.snapshot_id;
    const lastAdded = () => srv.states.filter((st) => st.body.state === "added").at(-1)!.body;
    expect(lastAdded().snapshot_id).toBe(uploaded);

    srv.states.length = 0;
    const again = await scan(home);
    expect(again.logs.some((l) => l.startsWith("Unchanged:"))).toBe(true);
    expect(lastAdded().snapshot_id).toBe(uploaded);

    srv.states.length = 0;
    // `sync` discovers every runtime below the home directory.
    vi.stubEnv("HOME", home.homeDir);
    const outcome = await syncAgentWithApprovalGate({
      agentSelector: `agent-${UUID1}`,
      openbotRoot: home.openbotRoot,
      arboryHome: home.arboryHome,
      log: () => {},
      warn: () => {},
    });
    expect(outcome.status).toBe("synced");
    expect(srv.states.map((st) => [st.body.state, st.body.snapshot_id])).toEqual([["added", uploaded]]);
  });
});

describe("a confirmation the web app has not given", () => {
  async function setup(token: string) {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const server = { refuse: true };
    const srv = await startServer({
      decision: "accepted",
      onRequest: (req, res) => {
        if (!server.refuse || !req.pathname.endsWith("/state") || !req.body.includes('"added"')) return false;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return true;
      },
    });
    loginWithToken({ server: srv.url, token, arboryHome: home.arboryHome });
    return { home, srv, server };
  }

  const added = (srv: Awaited<ReturnType<typeof startServer>>) =>
    srv.requests.filter((r) => r.pathname.endsWith("/state") && r.body.includes('"added"'));

  const daemonOnce = (home: Home) =>
    startDaemon({
      once: true,
      arboryHome: home.arboryHome,
      homeDir: home.homeDir,
      env: home.env,
      log: () => {},
      warn: () => {},
    });

  it("is kept on disk and sent again by every later pass until it is confirmed", async () => {
    const { home, srv, server } = await setup("ek_mach_pending1");
    const first = await daemonOnce(home);
    expect(first.unconfirmed_uids).toHaveLength(1);
    const [uploaded] = [...srv.latest.values()].map((h) => h.manifest.snapshot_id);

    // Nothing changed, so nothing is uploaded, but the state is still unconfirmed.
    const second = await daemonOnce(home);
    expect(second.unconfirmed_uids).toEqual(first.unconfirmed_uids);
    expect(added(srv)).toHaveLength(2);

    server.refuse = false;
    const third = await daemonOnce(home);
    expect(third.unconfirmed_uids).toEqual([]);
    expect(JSON.parse(added(srv).at(-1)!.body)).toMatchObject({ snapshot_id: uploaded });
    await daemonOnce(home);
    expect(added(srv)).toHaveLength(3);
    expect(srv.requests.filter((r) => r.pathname === "/api/v1/sync/snapshots")).toHaveLength(1);
  });

  it("is sent again for an agent that scan uploaded, also when its folder is gone", async () => {
    const { home, srv, server } = await setup("ek_mach_pending2");
    await scan(home);
    rmSync(join(home.openbotRoot, "Agents", `agent-${UUID1}`), { recursive: true });
    const gone = await daemonOnce(home);
    expect(gone.unconfirmed_uids).toHaveLength(1);
    const res = await cli(home, ["daemon", "--once", "--openbot-root", home.openbotRoot]);
    expect(res.exitCode, `${res.stdout}${res.stderr}`).toBe(1);

    server.refuse = false;
    expect((await daemonOnce(home)).unconfirmed_uids).toEqual([]);
    const count = added(srv).length;
    await daemonOnce(home);
    expect(added(srv)).toHaveLength(count);
  });
});

describe("scan without a web app address", () => {
  it("names the Arbory web app and never the API server", async () => {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const srv = await startServer({
      onRequest: (req, res) => {
        if (req.pathname !== "/api/v1/machine/scan") return false;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ discoveries: [] }));
        return true;
      },
    });
    loginWithToken({ server: srv.url, token: "ek_mach_noweb2", arboryHome: home.arboryHome });
    const { result, output } = await scan(home, { noWait: true });
    expect(output).toContain("Found 1 agent. Open the Arbory web app to accept or decline them.");
    expect(output).not.toContain(srv.url);
    expect(result.web_url).toBeUndefined();
  });
});

describe("release runbook", () => {
  it("runs the clean-HOME check in a subshell, so the owner's shell keeps its HOME", () => {
    const doc = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "RELEASING_CLI.md"),
      "utf8",
    );
    const block = [...doc.matchAll(/```bash\n([\s\S]*?)\n```/g)]
      .map((m) => m[1]!.trim())
      .find((b) => b.includes("export HOME="))!;
    expect(block.startsWith("(\n")).toBe(true);
    expect(block.endsWith("\n)")).toBe(true);
  });
});

describe("a full copy is never replaced by a folder-only one", () => {
  const KEY = `agent-${UUID1}`;
  const EXPORT_ONLY = "agent-9";
  const keptText = (command: string) =>
    `the last copy is kept, and nothing was uploaded.\n  A new OpenBot export is needed:\n    ${command} scan --openbot-export <file>`;
  const KEPT = keptText("arbory");

  async function uploaded(token: string) {
    const home = makeHome();
    const ws = home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const other = home.openbot(UUID2, { "AGENTS.md": "# Two\n" });
    const zip = home.exportZip([
      { key: KEY, name: "Atlas", memories: [{ text: "Likes tea." }] },
      { key: EXPORT_ONLY, name: "Ghost", memories: [{ text: "Only exported." }] },
    ]);
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token, arboryHome: home.arboryHome });
    await scan(home, { openbotExport: zip });
    const copies = () =>
      Object.fromEntries([...srv.latest.values()].map((h) => [h.manifest.agent.display_name, h.manifest]));
    const full = copies().Atlas!.snapshot_id;
    // Both folders change, so both would be uploaded again.
    writeFileSync(join(ws, "AGENTS.md"), "# One, changed\n");
    writeFileSync(join(other, "AGENTS.md"), "# Two, changed\n");
    return { home, srv, zip, ws, copies, full };
  }

  const daemonOnce = (home: Home, extra: Record<string, unknown> = {}) => {
    const warns: string[] = [];
    return startDaemon({
      once: true,
      arboryHome: home.arboryHome,
      homeDir: home.homeDir,
      env: home.env,
      log: () => {},
      warn: (m) => warns.push(m),
      ...extra,
    }).then(() => warns);
  };

  it("keeps the copy when the remembered export is gone, and syncs the other agents", async () => {
    const { home, srv, zip, copies, full } = await uploaded("ek_mach_kept1");
    const ghost = copies().Ghost!.snapshot_id;
    rmSync(zip);
    srv.states.length = 0;

    const again = await scan(home);
    expect((await cli(home, ["scan"])).exitCode).toBe(0);
    expect(again.logs).toContain(`Kept: Atlas (openbot:${KEY}) — ${KEPT}\n  To upload the folder alone, add --allow-folder-only.`);
    expect(again.logs.join("\n")).toContain(`Kept: Ghost (openbot:${EXPORT_ONLY}) — ${KEPT}`);
    expect(again.logs.some((l) => l.startsWith("Updated: OpenBot agent 22222222"))).toBe(true);
    expect(copies().Atlas!.snapshot_id).toBe(full);
    expect(copies().Ghost!.snapshot_id).toBe(ghost);
    const atlas = [...srv.latest].find(([, h]) => h.manifest.snapshot_id === full)![0];
    expect(srv.states.filter((st) => st.uid === atlas)).toEqual([]);

    const warns = await daemonOnce(home);
    expect(warns.join("\n")).toContain(`Kept: Atlas (openbot:${KEY}) — ${KEPT}`);
    expect(warns.join("\n")).toContain(`Kept: Ghost (openbot:${EXPORT_ONLY})`);

    for (const selector of [KEY, EXPORT_ONLY]) {
      const sync = await cli(home, ["sync", selector]);
      expect(sync.exitCode, `${sync.stdout}${sync.stderr}`).toBe(1);
      expect(`${sync.stdout}${sync.stderr}`).toContain(keptText(RUN_CLI));
      expect(sync.stdout).not.toContain("Sync complete");
    }
    const preview = await cli(home, ["sync", KEY, "--dry-run"]);
    expect(preview.stdout).toContain(keptText(RUN_CLI));
    expect(copies().Atlas!.snapshot_id).toBe(full);
  });

  it("warns once per run that the remembered export is missing", async () => {
    const { home, zip } = await uploaded("ek_mach_kept5");
    rmSync(zip);
    const times = (text: string) => text.split("The OpenBot export file is gone.").length - 1;

    const first = (await scan(home)).output;
    expect(first).toContain("The OpenBot export file is gone. Arbory uses the last copy.");
    expect(first).not.toContain("Remembered OpenBot export archive");
    expect(times(first), "scan").toBe(1);
    expect(times((await daemonOnce(home)).join("\n")), "daemon --once").toBe(1);
    expect(times(allOutput(await cli(home, ["daemon", "--once"]))), "daemon command").toBe(1);
    expect(times(allOutput(await cli(home, ["sync", `agent-${UUID2}`]))), "sync").toBe(1);
  });

  it("does not say that it uses a last copy when there is none", async () => {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const zip = home.exportZip([{ key: KEY, name: "Atlas", memories: [{ text: "Likes tea." }] }]);
    const srv = await startServer({ decision: "pending" });
    loginWithToken({ server: srv.url, token: "ek_mach_kept_nocopy", arboryHome: home.arboryHome });
    await scan(home, { openbotExport: zip, noWait: true });
    expect(srv.latest.size).toBe(0);
    rmSync(zip);
    const text = (await scan(home, { noWait: true })).output;
    expect(text).toContain("The OpenBot export file is gone. Export again from OpenBot to get its names, memories and routines.");
    expect(text).not.toContain("Arbory uses the last copy");
  });

  it("counts an agent that exists only in the last copy, also after lost local state", async () => {
    const { home, zip, copies } = await uploaded("ek_mach_kept6");
    const ghost = copies().Ghost!.agent_uid;
    rmSync(zip);
    const found = "Found 2 agents, and 1 that exists only in the last copy.";

    const again = await scan(home);
    expect(again.logs[0]).toContain(found);
    expect(again.result.discovered_count).toBe(2);
    expect(again.result.kept_uids).toContain(ghost);
    const discovered = await cli(home, ["discover"]);
    expect(discovered.stdout).toContain("Found 2 agents: 0 OpenClaw, 2 OpenBot.");
    expect(discovered.stdout).toContain(`1 agent exists only in the last copy: Ghost (openbot:${EXPORT_ONLY}).`);

    rmSync(join(home.arboryHome, "sync-state.json"));
    rmSync(join(home.arboryHome, "store"), { recursive: true });
    const lost = await scan(home);
    expect(lost.logs[0]).toContain(found);
    expect(lost.logs.join("\n")).toContain(`Kept: Ghost (openbot:${EXPORT_ONLY}) — the last copy is kept`);
    expect(lost.result.kept_uids).toContain(ghost);
  });

  it("keeps the copy when the export no longer holds the agent", async () => {
    const { home, copies, full } = await uploaded("ek_mach_kept2");
    const smaller = home.exportZip([{ key: "agent-other", name: "Other" }]);
    const again = await scan(home, { openbotExport: smaller });
    expect(again.output).toContain(`Kept: Atlas`);
    expect(copies().Atlas?.snapshot_id ?? full).toBe(full);
  });

  it("knows the copy is full from the server when this machine lost its sync state", async () => {
    const { home, zip, copies, full } = await uploaded("ek_mach_kept3");
    rmSync(zip);
    rmSync(join(home.arboryHome, "sync-state.json"));
    rmSync(join(home.arboryHome, "store"), { recursive: true });
    await daemonOnce(home);
    expect(copies().Atlas!.snapshot_id).toBe(full);
  });

  it("uploads the folder alone when the user asks for it, and then goes on normally", async () => {
    const { home, zip, ws, copies, full } = await uploaded("ek_mach_kept4");
    rmSync(zip);
    const res = await cli(home, ["sync", KEY, "--allow-folder-only"]);
    expect(res.exitCode, `${res.stdout}${res.stderr}`).toBe(0);
    const folderOnly = copies()["OpenBot agent 11111111"]!;
    expect(folderOnly.snapshot_id).not.toBe(full);
    expect(folderOnly.files.map((f) => f.bundle_path)).not.toContain("openbot/agent.json");

    writeFileSync(join(ws, "AGENTS.md"), "# One, changed again\n");
    const warns = await daemonOnce(home, { agentSelector: KEY });
    expect(warns.join("\n")).not.toContain("Kept:");
    expect(copies()["OpenBot agent 11111111"]!.snapshot_id).not.toBe(folderOnly.snapshot_id);
  });
});

describe("what an upload says it held back and included", () => {
  const KEY = `agent-${UUID1}`;

  async function paired(token: string) {
    const home = makeHome();
    const ws = home.openbot(UUID1, {
      "AGENTS.md": "# One\n",
      ".agents/skills/a/SKILL.md": "a\n",
      ".agents/skills/b/SKILL.md": "b\n",
    });
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token, arboryHome: home.arboryHome });
    return { home, ws, srv };
  }

  const routine = (name: string, instruction: string) => ({ name, instruction, active: true, schedule: { kind: "daily" } });

  it("names held-back export items so a person can find them, and counts what was included", async () => {
    const { home } = await paired("ek_mach_held1");
    const zip = home.exportZip([
      {
        key: KEY,
        name: "Atlas",
        memories: [{ text: "one" }, { text: `token=${synthToken()}` }, { text: "three" }, { text: "four" }],
        routines: [
          routine("Daily Digest", `use ${synthToken()}`),
          routine(`run ${synthToken()}`, "x"),
          routine("Weekly", "y"),
          routine("Monthly", "z"),
          routine("Yearly", "w"),
        ],
      },
    ]);
    const { logs, output } = await scan(home, { openbotExport: zip });

    expect(output).not.toContain(synthToken());
    expect(output).not.toContain("Synced with warnings");
    expect(output).not.toContain("run the command again");
    expect(output).not.toContain("openbot/memories");
    expect(output).toContain("3 items of Atlas were not uploaded, because they may contain secrets (values are never printed). The rest was added.");
    expect(output).toMatch(/^ {2}memory 2 of 4: line 1 \[/m);
    expect(output).toMatch(/^ {2}routine "Daily Digest": line 1 \[/m);
    expect(output).toMatch(/^ {2}routine 2 of 5: line 1 \[/m);
    expect(output).toContain("change them in OpenBot, then export again");
    expect(logs.at(-1)).toMatch(/^Added, 3 items held back: Atlas\./);
    expect(logs.at(-1)).toContain('\n  memory 2 of 4\n  routine "Daily Digest"\n  routine 2 of 5\n');
    expect(logs.at(-1)).toMatch(/\nIncluded: instructions, 2 skills, 3 of 4 memories, 3 of 5 routines$/);
  });

  it("numbers held-back memories out of the same total as the counts, and says which are archived", async () => {
    const { home } = await paired("ek_mach_held5");
    const zip = home.exportZip([
      {
        key: KEY,
        name: "Atlas",
        memories: [{ text: `token=${synthToken()}` }, { text: "two" }, { text: "three" }],
        archivedMemories: [`token=${synthToken()}`],
      },
    ]);
    const { logs, output } = await scan(home, { openbotExport: zip });

    expect(output).toMatch(/^ {2}memory 1 of 4: line 1 \[/m);
    expect(output).toMatch(/^ {2}memory 4 of 4 \(archived\): line 1 \[/m);
    expect(logs.at(-1)).toContain("\n  memory 1 of 4\n  memory 4 of 4 (archived)\n");
    expect(logs.at(-1)).toMatch(/\nIncluded: instructions, 2 skills, 2 of 4 memories$/);
    expect(output).not.toContain(synthToken());
  });

  it("suggests the way the CLI was started, from a held-back report and a kept line", async () => {
    const { home } = await paired("ek_mach_held6");
    const zip = home.exportZip([{ key: KEY, name: "Atlas", memories: [{ text: `token=${synthToken()}` }, { text: "two" }] }]);
    await scan(home, { openbotExport: zip, noWait: true });
    const sync = await cli(home, ["sync", KEY, "--openbot-export", zip]);
    expect(allOutput(sync)).toContain(`pass the new file to \`${RUN_CLI} scan --openbot-export <file>\``);
    expect(allOutput(sync)).not.toMatch(/\barbory (?:scan|sync|apply|login)\b/);
  });

  it("calls a secret in an agent name `agent name`", async () => {
    const { home } = await paired("ek_mach_held2");
    const zip = home.exportZip([{ key: KEY, name: `Atlas ${synthToken()}`, memories: [{ text: "one" }] }]);
    const { output } = await scan(home, { openbotExport: zip });
    expect(output).not.toContain(synthToken());
    expect(output).toMatch(/^ {2}agent name: line \d+ \[/m);
    expect(output).toContain("rename it in OpenBot and then export again");
    expect(output).toContain("Included: instructions, 2 skills, 1 memory");
  });

  it("says where to rename an OpenClaw agent whose name holds a secret", async () => {
    const { home } = await paired("ek_mach_held3");
    const workspace = join(home.openclawDir, "ws");
    home.write(
      ".openclaw/openclaw.json",
      JSON.stringify({ agents: { entries: { alpha: { name: `A ${synthToken()}`, workspace } } } }),
    );
    home.write(".openclaw/ws/AGENTS.md", "# Alpha\n");
    home.write(".openclaw/ws/memory/2026-12-01.md", "note\n");
    const { output, logs } = await scan(home);
    expect(output).not.toContain(synthToken());
    expect(output).toContain("rename it in the OpenClaw configuration");
    expect(logs).toContain("Included: instructions, 1 memory file");
  });

  it("prints what a sync included, also from the command line and the daemon", async () => {
    const { home, ws } = await paired("ek_mach_held4");
    await scan(home);
    const sync = await cli(home, ["sync", KEY]);
    expect(sync.stdout.trimEnd().split("\n").at(-1)).toBe("Included: instructions, 2 skills");

    writeFileSync(join(ws, "AGENTS.md"), "# One, changed\n");
    const logs: string[] = [];
    await startDaemon({
      once: true,
      arboryHome: home.arboryHome,
      homeDir: home.homeDir,
      env: home.env,
      log: (m) => logs.push(m),
      warn: () => {},
    });
    expect(logs).toContain("[arbory daemon] Included: instructions, 2 skills");
  });
});

describe("discover suggests commands that work", () => {
  async function discover(home: Home, path: string) {
    const env = { ...process.env, HOME: home.homeDir, ARBORY_HOME: home.arboryHome, PATH: path };
    return execFileAsync(process.execPath, [CLI_BIN_PATH, "discover"], { env, timeout: 15_000 });
  }

  it("uses the way the CLI was started when arbory is not on the PATH", async () => {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const { stdout } = await discover(home, join(home.root, "empty"));
    expect(stdout).toContain("Some OpenBot folders have no name here. An OpenBot export adds the names.");

    home.write("bin/arbory", "#!/bin/sh\n");
    chmodSync(join(home.homeDir, "bin", "arbory"), 0o755);
    const onPath = await discover(home, join(home.homeDir, "bin"));
    expect(onPath.stdout).toContain("Some OpenBot folders have no name here. An OpenBot export adds the names.");
  });
});

describe("a refused sync and the web app address", () => {
  /** A server that never said where its web app is. */
  async function setup(decision: Decision) {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const srv = await startServer({
      onRequest: (req, res) => {
        if (req.pathname !== "/api/v1/machine/scan" && req.pathname !== "/api/v1/machine/decisions") return false;
        const agents =
          req.pathname === "/api/v1/machine/scan"
            ? (JSON.parse(req.body) as { agents: Array<{ agent_uid: string }> }).agents
            : [];
        for (const a of agents) srv.decisions.set(a.agent_uid, decision);
        const entries = [...srv.decisions].map(([agent_uid, d]) => ({ agent_uid, decision: d, sync_state: "none" }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.method === "GET" ? { decisions: entries } : { discoveries: entries }));
        return true;
      },
    });
    loginWithToken({ server: srv.url, token: "ek_mach_noweb", arboryHome: home.arboryHome });
    return { home, srv };
  }

  it("never gives the API server address as the web app address", async () => {
    const declined = await setup("declined");
    const res = await cli(declined.home, ["sync", `agent-${UUID1}`]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("was declined in the Arbory web app");
    expect(`${res.stdout}${res.stderr}`).not.toContain(declined.srv.url);

    const pending = await setup("pending");
    const waiting = await cli(pending.home, ["sync", `agent-${UUID1}`, "--no-wait"]);
    expect(waiting.stdout).toContain("waiting for approval in the Arbory web app. Nothing was uploaded.");
    expect(`${waiting.stdout}${waiting.stderr}`).not.toContain(pending.srv.url);
  });
});

describe("items 12-14: discover, declined sync and export-only note", () => {
  it("prints a count per platform, one line about names, and the export-only note", async () => {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    home.openbot(UUID2, { "AGENTS.md": "# Two\n" });
    home.write(
      ".openclaw/openclaw.json",
      JSON.stringify({ agents: { entries: { alpha: { name: "Alpha", workspace: join(home.openclawDir, "ws") } } } }),
    );
    home.write(".openclaw/ws/AGENTS.md", "# Alpha\n");

    const plain = await cli(home, ["discover"]);
    expect(plain.exitCode, plain.stderr).toBe(0);
    const lines = plain.stdout.split("\n");
    expect(lines[0]).toBe("Found 3 agents: 1 OpenClaw, 2 OpenBot.");
    expect(lines.filter((l) => l === "Some OpenBot folders have no name here. An OpenBot export adds the names.")).toHaveLength(1);

    const zip = home.exportZip([{ key: "agent-1", name: "Helper" }]);
    const withExport = await cli(home, ["discover", "--openbot-export", zip]);
    expect(withExport.stdout).toContain(
      "Helper is in the export but has no folder on this machine. This is normal, for example for an agent that has not been used here.",
    );
  });

  it("prints the web app address when sync refuses a declined agent", async () => {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const srv = await startServer({ decision: "declined" });
    loginWithToken({ server: srv.url, token: "ek_mach_item13", arboryHome: home.arboryHome });
    await scan(home, { noWait: true });

    const res = await cli(home, ["sync", `agent-${UUID1}`]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("was declined in the web app. Change that in the web app to sync it.");
    expect(res.stderr).toContain(`${WEB_URL}/`);
  });
});

const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-10T10:00:00.000Z";
const T3 = "2026-12-20T10:00:00.000Z";
const ATLAS = `agent-${UUID1}`;
const MADE_T1_T2 = "this export made: 2026-12-01 10:00 UTC, last copy's export made: 2026-12-10 10:00 UTC";
const WHERE = `Atlas (openbot:${ATLAS})`;
const MEMORIES = [{ text: "Likes tea." }, { text: "Lives by the sea." }];
const DIGEST = { name: "Daily Digest", instruction: "Summarise the day.", schedule: { kind: "daily", time: "08:00" } };
const WEEKLY = { name: "Weekly Review", instruction: "Review the week.", schedule: { kind: "daily", time: "18:00" } };
const NOTES_SKILL = { [`agents/${ATLAS}/skills/notes/SKILL.md`]: "---\nname: notes\ndescription: Notes.\n---\nTake notes.\n" };

interface ExportSpec {
  memories?: Array<{ text: string }>;
  archived?: string[];
  routines?: unknown[];
  skill?: boolean;
  description?: string;
}

/** One OpenBot agent with a folder, uploaded from an export made at `exportedAt`. */
async function fullCopy(token: string, spec: ExportSpec = {}, exportedAt: string | null = T2) {
  const home = makeHome();
  const ws = home.openbot(UUID1, { "AGENTS.md": "# One\n" });
  let files = 0;
  const makeExport = (next: ExportSpec, at: string | null) =>
    home.exportZip(
      [
        {
          key: ATLAS,
          name: "Atlas",
          description: next.description ?? "",
          memories: next.memories ?? MEMORIES,
          archivedMemories: next.archived ?? [],
          routines: next.routines ?? [DIGEST, WEEKLY],
          skills: (next.skill ?? true) ? [`agents/${ATLAS}/skills/notes`] : [],
        },
      ],
      (next.skill ?? true) ? NOTES_SKILL : {},
      { exportedAt: at, file: `export-${++files}.zip` },
    );
  const srv = await startServer({ decision: "accepted" });
  loginWithToken({ server: srv.url, token, arboryHome: home.arboryHome });
  const first = makeExport(spec, exportedAt);
  await scan(home, { openbotExport: first });
  const head = () => [...srv.latest.values()][0]!;
  const uid = () => [...srv.latest.keys()][0]!;
  const record = () =>
    JSON.parse(Buffer.from(head().blobs["openbot/agent.json"]!, "base64").toString("utf8")) as {
      memories: Array<{ text: string }>;
      routines: Array<{ name: string }>;
    };
  const snapshots = () => srv.requests.filter((r) => r.pathname === "/api/v1/sync/snapshots").length;
  const loseState = () => {
    rmSync(join(home.arboryHome, "sync-state.json"));
    rmSync(join(home.arboryHome, "store"), { recursive: true, force: true });
  };
  return { home, ws, srv, first, makeExport, head, uid, record, snapshots, loseState };
}

async function daemonPass(home: Home, extra: Record<string, unknown> = {}) {
  const lines: string[] = [];
  await startDaemon({
    once: true,
    arboryHome: home.arboryHome,
    homeDir: home.homeDir,
    env: home.env,
    log: (m) => lines.push(m),
    warn: (m) => lines.push(m),
    ...extra,
  });
  return lines.join("\n");
}

const allOutput = (r: { stdout: string; stderr: string }) => `${r.stdout}${r.stderr}`;

describe("an older export never replaces a newer copy", () => {
  it("keeps the copy on scan, sync and daemon, and names both dates", async () => {
    const t = await fullCopy("ek_mach_old1");
    const full = t.head().manifest.snapshot_id;
    const older = t.makeExport({ memories: [MEMORIES[0]!] }, T1);
    const expected = `Kept: ${WHERE} — the last copy is kept, and nothing was uploaded.\n  Reason: this export is older than the one of the last copy\n  (${MADE_T1_T2}).`;

    const again = await scan(t.home, { openbotExport: older });
    expect(again.output).toContain(expected);
    expect(again.output).toContain("the last copy is kept, and nothing was uploaded.");
    expect(again.output).not.toContain("Updated:");
    expect(again.result.kept_uids).toEqual([t.uid()]);

    expect(await daemonPass(t.home)).toContain(expected);
    const sync = await cli(t.home, ["sync", ATLAS, "--openbot-export", older]);
    expect(sync.exitCode, allOutput(sync)).toBe(1);
    expect(allOutput(sync)).toContain(expected);
    expect(allOutput(sync)).toContain(`run:\n    ${RUN_CLI} sync openbot:${ATLAS} --openbot-export ${older} --replace-copy`);
    const preview = await cli(t.home, ["sync", ATLAS, "--dry-run", "--openbot-export", older]);
    expect(preview.stdout).toContain(expected);

    expect(t.head().manifest.snapshot_id).toBe(full);
    expect(t.snapshots()).toBe(1);
  });

  it("treats the same export time as normal", async () => {
    const t = await fullCopy("ek_mach_old2");
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed\n");
    const again = await scan(t.home, { openbotExport: t.first });
    expect(again.output).toContain(`Updated: ${WHERE}`);
    expect(again.output).not.toContain("Kept:");
    expect(t.snapshots()).toBe(2);
  });

  it("puts the export time where it makes no new snapshot, and reports a newer equal export as Unchanged", async () => {
    const t = await fullCopy("ek_mach_old3");
    expect(t.head().manifest.source).toMatchObject({ exported_at: T2 });
    const again = await scan(t.home, { openbotExport: t.makeExport({}, T3) });
    expect(again.output).toContain(`Unchanged: ${WHERE}`);
    expect(t.snapshots()).toBe(1);
  });

  it("reads the export time from the uploaded bundle when local state is lost", async () => {
    const t = await fullCopy("ek_mach_old4");
    t.loseState();
    const older = t.makeExport({}, T1);
    const lines = await daemonPass(t.home, { openbotExport: older });
    expect(lines).toContain(`(${MADE_T1_T2})`);
    expect(t.snapshots()).toBe(1);
  });

  it("goes on after lost local state: Unchanged for an equal export, and an upload for a newer one", async () => {
    const t = await fullCopy("ek_mach_old5");
    t.loseState();
    const same = await scan(t.home, { openbotExport: t.makeExport({}, T3) });
    expect(same.output).toContain("Unchanged: ");
    expect(t.snapshots()).toBe(1);

    t.loseState();
    const more = t.makeExport({ memories: [...MEMORIES, { text: "Owns a bike." }] }, T3);
    const added = await scan(t.home, { openbotExport: more });
    expect(added.output).toContain(`Updated: ${WHERE}`);
    expect(t.snapshots()).toBe(2);
  });
});

describe("an export without a time never removes anything", () => {
  const cases: Array<[string, ExportSpec, string]> = [
    ["a memory", { memories: [MEMORIES[0]!] }, "1 memory"],
    ["a routine", { routines: [DIGEST] }, 'routine "Weekly Review"'],
    ["a skill", { skill: false }, 'skill "notes"'],
  ];
  it.each(cases)("keeps the copy when %s would go", async (_what, spec, gone) => {
    const t = await fullCopy("ek_mach_unk1");
    const again = await scan(t.home, { openbotExport: t.makeExport(spec, null) });
    expect(again.output).toContain(
      `Kept: ${WHERE} — the last copy is kept, and nothing was uploaded.\n  Reason: this export has no export time, so it cannot be compared with the last copy,\n  and it would remove ${gone}.`,
    );
    expect(t.snapshots()).toBe(1);
  });

  it("keeps the copy when the last copy has no export time and an archived memory would go", async () => {
    const t = await fullCopy("ek_mach_unk2", { archived: ["Old address."] }, null);
    const again = await scan(t.home, { openbotExport: t.makeExport({}, T3) });
    expect(again.output).toContain("the last copy has no export time");
    expect(again.output).toContain("it would remove 1 archived memory.");
    expect(t.snapshots()).toBe(1);
  });

  it("uploads an export without a time that removes nothing", async () => {
    const t = await fullCopy("ek_mach_unk3");
    const more = t.makeExport({ memories: [...MEMORIES, { text: "Owns a bike." }] }, null);
    const again = await scan(t.home, { openbotExport: more });
    expect(again.output).toContain(`Updated: ${WHERE}`);
    expect(t.record().memories).toHaveLength(3);
  });
});

describe("a newer export with fewer items is uploaded, but never silently", () => {
  it("names what is gone and what is new, without memory text", async () => {
    const t = await fullCopy("ek_mach_few1");
    const changed = t.makeExport({ memories: [MEMORIES[0]!, { text: "Has a dog." }], routines: [WEEKLY] }, T3);
    const again = await scan(t.home, { openbotExport: changed });
    expect(again.logs).toContain(
      'Removed since the last copy: 1 memory, routine "Daily Digest". Added since then: 1 memory. The earlier version is still in Arbory.',
    );
    expect(again.output).not.toContain("Lives by the sea");
    expect(again.output).not.toContain("Has a dog");
    expect(t.record().routines.map((r) => r.name)).toEqual(["Weekly Review"]);
    expect(t.snapshots()).toBe(2);
  });

  it("says it from sync and from the daemon too", async () => {
    const t = await fullCopy("ek_mach_few2");
    const fewer = t.makeExport({ skill: false }, T3);
    const sync = await cli(t.home, ["sync", ATLAS, "--openbot-export", fewer]);
    expect(sync.exitCode, allOutput(sync)).toBe(0);
    expect(sync.stdout).toContain('Removed since the last copy: skill "notes". The earlier version is still in Arbory.');
    const fewest = t.makeExport({ skill: false, routines: [DIGEST] }, "2026-12-21T10:00:00.000Z");
    const lines = await daemonPass(t.home, { openbotExport: fewest });
    expect(lines).toContain(
      `[arbory daemon] ${WHERE}: Removed since the last copy: routine "Weekly Review". The earlier version is still in Arbory.`,
    );
  });

  it.each([
    ["memories", { memories: [] } as ExportSpec, "this export has no memories, and the last copy has 2"],
    ["routines", { routines: [] } as ExportSpec, "this export has no routines, and the last copy has 2"],
  ])("keeps the copy when all %s are gone", async (_what, spec, reason) => {
    const t = await fullCopy("ek_mach_all1");
    const emptied = t.makeExport(spec, T3);
    const again = await scan(t.home, { openbotExport: emptied });
    expect(again.output).toContain(`Kept: ${WHERE} — the last copy is kept, and nothing was uploaded.\n  Reason: ${reason}.`);
    expect(again.output).toContain(`arbory sync openbot:${ATLAS} --openbot-export ${emptied} --replace-copy`);
    expect(t.snapshots()).toBe(1);
  });
});

describe("--replace-copy", () => {
  it("replaces the copy for a named agent after the same report, once", async () => {
    const t = await fullCopy("ek_mach_rep1");
    const emptied = t.makeExport({ memories: [] }, T1);
    const sync = await cli(t.home, ["sync", ATLAS, "--openbot-export", emptied, "--replace-copy"]);
    expect(sync.exitCode, allOutput(sync)).toBe(0);
    expect(allOutput(sync)).toContain(`this export is older than the one of the last copy (${MADE_T1_T2})`);
    expect(sync.stdout).toContain("Removed since the last copy: 2 memories. The earlier version is still in Arbory.");
    expect(t.record().memories).toEqual([]);
    expect(t.snapshots()).toBe(2);
    expect(readFileSync(join(t.home.arboryHome, "config.json"), "utf8")).not.toContain("replace");
    // Not remembered: the next older export is kept again.
    const older = t.makeExport({ memories: [], routines: [] }, "2026-11-01T10:00:00.000Z");
    expect(await daemonPass(t.home, { openbotExport: older })).toContain("Kept:");
    expect(t.snapshots()).toBe(2);
  });

  it("works for one scan, and needs a scan that waits", async () => {
    const t = await fullCopy("ek_mach_rep2");
    const emptied = t.makeExport({ routines: [] }, T3);
    await expect(scan(t.home, { openbotExport: emptied, replaceCopy: true, noWait: true })).rejects.toThrow(
      "--replace-copy",
    );
    const again = await scan(t.home, { openbotExport: emptied, replaceCopy: true });
    expect(again.output).toContain("this export has no routines, and the last copy has 2");
    expect(again.output).toContain('Removed since the last copy: routine "Daily Digest", routine "Weekly Review".');
    expect(t.snapshots()).toBe(2);
  });

  it("is not accepted by the daemon", async () => {
    const t = await fullCopy("ek_mach_rep3");
    const res = await cli(t.home, ["daemon", "--once", "--replace-copy"]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("unknown option '--replace-copy'");
    await daemonPass(t.home, { openbotExport: t.makeExport({ memories: [] }, T3), replaceCopy: true });
    expect(t.snapshots()).toBe(1);
  });
});

describe("an older export, at the edges", () => {
  it("treats a last copy without a time, known only to the server, as of unknown age", async () => {
    const t = await fullCopy("ek_mach_edge1", {}, null);
    t.loseState();
    const lines = await daemonPass(t.home, { openbotExport: t.makeExport({ memories: [MEMORIES[0]!] }, T3) });
    expect(lines).toContain("the last copy has no export time, so this export cannot be compared with it");
    expect(t.snapshots()).toBe(1);
  });

  it("can replace the copy after lost local state", async () => {
    const t = await fullCopy("ek_mach_edge2");
    t.loseState();
    const older = t.makeExport({ memories: [MEMORIES[0]!] }, T1);
    const sync = await cli(t.home, ["sync", ATLAS, "--openbot-export", older, "--replace-copy"]);
    expect(sync.exitCode, allOutput(sync)).toBe(0);
    expect(t.record().memories).toHaveLength(1);
  });

  it("counts an export time that cannot be read as none", async () => {
    const t = await fullCopy("ek_mach_edge3");
    const again = await scan(t.home, { openbotExport: t.makeExport({ memories: [MEMORIES[0]!] }, "last Tuesday") });
    expect(again.output).toContain("this export has no export time");
    expect(t.snapshots()).toBe(1);
  });

  // The copy itself can be partial, so no line may call it full.
  it("never calls a kept copy full", async () => {
    const t = await fullCopy("ek_mach_edge6", { memories: [...MEMORIES, { text: `token=${synthToken()}` }] });
    const older = t.makeExport({}, T1);
    const scanned = await scan(t.home, { openbotExport: older });
    const sync = await cli(t.home, ["sync", ATLAS, "--openbot-export", older]);
    rmSync(older);
    const gone = await scan(t.home);
    const output = [scanned.output, allOutput(sync), gone.output, await daemonPass(t.home)].join("\n");

    expect(output).toContain("the last copy is kept, and nothing was uploaded.");
    expect(output).toContain("the last copy is kept, and nothing was uploaded.\n  A new OpenBot export is needed:");
    expect(output).toContain("The last copy is kept: instructions, skills, memories (2), routines (2).");
    expect(output).not.toMatch(/full(?:er)? (?:one|copy)/i);
    const help = await cli(t.home, ["scan", "--help"]);
    expect(help.stdout).not.toMatch(/last full copy/i);
  });

  it("says that items are held back when that is why the copy would lose them", async () => {
    const t = await fullCopy("ek_mach_edge5");
    const secret = t.makeExport({ memories: [{ text: `token=${synthToken()}` }] }, T3);
    const again = await scan(t.home, { openbotExport: secret });
    expect(again.output).toContain(
      "Reason: this export has no memories, and the last copy has 2.\n  1 item of this export is held back as a possible secret: memory 1 of 1.\n",
    );
    expect(again.output).not.toContain(synthToken());
    expect(t.snapshots()).toBe(1);
  });

  it("scans the other agents when the server cannot give one copy", async () => {
    let broken = false;
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const srv = await startServer({
      decision: "accepted",
      onRequest: (req, res) => {
        if (!broken || !req.pathname.endsWith("/latest")) return false;
        res.writeHead(503).end("{}");
        return true;
      },
    });
    loginWithToken({ server: srv.url, token: "ek_mach_edge4", arboryHome: home.arboryHome });
    await scan(home);
    rmSync(join(home.arboryHome, "sync-state.json"));
    broken = true;
    srv.requests.length = 0;
    const again = await scan(home);
    expect(again.output).toContain("Could not read the last copy of OpenBot agent 11111111");
    expect(lastScanAgents(srv.requests)).toHaveLength(1);
  });
});

interface SentAgent {
  agent_uid: string;
  display_name: string;
  sources: string[];
  coverage: Record<string, string>;
  stats: { memory_items: number; routine_items: number };
}

const lastScanAgents = (requests: Recorded[]) =>
  (JSON.parse(requests.filter((r) => r.pathname === "/api/v1/machine/scan").at(-1)!.body) as { agents: SentAgent[] }).agents;

describe("the scan inventory of a kept agent describes the last uploaded copy", () => {
  const FULL = {
    display_name: "Atlas",
    sources: ["folder", "openbot_export"],
    coverage: { memories: "included", routines: "included", skills: "included" },
    stats: { memory_items: 2, routine_items: 2 },
  };

  it.each([
    ["the export is gone", "gone"],
    ["the export is older", "older"],
  ])("sends the last copy when %s, and does not say Will include", async (_what, why) => {
    const t = await fullCopy("ek_mach_inv1");
    const sent = lastScanAgents(t.srv.requests)[0]!;
    if (why === "gone") rmSync(t.first);
    const again = await scan(t.home, why === "older" ? { openbotExport: t.makeExport({ memories: [] }, T1) } : {});
    const entry = lastScanAgents(t.srv.requests)[0]!;
    expect(entry).toMatchObject(FULL);
    expect(entry.stats).toEqual(sent.stats);
    expect(entry.coverage).toEqual(sent.coverage);
    const listed = again.logs.filter((l) => l.startsWith(`  ${WHERE}`));
    expect(listed).toEqual([`  ${WHERE}: The last copy is kept: instructions, skills, memories (2), routines (2).`]);
    expect(again.output).not.toContain("Will include:");

    // The daemon sends the same.
    await daemonPass(t.home, why === "older" ? { openbotExport: t.makeExport({ memories: [] }, T1) } : {});
    expect(lastScanAgents(t.srv.requests)[0]).toMatchObject(FULL);
  });

  it("reads the last copy from the server when local state is lost", async () => {
    const t = await fullCopy("ek_mach_inv2");
    rmSync(t.first);
    t.loseState();
    await daemonPass(t.home);
    expect(lastScanAgents(t.srv.requests)[0]).toMatchObject(FULL);
  });

  // A config from an earlier version does not say that this machine has ever scanned.
  it("reads the last copy from the server without a record of an earlier scan", async () => {
    const t = await fullCopy("ek_mach_inv6");
    rmSync(t.first);
    t.loseState();
    const config = join(t.home.arboryHome, "config.json");
    const forgetScan = () => {
      const { scanned_server: _dropped, ...rest } = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>;
      writeFileSync(config, JSON.stringify(rest));
    };
    forgetScan();
    await daemonPass(t.home);
    expect(lastScanAgents(t.srv.requests)[0]).toMatchObject(FULL);

    forgetScan();
    const again = await scan(t.home);
    expect(lastScanAgents(t.srv.requests)[0]).toMatchObject(FULL);
    expect(again.logs).toContain(`  ${WHERE}: The last copy is kept: instructions, skills, memories (2), routines (2).`);

    forgetScan();
    t.srv.decisions.set(t.uid(), "declined");
    t.srv.requests.length = 0;
    await scan(t.home);
    expect(lastScanAgents(t.srv.requests)[0]).toMatchObject({ sources: ["folder"], stats: { memory_items: 0 } });
    expect(t.srv.requests.filter((r) => r.pathname.endsWith("/latest"))).toEqual([]);
  });

  it("lists an export-only agent that is in no export now", async () => {
    const home = makeHome();
    const zip = home.exportZip([{ key: "agent-9", name: "Ghost", memories: [{ text: "Only exported." }] }], {}, { exportedAt: T2 });
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_inv3", arboryHome: home.arboryHome });
    await scan(home, { openbotExport: zip });
    const sent = lastScanAgents(srv.requests)[0]!;
    rmSync(zip);
    await scan(home);
    expect(lastScanAgents(srv.requests)).toEqual([sent]);
    await daemonPass(home);
    expect(lastScanAgents(srv.requests)).toEqual([sent]);
  });

  it("sends nothing from a copy for an agent that is not accepted", async () => {
    const t = await fullCopy("ek_mach_inv4");
    rmSync(t.first);
    t.srv.decisions.set(t.uid(), "declined");
    await scan(t.home);
    expect(lastScanAgents(t.srv.requests)[0]).toMatchObject({
      display_name: "OpenBot agent 11111111",
      sources: ["folder"],
      stats: { memory_items: 0, routine_items: 0 },
    });
  });

  it("makes the daemon print the kept line once per change of state", async () => {
    const t = await fullCopy("ek_mach_inv5");
    const older = t.makeExport({ memories: [] }, T1);
    const newer = t.makeExport({ memories: [...MEMORIES, { text: "Owns a bike." }] }, T3);
    const current = join(t.home.homeDir, "current.zip");
    copyFileSync(older, current);
    const lines: string[] = [];
    const daemon = await startDaemon({
      arboryHome: t.home.arboryHome,
      homeDir: t.home.homeDir,
      env: t.home.env,
      openbotExport: current,
      intervalMs: 40,
      debounceMs: 10,
      log: (m) => lines.push(m),
      warn: (m) => lines.push(m),
      error: (m) => lines.push(m),
    });
    const kept = () => lines.filter((l) => l.includes("Kept:")).length;
    const passes = () => t.srv.requests.filter((r) => r.pathname === "/api/v1/machine/decisions").length;
    const after = async (count: number) => {
      const target = passes() + count;
      await vi.waitFor(() => expect(passes()).toBeGreaterThanOrEqual(target), { timeout: 5_000 });
    };
    try {
      await after(4);
      expect(kept()).toBe(1);
      copyFileSync(newer, current);
      await vi.waitFor(() => expect(t.snapshots()).toBe(2), { timeout: 5_000 });
      copyFileSync(older, current);
      await vi.waitFor(() => expect(kept()).toBe(2), { timeout: 5_000 });
      await after(4);
      expect(kept()).toBe(2);
    } finally {
      daemon.close();
    }
  });
});

describe("only a snapshot with this machine's id counts as its own upload", () => {
  const idFile = (home: Home) => join(home.arboryHome, "machine-id");
  const readId = (home: Home) => readFileSync(idFile(home), "utf8").trim();
  const more = { memories: [...MEMORIES, { text: "Owns a bike." }] };

  it("is created once in its own private file and written to the source of new snapshots", async () => {
    const t = await fullCopy("ek_mach_id1");
    const id = readId(t.home);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(statSync(idFile(t.home)).mode & 0o777).toBe(0o600);
    expect(t.head().manifest.source.machine_id).toBe(id);

    await scan(t.home, { openbotExport: t.makeExport(more, T3) });
    expect(t.head().manifest.source.machine_id).toBe(id);
    expect(t.snapshots()).toBe(2);
  });

  it("replaces a damaged id file, and keeps it private", async () => {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    writeFileSync(idFile(home), "not an id\n", { mode: 0o644 });
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_id5", arboryHome: home.arboryHome });
    await scan(home);
    expect([...srv.latest.values()][0]!.manifest.source.machine_id).toBe(readId(home));
    expect(readId(home)).not.toBe("not an id");
    expect(statSync(idFile(home)).mode & 0o777).toBe(0o600);
  });

  it("is not created or sent before an agent is accepted", async () => {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const srv = await startServer();
    loginWithToken({ server: srv.url, token: "ek_mach_id2", arboryHome: home.arboryHome });
    await scan(home, { noWait: true });
    await daemonPass(home);
    expect(existsSync(idFile(home))).toBe(false);
    for (const req of srv.requests) expect(req.body).not.toContain("machine_id");
  });

  it("does not by itself make a new snapshot", async () => {
    const t = await fullCopy("ek_mach_id3");
    writeFileSync(idFile(t.home), "00000000-0000-4000-8000-000000000000\n");
    const again = await scan(t.home, { openbotExport: t.first });
    expect(again.output).toContain(`Unchanged: ${WHERE}`);
    expect(t.snapshots()).toBe(1);
  });

  // Two machines can have the same host name, so the name says nothing.
  it.each([
    ["another machine", "different"],
    ["a CLI that wrote no id", "missing"],
  ])("treats a copy from %s with the same host name as a conflict", async (_what, why) => {
    const t = await fullCopy("ek_mach_id4");
    const full = t.head().manifest.snapshot_id;
    t.loseState();
    if (why === "different") rmSync(idFile(t.home));
    else delete t.head().manifest.source.machine_id;
    const changed = t.makeExport(more, T3);

    const lines = await daemonPass(t.home, { openbotExport: changed });
    expect(lines).toContain("CONFLICT: pending remote snapshot");
    const again = await scan(t.home, { openbotExport: changed });
    expect(again.output).not.toContain("CONFLICT:");
    expect(again.output).toContain(`Not uploaded: ${WHERE}`);
    expect(again.output).not.toMatch(/^(?:Added|Updated|Unchanged)\b/m);
    expect(again.result.synced_uids).toEqual([]);
    expect(t.head().manifest.snapshot_id).toBe(full);
    expect(t.snapshots()).toBe(1);
  });
});

describe("a secret in one field of an export holds back only that field", () => {
  const KEY = `agent-${UUID1}`;
  const NEUTRAL = "OpenBot agent 11111111";
  const memories = ["one", "two", "three", "four"].map((text) => ({ text }));
  const routines = ["Daily", "Weekly", "Monthly"].map((name) => ({ name, instruction: `Do the ${name} work.`, active: true, schedule: { kind: "daily" } }));

  async function uploadRecord(token: string, record: Record<string, unknown>) {
    const home = makeHome();
    home.openbot(UUID1, { "AGENTS.md": "# One\n" });
    const zip = home.exportZip([{ key: KEY, name: "Atlas", memories, routines, ...record }], {}, { exportedAt: T2 });
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token, arboryHome: home.arboryHome });
    const run = await scan(home, { openbotExport: zip });
    const head = [...srv.latest.values()][0]!;
    const blobs = new Map(Object.entries(head.blobs).map(([path, data]) => [path, new Uint8Array(Buffer.from(data, "base64"))]));
    const uploaded = JSON.parse(new TextDecoder().decode(blobs.get("openbot/agent.json")!)) as Record<string, unknown> & {
      memories: unknown[];
      routines: Array<{ name: string }>;
    };
    const coverage = srv.states.filter((st) => st.body.state === "added").at(-1)!.body.coverage as Record<string, string>;
    const restored = () => importBundleToOpenBotZip({ manifest: head.manifest, blobs });
    return { home, zip, srv, run, head, blobs, uploaded, coverage, restored };
  }

  /** The value must not be in a request, an uploaded blob, the output, or any file of the Arbory home. */
  function expectNowhere(t: Awaited<ReturnType<typeof uploadRecord>>, value: string, output: string) {
    for (const req of t.srv.requests) expect(req.body).not.toContain(value);
    for (const blob of t.srv.blobs.values()) expect(blob.toString("utf8")).not.toContain(value);
    expect(output).not.toContain(value);
    for (const file of readdirSync(t.home.arboryHome, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) expect(readFileSync(join(file.parentPath, file.name), "utf8"), file.name).not.toContain(value);
    }
  }

  it("keeps every memory and routine when the agent name holds a secret", async () => {
    const token = synthToken();
    const t = await uploadRecord("ek_mach_field1", { name: `Atlas ${token}` });

    expect(t.uploaded.memories).toHaveLength(4);
    expect(t.uploaded.routines).toHaveLength(3);
    expect(t.uploaded.name).toBe(NEUTRAL);
    expect(t.coverage).toMatchObject({ instructions: "partial", memories: "included", routines: "included" });
    expect(t.run.output).toContain(
      `1 item of ${NEUTRAL} was not uploaded, because it may contain a secret (values are never printed). The rest was added.`,
    );
    expect(t.run.output).toMatch(/^ {2}agent name: line 1 \[/m);
    expect(t.run.logs.at(-1)).toContain("Included: instructions, 4 memories, 3 routines");
    expect(t.run.logs.at(-1)).toContain("Partial copy: agent name held back as a possible secret.");
    expect(t.run.output).not.toContain("instructions partial");

    const { zipBytes, report } = t.restored();
    expect(report.warnings).toContain(
      `The agent name was held back as a possible secret and is not in this copy. It is restored as "${NEUTRAL}"; rename the agent in OpenBot after the import.`,
    );
    const archive = Object.values(unzipSync(zipBytes)).map((b) => Buffer.from(b).toString("utf8")).join("\n");
    expect(archive).not.toContain(token);
    expect(archive).toContain('"four"');

    const again = await scan(t.home, { openbotExport: t.zip });
    const sync = await cli(t.home, ["sync", KEY, "--openbot-export", t.zip]);
    const preview = await cli(t.home, ["sync", KEY, "--dry-run", "--json", "--openbot-export", t.zip]);
    const daemon = await daemonPass(t.home, { openbotExport: t.zip });
    expectNowhere(t, token, [t.run.output, again.output, allOutput(sync), allOutput(preview), daemon].join("\n"));
  });

  it.each([
    ["title", { title: `token=${synthToken()}` }, "agent title", "instructions"],
    ["description", { description: `token=${synthToken()}` }, "agent description", "instructions"],
    ["another setting", { notes: { apiKey: synthToken() } }, 'agent setting "notes"', null],
    ["the model", { model: synthToken() }, 'agent setting "model"', null],
  ])("holds back %s alone", async (_what, record, label, category) => {
    const t = await uploadRecord("ek_mach_field2", record);
    expect(t.uploaded.memories).toHaveLength(4);
    expect(t.uploaded.routines).toHaveLength(3);
    expect(t.uploaded.name).toBe("Atlas");
    expect(t.run.output).toContain("1 item of Atlas was not uploaded");
    expect(t.run.output).toContain(`\n  ${label}`);
    expect(t.coverage).toMatchObject({
      instructions: category === "instructions" ? "partial" : "included",
      memories: "included",
      routines: "included",
    });
    const what = label.startsWith("agent setting") ? label.replace("agent setting", "The agent setting") : `The ${label}`;
    expect(t.restored().report.warnings.join("\n")).toContain(`${what} was held back as a possible secret`);
    expectNowhere(t, synthToken(), t.run.output);
  });

  it("holds back one routine alone, and one memory with a secret beside its text", async () => {
    const t = await uploadRecord("ek_mach_field3", {
      memories: [...memories, { text: "five", origin: synthToken() }],
      routines: [...routines, { name: "Sync", instruction: "Run.", schedule: { kind: "daily" }, filters: [{ value: synthToken() }] }],
    });
    expect(t.uploaded.memories).toHaveLength(4);
    expect(t.uploaded.routines.map((r) => r.name)).toEqual(["Daily", "Weekly", "Monthly"]);
    expect(t.coverage).toMatchObject({ instructions: "included", memories: "partial", routines: "partial" });
    expect(t.run.logs.at(-1)).toContain("Included: instructions, 4 of 5 memories, 3 of 4 routines");
    const warnings = t.restored().report.warnings;
    expect(warnings).toContain("1 memory was held back as a possible secret and is not in this copy.");
    expect(warnings).toContain("1 routine was held back as a possible secret and is not in this copy.");
    expectNowhere(t, synthToken(), t.run.output);
  });
});

describe("Will include and Included list no empty category for OpenBot", () => {
  it("names only what the agent has", async () => {
    const home = makeHome();
    const zip = home.exportZip([{ key: "agent-9", name: "Ghost", memories: [{ text: "Only exported." }] }]);
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_empty1", arboryHome: home.arboryHome });
    const run = await scan(home, { openbotExport: zip });
    expect(run.output).toMatch(/Ghost \([^)]+\): [^\n]*Will include: memories \(1\); /);
    expect(run.output).not.toMatch(/(?:Will include|Included):[^\n]*(?:routines|skills|\(0\))/);
  });
});

/** A web edit: a new head, made in the web app, with one file changed or added. */
function webEdit(
  srv: Awaited<ReturnType<typeof startServer>>,
  path = "AGENTS.md",
  content = "# Edited in the web app\n",
): string {
  const [uid, head] = [...srv.latest][0]!;
  const candidates: CollectedCandidateFile[] = head.manifest.files.map((f) => ({
    ...f,
    bytes: new Uint8Array(f.runtime_path === path ? Buffer.from(content) : Buffer.from(head.blobs[f.bundle_path]!, "base64")),
  }));
  if (!candidates.some((c) => c.runtime_path === path)) {
    const bytes = new Uint8Array(Buffer.from(content));
    candidates.push({ bundle_path: `workspace/${path}`, runtime_path: path, slot: "instructions", bytes, executable: false, trust_state: "trusted" });
  }
  const next = buildBundle({
    agent_uid: uid,
    parent_snapshot_id: head.manifest.snapshot_id,
    status: head.manifest.status,
    actor: { kind: "web", user_id: "web-1" },
    collection: { ...head.manifest, candidates },
  });
  const blobs: Record<string, string> = {};
  for (const [bundlePath, bytes] of next.blobs) blobs[bundlePath] = Buffer.from(bytes).toString("base64");
  srv.latest.set(uid, { manifest: next.manifest, blobs });
  return next.manifest.snapshot_id;
}

const headText = (srv: Awaited<ReturnType<typeof startServer>>, path: string) => {
  const head = [...srv.latest.values()][0]!;
  const file = head.manifest.files.find((f) => f.runtime_path === path)!;
  return Buffer.from(head.blobs[file.bundle_path]!, "base64").toString("utf8");
};

const uploads = (srv: Awaited<ReturnType<typeof startServer>>) =>
  srv.requests.filter((r) => r.pathname === "/api/v1/sync/snapshots").length;

/** One OpenBot agent with a folder only, uploaded once. */
async function folderCopy(token: string, onRequest?: Parameters<typeof startServer>[0]) {
  const home = makeHome();
  const ws = home.openbot(UUID1, { "AGENTS.md": "# One\n" });
  const srv = await startServer({ decision: "accepted", ...onRequest });
  loginWithToken({ server: srv.url, token, arboryHome: home.arboryHome });
  await scan(home);
  const uid = [...srv.latest.keys()][0]!;
  return { home, ws, srv, uid };
}

const NAME = `OpenBot agent 11111111 (openbot:${ATLAS})`;
const WEB_WHY = "The copy in Arbory was edited in the web app.";
const OPENBOT_KEEP = [
  "First make the same edit in OpenBot or in the agent's folder.",
  "Arbory does not copy web edits back to OpenBot yet.",
];
const OPENCLAW_KEEP = ["First make the same edit in the agent's folder."];
const conflictMessage = (name: string, why: string, files: string, command: string, keep: string[]) =>
  [
    `Not uploaded: ${name} — it conflicts with the copy in Arbory.`,
    why,
    `Files that differ: ${files}.`,
    "The version in Arbory is kept. Choose one:",
    "1. Keep the web version.",
    ...[...keep, "Then use choice 2, so that both sides are the same again."].map((step) => `   ${step}`),
    "2. Use this machine's version. The web version stays in the history in Arbory.",
    `   Run: ${command}`,
  ].join("\n");

describe("a conflict says why, what differs and what to do", () => {
  it("explains a web edit on scan, sync and daemon, and uploads nothing", async () => {
    const t = await folderCopy("ek_mach_why1");
    const web = webEdit(t.srv);
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed here\n");
    const command = `arbory sync openbot:${ATLAS} --replace-copy`;

    const again = await scan(t.home);
    expect(again.logs).toContain(conflictMessage(NAME, WEB_WHY, "AGENTS.md", command, OPENBOT_KEEP));
    expect(await daemonPass(t.home)).toContain(
      `[arbory daemon] ${conflictMessage(NAME, WEB_WHY, "AGENTS.md", command, OPENBOT_KEEP)}`,
    );
    expect(again.result.conflict_uids).toEqual([t.uid]);
    expect((await cli(t.home, ["scan"])).exitCode).toBe(1);
    const sync = await cli(t.home, ["sync", ATLAS]);
    expect(sync.exitCode).toBe(1);
    expect(sync.stderr).toContain(
      conflictMessage(NAME, WEB_WHY, "AGENTS.md", `${RUN_CLI} sync openbot:${ATLAS} --replace-copy`, OPENBOT_KEEP),
    );
    expect(uploads(t.srv)).toBe(1);
    expect([...t.srv.latest.values()][0]!.manifest.snapshot_id).toBe(web);
  });

  it("names another machine, and never prints a file name that looks like a secret", async () => {
    const t = await folderCopy("ek_mach_why2");
    webEdit(t.srv, `notes-${synthToken()}.md`);
    const head = [...t.srv.latest.values()][0]!.manifest;
    head.actor = { kind: "daemon" };
    head.source = { ...head.source, machine_id: "00000000-0000-4000-8000-000000000000" };
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed here\n");

    const again = await scan(t.home);
    expect(again.output).toContain("The copy in Arbory was uploaded from another machine or from an earlier installation.");
    expect(again.output).toContain("a file whose name looks like a secret");
    expect(again.output).not.toContain(synthToken());
    expect(uploads(t.srv)).toBe(1);
  });
});

describe("a conflict after the web edit removed a file", () => {
  const REMOVED = "If you remove a file to match, make a new export too, and give its path with --openbot-export in choice 2: an older export can bring the file back.";

  /** The web edit of `webEdit`, without the file at `path`. */
  function webRemove(srv: Awaited<ReturnType<typeof startServer>>, path: string): void {
    webEdit(srv, "extra.md");
    const [uid, head] = [...srv.latest][0]!;
    const files = head.manifest.files.filter((f) => f.runtime_path !== path && f.runtime_path !== "extra.md");
    const blobs = Object.fromEntries(files.map((f) => [f.bundle_path, head.blobs[f.bundle_path]!]));
    srv.latest.set(uid, { manifest: { ...head.manifest, files }, blobs });
  }

  it("says that a new export is needed, also after the local file is deleted too", async () => {
    const t = await fullCopy("ek_mach_removed");
    webRemove(t.srv, "AGENTS.md");
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed here\n");
    const changed = await cli(t.home, ["sync", ATLAS]);
    expect(changed.stderr).toContain(REMOVED);

    rmSync(join(t.ws, "AGENTS.md"));
    writeFileSync(join(t.ws, "CLAUDE.md"), "# New here\n");
    const deleted = await cli(t.home, ["sync", ATLAS]);
    expect(deleted.stderr).toContain(REMOVED);
  });

  it("does not say it for an edit, also when a file was added on this machine", async () => {
    const t = await fullCopy("ek_mach_edited");
    webEdit(t.srv);
    writeFileSync(join(t.ws, "CLAUDE.md"), "# New here\n");
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed here\n");
    const conflict = await cli(t.home, ["sync", ATLAS]);
    expect(conflict.stderr).toContain("An edit of a file in the agent's folder, such as AGENTS.md, needs no new export.");
    expect(conflict.stderr).not.toContain(REMOVED);
  });
});

describe("--replace-copy resolves a conflict", () => {
  it("uploads this machine's version on top of the web edit, with the printed command", async () => {
    const t = await fullCopy("ek_mach_res1");
    const web = webEdit(t.srv);
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed here\n");
    const conflict = await cli(t.home, ["sync", ATLAS]);
    const command = `sync openbot:${ATLAS} --openbot-export ${t.first} --replace-copy`;
    expect(conflict.stderr).toContain(`Run: ${RUN_CLI} ${command}\n`);
    expect(conflict.stderr).toContain("An edit of a file in the agent's folder, such as AGENTS.md, needs no new export.");
    expect(conflict.stderr).toContain("For what only the export holds, such as memories and routines, make a new export and give its path with --openbot-export in choice 2.");

    const sync = await cli(t.home, command.split(" "));
    expect(sync.exitCode, allOutput(sync)).toBe(0);
    expect(sync.stderr).toContain(
      `${WHERE}: ${WEB_WHY} Files that differ: AGENTS.md. --replace-copy uploads this machine's version. The version in Arbory stays in the history.`,
    );
    expect(t.head().manifest.parent_snapshot_id).toBe(web);
    expect(headText(t.srv, "AGENTS.md")).toBe("# One, changed here\n");
    const status = t.srv.requests.filter((r) => r.pathname.endsWith("/host-status")).at(-1)!;
    expect(JSON.parse(status.body)).toMatchObject({ status: "in_sync", pending_snapshot_id: null });

    expect((await scan(t.home)).logs).toContain(`Unchanged: ${WHERE}.`);
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed again\n");
    expect((await scan(t.home)).logs).toContain(`Updated: ${WHERE}.`);
  });

  it("works for one scan, also for a copy from another machine", async () => {
    const t = await folderCopy("ek_mach_res2");
    const head = [...t.srv.latest.values()][0]!.manifest;
    delete head.source.machine_id;
    rmSync(join(t.home.arboryHome, "sync-state.json"));
    rmSync(join(t.home.arboryHome, "store"), { recursive: true, force: true });

    const resolved = await scan(t.home, { replaceCopy: true });
    expect(resolved.output).toContain("Files that differ: none.");
    expect([...t.srv.latest.values()][0]!.manifest.parent_snapshot_id).toBe(head.snapshot_id);
    expect((await scan(t.home)).output).toContain(`Unchanged: ${NAME}.`);
  });

  it("stops with the conflict message when the copy changes again before the upload", async () => {
    let race: (() => void) | undefined;
    const t = await folderCopy("ek_mach_res3", {
      onRequest: (req, res) => {
        if (!race || req.pathname !== "/api/v1/sync/snapshots") return false;
        race();
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: 'Stale parent snapshot: latest is "x", got "y".' }));
        return true;
      },
    });
    webEdit(t.srv);
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed here\n");
    let second = "";
    race = () => {
      second = webEdit(t.srv, "AGENTS.md", "# Edited again\n");
    };

    const sync = await cli(t.home, ["sync", ATLAS, "--replace-copy"]);
    expect(sync.exitCode, allOutput(sync)).toBe(1);
    expect(sync.stderr).toContain(`Not uploaded: ${NAME} — it conflicts with the copy in Arbory.`);
    expect(sync.stdout).not.toContain("Uploaded a new version of ");
    expect([...t.srv.latest.values()][0]!.manifest.snapshot_id).toBe(second);
    expect(headText(t.srv, "AGENTS.md")).toBe("# Edited again\n");
  });

  it("uploads nothing for an agent that is not accepted", async () => {
    const t = await folderCopy("ek_mach_res4");
    webEdit(t.srv);
    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed here\n");
    t.srv.decisions.set(t.uid, "declined");
    expect((await scan(t.home, { replaceCopy: true })).logs).toContain(`  ${NAME}: Declined. Nothing is uploaded.`);
    const sync = await cli(t.home, ["sync", ATLAS, "--replace-copy"]);
    expect(sync.exitCode).toBe(1);
    expect(uploads(t.srv)).toBe(1);
  });
});

describe("--replace-copy for OpenClaw never writes to the workspace", () => {
  async function claw(token: string) {
    const home = makeHome();
    home.write(
      ".openclaw/openclaw.json",
      JSON.stringify({ agents: { entries: { alpha: { name: "Alpha", workspace: join(home.openclawDir, "ws") } } } }),
    );
    const files = { "AGENTS.md": "# Rules\n", "SOUL.md": "# Soul\n", "MEMORY.md": "- One.\n" };
    for (const [name, text] of Object.entries(files)) home.write(`.openclaw/ws/${name}`, text);
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token, arboryHome: home.arboryHome });
    await scan(home);
    const read = (name: string) => readFileSync(join(home.openclawDir, "ws", name), "utf8");
    const change = (name: string, text: string) => writeFileSync(join(home.openclawDir, "ws", name), text);
    const workspace = () => Object.keys(files).map(read);
    return { home, srv, read, change, workspace };
  }

  it.each([
    ["remote edits are off", [] as string[]],
    ["remote edits are on and the same file changed", ["--allow-remote-edits"]],
  ])("uploads the local state when %s", async (_what, flags) => {
    const t = await claw("ek_mach_claw1");
    webEdit(t.srv, "SOUL.md", "# Soul, from the web\n");
    // A web edit without a local change next to it: a pull would write it.
    const web = webEdit(t.srv, "AGENTS.md", "# Rules, from the web\n");
    t.change("SOUL.md", "# Soul, changed here\n");
    const before = t.workspace();

    const sync = await cli(t.home, ["sync", "alpha", ...flags, "--replace-copy"]);
    expect(sync.exitCode, allOutput(sync)).toBe(0);
    expect(sync.stderr).toContain(WEB_WHY);
    expect(t.workspace()).toEqual(before);
    expect([...t.srv.latest.values()][0]!.manifest.parent_snapshot_id).toBe(web);
    expect(headText(t.srv, "SOUL.md")).toBe("# Soul, changed here\n");
    const next = await scan(t.home);
    expect(next.logs).toContain("Unchanged: Alpha (openclaw:alpha).");
    expect(t.workspace()).toEqual(before);
  });

  it("explains the conflict without the OpenBot text", async () => {
    const t = await claw("ek_mach_claw2");
    webEdit(t.srv, "SOUL.md", "# Soul, from the web\n");
    t.change("SOUL.md", "# Soul, changed here\n");
    const again = await scan(t.home);
    expect(again.logs).toContain(
      conflictMessage("Alpha (openclaw:alpha)", WEB_WHY, "SOUL.md", "arbory sync openclaw:alpha --replace-copy", OPENCLAW_KEEP),
    );
    expect(uploads(t.srv)).toBe(1);
  });

  it("resolves a conflict with a web edit that waits for approval", async () => {
    const t = await claw("ek_mach_claw3");
    webEdit(t.srv, "MEMORY.md", "- From the web.\n");
    const pull = await cli(t.home, ["sync", "alpha", "--allow-remote-edits"]);
    expect(pull.stdout).toContain("Pending approval (1 file(s)): MEMORY.md.");
    t.change("MEMORY.md", "- Changed here.\n");
    const conflict = await cli(t.home, ["sync", "alpha"]);
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr).toContain(WEB_WHY);

    const sync = await cli(t.home, ["sync", "alpha", "--replace-copy"]);
    expect(sync.exitCode, allOutput(sync)).toBe(0);
    expect(sync.stdout).not.toContain("Pending approval");
    expect(headText(t.srv, "MEMORY.md")).toBe("- Changed here.\n");
    expect(t.read("MEMORY.md")).toBe("- Changed here.\n");
    expect((await scan(t.home)).logs).toContain("Unchanged: Alpha (openclaw:alpha).");
  });

  it("leaves approval as it is when nothing conflicts", async () => {
    const t = await claw("ek_mach_claw4");
    webEdit(t.srv, "MEMORY.md", "- From the web.\n");
    const sync = await cli(t.home, ["sync", "alpha", "--allow-remote-edits", "--replace-copy"]);
    expect(sync.exitCode, allOutput(sync)).toBe(0);
    expect(sync.stdout).toContain("Pending approval (1 file(s)): MEMORY.md.");
    expect(t.read("MEMORY.md")).toBe("- One.\n");
    expect(headText(t.srv, "MEMORY.md")).toBe("- From the web.\n");
  });
});

describe("a web edit without a local change is not a conflict for OpenBot", () => {
  const NEWER = `${NAME}: the version in Arbory is newer, because it was edited in the web app. It is kept, and nothing was uploaded. Web edits are not copied back to OpenBot yet.`;

  it("keeps the edit, says so once, and conflicts only after a local change", async () => {
    const t = await folderCopy("ek_mach_web1");
    const web = webEdit(t.srv);

    const first = await scan(t.home, { replaceCopy: true });
    expect(first.output).not.toContain("Unchanged:");
    expect(first.logs).toContain(`${NEWER} Partial copy: memories and routines missing (no OpenBot export given).`);
    expect(first.output).not.toMatch(/conflict/i);
    const second = await scan(t.home);
    expect(second.output).toContain(`Unchanged: ${NAME}.`);
    expect(second.output).not.toContain("is newer");
    expect(await daemonPass(t.home)).not.toContain("is newer");
    expect(uploads(t.srv)).toBe(1);
    expect([...t.srv.latest.values()][0]!.manifest.snapshot_id).toBe(web);

    writeFileSync(join(t.ws, "AGENTS.md"), "# One, changed here\n");
    expect((await scan(t.home)).output).toContain(`Not uploaded: ${NAME} — it conflicts with the copy in Arbory.`);
    expect(uploads(t.srv)).toBe(1);
  });

  it("says it once from the daemon and from sync", async () => {
    const t = await folderCopy("ek_mach_web2");
    webEdit(t.srv);
    expect(await daemonPass(t.home)).toContain(`[arbory daemon] ${NEWER}`);
    expect(await daemonPass(t.home)).not.toContain("is newer");
    webEdit(t.srv, "AGENTS.md", "# Edited again\n");
    const sync = await cli(t.home, ["sync", ATLAS]);
    expect(sync.exitCode, allOutput(sync)).toBe(0);
    expect(sync.stdout).toContain(NEWER);
    expect((await cli(t.home, ["sync", ATLAS])).stdout).not.toContain("is newer");
  });
});

describe("the limits and the own skills of an OpenBot agent", () => {
  const KEY = `agent-${UUID1}`;
  const limits = {
    access: "workspace",
    computerUse: false,
    autoApprove: false,
    hidden: true,
    hiddenWorks: true,
  };

  function limitedHome(files: Record<string, string> = { "AGENTS.md": "# One\n" }) {
    const home = makeHome();
    const marker = '{"managedBy":"openbot","slug":"openbot-charts","version":1}\n';
    home.openbot(UUID1, {
      ".agents/skills/mine/SKILL.md": "---\nname: mine\ndescription: Mine.\n---\n",
      ".agents/skills/openbot-charts/SKILL.md": "---\nname: openbot-charts\ndescription: Charts.\n---\n",
      ".agents/skills/openbot-charts/.openbot-managed.json": marker,
      ...files,
    });
    return home;
  }

  const exportWith = (home: Home, preferences: Record<string, unknown>, file: string, exportedAt: string) =>
    home.exportZip(
      [{ key: KEY, name: "Atlas", preferences: { ...preferences, apiKeyNames: ["MADE_UP_KEY_NAME"], folderCount: 2 } }],
      {},
      { file, exportedAt },
    );

  const headRecord = (srv: Awaited<ReturnType<typeof startServer>>) => {
    const head = [...srv.latest.values()][0]!;
    return JSON.parse(Buffer.from(head.blobs["openbot/agent.json"]!, "base64").toString("utf8")) as {
      preferences?: Record<string, unknown>;
    };
  };

  it("uploads the limits and no own skill of OpenBot, and sends neither in the scan list", async () => {
    const home = limitedHome();
    const zip = exportWith(home, limits, "limited.zip", "2026-12-01T10:00:00.000Z");
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_limits1", arboryHome: home.arboryHome });
    const run = await scan(home, { openbotExport: zip });

    const list = srv.requests.find((r) => r.pathname === "/api/v1/machine/scan")!.body;
    expect(list).not.toMatch(/preferences|computerUse|autoApprove|hidden|workspace|MADE_UP_KEY_NAME/);
    expect(JSON.parse(list).agents[0].stats.skills.files).toBe(1);
    const stored = { ...limits, allowAutomation: "default", allowNewChat: "default" };
    expect(headRecord(srv).preferences).toEqual(stored);
    const uploaded = [...srv.latest.values()][0]!.manifest.files.map((f) => f.runtime_path);
    expect(uploaded).toContain(".agents/skills/mine/SKILL.md");
    expect(uploaded.filter((path) => path.includes("openbot-charts"))).toEqual([]);
    for (const blob of srv.blobs.values()) expect(blob.toString("utf8")).not.toContain("MADE_UP_KEY_NAME");
    expect(run.output).toContain("1 skill");
  });

  it("uploads a changed limit, and keeps the limits when a later scan has no export", async () => {
    const home = limitedHome();
    const first = exportWith(home, limits, "first.zip", "2026-12-01T10:00:00.000Z");
    const changed = exportWith(home, { ...limits, computerUse: true }, "changed.zip", "2026-12-02T10:00:00.000Z");
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_limits2", arboryHome: home.arboryHome });
    await scan(home, { openbotExport: first });

    const second = await scan(home, { openbotExport: changed });
    expect(second.output).toMatch(/^Updated\b/m);
    const next = { ...limits, computerUse: true, allowAutomation: "default", allowNewChat: "default" };
    expect(headRecord(srv).preferences).toEqual(next);

    rmSync(changed);
    const folderOnly = await scan(home, { openbotExport: undefined });
    expect(folderOnly.output).toContain("Kept: ");
    expect(headRecord(srv).preferences).toEqual(next);
  });

  const coverage = async (files: Record<string, string>, prepare?: (dir: string) => void) => {
    const home = limitedHome(files);
    prepare?.(join(home.openbotRoot, "Agents", KEY));
    const zip = exportWith(home, limits, "coverage.zip", "2026-12-01T10:00:00.000Z");
    const srv = await startServer();
    loginWithToken({ server: srv.url, token: "ek_mach_limits3", arboryHome: home.arboryHome });
    const run = await scan(home, { openbotExport: zip, noWait: true });
    return { instructions: scanBody(srv.requests).agents[0]!.coverage.instructions, output: run.output };
  };

  it("does not call an agent without an instruction file a partial copy", async () => {
    const res = await coverage({});
    expect(res.instructions).toBe("not_applicable");
    expect(res.output).not.toContain("Partial copy");
  });

  it("still calls an agent a partial copy when its instruction file cannot be copied", async () => {
    const binary = await coverage({ "AGENTS.md": "\u0000\u0001\u0002" });
    expect(binary.instructions).toBe("missing");
    const linked = await coverage({}, (dir) => symlinkSync("/etc/hostname", join(dir, "AGENTS.md")));
    expect(linked.instructions).toBe("missing");
    expect(linked.output).toContain("Partial copy");
  });
});

describe("skills that are not copied are named in the result, and nowhere else", () => {
  it("adds one note to the scan and sync result, without calling the copy partial", async () => {
    const home = makeHome();
    const uuid = UUID1;
    home.openbot(uuid, {
      "AGENTS.md": "# One\n",
      ".agents/skills/openbot-charts/SKILL.md": "---\nname: openbot-charts\ndescription: Charts.\n---\n",
      ".agents/skills/openbot-charts/.openbot-managed.json": "{}\n",
      ".openbot/skills-disabled/paused-one/SKILL.md": "---\nname: paused-one\ndescription: Off.\n---\n",
    });
    const srv = await startServer({ decision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_note", arboryHome: home.arboryHome });
    const own = "Not copied: 1 skill that OpenBot installs itself (openbot-charts). Changes made inside it are not copied.";
    const off = "Not copied: 1 skill that is switched off in OpenBot (paused-one). Switch it on and sync again to copy it.";

    const first = await scan(home);
    for (const line of [own, off]) expect(first.output.split(line)).toHaveLength(2);
    expect(first.output).toMatch(/^Added: /m);
    expect(first.output).not.toContain("Partial copy: skills");
    expect(first.output).not.toContain("held back");
    for (const req of srv.requests) {
      expect(req.body).not.toContain("Not copied");
      expect(req.body).not.toContain("paused-one");
    }

    const again = await cli(home, ["sync", `openbot:agent-${uuid}`, "--openbot-root", join(home.openbotRoot)]);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain(own);
    const dry = await cli(home, ["sync", `openbot:agent-${uuid}`, "--openbot-root", join(home.openbotRoot), "--dry-run"]);
    expect(dry.stdout).toContain(own);
    expect(dry.stdout).toContain(off);
  });
});
