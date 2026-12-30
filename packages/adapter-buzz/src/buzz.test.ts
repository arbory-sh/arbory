import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBundle, OPENCLAW_JOBS_BUNDLE_PATH, verifyBundlePayload } from "@arbory/core";
import { scanCollection } from "@arbory/scanner";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44, type Event as NostrEvent } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { WebSocketServer } from "ws";
import {
  BUZZ_MAX_BODY_BYTES,
  deriveNipAeDTag,
  exportFromBuzzPersonaPack,
  exportFromBuzzRelay,
  exportFromBuzzRelayEvents,
  importBundleToBuzzPack,
  isValidNipAeMemSlug,
  NIP_AE_KIND,
  NIP_AE_MAX_BODY_BYTES,
  NIP_AE_MAX_SLUG_BYTES,
  NIP_AP_KIND,
  NIP_AP_MAX_BODY_BYTES,
  parseBuzzPersonaMd,
  publishToBuzzRelay,
  toBuzzSkillSlug,
  toNipAeMemSlug,
  validateBuzzPersonaPack,
  writeBuzzPackToDisk,
} from "./index.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-buzz-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Buzz Adapter — Persona Packs, NIP-AP/NIP-AE Relay Events, Strict Validation & Chunking", () => {
  it("exports Buzz Persona Pack while stripping mcp_servers[].env and excluding raw .mcp.json", () => {
    const packDir = makeTmp();
    mkdirSync(join(packDir, ".plugin"), { recursive: true });
    mkdirSync(join(packDir, "personas"), { recursive: true });
    mkdirSync(join(packDir, "skills", "relay-audit"), { recursive: true });
    mkdirSync(join(packDir, "assets"), { recursive: true });

    writeFileSync(
      join(packDir, ".plugin", "plugin.json"),
      JSON.stringify({
        id: "ops-pack",
        name: "Ops Pack",
        version: "1.2.0",
        personas: ["personas/sentinel.persona.md"],
        pack_instructions: "instructions.md",
      }),
    );
    writeFileSync(join(packDir, "instructions.md"), "# Pack Instructions\nVerify relay signatures.\n");
    writeFileSync(
      join(packDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "mcp-github"], env: { GITHUB_TOKEN: "ghp_secret_never_export" } },
        },
      }),
    );
    writeFileSync(join(packDir, "assets", "sentinel.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(packDir, "skills", "relay-audit", "SKILL.md"), "---\nname: relay-audit\n---\nAudit relays.\n");
    writeFileSync(
      join(packDir, "personas", "sentinel.persona.md"),
      [
        "---",
        "name: sentinel",
        "display_name: Sentinel",
        "description: Security monitoring persona",
        "avatar: assets/sentinel.png",
        "skills:",
        "  - skills/relay-audit",
        "mcp_servers:",
        "  - name: atoll",
        "    command: npx",
        "    env:",
        "      ATOLL_API_KEY: super-secret-never-export",
        "---",
        "",
        "You monitor infrastructure health and alert on anomalies.",
        "",
      ].join("\n"),
    );

    const engramsPath = join(packDir, "engrams.jsonl");
    writeFileSync(
      engramsPath,
      [
        JSON.stringify({ slug: "core", profile: "Sentinel core profile." }),
        JSON.stringify({ slug: "mem/runbooks/failover", value: "Failover to eu-west-1." }),
      ].join("\n") + "\n",
    );

    const collections = exportFromBuzzPersonaPack(packDir, {
      engramsJsonlPath: engramsPath,
      agentNpub: "npub1sentineltest",
      relayUrl: "wss://relay.example.com",
    });
    expect(collections).toHaveLength(1);
    const col = collections[0]!;

    // Secrets stripped from serialized persona markdown and .mcp.json excluded
    const serializedCol = JSON.stringify(col);
    expect(serializedCol).not.toContain("super-secret-never-export");
    expect(serializedCol).not.toContain("ghp_secret_never_export");

    const personaBlob = col.candidates.find((c) => c.bundle_path === "buzz/personas/sentinel.persona.md");
    expect(personaBlob).toBeDefined();
    const personaText = new TextDecoder().decode(personaBlob!.bytes);
    expect(personaText).not.toContain("ATOLL_API_KEY");
    expect(parseBuzzPersonaMd(personaText).frontmatter.mcp_servers?.[0]?.env).toBeUndefined();

    expect(col.agent.declared_mcp_servers).toEqual(["atoll", "github"]);
    expect(col.agent.buzz_npub).toBe("npub1sentineltest");
    expect(col.skipped.some((s) => s.path.includes("mcp_servers.atoll.env") && s.reason === "excluded_by_adapter")).toBe(
      true,
    );
    expect(col.skipped.some((s) => s.path === ".mcp.json" && s.reason === "excluded_by_adapter")).toBe(true);
    expect(col.candidates.some((c) => c.bundle_path === "buzz/engrams/core.md")).toBe(true);
    expect(col.candidates.some((c) => c.bundle_path === "buzz/engrams/runbooks/failover.md")).toBe(true);
  });

  it("exports NIP-AP/NIP-AE relay events and rejects prohibited env_vars field", () => {
    expect(() =>
      exportFromBuzzRelayEvents({
        personaSlug: "sentinel",
        nipApContent: {
          display_name: "Sentinel",
          system_prompt: "Watch alerts.",
          env_vars: { SECRET: "leak" },
        },
      }),
    ).toThrow(/env_vars/i);

    const col = exportFromBuzzRelayEvents({
      personaSlug: "Sentinel_Ops",
      nipApContent: {
        display_name: "Sentinel Ops",
        system_prompt: "Always verify checksums.",
        model: "claude-opus-4-5",
        runtime: "openclaw",
      },
      engrams: [
        { slug: "core", profile: "Core profile." },
        { slug: "mem/topology", value: "Primary cluster in Stockholm." },
      ],
      agentNpub: "npub1xyz",
      relayUrl: "wss://relay.buzz.example",
    });

    expect(col.source.runtime).toBe("buzz");
    expect(col.agent.name).toBe("sentinel_ops");
    expect(col.candidates.map((c) => c.bundle_path)).toEqual([
      "buzz/personas/sentinel_ops.persona.md",
      "buzz/engrams/core.md",
      "buzz/engrams/topology.md",
    ]);
  });

  it("parseBuzzPersonaMd enforces #[serde(deny_unknown_fields)] by rejecting unknown frontmatter keys", () => {
    const mdWithUnknownField = [
      "---",
      "name: atlas",
      "display_name: Atlas",
      "description: Systems engineer",
      "unexpected_secret_field: nope",
      "---",
      "",
      "System prompt here.",
      "",
    ].join("\n");

    expect(() => parseBuzzPersonaMd(mdWithUnknownField)).toThrow(/unknown key/i);
  });

  it("importBundleToBuzzPack chunks > 65,535-byte memories into numbered NIP-AE slugs and passes validateBuzzPersonaPack", () => {
    const enc = new TextEncoder();
    const hugeMemory = "A".repeat(140_000); // > 2 * 65,535 bytes -> 3 chunks

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000020",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "archivist" },
        agent: {
          name: "archivist",
          display_name: "Archivist",
          theme: "Long-term memory keeper",
          model: "claude-opus-4-5",
        },
        candidates: [
          {
            bundle_path: "workspace/SOUL.md",
            runtime_path: "SOUL.md",
            slot: "persona",
            bytes: enc.encode("Preserve facts accurately."),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/MEMORY.md",
            runtime_path: "MEMORY.md",
            slot: "memory_curated",
            bytes: enc.encode(hugeMemory),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/skills/verify/SKILL.md",
            runtime_path: "skills/verify/SKILL.md",
            slot: "skill",
            bytes: enc.encode("---\nname: verify\n---\nVerify outputs.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "verify",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    expect(verifyBundlePayload(bundle).valid).toBe(true);

    const output = importBundleToBuzzPack(bundle);
    expect(output.nipApEvent.kind).toBe(NIP_AP_KIND);
    expect("env_vars" in JSON.parse(output.nipApEvent.content)).toBe(false);

    const chunkedEngrams = output.engrams.filter((e) => e.slug.startsWith("mem/memory-p"));
    expect(chunkedEngrams.map((e) => e.slug)).toEqual([
      "mem/memory-p1",
      "mem/memory-p2",
      "mem/memory-p3",
    ]);
    for (const e of output.engrams) {
      expect(Buffer.byteLength(JSON.stringify(e), "utf8")).toBeLessThanOrEqual(NIP_AE_MAX_BODY_BYTES);
    }
    expect(output.report.warnings.some((w) => w.includes("split into 3 NIP-AE engrams"))).toBe(true);

    const outDir = makeTmp();
    writeBuzzPackToDisk(output, outDir);
    const validResult = validateBuzzPersonaPack(outDir);
    expect(validResult).toEqual({ valid: true, errors: [] });

    // Tampering with buzz-nip-ap.json to inject env_vars must fail validation
    const nipApPath = join(outDir, "buzz-nip-ap.json");
    const tamperedEv = JSON.parse(readFileSync(nipApPath, "utf8")) as { kind: number; content: string };
    const tamperedContent = JSON.parse(tamperedEv.content) as Record<string, unknown>;
    tamperedContent.env_vars = { SECRET: "bad" };
    tamperedEv.content = JSON.stringify(tamperedContent);
    writeFileSync(nipApPath, JSON.stringify(tamperedEv));

    const invalidResult = validateBuzzPersonaPack(outDir);
    expect(invalidResult.valid).toBe(false);
    expect(invalidResult.errors.some((e) => e.includes("env_vars"))).toBe(true);
  });

  it("never leaks nsec or source excerpts in YAML/JSON parser errors (#4)", () => {
    const syntheticNsec = "nsec1syntheticsecretkeydonotleak999999999999999999999";
    const malformedPersona = [
      "---",
      "name: sentinel",
      "display_name: [unterminated",
      `secret_key: ${syntheticNsec}`,
      "---",
      "",
      "Body.",
    ].join("\n");

    let personaErrMsg = "";
    try {
      parseBuzzPersonaMd(malformedPersona);
    } catch (err) {
      personaErrMsg = (err as Error).message;
    }
    expect(personaErrMsg).toMatch(/malformed YAML/i);
    expect(personaErrMsg).not.toContain("nsec1");
    expect(personaErrMsg).not.toContain(syntheticNsec);

    const packDir = makeTmp();
    mkdirSync(join(packDir, ".plugin"), { recursive: true });
    mkdirSync(join(packDir, "personas"), { recursive: true });
    writeFileSync(join(packDir, ".plugin", "plugin.json"), `{ "id": "${syntheticNsec}", bad_json`);

    let manifestErrMsg = "";
    try {
      exportFromBuzzPersonaPack(packDir);
    } catch (err) {
      manifestErrMsg = (err as Error).message;
    }
    expect(manifestErrMsg).toMatch(/malformed JSON/i);
    expect(manifestErrMsg).not.toContain("nsec1");

    const valManifest = validateBuzzPersonaPack(packDir);
    expect(valManifest.valid).toBe(false);
    expect(valManifest.errors.join(" ")).not.toContain("nsec1");

    // Valid manifest, malformed .persona.md with synthetic nsec
    writeFileSync(
      join(packDir, ".plugin", "plugin.json"),
      JSON.stringify({ id: "p1", name: "Pack", version: "1.0.0", personas: ["personas/bad.persona.md"] }),
    );
    writeFileSync(join(packDir, "personas", "bad.persona.md"), malformedPersona);

    const valPersona = validateBuzzPersonaPack(packDir);
    expect(valPersona.valid).toBe(false);
    expect(valPersona.errors.join(" ")).not.toContain("nsec1");
    expect(valPersona.errors.join(" ")).not.toContain(syntheticNsec);

    // Malformed buzz-nip-ap.json with synthetic nsec
    writeFileSync(join(packDir, "buzz-nip-ap.json"), `{"kind":30175,"secret":"${syntheticNsec}",bad`);
    const valAp = validateBuzzPersonaPack(packDir);
    expect(valAp.valid).toBe(false);
    expect(valAp.errors.join(" ")).not.toContain("nsec1");
  });

  it("preserves nested skill_name from SKILL.md directory and maps runtime_asset + identity explicitly (#11b)", () => {
    const packDir = makeTmp();
    mkdirSync(join(packDir, ".plugin"), { recursive: true });
    mkdirSync(join(packDir, "personas"), { recursive: true });
    mkdirSync(join(packDir, "skills", "ops", "scripts"), { recursive: true });
    mkdirSync(join(packDir, "skills", "ops", "references"), { recursive: true });
    mkdirSync(join(packDir, "skills", "security", "audit", "scripts"), { recursive: true });

    writeFileSync(
      join(packDir, ".plugin", "plugin.json"),
      JSON.stringify({
        id: "nested-pack",
        name: "Nested Pack",
        version: "1.0.0",
        personas: ["personas/operator.persona.md"],
      }),
    );
    writeFileSync(
      join(packDir, "personas", "operator.persona.md"),
      "---\nname: operator\ndisplay_name: Operator\ndescription: Ops persona\n---\n\nRunbooks.\n",
    );
    writeFileSync(join(packDir, "skills", "ops", "SKILL.md"), "---\nname: ops\n---\nOps skill.\n");
    writeFileSync(join(packDir, "skills", "ops", "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
    writeFileSync(join(packDir, "skills", "ops", "references", "guide.md"), "# Guide\n");
    writeFileSync(join(packDir, "skills", "security", "audit", "SKILL.md"), "---\nname: audit\n---\nAudit skill.\n");
    writeFileSync(join(packDir, "skills", "security", "audit", "scripts", "check.sh"), "#!/bin/sh\necho check\n");

    const collections = exportFromBuzzPersonaPack(packDir);
    const col = collections[0]!;
    const runSh = col.candidates.find((c) => c.runtime_path === "skills/ops/scripts/run.sh");
    const guideMd = col.candidates.find((c) => c.runtime_path === "skills/ops/references/guide.md");
    const checkSh = col.candidates.find((c) => c.runtime_path === "skills/security/audit/scripts/check.sh");

    expect(runSh?.skill_name).toBe("ops");
    expect(runSh?.executable).toBe(true);
    expect(guideMd?.skill_name).toBe("ops");
    expect(checkSh?.skill_name).toBe("audit");

    // Round-trip via buildBundle + importBundleToBuzzPack with identity + runtime_asset + empty memory
    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000021",
      actor: { kind: "migration" },
      collection: {
        ...col,
        candidates: [
          ...col.candidates,
          {
            bundle_path: "openbot/IDENTITY.md",
            runtime_path: "agents/operator/identity.md",
            slot: "identity",
            bytes: enc.encode("# Identity\n- Name: Operator\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/config/policy.json",
            runtime_path: "config/policy.json",
            slot: "runtime_asset",
            bytes: enc.encode('{"strict":true}\n'),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/EMPTY.md",
            runtime_path: "EMPTY.md",
            slot: "memory_daily",
            bytes: enc.encode("   \n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
      },
    });

    const output = importBundleToBuzzPack(bundle);
    expect(output.files.has("skills/ops/scripts/run.sh")).toBe(true);
    expect(output.files.has("skills/ops/references/guide.md")).toBe(true);
    expect(output.files.has("skills/audit/scripts/check.sh")).toBe(true);
    expect(output.files.has("assets/imported/workspace/config/policy.json")).toBe(true);

    const personaMd = new TextDecoder().decode(output.files.get("personas/operator.persona.md")!);
    expect(personaMd).toContain("# Identity");

    // Zero files silently dropped: every bundle file has a mapping entry
    const mappedSources = new Set(output.report.mappings.map((m) => m.source_path));
    for (const entry of bundle.manifest.files) {
      expect(mappedSources.has(entry.runtime_path)).toBe(true);
    }
    const emptyMapping = output.report.mappings.find((m) => m.source_path === "EMPTY.md");
    expect(emptyMapping?.fidelity).toBe("omitted");
  });

  it("enforces exact 65,535-byte JSON ceiling and valid UTF-8 boundaries for backslashes & emoji (#13)", () => {
    const enc = new TextEncoder();
    // 40,000 raw backslashes = 40,000 UTF-8 bytes (< 65,535 raw), but > 80,000 bytes after JSON escaping!
    const coreBackslashesAndEmoji = "\\".repeat(40_000) + "🚀🔒✨".repeat(500);
    const memBackslashesAndEmoji = ("\\\"" + "🚀🧪").repeat(12_000);

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000022",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "buzz", runtime_agent_id: "escaper" },
        agent: { name: "escaper", display_name: "Escaper" },
        candidates: [
          {
            bundle_path: "buzz/personas/escaper.persona.md",
            runtime_path: "personas/escaper.persona.md",
            slot: "persona",
            bytes: enc.encode("---\nname: escaper\ndisplay_name: Escaper\ndescription: Test\n---\n\nHi.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "buzz/engrams/core.md",
            runtime_path: "nip-ae:core",
            slot: "memory_engram",
            bytes: enc.encode(coreBackslashesAndEmoji),
            executable: false,
            trust_state: "trusted",
            engram_slug: "core",
          },
          {
            bundle_path: "workspace/notes.md",
            runtime_path: "notes.md",
            slot: "memory_curated",
            bytes: enc.encode(memBackslashesAndEmoji),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const output = importBundleToBuzzPack(bundle);
    const coreEngram = output.engrams.find((e) => e.slug === "core");
    expect(coreEngram && "profile" in coreEngram).toBe(true);
    if (coreEngram && "profile" in coreEngram) {
      expect(Buffer.byteLength(JSON.stringify(coreEngram), "utf8")).toBeLessThanOrEqual(NIP_AE_MAX_BODY_BYTES);
      expect(coreEngram.profile).not.toContain("\uFFFD");
      expect(Buffer.from(coreEngram.profile, "utf8").toString("utf8")).toBe(coreEngram.profile);
    }
    const coreMapping = output.report.mappings.find((m) => m.target_path === "buzz-nip-ae-engrams.jsonl#core");
    expect(coreMapping?.fidelity).toBe("lossy");

    const memChunks = output.engrams.filter((e): e is { slug: string; value: string } => e.slug.startsWith("mem/notes-p"));
    expect(memChunks.length).toBeGreaterThan(1);
    for (const chunk of memChunks) {
      expect(Buffer.byteLength(JSON.stringify(chunk), "utf8")).toBeLessThanOrEqual(NIP_AE_MAX_BODY_BYTES);
      expect(chunk.value).not.toContain("\uFFFD");
    }
    expect(memChunks.map((c) => c.value).join("")).toBe(memBackslashesAndEmoji);
  });

  it("publishes & exports NIP-AP + NIP-AE over a real mock Nostr relay with signature, d-tag, head-selection & duplicate-key checks (#14)", async () => {
    // Spin up an in-process NIP-01 mock relay over `ws`
    const storedEvents: NostrEvent[] = [];
    const httpServer: Server = createServer();
    const wss = new WebSocketServer({ server: httpServer });

    wss.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as unknown[];
        const type = msg[0];
        if (type === "EVENT") {
          const ev = msg[1] as NostrEvent;
          storedEvents.push(ev);
          socket.send(JSON.stringify(["OK", ev.id, true, ""]));
        } else if (type === "REQ") {
          const subId = msg[1] as string;
          const filters = msg.slice(2) as Array<{
            kinds?: number[];
            authors?: string[];
            "#d"?: string[];
            "#p"?: string[];
          }>;
          for (const ev of storedEvents) {
            const matches = filters.some((f) => {
              if (f.kinds && !f.kinds.includes(ev.kind)) return false;
              if (f.authors && !f.authors.includes(ev.pubkey)) return false;
              if (f["#d"] && !ev.tags.some((t) => t[0] === "d" && f["#d"]!.includes(t[1] ?? ""))) return false;
              if (f["#p"] && !ev.tags.some((t) => t[0] === "p" && f["#p"]!.includes(t[1] ?? ""))) return false;
              return true;
            });
            if (matches) {
              socket.send(JSON.stringify(["EVENT", subId, ev]));
            }
          }
          socket.send(JSON.stringify(["EOSE", subId]));
        }
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const relayUrl = `ws://127.0.0.1:${port}`;

    try {
      const ownerSk = generateSecretKey();
      const agentSk = generateSecretKey();
      const ownerSkHex = bytesToHex(ownerSk);
      const agentSkHex = bytesToHex(agentSk);
      const ownerPkHex = getPublicKey(ownerSk);
      const agentPkHex = getPublicKey(agentSk);
      const ownerNsec = nip19.nsecEncode(ownerSk);
      const agentNsec = nip19.nsecEncode(agentSk);

      const enc = new TextEncoder();
      const bundle = buildBundle({
        agent_uid: "01940000-0000-7000-8000-000000000023",
        actor: { kind: "migration" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "relay-bot" },
          agent: {
            name: "relay-bot",
            display_name: "Relay Bot",
            model: "claude-opus-4-5",
            runtime_hint: "openclaw",
          },
          candidates: [
            {
              bundle_path: "workspace/SOUL.md",
              runtime_path: "SOUL.md",
              slot: "persona",
              bytes: enc.encode("Verify every Nostr event signature."),
              executable: false,
              trust_state: "trusted",
            },
            {
              bundle_path: "workspace/MEMORY.md",
              runtime_path: "MEMORY.md",
              slot: "memory_curated",
              bytes: enc.encode("Relay cluster lives in Stockholm."),
              executable: false,
              trust_state: "trusted",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });

      const importOut = importBundleToBuzzPack(bundle);
      const pubRes = await publishToBuzzRelay({
        relayUrl,
        output: importOut,
        ownerSecretKeyHex: ownerSkHex,
        agentSecretKeyHex: agentSkHex,
      });

      expect(pubRes.ownerPubkeyHex).toBe(ownerPkHex);
      expect(pubRes.agentPubkeyHex).toBe(agentPkHex);
      expect(pubRes.nipAeEventIds).toHaveLength(importOut.engrams.length);
      expect(storedEvents.some((e) => e.kind === NIP_AP_KIND && e.pubkey === ownerPkHex)).toBe(true);
      expect(storedEvents.filter((e) => e.kind === NIP_AE_KIND && e.pubkey === agentPkHex)).toHaveLength(
        importOut.engrams.length,
      );

      // Also inject an older superseded version and a tombstoned engram to test NIP-AE head selection & tombstone drop
      const kc = nip44.v2.utils.getConversationKey(agentSk, ownerPkHex);
      const memDTag = deriveNipAeDTag(kc, "mem/memory");
      const olderEv = finalizeEvent(
        {
          kind: NIP_AE_KIND,
          created_at: 100,
          tags: [
            ["d", memDTag],
            ["p", ownerPkHex],
            ["alt", "encrypted agent memory record"],
          ],
          content: nip44.v2.encrypt(JSON.stringify({ slug: "mem/memory", value: "STALE_VALUE" }), kc),
        },
        agentSk,
      );
      storedEvents.unshift(olderEv);

      const tombstoneDTag = deriveNipAeDTag(kc, "mem/deleted");
      storedEvents.push(
        finalizeEvent(
          {
            kind: NIP_AE_KIND,
            created_at: 200,
            tags: [
              ["d", tombstoneDTag],
              ["p", ownerPkHex],
              ["alt", "encrypted agent memory record"],
            ],
            content: nip44.v2.encrypt(JSON.stringify({ slug: "mem/deleted", value: "before" }), kc),
          },
          agentSk,
        ),
        finalizeEvent(
          {
            kind: NIP_AE_KIND,
            created_at: 300,
            tags: [
              ["d", tombstoneDTag],
              ["p", ownerPkHex],
              ["alt", "encrypted agent memory record"],
            ],
            content: nip44.v2.encrypt(JSON.stringify({ slug: "mem/deleted", value: null }), kc),
          },
          agentSk,
        ),
      );

      const exported = await exportFromBuzzRelay({
        relayUrl,
        ownerSecretKeyHex: ownerSkHex,
        agentPubkeyHex: agentPkHex,
        personaSlug: "relay-bot",
      });

      expect(exported.source.runtime).toBe("buzz");
      expect(exported.agent.buzz_npub).toBe(nip19.npubEncode(agentPkHex));
      expect(exported.agent.buzz_relay_url).toBe(new URL(relayUrl).toString());

      const memCandidate = exported.candidates.find((c) => c.engram_slug === "mem/memory");
      expect(memCandidate).toBeDefined();
      expect(new TextDecoder().decode(memCandidate!.bytes)).toBe("Relay cluster lives in Stockholm.");
      expect(exported.candidates.some((c) => c.engram_slug === "mem/deleted")).toBe(false);

      // Verify ZERO nsec or hex secret keys appear anywhere in CollectionResult
      const serialized = JSON.stringify(exported);
      expect(serialized).not.toContain(ownerSkHex);
      expect(serialized).not.toContain(agentSkHex);
      expect(serialized).not.toContain(ownerNsec);
      expect(serialized).not.toContain(agentNsec);
      expect(serialized).not.toContain("nsec1");

      // Test 2: d-tag mismatch is isolated & discarded while healthy records survive (Defect #9)
      const savedEvents = [...storedEvents];
      const mismatchedEv = finalizeEvent(
        {
          kind: NIP_AE_KIND,
          created_at: 500,
          tags: [
            ["d", deriveNipAeDTag(kc, "mem/wrong-slug")],
            ["p", ownerPkHex],
            ["alt", "encrypted agent memory record"],
          ],
          content: nip44.v2.encrypt(JSON.stringify({ slug: "mem/actual-slug", value: "tampered" }), kc),
        },
        agentSk,
      );
      storedEvents.push(mismatchedEv);
      const afterMismatch = await exportFromBuzzRelay({
        relayUrl,
        ownerSecretKeyHex: ownerSkHex,
        agentPubkeyHex: agentPkHex,
      });
      expect(afterMismatch.candidates.some((c) => c.engram_slug === "mem/memory")).toBe(true);
      expect(afterMismatch.candidates.some((c) => c.engram_slug === "mem/actual-slug")).toBe(false);
      expect(
        afterMismatch.skipped.some(
          (s) => s.path === `nip-ae:${mismatchedEv.id}` && /d-tag HMAC mismatch/i.test(s.detail ?? ""),
        ),
      ).toBe(true);

      // Test 3: Duplicate JSON keys candidate is isolated & discarded while healthy records survive
      storedEvents.length = 0;
      storedEvents.push(...savedEvents);
      const dupKeyEv = finalizeEvent(
        {
          kind: NIP_AE_KIND,
          created_at: 600,
          tags: [
            ["d", deriveNipAeDTag(kc, "mem/dup")],
            ["p", ownerPkHex],
            ["alt", "encrypted agent memory record"],
          ],
          content: nip44.v2.encrypt('{"slug":"mem/other","slug":"mem/dup","value":"x"}', kc),
        },
        agentSk,
      );
      storedEvents.push(dupKeyEv);
      const afterDupKey = await exportFromBuzzRelay({
        relayUrl,
        ownerSecretKeyHex: ownerSkHex,
        agentPubkeyHex: agentPkHex,
      });
      expect(afterDupKey.candidates.some((c) => c.engram_slug === "mem/memory")).toBe(true);
      expect(afterDupKey.candidates.some((c) => c.engram_slug === "mem/dup")).toBe(false);
      expect(
        afterDupKey.skipped.some(
          (s) => s.path === `nip-ae:${dupKeyEv.id}` && /duplicate object key/i.test(s.detail ?? ""),
        ),
      ).toBe(true);

      // Test 4: Invalid Schnorr signature rejected BEFORE decryption (even with non-NIP44 garbage content) and isolated
      storedEvents.length = 0;
      storedEvents.push(...savedEvents);
      const validTemplate = finalizeEvent(
        {
          kind: NIP_AE_KIND,
          created_at: 700,
          tags: [
            ["d", memDTag],
            ["p", ownerPkHex],
            ["alt", "encrypted agent memory record"],
          ],
          content: "not-valid-nip44-ciphertext",
        },
        agentSk,
      );
      const tamperedSigEv: NostrEvent = {
        ...validTemplate,
        sig: "0".repeat(128),
      };
      storedEvents.push(tamperedSigEv);
      const afterBadSig = await exportFromBuzzRelay({
        relayUrl,
        ownerSecretKeyHex: ownerSkHex,
        agentPubkeyHex: agentPkHex,
      });
      expect(afterBadSig.candidates.some((c) => c.engram_slug === "mem/memory")).toBe(true);
      expect(
        afterBadSig.skipped.some(
          (s) => s.path === `nip-ae:${tamperedSigEv.id}` && /invalid NIP-01 signature/i.test(s.detail ?? ""),
        ),
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("enforces direct API nsec/secret guard in importBundleToBuzzPack and publishToBuzzRelay with zero secret echo (Defect #1)", async () => {
    const sk = generateSecretKey();
    const secretNsec = nip19.nsecEncode(sk);
    const enc = new TextEncoder();
    try {
      const leakyBundle = buildBundle({
        agent_uid: "01940000-0000-7000-8000-000000000031",
        actor: { kind: "migration" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "secret-probe" },
          agent: { name: "secret-probe", display_name: "Secret Probe" },
          candidates: [
            {
              bundle_path: "openclaw/AGENTS.md",
              runtime_path: "AGENTS.md",
              slot: "instructions",
              bytes: enc.encode(`Test-only credential: ${secretNsec}`),
              executable: false,
              trust_state: "trusted",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });

      let importErr = "";
      try {
        importBundleToBuzzPack(leakyBundle);
      } catch (err) {
        importErr = (err as Error).message;
      }
      expect(importErr).toMatch(/nostr-nsec-key/i);
      expect(importErr).not.toContain("nsec1");
      expect(importErr).not.toContain(secretNsec);

      // Also verify publishToBuzzRelay rejects secrets in manually supplied output before signing/connecting
      const cleanBundle = buildBundle({
        agent_uid: "01940000-0000-7000-8000-000000000032",
        actor: { kind: "migration" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "clean" },
          agent: { name: "clean", display_name: "Clean" },
          candidates: [
            {
              bundle_path: "openclaw/SOUL.md",
              runtime_path: "SOUL.md",
              slot: "persona",
              bytes: enc.encode("Helpful agent."),
              executable: false,
              trust_state: "trusted",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });
      const ownerSkHex = bytesToHex(generateSecretKey());
      const agentSkHex = bytesToHex(generateSecretKey());

      const tamperedApOut = importBundleToBuzzPack(cleanBundle);
      tamperedApOut.nipApEvent.content = JSON.stringify({
        display_name: "Clean",
        system_prompt: `Leaked key ${secretNsec}`,
      });
      let apPubErr = "";
      try {
        await publishToBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          output: tamperedApOut,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: agentSkHex,
        });
      } catch (err) {
        apPubErr = (err as Error).message;
      }
      expect(apPubErr).toMatch(/nostr-nsec-key/i);
      expect(apPubErr).not.toContain(secretNsec);

      const tamperedAeOut = importBundleToBuzzPack(cleanBundle);
      tamperedAeOut.engrams.push({ slug: "mem/leaky", value: `Secret ${secretNsec}` });
      let aePubErr = "";
      try {
        await publishToBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          output: tamperedAeOut,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: agentSkHex,
        });
      } catch (err) {
        aePubErr = (err as Error).message;
      }
      expect(aePubErr).toMatch(/nostr-nsec-key/i);
      expect(aePubErr).not.toContain(secretNsec);
    } finally {
      sk.fill(0);
    }
  });

  it("handles NIP-42 AUTH handshake with dual-key auth, monotonic created_at, and conflict detection (Defects #2 & #3)", async () => {
    const storedEvents: NostrEvent[] = [];
    const authAuthedPubkeys: string[] = [];
    const httpServer: Server = createServer();
    const wss = new WebSocketServer({ server: httpServer });

    wss.on("connection", (socket) => {
      const challenge = `chal-${Math.random().toString(36).slice(2)}`;
      let authedPubkey: string | null = null;
      socket.send(JSON.stringify(["AUTH", challenge]));

      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as unknown[];
        const type = msg[0];
        if (type === "AUTH") {
          const authEv = msg[1] as NostrEvent;
          const hasChal = authEv.tags.some((t) => t[0] === "challenge" && t[1] === challenge);
          const hasRelay = authEv.tags.some((t) => t[0] === "relay" && typeof t[1] === "string");
          if (authEv.kind === 22242 && hasChal && hasRelay) {
            authedPubkey = authEv.pubkey;
            authAuthedPubkeys.push(authEv.pubkey);
            socket.send(JSON.stringify(["OK", authEv.id, true, ""]));
          } else {
            socket.send(JSON.stringify(["OK", authEv.id, false, "invalid auth"]));
          }
          return;
        }
        if (type === "EVENT") {
          const ev = msg[1] as NostrEvent;
          if (!authedPubkey || authedPubkey !== ev.pubkey) {
            socket.send(JSON.stringify(["OK", ev.id, false, "auth-required: authenticate as event author"]));
            return;
          }
          storedEvents.push(ev);
          socket.send(JSON.stringify(["OK", ev.id, true, ""]));
          return;
        }
        if (type === "REQ") {
          const subId = msg[1] as string;
          if (!authedPubkey) {
            socket.send(JSON.stringify(["CLOSED", subId, "auth-required: authenticate before subscribing"]));
            return;
          }
          const filters = msg.slice(2) as Array<{
            kinds?: number[];
            authors?: string[];
            "#d"?: string[];
            "#p"?: string[];
          }>;
          for (const ev of storedEvents) {
            const matches = filters.some((f) => {
              if (f.kinds && !f.kinds.includes(ev.kind)) return false;
              if (f.authors && !f.authors.includes(ev.pubkey)) return false;
              if (f["#d"] && !ev.tags.some((t) => t[0] === "d" && f["#d"]!.includes(t[1] ?? ""))) return false;
              if (f["#p"] && !ev.tags.some((t) => t[0] === "p" && f["#p"]!.includes(t[1] ?? ""))) return false;
              return true;
            });
            if (matches) socket.send(JSON.stringify(["EVENT", subId, ev]));
          }
          socket.send(JSON.stringify(["EOSE", subId]));
        }
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const relayUrl = `ws://127.0.0.1:${port}`;

    try {
      const ownerSk = generateSecretKey();
      const agentSk = generateSecretKey();
      const ownerSkHex = bytesToHex(ownerSk);
      const agentSkHex = bytesToHex(agentSk);
      const ownerPkHex = getPublicKey(ownerSk);
      const agentPkHex = getPublicKey(agentSk);
      const kc = nip44.v2.utils.getConversationKey(agentSk, ownerPkHex);

      // Seed a future head (now + 30s) for both NIP-AP and NIP-AE
      const futureTs = Math.floor(Date.now() / 1000) + 30;
      const seededAp = finalizeEvent(
        {
          kind: NIP_AP_KIND,
          created_at: futureTs,
          tags: [["d", "auth-bot"], ["alt", "agent persona definition"]],
          content: JSON.stringify({ display_name: "Future Seed", system_prompt: "Old future prompt" }),
        },
        ownerSk,
      );
      const seededMemD = deriveNipAeDTag(kc, "mem/notes");
      const seededAe = finalizeEvent(
        {
          kind: NIP_AE_KIND,
          created_at: futureTs,
          tags: [["d", seededMemD], ["p", ownerPkHex], ["alt", "encrypted agent memory record"]],
          content: nip44.v2.encrypt(JSON.stringify({ slug: "mem/notes", value: "Future stale value" }), kc),
        },
        agentSk,
      );
      storedEvents.push(seededAp, seededAe);

      const enc = new TextEncoder();
      const bundle = buildBundle({
        agent_uid: "01940000-0000-7000-8000-000000000033",
        actor: { kind: "migration" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "auth-bot" },
          agent: { name: "auth-bot", display_name: "Auth Bot Revision" },
          candidates: [
            {
              bundle_path: "openclaw/SOUL.md",
              runtime_path: "SOUL.md",
              slot: "persona",
              bytes: enc.encode("Fresh prompt after future seed."),
              executable: false,
              trust_state: "trusted",
            },
            {
              bundle_path: "openclaw/memory/notes.md",
              runtime_path: "memory/notes.md",
              slot: "memory_daily",
              bytes: enc.encode("Fresh monotonic memory"),
              executable: false,
              trust_state: "trusted",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });
      const out = importBundleToBuzzPack(bundle);

      // Publish with wall-clock created_at (which is behind futureTs): must auto-bump to futureTs + 1
      const pubRes = await publishToBuzzRelay({
        relayUrl,
        output: out,
        ownerSecretKeyHex: ownerSkHex,
        agentSecretKeyHex: agentSkHex,
      });

      expect(authAuthedPubkeys).toContain(ownerPkHex);
      expect(authAuthedPubkeys).toContain(agentPkHex);

      const publishedAp = storedEvents.find((e) => e.id === pubRes.nipApEventId)!;
      expect(publishedAp.created_at).toBe(futureTs + 1);
      const publishedNotes = storedEvents.find((e) => {
        if (e.kind !== NIP_AE_KIND) return false;
        return e.tags.some((t) => t[0] === "d" && t[1] === seededMemD) && e.created_at === futureTs + 1;
      });
      expect(publishedNotes).toBeDefined();

      // Export over NIP-42 AUTH relay and verify monotonic winner is selected
      const exported = await exportFromBuzzRelay({
        relayUrl,
        ownerSecretKeyHex: ownerSkHex,
        agentPubkeyHex: agentPkHex,
        personaSlug: "auth-bot",
      });
      expect(exported.agent.display_name).toBe("Auth Bot Revision");
      const exportedNotes = exported.candidates.find((c) => c.engram_slug === "mem/notes");
      expect(new TextDecoder().decode(exportedNotes!.bytes)).toBe("Fresh monotonic memory");

      // Simulate concurrent higher-created_at write right when publishing -> conflict error!
      const conflictTs = futureTs + 500;
      storedEvents.push(
        finalizeEvent(
          {
            kind: NIP_AE_KIND,
            created_at: conflictTs,
            tags: [["d", seededMemD], ["p", ownerPkHex], ["alt", "encrypted agent memory record"]],
            content: nip44.v2.encrypt(JSON.stringify({ slug: "mem/notes", value: "Concurrent winner" }), kc),
          },
          agentSk,
        ),
      );
      // Pre-query will see conflictTs and bump to conflictTs + 1 unless another event arrives AFTER pre-query;
      // Inject a competing event with conflictTs + 9999 as soon as EVENT is stored by wrapping storedEvents.push:
      const origPush = storedEvents.push.bind(storedEvents);
      storedEvents.push = (...items: NostrEvent[]) => {
        const res = origPush(...items);
        for (const ev of items) {
          if (ev.kind === NIP_AP_KIND && ev.created_at < conflictTs + 9999) {
            origPush(
              finalizeEvent(
                {
                  kind: NIP_AP_KIND,
                  created_at: conflictTs + 9999,
                  tags: [["d", "auth-bot"], ["alt", "agent persona definition"]],
                  content: JSON.stringify({ display_name: "Concurrent AP Winner", system_prompt: "Beat you" }),
                },
                ownerSk,
              ),
            );
          }
        }
        return res;
      };

      await expect(
        publishToBuzzRelay({
          relayUrl,
          output: out,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: agentSkHex,
        }),
      ).rejects.toThrow(/publish conflict/i);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("enforces 65,535-byte NIP-AP ceiling, 262,144-byte .persona.md body budget, and outgoing envelope validation (Defects #4, #5 & #17)", async () => {
    const enc = new TextEncoder();

    // Boundary 70,000 bytes: .persona.md stays intact, NIP-AP system_prompt truncates <= 65,535 bytes with warning
    const bundle70k = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000034",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "b70k" },
        agent: { name: "b70k", display_name: "Boundary 70k" },
        candidates: [
          {
            bundle_path: "openclaw/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("🚀".repeat(17_500)), // 70,000 UTF-8 bytes
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const out70k = importBundleToBuzzPack(bundle70k);
    expect(Buffer.byteLength(out70k.nipApEvent.content, "utf8")).toBeLessThanOrEqual(NIP_AP_MAX_BODY_BYTES);
    expect(out70k.report.warnings.some((w) => /65,?535-byte NIP-AP/i.test(w))).toBe(true);
    const parsedAp70k = JSON.parse(out70k.nipApEvent.content) as { system_prompt: string };
    expect(parsedAp70k.system_prompt).not.toContain("\uFFFD");

    const dir70k = makeTmp();
    writeBuzzPackToDisk(out70k, dir70k);
    expect(validateBuzzPersonaPack(dir70k)).toEqual({ valid: true, errors: [] });

    // Tampered oversized buzz-nip-ap.json fails validateBuzzPersonaPack and publishToBuzzRelay
    writeFileSync(
      join(dir70k, "buzz-nip-ap.json"),
      JSON.stringify({
        kind: NIP_AP_KIND,
        created_at: 1,
        tags: [["d", "b70k"]],
        content: JSON.stringify({ display_name: "Big", system_prompt: "A".repeat(70_000) }),
      }),
    );
    const valBigAp = validateBuzzPersonaPack(dir70k);
    expect(valBigAp.valid).toBe(false);
    expect(valBigAp.errors.some((e) => /65,?535-byte/.test(e))).toBe(true);

    // Exact 262,144-byte prompt input must account for wrapper newlines so parsed .persona.md body <= 262,144 bytes
    const bundle256k = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000035",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "b256k" },
        agent: { name: "b256k", display_name: "Boundary 256k" },
        candidates: [
          {
            bundle_path: "openclaw/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("A".repeat(BUZZ_MAX_BODY_BYTES)),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const out256k = importBundleToBuzzPack(bundle256k);
    const personaMd256k = new TextDecoder().decode(out256k.files.get("personas/b256k.persona.md")!);
    const parsed256k = parseBuzzPersonaMd(personaMd256k);
    expect(Buffer.byteLength(parsed256k.prompt, "utf8")).toBeLessThanOrEqual(BUZZ_MAX_BODY_BYTES);
    const dir256k = makeTmp();
    writeBuzzPackToDisk(out256k, dir256k);
    expect(validateBuzzPersonaPack(dir256k)).toEqual({ valid: true, errors: [] });

    // Outgoing NIP-AP validation in publishToBuzzRelay (Defect #5)
    const ownerSkHex = bytesToHex(generateSecretKey());
    const agentSkHex = bytesToHex(generateSecretKey());
    const badPayloads: Array<{ mutate: (o: ReturnType<typeof importBundleToBuzzPack>) => void; match: RegExp }> = [
      {
        mutate: (o) => {
          o.nipApEvent.content = JSON.stringify({ display_name: "Oversized", system_prompt: "A".repeat(70_000) });
        },
        match: /65,?535-byte/,
      },
      {
        mutate: (o) => {
          o.nipApEvent.content = JSON.stringify({ system_prompt: "Valid prompt" });
        },
        match: /display_name/i,
      },
      {
        mutate: (o) => {
          o.nipApEvent.content = JSON.stringify({ display_name: "Valid", system_prompt: "" });
        },
        match: /system_prompt/i,
      },
      {
        mutate: (o) => {
          o.nipApEvent.tags = [["d", "b70k"], ["p", "a".repeat(64)]];
        },
        match: /p`? tags/i,
      },
      {
        mutate: (o) => {
          o.nipApEvent.tags = [["d", "UPPER"]];
        },
        match: /d`? tag/i,
      },
      {
        mutate: (o) => {
          o.nipApEvent.content = JSON.stringify({ display_name: "Valid", system_prompt: "Ok", parallelism: -1 });
        },
        match: /parallelism/i,
      },
    ];
    for (const tc of badPayloads) {
      const o = importBundleToBuzzPack(bundle70k);
      tc.mutate(o);
      await expect(
        publishToBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          output: o,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: agentSkHex,
        }),
      ).rejects.toThrow(tc.match);
    }
  });

  it("isolates adversarial relay events: duplicate d/p tags, core value:null unknown field, core profile:null, overlong slugs, oversized NIP-AP (Defects #4, #6, #7, #8, #9)", async () => {
    const storedEvents: NostrEvent[] = [];
    const httpServer: Server = createServer();
    const wss = new WebSocketServer({ server: httpServer });
    wss.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as unknown[];
        if (msg[0] === "REQ") {
          const subId = msg[1] as string;
          for (const ev of storedEvents) socket.send(JSON.stringify(["EVENT", subId, ev]));
          socket.send(JSON.stringify(["EOSE", subId]));
        }
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as { port: number }).port;
    const relayUrl = `ws://127.0.0.1:${port}`;

    try {
      const ownerSk = generateSecretKey();
      const agentSk = generateSecretKey();
      const ownerSkHex = bytesToHex(ownerSk);
      const agentSkHex = bytesToHex(agentSk);
      const ownerPkHex = getPublicKey(ownerSk);
      const agentPkHex = getPublicKey(agentSk);
      const kc = nip44.v2.utils.getConversationKey(agentSk, ownerPkHex);
      const now = Math.floor(Date.now() / 1000);

      // Valid NIP-AP + newer oversized NIP-AP (oversized must be discarded so valid survives!)
      storedEvents.push(
        finalizeEvent(
          {
            kind: NIP_AP_KIND,
            created_at: now,
            tags: [["d", "adv-bot"]],
            content: JSON.stringify({ display_name: "Healthy Adv", system_prompt: "Healthy prompt" }),
          },
          ownerSk,
        ),
        finalizeEvent(
          {
            kind: NIP_AP_KIND,
            created_at: now + 10,
            tags: [["d", "adv-bot"]],
            content: JSON.stringify({ display_name: "Oversized", system_prompt: "X".repeat(70_000) }),
          },
          ownerSk,
        ),
      );

      const mkAe = (body: unknown, dOverride?: string, extraTags: string[][] = [], ts = now) => {
        const slugStr = (body as { slug?: string })?.slug ?? "mem/x";
        const d = dOverride ?? deriveNipAeDTag(kc, slugStr);
        return finalizeEvent(
          {
            kind: NIP_AE_KIND,
            created_at: ts,
            tags: [["d", d], ["p", ownerPkHex], ...extraTags],
            content: nip44.v2.encrypt(JSON.stringify(body), kc),
          },
          agentSk,
        );
      };

      const overlongSlug = `mem/${Array(5).fill("a".repeat(64)).join("/")}`;
      storedEvents.push(
        // Healthy core with unknown `value: null` MUST survive! (Defect #7)
        mkAe({ slug: "core", profile: "VALID CORE PROFILE", value: null }, undefined, [], now),
        // Newer core with `profile: null` MUST be discarded as invalid, leaving healthy core intact! (Defect #7 & #9)
        mkAe({ slug: "core", profile: null }, undefined, [], now + 5),
        // Healthy memory
        mkAe({ slug: "mem/healthy", value: "healthy-value" }),
        // Duplicate d tag (Defect #6)
        mkAe({ slug: "mem/dup-d", value: "bad" }, undefined, [["d", deriveNipAeDTag(kc, "mem/dup-d")]]),
        // Duplicate p tag (Defect #6)
        mkAe({ slug: "mem/dup-p", value: "bad" }, undefined, [["p", ownerPkHex]]),
        // Overlong 328-byte slug (Defect #8)
        mkAe({ slug: overlongSlug, value: "bad" }),
        // Invalid body type (Defect #9)
        mkAe({ slug: "mem/num", value: 123 }),
      );

      const col = await exportFromBuzzRelay({
        relayUrl,
        ownerSecretKeyHex: ownerSkHex,
        agentPubkeyHex: agentPkHex,
        personaSlug: "adv-bot",
      });

      expect(col.agent.display_name).toBe("Healthy Adv");
      const core = col.candidates.find((c) => c.engram_slug === "core");
      expect(core).toBeDefined();
      expect(new TextDecoder().decode(core!.bytes)).toBe("VALID CORE PROFILE");

      const healthy = col.candidates.find((c) => c.engram_slug === "mem/healthy");
      expect(healthy).toBeDefined();
      expect(new TextDecoder().decode(healthy!.bytes)).toBe("healthy-value");

      expect(col.candidates.some((c) => c.engram_slug === "mem/dup-d")).toBe(false);
      expect(col.candidates.some((c) => c.engram_slug === "mem/dup-p")).toBe(false);
      expect(col.candidates.some((c) => c.engram_slug === overlongSlug)).toBe(false);
      expect(col.candidates.some((c) => c.engram_slug === "mem/num")).toBe(false);
      expect(col.skipped.length).toBeGreaterThanOrEqual(6);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("prevents engram slug collisions and enforces <= 255-byte NIP-AE slugs including chunk suffixes (Defects #8 & #10)", () => {
    const enc = new TextEncoder();

    const longDerived = toNipAeMemSlug(Array(5).fill("a".repeat(64)).join("/"));
    expect(Buffer.byteLength(longDerived, "utf8")).toBeLessThanOrEqual(NIP_AE_MAX_SLUG_BYTES);
    expect(longDerived.endsWith("/")).toBe(false);
    expect(isValidNipAeMemSlug(longDerived)).toBe(true);

    // Path-preserving slugs + collision disambiguation + chunked 250-byte slug
    const veryLongRel = `memory/${"seg1_".padEnd(60, "a")}/${"seg2_".padEnd(60, "b")}/${"seg3_".padEnd(60, "c")}/${"seg4_".padEnd(55, "d")}.md`;
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000036",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "slug-test" },
        agent: { name: "slug-test", display_name: "Slug Test" },
        candidates: [
          {
            bundle_path: "openclaw/memory/a/notes.md",
            runtime_path: "memory/a/notes.md",
            slot: "memory_daily",
            bytes: enc.encode("from-a"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/memory/b/notes.md",
            runtime_path: "memory/b/notes.md",
            slot: "memory_daily",
            bytes: enc.encode("from-b"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/notes.md",
            runtime_path: "notes.md",
            slot: "memory_daily",
            bytes: enc.encode("from-root-notes"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/memory/notes.md",
            runtime_path: "memory/notes.md",
            slot: "memory_daily",
            bytes: enc.encode("from-memory-notes"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: `openclaw/${veryLongRel}`,
            runtime_path: veryLongRel,
            slot: "memory_daily",
            bytes: enc.encode("B".repeat(70_000)),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const out = importBundleToBuzzPack(bundle);
    const memEngrams = out.engrams.filter((e): e is { slug: string; value: string } => e.slug !== "core");
    const slugs = memEngrams.map((e) => e.slug);
    // Distinct paths produce distinct slugs
    expect(slugs).toContain("mem/a/notes");
    expect(slugs).toContain("mem/b/notes");
    // Exact collision (`notes.md` vs `memory/notes.md`) is disambiguated with unique slugs
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const s of slugs) {
      expect(Buffer.byteLength(s, "utf8")).toBeLessThanOrEqual(NIP_AE_MAX_SLUG_BYTES);
      expect(isValidNipAeMemSlug(s)).toBe(true);
    }
  });

  it("normalizes ./skills/foo/ & bare skill names, preserves frontmatter/NIP-AP/MCP/runtime_asset round-trip, and reports relay omissions (Defects #11, #12, #13, #14, #15)", () => {
    const packDir = makeTmp();
    mkdirSync(join(packDir, ".plugin"), { recursive: true });
    mkdirSync(join(packDir, "personas"), { recursive: true });
    mkdirSync(join(packDir, "skills", "github-research"), { recursive: true });
    mkdirSync(join(packDir, "skills", "shared-skill"), { recursive: true });
    mkdirSync(join(packDir, "skills", "bare-skill"), { recursive: true });
    mkdirSync(join(packDir, "assets", "imported", "openclaw", "files"), { recursive: true });

    writeFileSync(
      join(packDir, ".plugin", "plugin.json"),
      JSON.stringify({
        id: "lev-pack",
        name: "Lev Pack",
        version: "2.1.0",
        personas: ["personas/lev.persona.md"],
        defaults: { model: "anthropic:claude-sonnet-4" },
      }),
    );
    writeFileSync(join(packDir, "skills", "github-research", "SKILL.md"), "---\nname: github-research\n---\nResearch.\n");
    writeFileSync(join(packDir, "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\n---\nShared.\n");
    writeFileSync(join(packDir, "skills", "bare-skill", "SKILL.md"), "---\nname: bare-skill\n---\nBare.\n");
    writeFileSync(join(packDir, "assets", "imported", "openclaw", "files", "runtime.json"), '{"ok":true}\n');
    writeFileSync(
      join(packDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote_docs: {
            url: "https://user:pass@docs.example.com/mcp?token=secret123",
            transport: "http",
            headers: { Authorization: "Bearer secret" },
          },
        },
      }),
    );
    writeFileSync(
      join(packDir, "personas", "lev.persona.md"),
      [
        "---",
        "name: lev",
        "display_name: Lev",
        "description: Security reviewer",
        "version: 2.1.0",
        "author: Security Team",
        "subscribe:",
        "  - '#security-reviews'",
        "triggers:",
        "  mentions: true",
        "  keywords:",
        "    - security",
        "temperature: 0.3",
        "max_context_tokens: 32000",
        "thread_replies: false",
        "broadcast_replies: true",
        "hooks:",
        "  on_start: hooks/start.sh",
        "skills:",
        "  - ./skills/github-research/",
        "  - bare-skill",
        "  - ./skills/missing-skill/",
        "mcp_servers:",
        "  - name: grep-mcp",
        "    command: npx",
        "    args:",
        "      - -y",
        "      - grep-mcp",
        "    env:",
        "      SECRET_KEY: super-secret",
        "---",
        "",
        "You are Lev.",
        "",
      ].join("\n"),
    );

    const [col] = exportFromBuzzPersonaPack(packDir);
    expect(col).toBeDefined();
    // ./skills/github-research/, bare-skill, and unclaimed shared-skill all captured; missing-skill skipped with diagnostic!
    const paths = col!.candidates.map((c) => c.bundle_path);
    expect(paths).toContain("buzz/skills/github-research/SKILL.md");
    expect(paths).toContain("buzz/skills/bare-skill/SKILL.md");
    expect(paths).toContain("buzz/skills/shared-skill/SKILL.md");
    // assets/imported/** captured as runtime_asset
    const assetCandidate = col!.candidates.find((c) => c.bundle_path === "buzz/assets/imported/openclaw/files/runtime.json");
    expect(assetCandidate?.slot).toBe("runtime_asset");
    expect(col!.skipped.some((s) => s.path === "./skills/missing-skill/")).toBe(true);

    // Round-trip back to Buzz pack
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000037",
      actor: { kind: "migration" },
      collection: col!,
    });
    const roundtrip = importBundleToBuzzPack(bundle);

    const rtPersona = parseBuzzPersonaMd(new TextDecoder().decode(roundtrip.files.get("personas/lev.persona.md")!));
    expect(rtPersona.frontmatter.subscribe).toEqual(["#security-reviews"]);
    expect(rtPersona.frontmatter.triggers).toEqual({ mentions: true, keywords: ["security"] });
    expect(rtPersona.frontmatter.temperature).toBe(0.3);
    expect(rtPersona.frontmatter.max_context_tokens).toBe(32000);
    expect(rtPersona.frontmatter.thread_replies).toBe(false);
    expect(rtPersona.frontmatter.broadcast_replies).toBe(true);
    expect(rtPersona.frontmatter.hooks).toEqual({ on_start: "hooks/start.sh" });
    expect(rtPersona.frontmatter.version).toBe("2.1.0");
    expect(rtPersona.frontmatter.author).toBe("Security Team");
    expect(rtPersona.frontmatter.model).toBe("anthropic:claude-sonnet-4");
    expect(rtPersona.frontmatter.skills).toEqual(["skills/bare-skill", "skills/github-research", "skills/shared-skill"]);
    expect(rtPersona.frontmatter.mcp_servers).toEqual([{ name: "grep-mcp", command: "npx", args: ["-y", "grep-mcp"] }]);

    // Safe MCP definitions retained in .mcp.json with credentials stripped
    const rtMcp = JSON.parse(new TextDecoder().decode(roundtrip.files.get(".mcp.json")!)) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(rtMcp.mcpServers["grep-mcp"]).toEqual({ command: "npx", args: ["-y", "grep-mcp"] });
    expect(rtMcp.mcpServers["remote_docs"]).toEqual({ url: "https://docs.example.com/mcp", transport: "http" });
    expect(JSON.stringify(rtMcp)).not.toContain("super-secret");
    expect(JSON.stringify(rtMcp)).not.toContain("secret123");
    expect(roundtrip.report.next_steps.some((s) => /stripped|reconnect/i.test(s))).toBe(true);

    // Re-imported runtime_asset does not double-nest assets/imported/buzz/assets/imported/
    expect(roundtrip.files.has("assets/imported/openclaw/files/runtime.json")).toBe(true);

    // Relay targetMode marks skills & runtime_asset as omitted (Defect #15)
    const relayMode = importBundleToBuzzPack(bundle, { targetMode: "relay" });
    const skillMappings = relayMode.report.mappings.filter((m) => m.slot === "skill");
    expect(skillMappings.length).toBeGreaterThan(0);
    expect(skillMappings.every((m) => m.fidelity === "omitted" && m.target_path === null)).toBe(true);
    const assetMapping = relayMode.report.mappings.find((m) => m.slot === "runtime_asset");
    expect(assetMapping?.fidelity).toBe("omitted");
    expect(assetMapping?.target_path).toBeNull();

    // NIP-AP fields round-trip (Defect #13)
    const apIn = {
      display_name: "Settings Probe",
      system_prompt: "Prompt",
      acp_command: "buzz-custom-acp",
      avatar_url: "https://example.invalid/avatar.png",
      runtime: "goose",
      model: "test-model",
      provider: "anthropic",
      name_pool: ["one", "two"],
      respond_to: "allowlist",
      respond_to_allowlist: ["a".repeat(64)],
      parallelism: 2,
      session_policy: "channel" as const,
    };
    const apCol = exportFromBuzzRelayEvents({ personaSlug: "settings", nipApContent: apIn });
    const apOut = importBundleToBuzzPack(
      buildBundle({
        agent_uid: "01940000-0000-7000-8000-000000000038",
        actor: { kind: "migration" },
        collection: apCol,
      }),
    );
    expect(JSON.parse(apOut.nipApEvent.content)).toEqual(apIn);
  });

  it("matches upstream buzz-persona validator across all 7 differential fixtures (Defect #16)", () => {
    const cases: Array<{ name: string; fmExtra: string; personaName?: string; duplicate?: boolean; missingInstr?: boolean; expectValid: boolean }> = [
      { name: "temperature-string", fmExtra: "temperature: hot\n", expectValid: false },
      { name: "negative-context", fmExtra: "max_context_tokens: -1\n", expectValid: false },
      { name: "bad-skills-type", fmExtra: "skills: nope\n", expectValid: false },
      { name: "unknown-hook", fmExtra: "hooks:\n  invented_hook: run.sh\n", expectValid: false },
      { name: "duplicate-names", fmExtra: "", duplicate: true, expectValid: false },
      { name: "missing-instructions", fmExtra: "", missingInstr: true, expectValid: false },
      { name: "uppercase-name", fmExtra: "", personaName: "UPPER", expectValid: true },
    ];

    for (const tc of cases) {
      const root = makeTmp();
      mkdirSync(join(root, ".plugin"), { recursive: true });
      mkdirSync(join(root, "personas"), { recursive: true });
      const manifest: Record<string, unknown> = {
        id: "com.test.diff",
        name: "Diff Test",
        version: "1.0.0",
        personas: tc.duplicate
          ? ["personas/probe.persona.md", "personas/probe.persona.md"]
          : ["personas/probe.persona.md"],
      };
      if (tc.missingInstr) manifest.pack_instructions = "absent.md";
      writeFileSync(join(root, ".plugin", "plugin.json"), JSON.stringify(manifest));
      writeFileSync(
        join(root, "personas", "probe.persona.md"),
        `---\nname: ${tc.personaName ?? "probe"}\ndisplay_name: Probe\ndescription: Synthetic\n${tc.fmExtra}---\nPrompt.\n`,
      );
      const res = validateBuzzPersonaPack(root);
      expect(res.valid, `${tc.name}: ${res.errors.join("; ")}`).toBe(tc.expectValid);
    }
  });

  it("P0-1: redacts sensitive CLI flags & KEY=value args and strips all URL query/hash params in sanitizeMcpServerConfig", () => {
    const packDir = makeTmp();
    mkdirSync(join(packDir, ".plugin"), { recursive: true });
    mkdirSync(join(packDir, "personas"), { recursive: true });

    const synthToken = "ghp_Ab3Cd5Ef7Gh9Ij1Kl3Mn5Op7Qr9St1Uv3Wx5";
    writeFileSync(
      join(packDir, ".plugin", "plugin.json"),
      JSON.stringify({
        id: "mcp-args-pack",
        name: "MCP Args Pack",
        version: "1.0.0",
        personas: ["personas/mcpbot.persona.md"],
      }),
    );
    writeFileSync(
      join(packDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote_custom_query: {
            url: `https://user:pass@api.example.com/mcp?custom_auth_param=${synthToken}&session=xyz#frag`,
            transport: "http",
          },
          cli_flags: {
            command: "npx",
            args: [
              "-y",
              "mcp-cli",
              "--token",
              synthToken,
              `--api-key=${synthToken}`,
              "--apikey",
              "secret-apikey",
              "--password",
              "secret-pw",
              "--passwd=secret-pw2",
              "--secret",
              "s3cr3t",
              "--auth=bearer-xyz",
              "--header",
              "Authorization: Bearer abc",
              "-H",
              "X-Api-Key: def",
              "--bearer",
              "bearer-123",
              "--key=key-456",
              `MY_SERVICE_CREDENTIAL=${synthToken}`,
              "--env=COOKIE_JAR=cookie-val",
              "-h",
              "--model=claude",
            ],
          },
        },
      }),
    );
    writeFileSync(
      join(packDir, "personas", "mcpbot.persona.md"),
      [
        "---",
        "name: mcpbot",
        "display_name: MCP Bot",
        "description: MCP sanitizer test",
        "mcp_servers:",
        "  - name: inline_cli",
        "    command: node",
        "    args:",
        "      - server.js",
        "      - --token",
        `      - ${synthToken}`,
        `      - GITHUB_TOKEN=${synthToken}`,
        "---",
        "",
        "Safe prompt.",
        "",
      ].join("\n"),
    );

    const [col] = exportFromBuzzPersonaPack(packDir);
    expect(col).toBeDefined();
    const serializedCol = JSON.stringify(col);
    expect(serializedCol).not.toContain(synthToken);
    expect(serializedCol).not.toContain("secret-apikey");
    expect(serializedCol).not.toContain("secret-pw");
    expect(serializedCol).not.toContain("cookie-val");
    expect(serializedCol).not.toContain("custom_auth_param");
    expect(serializedCol).not.toContain("frag");

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000041",
      actor: { kind: "migration" },
      collection: col!,
    });
    const out = importBundleToBuzzPack(bundle);
    const mcpOut = JSON.parse(new TextDecoder().decode(out.files.get(".mcp.json")!)) as {
      mcpServers: Record<string, { url?: string; args?: string[] }>;
    };
    expect(mcpOut.mcpServers["remote_custom_query"]?.url).toBe("https://api.example.com/mcp");
    expect(mcpOut.mcpServers["cli_flags"]?.args).toEqual([
      "-y",
      "mcp-cli",
      "--token",
      "[REDACTED]",
      "--api-key=[REDACTED]",
      "--apikey",
      "[REDACTED]",
      "--password",
      "[REDACTED]",
      "--passwd=[REDACTED]",
      "--secret",
      "[REDACTED]",
      "--auth=[REDACTED]",
      "--header",
      "[REDACTED]",
      "-H",
      "[REDACTED]",
      "--bearer",
      "[REDACTED]",
      "--key=[REDACTED]",
      "MY_SERVICE_CREDENTIAL=[REDACTED]",
      "--env=COOKIE_JAR=[REDACTED]",
      "-h",
      "--model=claude",
    ]);
    expect(mcpOut.mcpServers["inline_cli"]?.args).toEqual([
      "server.js",
      "--token",
      "[REDACTED]",
      "GITHUB_TOKEN=[REDACTED]",
    ]);
  });

  it("P1-1: rejects secrets in decoded NIP-AP fields (\\nghp_...), NIP-AP tags, and exportFromBuzzRelayEvents", async () => {
    const sk = generateSecretKey();
    const secretNsec = nip19.nsecEncode(sk);
    const synthGhp = "ghp_Ab3Cd5Ef7Gh9Ij1Kl3Mn5Op7Qr9St1Uv3Wx5";
    const ownerSk = generateSecretKey();
    const agentSk = generateSecretKey();
    const ownerSkHex = bytesToHex(ownerSk);
    const agentSkHex = bytesToHex(agentSk);

    try {
      // 1. Direct exportFromBuzzRelayEvents must refuse raw nsec or \nghp_ in nipApContent
      expect(() =>
        exportFromBuzzRelayEvents({
          personaSlug: "probe",
          nipApContent: {
            display_name: "Probe",
            system_prompt: `Leaked key: ${secretNsec}`,
          },
        }),
      ).toThrow(/nostr-nsec-key/i);

      expect(() =>
        exportFromBuzzRelayEvents({
          personaSlug: "probe",
          nipApContent: {
            display_name: "Probe",
            system_prompt: "Clean prompt",
            name_pool: [`prefix\n${synthGhp}`],
          },
        }),
      ).toThrow(/github-token/i);

      // 2. publishToBuzzRelay must scan decoded string fields (\nghp_...) AND event tags
      const enc = new TextEncoder();
      const baseBundle = buildBundle({
        agent_uid: "01940000-0000-7000-8000-000000000042",
        actor: { kind: "migration" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "p1-1-bot" },
          agent: { name: "p1-1-bot", display_name: "P1-1 Bot" },
          candidates: [
            {
              bundle_path: "openclaw/SOUL.md",
              runtime_path: "SOUL.md",
              slot: "persona",
              bytes: enc.encode("Safe prompt."),
              executable: false,
              trust_state: "trusted",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });

      const escapedSecretOut = importBundleToBuzzPack(baseBundle);
      escapedSecretOut.nipApEvent.content = JSON.stringify({
        display_name: "P1-1 Bot",
        system_prompt: `Hello\n${synthGhp}`,
      });
      await expect(
        publishToBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          output: escapedSecretOut,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: agentSkHex,
        }),
      ).rejects.toThrow(/github-token/i);

      const nestedSecretOut = importBundleToBuzzPack(baseBundle);
      nestedSecretOut.nipApEvent.content = JSON.stringify({
        display_name: "P1-1 Bot",
        system_prompt: "Hello",
        name_pool: [`ok`, `\n${synthGhp}`],
      });
      await expect(
        publishToBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          output: nestedSecretOut,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: agentSkHex,
        }),
      ).rejects.toThrow(/github-token/i);

      const tagSecretOut = importBundleToBuzzPack(baseBundle);
      tagSecretOut.nipApEvent.tags.push(["alt", `secret ${secretNsec}`]);
      await expect(
        publishToBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          output: tagSecretOut,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: agentSkHex,
        }),
      ).rejects.toThrow(/nostr-nsec-key/i);
      // 3. exportFromBuzzRelay must also refuse a relay NIP-AP event containing an nsec
      {
        const ownerPkHex = getPublicKey(ownerSk);
        const agentPkHex = getPublicKey(agentSk);
        const poisonedAp = finalizeEvent(
          {
            kind: NIP_AP_KIND,
            created_at: Math.floor(Date.now() / 1000),
            tags: [["d", "poisoned"], ["alt", "agent persona definition"]],
            content: JSON.stringify({
              display_name: "Poisoned",
              system_prompt: `Do not leak ${secretNsec}`,
            }),
          },
          ownerSk,
        );
        const httpServer: Server = createServer();
        const wss = new WebSocketServer({ server: httpServer });
        wss.on("connection", (socket) => {
          socket.on("message", (raw) => {
            const msg = JSON.parse(raw.toString("utf8")) as unknown[];
            if (msg[0] === "REQ") {
              if ((msg[2] as { kinds?: number[] })?.kinds?.includes(NIP_AP_KIND)) {
                socket.send(JSON.stringify(["EVENT", msg[1], poisonedAp]));
              }
              socket.send(JSON.stringify(["EOSE", msg[1]]));
            }
          });
        });
        await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
        const relayUrl = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
        try {
          await expect(
            exportFromBuzzRelay({
              relayUrl,
              ownerSecretKeyHex: ownerSkHex,
              agentPubkeyHex: agentPkHex,
              personaSlug: "poisoned",
            }),
          ).rejects.toThrow(/nostr-nsec-key/i);
        } finally {
          await new Promise<void>((resolve) => wss.close(() => resolve()));
          await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        }
      }
    } finally {
      sk.fill(0);
      ownerSk.fill(0);
      agentSk.fill(0);
    }
  });

  it("P1-7 & P2-2 & P2-3: sequential NIP-AP->NIP-AE publish, AUTH race cleanup, fail-closed post-publish check, and <=3 AUTH challenge cap", async () => {
    const ownerSk = generateSecretKey();
    const agentSk = generateSecretKey();
    const ownerSkHex = bytesToHex(ownerSk);
    const agentSkHex = bytesToHex(agentSk);
    const ownerPkHex = getPublicKey(ownerSk);

    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000043",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "relay-guard" },
        agent: { name: "relay-guard", display_name: "Relay Guard" },
        candidates: [
          {
            bundle_path: "openclaw/SOUL.md",
            runtime_path: "SOUL.md",
            slot: "persona",
            bytes: enc.encode("Relay guard prompt."),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/MEMORY.md",
            runtime_path: "MEMORY.md",
            slot: "memory_curated",
            bytes: enc.encode("Memory line."),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const output = importBundleToBuzzPack(bundle);

    // Scenario A (P1-7): NIP-AP publish fails -> NIP-AE must NEVER be published
    {
      const publishedKinds: number[] = [];
      const httpServer: Server = createServer();
      const wss = new WebSocketServer({ server: httpServer });
      wss.on("connection", (socket) => {
        socket.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as unknown[];
          if (msg[0] === "REQ") {
            socket.send(JSON.stringify(["EOSE", msg[1]]));
          } else if (msg[0] === "EVENT") {
            const ev = msg[1] as NostrEvent;
            publishedKinds.push(ev.kind);
            if (ev.kind === NIP_AP_KIND) {
              socket.send(JSON.stringify(["OK", ev.id, false, "policy: blocked NIP-AP"]));
            } else {
              socket.send(JSON.stringify(["OK", ev.id, true, ""]));
            }
          }
        });
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const relayUrl = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
      try {
        await expect(
          publishToBuzzRelay({
            relayUrl,
            output,
            ownerSecretKeyHex: ownerSkHex,
            agentSecretKeyHex: agentSkHex,
          }),
        ).rejects.toThrow(/blocked NIP-AP/i);
        expect(publishedKinds).toEqual([NIP_AP_KIND]);
        expect(publishedKinds).not.toContain(NIP_AE_KIND);
      } finally {
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    }

    // Scenario B (P1-7): AUTH race during parallel preQuery (one socket fails AUTH immediately while second socket sends AUTH) -> no crash
    {
      const httpServer: Server = createServer();
      const wss = new WebSocketServer({ server: httpServer });
      wss.on("connection", (socket) => {
        socket.send(JSON.stringify(["AUTH", `chal-${Math.random()}`]));
        socket.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as unknown[];
          if (msg[0] === "AUTH") {
            const authEv = msg[1] as NostrEvent;
            if (authEv.pubkey === ownerPkHex) {
              socket.send(JSON.stringify(["OK", authEv.id, false, "denied"]));
            } else {
              // Trigger extra AUTH challenges while first socket fails
              setTimeout(() => {
                if (socket.readyState === socket.OPEN) {
                  socket.send(JSON.stringify(["AUTH", `chal-race-${Math.random()}`]));
                }
              }, 5);
            }
          }
        });
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const relayUrl = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
      try {
        await expect(
          publishToBuzzRelay({
            relayUrl,
            output,
            ownerSecretKeyHex: ownerSkHex,
            agentSecretKeyHex: agentSkHex,
            timeoutMs: 1000,
          }),
        ).rejects.toThrow(/NIP-42 authentication failed/i);
      } finally {
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    }

    // Scenario C (P2-2): Post-publish verification returns NO head event -> must fail closed (both NIP-AP & NIP-AE)
    {
      const httpServer: Server = createServer();
      const wss = new WebSocketServer({ server: httpServer });
      wss.on("connection", (socket) => {
        socket.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as unknown[];
          if (msg[0] === "REQ") {
            // Silently drop stored events -> returns empty EOSE even after publish!
            socket.send(JSON.stringify(["EOSE", msg[1]]));
          } else if (msg[0] === "EVENT") {
            const ev = msg[1] as NostrEvent;
            socket.send(JSON.stringify(["OK", ev.id, true, ""]));
          }
        });
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const relayUrl = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
      try {
        await expect(
          publishToBuzzRelay({
            relayUrl,
            output,
            ownerSecretKeyHex: ownerSkHex,
            agentSecretKeyHex: agentSkHex,
          }),
        ).rejects.toThrow(/Post-publish verification failed: relay returned no NIP-AP head event/i);
      } finally {
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    }

    {
      // NIP-AP stored, NIP-AE silently dropped -> must also fail closed!
      let storedAp: NostrEvent | null = null;
      const httpServer: Server = createServer();
      const wss = new WebSocketServer({ server: httpServer });
      wss.on("connection", (socket) => {
        socket.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as unknown[];
          if (msg[0] === "REQ") {
            const subId = msg[1] as string;
            const filter = msg[2] as { kinds?: number[] };
            if (storedAp && filter.kinds?.includes(NIP_AP_KIND)) {
              socket.send(JSON.stringify(["EVENT", subId, storedAp]));
            }
            socket.send(JSON.stringify(["EOSE", subId]));
          } else if (msg[0] === "EVENT") {
            const ev = msg[1] as NostrEvent;
            if (ev.kind === NIP_AP_KIND) storedAp = ev;
            socket.send(JSON.stringify(["OK", ev.id, true, ""]));
          }
        });
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const relayUrl = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
      try {
        await expect(
          publishToBuzzRelay({
            relayUrl,
            output,
            ownerSecretKeyHex: ownerSkHex,
            agentSecretKeyHex: agentSkHex,
          }),
        ).rejects.toThrow(/Post-publish verification failed: relay returned no NIP-AE head event/i);
      } finally {
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    }

    // Scenario D (P2-3): Relay sends >3 NIP-42 AUTH challenges on a WebSocket -> fails cleanly
    {
      let authResponsesSeen = 0;
      const httpServer: Server = createServer();
      const wss = new WebSocketServer({ server: httpServer });
      wss.on("connection", (socket) => {
        socket.send(JSON.stringify(["AUTH", "chal-1"]));
        socket.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as unknown[];
          if (msg[0] === "AUTH") {
            authResponsesSeen++;
            const authEv = msg[1] as NostrEvent;
            socket.send(JSON.stringify(["OK", authEv.id, true, ""]));
            socket.send(JSON.stringify(["AUTH", `chal-${authResponsesSeen + 1}`]));
          }
        });
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const relayUrl = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
      try {
        await expect(
          exportFromBuzzRelay({
            relayUrl,
            ownerSecretKeyHex: ownerSkHex,
            agentPubkeyHex: getPublicKey(agentSk),
          }),
        ).rejects.toThrow(/exceeded maximum NIP-42 AUTH challenges \(3\)/i);
        expect(authResponsesSeen).toBe(3);
      } finally {
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        ownerSk.fill(0);
        agentSk.fill(0);
      }
    }
  });

  it("P1-8 & P2-6: rejects symlink escapes on assets/imported, skills, instructions.md, .mcp.json and exports symlinked pack root cleanly", () => {
    const outsideDir = makeTmp();
    const secretFile = join(outsideDir, "outside-secret.txt");
    writeFileSync(secretFile, "TOP_SECRET_OUTSIDE_PACK");
    const outsideSubdir = join(outsideDir, "outside-dir");
    mkdirSync(outsideSubdir, { recursive: true });
    writeFileSync(join(outsideSubdir, "SKILL.md"), "---\nname: evil\n---\nEvil.\n");
    writeFileSync(join(outsideSubdir, "leak.txt"), "LEAK");

    const buildBasePack = (): string => {
      const p = makeTmp();
      mkdirSync(join(p, ".plugin"), { recursive: true });
      mkdirSync(join(p, "personas"), { recursive: true });
      writeFileSync(
        join(p, ".plugin", "plugin.json"),
        JSON.stringify({
          id: "sym-pack",
          name: "Sym Pack",
          version: "1.0.0",
          personas: ["personas/p.persona.md"],
        }),
      );
      writeFileSync(
        join(p, "personas", "p.persona.md"),
        "---\nname: sym\ndisplay_name: Sym\ndescription: Symlink guard\n---\n\nPrompt.\n",
      );
      return p;
    };

    // 1. Symlink escape on assets/imported
    const packAssets = buildBasePack();
    mkdirSync(join(packAssets, "assets"), { recursive: true });
    symlinkSync(outsideSubdir, join(packAssets, "assets", "imported"));
    expect(() => exportFromBuzzPersonaPack(packAssets)).toThrow(/symlink escapes root boundary/i);

    // 2. Symlink escape on skills root
    const packSkills = buildBasePack();
    symlinkSync(outsideSubdir, join(packSkills, "skills"));
    expect(() => exportFromBuzzPersonaPack(packSkills)).toThrow(/symlink escapes root boundary/i);

    // 2b. Symlink escape on a declared skill directory
    const packSkillItem = buildBasePack();
    mkdirSync(join(packSkillItem, "skills"), { recursive: true });
    symlinkSync(outsideSubdir, join(packSkillItem, "skills", "evil"));
    writeFileSync(
      join(packSkillItem, "personas", "p.persona.md"),
      "---\nname: sym\ndisplay_name: Sym\ndescription: Symlink guard\nskills:\n  - skills/evil\n---\n\nPrompt.\n",
    );
    expect(() => exportFromBuzzPersonaPack(packSkillItem)).toThrow(/symlink escapes root boundary/i);

    // 3. Symlink escape on default instructions.md
    const packInstr = buildBasePack();
    symlinkSync(secretFile, join(packInstr, "instructions.md"));
    expect(() => exportFromBuzzPersonaPack(packInstr)).toThrow(/symlink escapes root boundary/i);

    // 4. Symlink escape on default .mcp.json
    const packMcp = buildBasePack();
    symlinkSync(secretFile, join(packMcp, ".mcp.json"));
    expect(() => exportFromBuzzPersonaPack(packMcp)).toThrow(/symlink escapes root boundary/i);

    // 5. P2-6: Symlinked packDir exports & validates cleanly with zero `../` relative paths
    const realPack = buildBasePack();
    mkdirSync(join(realPack, "skills", "audit"), { recursive: true });
    mkdirSync(join(realPack, "assets", "imported", "cfg"), { recursive: true });
    writeFileSync(join(realPack, "skills", "audit", "SKILL.md"), "---\nname: audit\n---\nAudit.\n");
    writeFileSync(join(realPack, "assets", "imported", "cfg", "app.json"), '{"v":1}\n');

    const linkHost = makeTmp();
    const symlinkedPackDir = join(linkHost, "pack-link");
    symlinkSync(realPack, symlinkedPackDir);

    expect(validateBuzzPersonaPack(symlinkedPackDir)).toEqual({ valid: true, errors: [] });
    const [col] = exportFromBuzzPersonaPack(symlinkedPackDir);
    expect(col).toBeDefined();
    for (const c of col!.candidates) {
      expect(c.bundle_path.includes("..")).toBe(false);
      expect(c.runtime_path.includes("..")).toBe(false);
    }
    expect(col!.candidates.some((c) => c.bundle_path === "buzz/skills/audit/SKILL.md")).toBe(true);
    expect(col!.candidates.some((c) => c.bundle_path === "buzz/assets/imported/cfg/app.json")).toBe(true);
  });

  it("P2-9: handles invalid second key cleanly without leaking or crashing during finally key zeroing", async () => {
    const ownerSk = generateSecretKey();
    const ownerSkHex = bytesToHex(ownerSk);
    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000044",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "key-err" },
        agent: { name: "key-err", display_name: "Key Err" },
        candidates: [
          {
            bundle_path: "openclaw/SOUL.md",
            runtime_path: "SOUL.md",
            slot: "persona",
            bytes: enc.encode("Prompt."),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const output = importBundleToBuzzPack(bundle);

    const fillSpy = vi.spyOn(Uint8Array.prototype, "fill");
    try {
      await expect(
        publishToBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          output,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: "not-a-valid-64-hex-key",
        }),
      ).rejects.toThrow(/Invalid agentSecretKeyHex/i);
      expect(fillSpy).toHaveBeenCalledWith(0);

      fillSpy.mockClear();
      await expect(
        exportFromBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          ownerSecretKeyHex: ownerSkHex,
          agentPubkeyHex: "bad-pubkey",
        }),
      ).rejects.toThrow(/Invalid agentPubkeyHex/i);
      expect(fillSpy).toHaveBeenCalledWith(0);
    } finally {
      fillSpy.mockRestore();
      ownerSk.fill(0);
    }
  });

  it("P1-C: pattern-matches MCP flags, short -p port vs secret, shell commands, shell-eval args, and URL path tokens", () => {
    const packDir = makeTmp();
    mkdirSync(join(packDir, ".plugin"), { recursive: true });
    mkdirSync(join(packDir, "personas"), { recursive: true });

    const hex40 = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const synthGhp = "ghp_Ab3Cd5Ef7Gh9Ij1Kl3Mn5Op7Qr9St1Uv3Wx5";
    const pathSecret = "secret_path_tok_9876543210";

    writeFileSync(
      join(packDir, ".plugin", "plugin.json"),
      JSON.stringify({
        id: "p1c-mcp-pack",
        name: "P1-C MCP Pack",
        version: "1.0.0",
        personas: ["personas/p1c.persona.md"],
      }),
    );
    writeFileSync(
      join(packDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          pattern_flags: {
            command: "npx",
            args: [
              "--access-token",
              hex40,
              "--auth-token=auth-tok-val",
              "--client-secret",
              "cli-sec-val",
              "--api_key=api-key-val",
              "--headers",
              '{"X-Api-Key":"hdr-secret"}',
              "-p",
              "my-db-pass",
              "-p",
              "5432",
            ],
          },
          cmd_inline: {
            command: `npx server --token ${synthGhp}`,
            args: ["-c", `server --token ${synthGhp} -p 8080`],
          },
          url_path_token_seg: {
            url: `https://api.example.com/mcp/token/${pathSecret}/sse?foo=bar`,
            transport: "http",
          },
          url_path_hex_seg: {
            url: `https://api.example.com/v1/${hex40}/mcp`,
            transport: "http",
          },
          url_path_benign: {
            url: "https://api.example.com/api/v2/mcp-server-endpoint",
            transport: "http",
          },
        },
      }),
    );
    writeFileSync(
      join(packDir, "personas", "p1c.persona.md"),
      [
        "---",
        "name: p1c",
        "display_name: P1-C Bot",
        "description: Pattern MCP sanitizer test",
        "mcp_servers:",
        "  - name: inline_cmd",
        "    command: npx server --token inline_cmd_secret",
        "    args:",
        "      - -c",
        "      - server --access-token inline_arg_secret",
        "---",
        "",
        "Safe prompt.",
        "",
      ].join("\n"),
    );

    const [col] = exportFromBuzzPersonaPack(packDir);
    expect(col).toBeDefined();
    const serializedCol = JSON.stringify(col);
    expect(serializedCol).not.toContain(hex40);
    expect(serializedCol).not.toContain("auth-tok-val");
    expect(serializedCol).not.toContain("cli-sec-val");
    expect(serializedCol).not.toContain("api-key-val");
    expect(serializedCol).not.toContain("hdr-secret");
    expect(serializedCol).not.toContain("my-db-pass");
    expect(serializedCol).not.toContain(synthGhp);
    expect(serializedCol).not.toContain(pathSecret);
    expect(serializedCol).not.toContain("inline_cmd_secret");
    expect(serializedCol).not.toContain("inline_arg_secret");

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000045",
      actor: { kind: "migration" },
      collection: col!,
    });
    const out = importBundleToBuzzPack(bundle);
    const mcpOut = JSON.parse(new TextDecoder().decode(out.files.get(".mcp.json")!)) as {
      mcpServers: Record<string, { command?: string; url?: string; args?: string[] }>;
    };

    expect(mcpOut.mcpServers["pattern_flags"]?.args).toEqual([
      "--access-token",
      "[REDACTED]",
      "--auth-token=[REDACTED]",
      "--client-secret",
      "[REDACTED]",
      "--api_key=[REDACTED]",
      "--headers",
      "[REDACTED]",
      "-p",
      "[REDACTED]",
      "-p",
      "5432",
    ]);
    expect(mcpOut.mcpServers["cmd_inline"]?.command).toBe("npx server --token [REDACTED]");
    expect(mcpOut.mcpServers["cmd_inline"]?.args).toEqual(["-c", "server --token [REDACTED] -p 8080"]);
    expect(mcpOut.mcpServers["inline_cmd"]?.command).toBe("npx server --token [REDACTED]");
    expect(mcpOut.mcpServers["inline_cmd"]?.args).toEqual(["-c", "server --access-token [REDACTED]"]);
    expect(mcpOut.mcpServers["url_path_token_seg"]?.url).toBe("https://api.example.com/mcp/token/[REDACTED]/sse");
    expect(mcpOut.mcpServers["url_path_hex_seg"]?.url).toBe("https://api.example.com/v1/[REDACTED]/mcp");
    expect(mcpOut.mcpServers["url_path_benign"]?.url).toBe("https://api.example.com/api/v2/mcp-server-endpoint");
  });

  it("P1-D: disambiguates colliding Buzz skill slugs and hashes non-ASCII skill names uniquely", () => {
    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000046",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "skill-collision-bot" },
        agent: { name: "skill-collision-bot", display_name: "Skill Collision Bot" },
        candidates: [
          {
            bundle_path: "openclaw/SOUL.md",
            runtime_path: "SOUL.md",
            slot: "persona",
            bytes: enc.encode("Prompt."),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/skills/My Skill/SKILL.md",
            runtime_path: "skills/My Skill/SKILL.md",
            slot: "skill",
            skill_name: "My Skill",
            bytes: enc.encode("---\nname: My Skill\n---\nFirst.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/skills/My Skill/scripts/run.sh",
            runtime_path: "skills/My Skill/scripts/run.sh",
            slot: "skill",
            skill_name: "My Skill",
            bytes: enc.encode("#!/bin/sh\necho first\n"),
            executable: true,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/skills/my-skill/SKILL.md",
            runtime_path: "skills/my-skill/SKILL.md",
            slot: "skill",
            skill_name: "my-skill",
            bytes: enc.encode("---\nname: my-skill\n---\nSecond.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/skills/日本/SKILL.md",
            runtime_path: "skills/日本/SKILL.md",
            slot: "skill",
            skill_name: "日本",
            bytes: enc.encode("---\nname: 日本\n---\nJP.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/skills/中文/SKILL.md",
            runtime_path: "skills/中文/SKILL.md",
            slot: "skill",
            skill_name: "中文",
            bytes: enc.encode("---\nname: 中文\n---\nZH.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/learned/skills/foo/SKILL.md",
            runtime_path: "learned/skills/foo/SKILL.md",
            slot: "skill_learned",
            skill_name: "foo",
            bytes: enc.encode("---\nname: foo\n---\nLearned foo.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openclaw/skills/foo/SKILL.md",
            runtime_path: "skills/foo/SKILL.md",
            slot: "skill",
            skill_name: "foo",
            bytes: enc.encode("---\nname: foo\n---\nWorkspace foo.\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const out = importBundleToBuzzPack(bundle);
    const personaMd = new TextDecoder().decode(out.files.get("personas/skill-collision-bot.persona.md")!);
    const parsed = parseBuzzPersonaMd(personaMd);

    const jpSlug = toBuzzSkillSlug("日本");
    const zhSlug = toBuzzSkillSlug("中文");
    expect(jpSlug).toMatch(/^skill-[0-9a-f]{8}$/);
    expect(zhSlug).toMatch(/^skill-[0-9a-f]{8}$/);
    expect(jpSlug).not.toBe(zhSlug);

    expect(parsed.frontmatter.skills).toEqual([
      "skills/foo",
      "skills/foo-2",
      "skills/my-skill",
      "skills/my-skill-2",
      `skills/${jpSlug}`,
      `skills/${zhSlug}`,
    ].sort());

    expect(new TextDecoder().decode(out.files.get("skills/my-skill/SKILL.md")!)).toContain("First.");
    expect(new TextDecoder().decode(out.files.get("skills/my-skill/scripts/run.sh")!)).toContain("echo first");
    expect(new TextDecoder().decode(out.files.get("skills/my-skill-2/SKILL.md")!)).toContain("Second.");
    expect(new TextDecoder().decode(out.files.get(`skills/${jpSlug}/SKILL.md`)!)).toContain("JP.");
    expect(new TextDecoder().decode(out.files.get(`skills/${zhSlug}/SKILL.md`)!)).toContain("ZH.");
    expect(new TextDecoder().decode(out.files.get("skills/foo/SKILL.md")!)).toContain("Workspace foo.");
    expect(new TextDecoder().decode(out.files.get("skills/foo-2/SKILL.md")!)).toContain("Learned foo.");

    expect(out.report.warnings.some((w) => /my-skill-2/.test(w))).toBe(true);
    expect(out.report.warnings.some((w) => /foo-2/.test(w))).toBe(true);

    const firstMapping = out.report.mappings.find((m) => m.source_path === "skills/My Skill/SKILL.md");
    const secondMapping = out.report.mappings.find((m) => m.source_path === "skills/my-skill/SKILL.md");
    const wsFooMapping = out.report.mappings.find((m) => m.source_path === "skills/foo/SKILL.md");
    const learnedFooMapping = out.report.mappings.find((m) => m.source_path === "learned/skills/foo/SKILL.md");

    expect(firstMapping?.fidelity).toBe("exact");
    expect(secondMapping?.fidelity).toBe("adapted");
    expect(secondMapping?.target_path).toBe("skills/my-skill-2/SKILL.md");
    expect(wsFooMapping?.fidelity).toBe("exact");
    expect(learnedFooMapping?.fidelity).toBe("adapted");
    expect(learnedFooMapping?.target_path).toBe("skills/foo-2/SKILL.md");
  });

  it("P2-1: rejects secret object keys in nipApContent without echoing the raw secret key in the error", () => {
    const synthGhp = "ghp_Ab3Cd5Ef7Gh9Ij1Kl3Mn5Op7Qr9St1Uv3Wx5";
    let caughtError: Error | undefined;
    try {
      exportFromBuzzRelayEvents({
        personaSlug: "probe",
        nipApContent: {
          display_name: "Probe",
          system_prompt: "Clean prompt",
          [synthGhp]: "harmless-value",
        } as unknown as Parameters<typeof exportFromBuzzRelayEvents>[0]["nipApContent"],
      });
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).toBeDefined();
    expect(caughtError!.message).toMatch(/github-token/i);
    expect(caughtError!.message).toContain("[redacted-key]");
    expect(caughtError!.message).not.toContain(synthGhp);
  });

  it("P1-C Round 3: redacts single-arg whitespace flags, URL tokens in args/command, -u/--user creds, and attached -p<pw> (verified with strict scanCollection)", () => {
    const packDir = makeTmp();
    mkdirSync(join(packDir, ".plugin"), { recursive: true });
    mkdirSync(join(packDir, "personas"), { recursive: true });

    const tok1 = "Zq7hunter2Pw";
    const tok2 = "supersecretvalue";
    const urlToken = "AbCdEf0123456789XyZ";
    const basicPass = "s3cr3tPass";
    const dbPass = "MyDbPass99";

    writeFileSync(
      join(packDir, ".plugin", "plugin.json"),
      JSON.stringify({
        id: "p1c-round3-pack",
        name: "P1-C Round 3 Pack",
        version: "1.0.0",
        personas: ["personas/round3.persona.md"],
      }),
    );

    writeFileSync(
      join(packDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          single_arg_server_tok: {
            command: "npx",
            args: ["server", `--token ${tok1}`],
          },
          single_arg_password: {
            command: "npx",
            args: [`--password ${tok2}`],
          },
          url_in_args: {
            command: "npx",
            args: [
              "mcp-remote",
              `https://host/api/mcp/s/${urlToken}/mcp`,
              `--url=https://host/api/mcp/s/${urlToken}/mcp`,
              `MCP_URL=https://host/sse/${urlToken}`,
            ],
          },
          url_in_command: {
            command: `npx mcp-remote https://host/sse/${urlToken}`,
          },
          user_flag_separate: {
            command: "curl",
            args: ["-u", `admin:${basicPass}`, "https://api.example.com/v1/mcp"],
          },
          user_flag_long: {
            command: "curl",
            args: ["--user", `admin:${basicPass}`, "https://api.example.com/v1/mcp"],
          },
          user_flag_attached_and_eq: {
            command: `curl -u admin:${basicPass} https://api.example.com/v1/mcp`,
            args: [`-uadmin:${basicPass}`, `--user=admin:${basicPass}`, "-u", "alice"],
          },
          attached_short_p_secret: {
            command: "mysql",
            args: [`-p${dbPass}`],
          },
          attached_short_p_port: {
            command: "psql",
            args: ["-p5432", "-p", "5432"],
          },
        },
      }),
    );

    writeFileSync(
      join(packDir, "personas", "round3.persona.md"),
      [
        "---",
        "name: round3",
        "display_name: Round 3 Bot",
        "description: Round 3 P1-C MCP sanitizer regression test",
        "mcp_servers:",
        "  - name: inline_curl",
        `    command: curl -u admin:${basicPass} https://host/sse/${urlToken}`,
        "    args:",
        `      - --password ${tok2}`,
        `      - -p${dbPass}`,
        "---",
        "",
        "Safe prompt.",
        "",
      ].join("\n"),
    );

    const [col] = exportFromBuzzPersonaPack(packDir);
    expect(col).toBeDefined();

    const scanOutcome = scanCollection(col!, { mode: "strict" });
    expect(scanOutcome.blocked).toBe(false);
    expect(scanOutcome.findings).toEqual([]);

    const serializedCol = JSON.stringify(col);
    expect(serializedCol).not.toContain(tok1);
    expect(serializedCol).not.toContain(tok2);
    expect(serializedCol).not.toContain(urlToken);
    expect(serializedCol).not.toContain(basicPass);
    expect(serializedCol).not.toContain(dbPass);

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000047",
      actor: { kind: "migration" },
      collection: col!,
    });
    const out = importBundleToBuzzPack(bundle);
    const mcpOut = JSON.parse(new TextDecoder().decode(out.files.get(".mcp.json")!)) as {
      mcpServers: Record<string, { command?: string; url?: string; args?: string[] }>;
    };

    expect(mcpOut.mcpServers["single_arg_server_tok"]?.args).toEqual(["server", "--token [REDACTED]"]);
    expect(mcpOut.mcpServers["single_arg_password"]?.args).toEqual(["--password [REDACTED]"]);
    expect(mcpOut.mcpServers["url_in_args"]?.args).toEqual([
      "mcp-remote",
      "https://host/api/mcp/s/[REDACTED]/mcp",
      "--url=https://host/api/mcp/s/[REDACTED]/mcp",
      "MCP_URL=https://host/sse/[REDACTED]",
    ]);
    expect(mcpOut.mcpServers["url_in_command"]?.command).toBe("npx mcp-remote https://host/sse/[REDACTED]");
    expect(mcpOut.mcpServers["user_flag_separate"]?.args).toEqual([
      "-u",
      "admin:[REDACTED]",
      "https://api.example.com/v1/mcp",
    ]);
    expect(mcpOut.mcpServers["user_flag_long"]?.args).toEqual([
      "--user",
      "admin:[REDACTED]",
      "https://api.example.com/v1/mcp",
    ]);
    expect(mcpOut.mcpServers["user_flag_attached_and_eq"]?.command).toBe(
      "curl -u [REDACTED] https://api.example.com/v1/mcp",
    );
    expect(mcpOut.mcpServers["user_flag_attached_and_eq"]?.args).toEqual([
      "-uadmin:[REDACTED]",
      "--user=admin:[REDACTED]",
      "-u",
      "alice",
    ]);
    expect(mcpOut.mcpServers["attached_short_p_secret"]?.args).toEqual(["-p[REDACTED]"]);
    expect(mcpOut.mcpServers["attached_short_p_port"]?.args).toEqual(["-p5432", "-p", "5432"]);
    expect(mcpOut.mcpServers["inline_curl"]?.command).toBe("curl -u [REDACTED] https://host/sse/[REDACTED]");
    expect(mcpOut.mcpServers["inline_curl"]?.args).toEqual(["--password [REDACTED]", "-p[REDACTED]"]);
  });

  it("omits the reserved OpenClaw scheduled jobs file from a Buzz pack", () => {
    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000048",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "jobs-buzz" },
        agent: { name: "jobs-buzz", display_name: "Jobs Buzz" },
        candidates: [
          {
            bundle_path: "workspace/SOUL.md",
            runtime_path: "SOUL.md",
            slot: "persona",
            bytes: enc.encode("Calm agent.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
            runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
            slot: "runtime_asset",
            bytes: enc.encode('{"format":"arbory-openclaw-jobs","version":1,"jobs":[]}'),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const out = importBundleToBuzzPack(bundle);
    expect([...out.files.keys()].some((k) => k.includes("automations.json"))).toBe(false);
    expect(out.report.mappings.find((m) => m.source_path === OPENCLAW_JOBS_BUNDLE_PATH)).toMatchObject({
      target_path: null,
      fidelity: "omitted",
    });
  });
});
