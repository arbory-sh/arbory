import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import {
  buildBundle,
  createMigrationReport,
  verifyBundleManifest,
  withoutUntrustedFiles,
  type AgentMetadata,
  type BundleManifest,
  type CollectedCandidateFile,
  type FileSlot,
  type RuntimeKind,
  type SnapshotStatus,
  type TrustState,
} from "./index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATION_SCHEMA_PATH = join(HERE, "..", "spec", "migration-report-v0.1.schema.json");
const enc = new TextEncoder();

function makeManifest(options: {
  runtime?: RuntimeKind;
  status?: SnapshotStatus;
  agent?: AgentMetadata & Record<string, unknown>;
  files: Array<{
    bundle_path: string;
    runtime_path: string;
    slot: FileSlot;
    trust_state: TrustState;
    content?: string;
    engram_slug?: string;
  }>;
}): BundleManifest {
  const candidates: CollectedCandidateFile[] = options.files.map((f) => ({
    bundle_path: f.bundle_path,
    runtime_path: f.runtime_path,
    slot: f.slot,
    bytes: enc.encode(f.content ?? `content-of-${f.runtime_path}`),
    executable: false,
    trust_state: f.trust_state,
    ...(f.engram_slug ? { engram_slug: f.engram_slug } : {}),
  }));
  return buildBundle({
    agent_uid: "01940000-0000-7000-8000-00000000beef",
    snapshot_id: "01940000-0000-7000-8000-00000000cafe",
    created_at: "2026-01-01T00:00:00.000Z",
    status: options.status ?? "complete",
    actor: { kind: "cli" },
    collection: {
      source: { runtime: options.runtime ?? "openclaw", runtime_agent_id: "agent-alpha" },
      agent: (options.agent ?? { name: "agent-alpha", display_name: "Alpha" }) as AgentMetadata,
      candidates,
      skipped: [],
      unrestorable: [],
    },
  }).manifest;
}

function makeReportValidator() {
  const ajv = new Ajv2020({ allErrors: true });
  addFormats(ajv);
  const schema = JSON.parse(readFileSync(MIGRATION_SCHEMA_PATH, "utf8")) as object;
  return ajv.compile(schema);
}

describe("withoutUntrustedFiles", () => {
  it("returns input manifest unchanged when nothing is quarantined or unknown", () => {
    const manifest = makeManifest({
      status: "incomplete_secret_blocked",
      files: [
        { bundle_path: "workspace/AGENTS.md", runtime_path: "AGENTS.md", slot: "instructions", trust_state: "trusted" },
        { bundle_path: "workspace/MEMORY.md", runtime_path: "MEMORY.md", slot: "memory_curated", trust_state: "trusted" },
      ],
    });
    const res = withoutUntrustedFiles(manifest);
    expect(res.manifest).toBe(manifest);
    expect(res.leftOut).toEqual([]);
    expect(res.unknown).toEqual([]);
    expect(res.mappings).toEqual([]);
    expect(res.warnings).toEqual(verifyBundleManifest(manifest).warnings);
  });

  it("drops quarantined files, preserves incomplete_secret_blocked warning, drops old quarantine warning, and reports unknown files", () => {
    const secretSentinel = "SENTINEL_QUARANTINED_TEXT_9911";
    const manifest = makeManifest({
      status: "incomplete_secret_blocked",
      files: [
        { bundle_path: "workspace/AGENTS.md", runtime_path: "AGENTS.md", slot: "instructions", trust_state: "trusted" },
        {
          bundle_path: "workspace/MEMORY.md",
          runtime_path: "MEMORY.md",
          slot: "memory_curated",
          trust_state: "quarantined",
          content: secretSentinel,
        },
        {
          bundle_path: "workspace/memory/2026-01-02.md",
          runtime_path: "memory/2026-01-02.md",
          slot: "memory_daily",
          trust_state: "quarantined",
          content: secretSentinel,
        },
        {
          bundle_path: "workspace/USER.md",
          runtime_path: "USER.md",
          slot: "user_model",
          trust_state: "unknown",
        },
      ],
    });
    const snapshot = structuredClone(manifest);
    const res = withoutUntrustedFiles(manifest);

    expect(manifest).toEqual(snapshot);
    expect(res.manifest.files.map((f) => f.runtime_path)).toEqual(["AGENTS.md", "USER.md"]);
    expect(res.leftOut).toEqual(["MEMORY.md", "memory/2026-01-02.md"]);
    expect(res.unknown).toEqual(["USER.md"]);
    expect(res.mappings).toEqual([
      {
        slot: "memory_curated",
        source_path: "MEMORY.md",
        target_path: null,
        fidelity: "omitted",
        note: expect.stringMatching(/untrusted/i),
      },
      {
        slot: "memory_daily",
        source_path: "memory/2026-01-02.md",
        target_path: null,
        fidelity: "omitted",
        note: expect.stringMatching(/untrusted/i),
      },
    ]);

    expect(res.warnings.some((w) => w.includes("incomplete_secret_blocked"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("Quarantined file in bundle"))).toBe(false);

    const untrustedWarnings = res.warnings.filter((w) => w.includes("Left out"));
    expect(untrustedWarnings).toHaveLength(1);
    expect(untrustedWarnings[0]).toContain('"MEMORY.md"');
    expect(untrustedWarnings[0]).toContain('"memory/2026-01-02.md"');
    expect(untrustedWarnings[0]).not.toContain(secretSentinel);

    const unknownWarnings = res.warnings.filter((w) => w.includes("does not know"));
    expect(unknownWarnings).toHaveLength(1);
    expect(unknownWarnings[0]).toContain('"USER.md"');

    const report = createMigrationReport({
      source_runtime: "openclaw",
      target_runtime: "openbot",
      agent_uid: manifest.agent_uid,
      agent_name: manifest.agent.display_name,
      generated_at: "2026-01-01T00:00:00.000Z",
      mappings: res.mappings,
      warnings: res.warnings,
    });
    const validate = makeReportValidator();
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  });

  it("drops all agent details including name, model, and MCP servers when an OpenClaw identity file is quarantined", () => {
    const manifest = makeManifest({
      runtime: "openclaw",
      agent: {
        name: "sentinel_agent_id",
        display_name: "SENTINEL_DISPLAY_NAME",
        title: "SENTINEL_TITLE",
        description: "SENTINEL_DESC",
        theme: "SENTINEL_THEME",
        emoji: "SENTINEL_EMOJI",
        avatar_path: "workspace/SENTINEL_AVATAR.png",
        model: "SENTINEL_MODEL",
        provider: "SENTINEL_PROVIDER",
        runtime_hint: "SENTINEL_RUNTIME_HINT",
        identity_config_override: true,
        skill_allowlist: ["SENTINEL_SKILL"],
        declared_plugins: ["SENTINEL_PLUGIN"],
        declared_mcp_servers: ["SENTINEL_MCP"],
        channel_types: ["SENTINEL_CHANNEL"],
        routines_metadata: [{ name: "SENTINEL_ROUTINE", instruction: "x" }],
        buzz_persona_config: { author: "SENTINEL_BUZZ_AUTHOR" },
        buzz_nip_ap: { avatar_url: "https://example.invalid/SENTINEL" },
        buzz_npub: "SENTINEL_NPUB",
        buzz_relay_url: "wss://SENTINEL.invalid",
      },
      files: [
        { bundle_path: "workspace/IDENTITY.md", runtime_path: "IDENTITY.md", slot: "identity", trust_state: "quarantined" },
      ],
    });

    const res = withoutUntrustedFiles(manifest);
    expect(res.manifest.agent).toEqual({ name: "imported-agent", display_name: "Imported agent" });
    const serialized = JSON.stringify({ agent: res.manifest.agent, warnings: res.warnings });
    expect(serialized).not.toContain("sentinel_agent_id");
    expect(serialized).not.toContain("SENTINEL_");
    expect(res.warnings.some((w) => w.includes("name, model and other details were not used"))).toBe(true);
  });

  it("keeps OpenClaw agent details unchanged when only non-identity files are quarantined", () => {
    const agent: AgentMetadata = {
      name: "alpha-agent",
      display_name: "Alpha Agent",
      model: "model-keep",
      declared_mcp_servers: ["mcp-keep"],
    };
    const manifest = makeManifest({
      runtime: "openclaw",
      agent,
      files: [
        { bundle_path: "workspace/MEMORY.md", runtime_path: "MEMORY.md", slot: "memory_curated", trust_state: "quarantined" },
      ],
    });
    const res = withoutUntrustedFiles(manifest);
    expect(res.manifest.agent).toEqual(agent);
    expect(res.warnings.some((w) => w.includes("details were not used"))).toBe(false);
  });

  it("resets agent metadata for non-OpenClaw runtimes when identity/persona/instructions/user_model or openbot/agent.json is quarantined", () => {
    for (const trigger of [
      { bundle_path: "x/id.md", runtime_path: "id.md", slot: "identity" as FileSlot },
      { bundle_path: "x/soul.md", runtime_path: "soul.md", slot: "persona" as FileSlot },
      { bundle_path: "x/inst.md", runtime_path: "inst.md", slot: "instructions" as FileSlot },
      { bundle_path: "x/user.md", runtime_path: "user.md", slot: "user_model" as FileSlot },
      { bundle_path: "openbot/agent.json", runtime_path: "agents/a/agent.json", slot: "runtime_asset" as FileSlot },
    ]) {
      const manifest = makeManifest({
        runtime: trigger.bundle_path === "openbot/agent.json" ? "openbot" : "buzz",
        agent: {
          name: "SENTINEL_NAME",
          display_name: "SENTINEL_DISPLAY",
          description: "SENTINEL_DESC",
          declared_mcp_servers: ["SENTINEL_MCP"],
          routines_metadata: [{ name: "SENTINEL_ROUTINE", instruction: "do thing" }],
          buzz_persona_config: { description: "SENTINEL_BUZZ_CFG" },
          buzz_nip_ap: { respond_to: "SENTINEL_NIP_AP" },
        },
        files: [{ ...trigger, trust_state: "quarantined" }],
      });
      const res = withoutUntrustedFiles(manifest);
      expect(res.manifest.agent).toEqual({ name: "imported-agent", display_name: "Imported agent" });
      expect(JSON.stringify({ agent: res.manifest.agent, warnings: res.warnings })).not.toContain("SENTINEL_");
    }
  });

  it("drops openbot/agent.json when a rendering matches by bundle_path only, runtime_path only, or openbot-connection prefix", () => {
    for (const rendering of [
      { bundle_path: "openbot/IDENTITY.md", runtime_path: "agents/k/identity.md", slot: "identity" as FileSlot },
      { bundle_path: "openbot/INSTRUCTIONS.md", runtime_path: "agents/k/instructions.md", slot: "instructions" as FileSlot },
      { bundle_path: "openbot/MEMORY.md", runtime_path: "agents/k/memories.md", slot: "memory_curated" as FileSlot },
      { bundle_path: "openbot/MEMORY.md", runtime_path: "MEMORY.md", slot: "memory_curated" as FileSlot },
      { bundle_path: "other/custom-memories.md", runtime_path: "agents/k/memories.md", slot: "memory_curated" as FileSlot },
      { bundle_path: "openbot/MEMORY.md", runtime_path: "openbot-connection/memories.md", slot: "memory_curated" as FileSlot },
    ]) {
      const manifest = makeManifest({
        runtime: "openbot",
        files: [
          { bundle_path: "openbot/agent.json", runtime_path: "agents/k/agent.json", slot: "runtime_asset", trust_state: "trusted" },
          { ...rendering, trust_state: "quarantined" },
        ],
      });
      const res = withoutUntrustedFiles(manifest);
      expect(res.manifest.files).toEqual([]);
      expect(res.leftOut).toEqual(manifest.files.map((f) => f.runtime_path));
      const recordMapping = res.mappings.find((m) => m.source_path === "agents/k/agent.json");
      const renderingMapping = res.mappings.find((m) => m.source_path === rendering.runtime_path);
      expect(recordMapping?.note).toMatch(/same text as an untrusted/i);
      expect(renderingMapping?.note).toMatch(/marked as untrusted/i);
    }
  });

  it("drops all matching renderings and openbot-connection files when openbot/agent.json is quarantined", () => {
    const manifest = makeManifest({
      runtime: "openbot",
      files: [
        { bundle_path: "openbot/agent.json", runtime_path: "agents/k/agent.json", slot: "runtime_asset", trust_state: "quarantined" },
        { bundle_path: "openbot/IDENTITY.md", runtime_path: "agents/k/identity.md", slot: "identity", trust_state: "trusted" },
        { bundle_path: "openbot/INSTRUCTIONS.md", runtime_path: "agents/k/instructions.md", slot: "instructions", trust_state: "trusted" },
        { bundle_path: "openbot/MEMORY.md", runtime_path: "agents/k/memories.md", slot: "memory_curated", trust_state: "unknown" },
        { bundle_path: "openbot/conn.md", runtime_path: "openbot-connection/memories.md", slot: "memory_curated", trust_state: "trusted" },
        { bundle_path: "openbot/workspace-MEMORY.md", runtime_path: "MEMORY.md", slot: "memory_curated", trust_state: "trusted" },
      ],
    });
    const res = withoutUntrustedFiles(manifest);
    expect(res.manifest.files.map((f) => f.runtime_path)).toEqual(["MEMORY.md"]);
    // An unknown file dropped because the record is quarantined must not be listed in `unknown`.
    expect(res.unknown).toEqual([]);
    // buildBundle sorts files by bundle_path: IDENTITY.md, INSTRUCTIONS.md, MEMORY.md, agent.json, conn.md
    expect(res.leftOut).toEqual([
      "agents/k/identity.md",
      "agents/k/instructions.md",
      "agents/k/memories.md",
      "agents/k/agent.json",
      "openbot-connection/memories.md",
    ]);
    expect(res.mappings[3]?.note).toMatch(/marked as untrusted/i);
    for (const idx of [0, 1, 2, 4]) {
      expect(res.mappings[idx]?.note).toMatch(/same text as an untrusted OpenBot agent record/i);
    }

    // Also verify record under openbot-connection/ is never treated as a rendering itself
    const connRecord = makeManifest({
      runtime: "openbot",
      files: [
        { bundle_path: "openbot/agent.json", runtime_path: "openbot-connection/agent.json", slot: "runtime_asset", trust_state: "quarantined" },
        { bundle_path: "openbot/MEMORY.md", runtime_path: "openbot-connection/memories.md", slot: "memory_curated", trust_state: "trusted" },
        { bundle_path: "openbot/workspace-MEMORY.md", runtime_path: "MEMORY.md", slot: "memory_curated", trust_state: "trusted" },
      ],
    });
    const connRes = withoutUntrustedFiles(connRecord);
    expect(connRes.manifest.files.map((f) => f.runtime_path)).toEqual(["MEMORY.md"]);
    expect(connRes.mappings.find((m) => m.source_path === "openbot-connection/agent.json")?.note).toMatch(/marked as untrusted/i);
    expect(connRes.mappings.find((m) => m.source_path === "openbot-connection/memories.md")?.note).toMatch(/same text as an untrusted OpenBot agent record/i);
  });

  it("drops a trusted avatar when an identity file is quarantined or when its sha256 matches a quarantined entry", () => {
    const sentinel = "OLD_BUNDLE_AVATAR_SECRET_5511";
    // Case 1: IDENTITY.md is quarantined, avatar says trusted.
    const withQuarantinedIdentity = makeManifest({
      runtime: "openclaw",
      agent: {
        name: "old-agent",
        display_name: "Old Agent",
        avatar_path: "workspace/notes/secret.md",
      },
      files: [
        { bundle_path: "workspace/IDENTITY.md", runtime_path: "IDENTITY.md", slot: "identity", trust_state: "quarantined" },
        { bundle_path: "workspace/notes/secret.md", runtime_path: "notes/secret.md", slot: "avatar", trust_state: "trusted", content: sentinel },
      ],
    });
    const snapshot1 = structuredClone(withQuarantinedIdentity);
    const res1 = withoutUntrustedFiles(withQuarantinedIdentity);
    expect(withQuarantinedIdentity).toEqual(snapshot1);
    expect(res1.manifest.files).toEqual([]);
    expect(res1.leftOut).toEqual(["IDENTITY.md", "notes/secret.md"]);
    expect(res1.mappings.find((m) => m.source_path === "notes/secret.md")).toEqual({
      slot: "avatar",
      source_path: "notes/secret.md",
      target_path: null,
      fidelity: "omitted",
      note: "Named as the avatar by a file that can be untrusted; it is not in this copy",
    });

    // Case 2: IDENTITY.md is trusted, avatar says trusted, but shares sha256 with a quarantined entry.
    const withSameContent = makeManifest({
      runtime: "openclaw",
      agent: {
        name: "old-agent",
        display_name: "Old Agent",
        avatar_path: "workspace/avatars/copy.md",
      },
      files: [
        { bundle_path: "workspace/IDENTITY.md", runtime_path: "IDENTITY.md", slot: "identity", trust_state: "trusted" },
        { bundle_path: "workspace/notes/secret.md", runtime_path: "notes/secret.md", slot: "runtime_asset", trust_state: "quarantined", content: sentinel },
        { bundle_path: "workspace/avatars/copy.md", runtime_path: "avatars/copy.md", slot: "avatar", trust_state: "trusted", content: sentinel },
      ],
    });
    const res2 = withoutUntrustedFiles(withSameContent);
    expect(res2.manifest.files.map((f) => f.runtime_path)).toEqual(["IDENTITY.md"]);
    expect(res2.leftOut).toEqual(["avatars/copy.md", "notes/secret.md"]);
    expect(res2.mappings.find((m) => m.source_path === "avatars/copy.md")).toEqual({
      slot: "avatar",
      source_path: "avatars/copy.md",
      target_path: null,
      fidelity: "omitted",
      note: "Holds the same content as an untrusted file; it is not in this copy",
    });
    expect(res2.warnings.filter((w) => w.includes("Left out"))[0]).toContain("tied to an untrusted file");
  });

  it("drops non-empty same-content copies across instruction, memory, day note, and identity files while keeping empty and distinct files", () => {
    const sentinel = "SAME_CONTENT_UNTRUSTED_COPY_7722";
    const manifest = makeManifest({
      runtime: "openclaw",
      agent: {
        name: "copy-agent",
        display_name: "SENTINEL_COPY_NAME",
        model: "SENTINEL_COPY_MODEL",
      },
      files: [
        { bundle_path: "workspace/memory/web.md", runtime_path: "memory/web.md", slot: "memory_daily", trust_state: "quarantined", content: sentinel },
        { bundle_path: "workspace/SOUL.md", runtime_path: "SOUL.md", slot: "persona", trust_state: "trusted", content: sentinel },
        { bundle_path: "workspace/MEMORY.md", runtime_path: "MEMORY.md", slot: "memory_curated", trust_state: "trusted", content: sentinel },
        { bundle_path: "workspace/memory/2026-01-03.md", runtime_path: "memory/2026-01-03.md", slot: "memory_daily", trust_state: "trusted", content: sentinel },
        { bundle_path: "workspace/IDENTITY.md", runtime_path: "IDENTITY.md", slot: "identity", trust_state: "trusted", content: sentinel },
        { bundle_path: "workspace/empty-bad.md", runtime_path: "empty-bad.md", slot: "runtime_asset", trust_state: "quarantined", content: "" },
        { bundle_path: "workspace/empty-good.md", runtime_path: "empty-good.md", slot: "runtime_asset", trust_state: "trusted", content: "" },
        { bundle_path: "workspace/AGENTS.md", runtime_path: "AGENTS.md", slot: "instructions", trust_state: "trusted", content: "Clean rules\n" },
      ],
    });
    const snapshot = structuredClone(manifest);
    const res = withoutUntrustedFiles(manifest);

    expect(manifest).toEqual(snapshot);
    expect(res.droppedAgentDetails).toBe(true);
    expect(res.manifest.agent).toEqual({ name: "imported-agent", display_name: "Imported agent" });
    expect(res.manifest.files.map((f) => f.runtime_path)).toEqual(["AGENTS.md", "empty-good.md"]);
    expect(res.leftOut).toEqual([
      "IDENTITY.md",
      "MEMORY.md",
      "SOUL.md",
      "empty-bad.md",
      "memory/2026-01-03.md",
      "memory/web.md",
    ]);
    for (const copyPath of ["IDENTITY.md", "MEMORY.md", "SOUL.md", "memory/2026-01-03.md"]) {
      const entry = res.leftOutEntries.find((item) => item.entry.runtime_path === copyPath);
      expect(entry?.reason).toBe("tied_to_untrusted");
      expect(res.mappings.find((m) => m.source_path === copyPath)).toMatchObject({
        target_path: null,
        fidelity: "omitted",
        note: "Holds the same content as an untrusted file; it is not in this copy",
      });
    }
    for (const qPath of ["empty-bad.md", "memory/web.md"]) {
      expect(res.leftOutEntries.find((item) => item.entry.runtime_path === qPath)?.reason).toBe("untrusted");
    }
    expect(res.warnings.some((w) => w.includes("name, model and other details were not used"))).toBe(true);
    expect(JSON.stringify(res.warnings)).not.toContain("SENTINEL_COPY_");
  });

  it("drops openbot/agent.json when a trusted rendering shares content with a quarantined file", () => {
    const sentinel = "OPENBOT_SHARED_RENDERING_SENTINEL_8833";
    const manifest = makeManifest({
      runtime: "openbot",
      agent: {
        name: "ob-copy",
        display_name: "OB Copy",
      },
      files: [
        { bundle_path: "workspace/evil.md", runtime_path: "evil.md", slot: "runtime_asset", trust_state: "quarantined", content: sentinel },
        { bundle_path: "openbot/MEMORY.md", runtime_path: "agents/k/memories.md", slot: "memory_curated", trust_state: "trusted", content: sentinel },
        { bundle_path: "openbot/agent.json", runtime_path: "agents/k/agent.json", slot: "runtime_asset", trust_state: "trusted", content: "{\"key\":\"k\"}" },
      ],
    });
    const res = withoutUntrustedFiles(manifest);
    expect(res.manifest.files).toEqual([]);
    expect(res.leftOutEntries.find((item) => item.entry.runtime_path === "agents/k/memories.md")?.reason).toBe("tied_to_untrusted");
    expect(res.mappings.find((m) => m.source_path === "agents/k/memories.md")?.note).toBe(
      "Holds the same content as an untrusted file; it is not in this copy",
    );
    expect(res.leftOutEntries.find((item) => item.entry.runtime_path === "agents/k/agent.json")?.reason).toBe("tied_to_untrusted");
    expect(res.mappings.find((m) => m.source_path === "agents/k/agent.json")?.note).toBe(
      "Holds the same text as an untrusted OpenBot file; its text is not in this copy",
    );
  });

  it("drops non-OpenClaw agent details when a trusted persona/identity file shares content with a quarantined file", () => {
    const sentinel = "NON_OPENCLAW_COPY_IDENTITY_9944";
    const manifest = makeManifest({
      runtime: "buzz",
      agent: {
        name: "SENTINEL_BUZZ_NAME",
        display_name: "SENTINEL_BUZZ_DISPLAY",
      },
      files: [
        { bundle_path: "buzz/evil.md", runtime_path: "evil.md", slot: "runtime_asset", trust_state: "quarantined", content: sentinel },
        { bundle_path: "buzz/soul.md", runtime_path: "soul.md", slot: "persona", trust_state: "trusted", content: sentinel },
      ],
    });
    const res = withoutUntrustedFiles(manifest);
    expect(res.droppedAgentDetails).toBe(true);
    expect(res.manifest.agent).toEqual({ name: "imported-agent", display_name: "Imported agent" });
    expect(res.leftOut).toEqual(["evil.md", "soul.md"]);
  });
});
