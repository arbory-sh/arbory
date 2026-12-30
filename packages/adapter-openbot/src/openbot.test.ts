import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { buildBundle, verifyBundlePayload, type CollectionResult } from "@arbory/core";
import {
  exportFromOpenBotWorkspace,
  exportFromOpenBotZip,
  formatYamlScalar,
  importBundleToOpenBotZip,
  isOpenBotUnsafeArchivePath,
  isValidOpenBotKey,
  OPENBOT_IMPORT_FORMAT,
  OPENBOT_IMPORT_MANIFEST,
  OPENBOT_IMPORT_VERSION,
  OPENBOT_MAX_AGENT_DESCRIPTION,
  OPENBOT_MAX_AGENT_SKILLS,
  OPENBOT_MAX_AVATAR_BYTES,
  OPENBOT_MAX_KEY,
  OPENBOT_MAX_MEMORIES,
  OPENBOT_MAX_MEMORY_TEXT,
  OPENBOT_MAX_ROUTINE_INSTRUCTION,
  OPENBOT_MAX_ROUTINE_NAME,
  OPENBOT_MAX_ZIP_ENTRIES,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  readOpenBotZipSelectively,
  toOpenBotKey,
  toOpenBotSkillSlug,
  validateOpenBotImportZip,
} from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(__dirname, "..", "test", "fixtures");

const coreRequire = createRequire(new URL("../../core/package.json", import.meta.url));
const { parse: parseYaml } = coreRequire("yaml") as { parse: (src: string) => unknown };

const VALID_PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-openbot-test-"));
  tmpDirs.push(dir);
  return dir;
}

function readZipCdEntryInfo(zipBytes: Uint8Array): Map<string, { os: number; mode: number }> {
  const map = new Map<string, { os: number; mode: number }>();
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  let eocd = -1;
  for (let i = zipBytes.length - 22; i >= Math.max(0, zipBytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return map;
  const cdSize = view.getUint32(eocd + 12, true);
  let cursor = view.getUint32(eocd + 16, true);
  const cdEnd = cursor + cdSize;
  while (cursor + 46 <= cdEnd) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const os = view.getUint8(cursor + 5);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const attrs = view.getUint32(cursor + 38, true);
    const name = decoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen));
    map.set(name, { os, mode: (attrs >>> 16) & 0xffff });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return map;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("OpenBot Adapter — Transfer/Import ZIPs, Workspace Skills, Migration & Validation", () => {
  it("exports agents from both openbot-transfer.json and openbot-import.json ZIP formats", () => {
    const enc = new TextEncoder();

    const transferManifest = {
      format: OPENBOT_TRANSFER_FORMAT,
      version: OPENBOT_TRANSFER_VERSION,
      source: { app: "OpenBot", appVersion: "2.4.0", exportedAt: "2026-12-16T00:00:00.000Z" },
      settings: {
        mcpServers: [{ name: "postgres-ro" }, { id: "linear" }],
      },
      agents: [
        {
          key: "researcher",
          name: "Researcher",
          title: "Deep Research Specialist",
          description: "Always verify primary sources before summarizing.",
          avatar: "agents/researcher/avatar.png",
          provider: "anthropic",
          model: "claude-opus-4-5",
          skills: ["agents/researcher/skills/cite-check"],
          files: "agents/researcher/files",
          routines: [
            {
              name: "Daily Digest",
              instruction: "Summarize new papers",
              active: true,
              timezone: "UTC",
              schedule: { kind: "custom", expression: "0 9 * * *" },
            },
          ],
          memories: [
            { text: "User prefers tabular comparisons.", inclusion: "essential" },
            { text: "Archive notes in Markdown.", inclusion: "searchable" },
          ],
        },
      ],
    };

    const transferZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(transferManifest)),
      "agents/researcher/avatar.png": VALID_PNG_BYTES,
      "agents/researcher/skills/cite-check/SKILL.md": enc.encode(
        "---\nname: cite-check\ndescription: Check citations\n---\nCheck citations.\n",
      ),
      "agents/researcher/files/notes.md": enc.encode("# Research Notes\n"),
    });

    const fromTransfer = exportFromOpenBotZip(transferZip);
    expect(fromTransfer).toHaveLength(1);
    const tCol = fromTransfer[0]!;
    expect(tCol.source.runtime).toBe("openbot");
    expect(tCol.source.runtime_version).toBe("2.4.0");
    expect(tCol.agent.declared_mcp_servers).toEqual(["linear", "postgres-ro"]);
    expect(tCol.agent.routines_metadata).toHaveLength(1);
    expect(tCol.candidates.map((c) => c.bundle_path)).toEqual(
      expect.arrayContaining([
        "openbot/IDENTITY.md",
        "openbot/INSTRUCTIONS.md",
        "openbot/MEMORY.md",
        "openbot/avatar.png",
        "openbot/skills/cite-check/SKILL.md",
        "openbot/files/notes.md",
      ]),
    );

    const importManifest = {
      format: OPENBOT_IMPORT_FORMAT,
      version: OPENBOT_IMPORT_VERSION,
      source: { app: "OpenBot", exportedAt: "2026-12-16T00:00:00.000Z" },
      agents: [
        {
          key: "writer",
          name: "Technical Writer",
          title: "Docs",
          description: "Write clear documentation.",
          avatar: null,
          skills: ["agents/writer/skills/style-lint"],
          files: null,
          routines: [],
          memories: ["Use active voice.", "Avoid jargon."],
        },
      ],
      channels: [],
    };

    const importZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: enc.encode(JSON.stringify(importManifest)),
      "agents/writer/skills/style-lint/SKILL.md": enc.encode(
        "---\nname: style-lint\ndescription: Lint prose\n---\nLint prose.\n",
      ),
    });

    const fromImport = exportFromOpenBotZip(importZip, { agentKey: "writer" });
    expect(fromImport).toHaveLength(1);
    expect(fromImport[0]!.agent.display_name).toBe("Technical Writer");
    expect(fromImport[0]!.source.runtime_version).toBe("import-v1");
    expect(fromImport[0]!.candidates.some((c) => c.bundle_path === "openbot/MEMORY.md")).toBe(true);
    expect(fromImport[0]!.candidates.some((c) => c.bundle_path === "openbot/skills/style-lint/SKILL.md")).toBe(true);
  });

  it("rejects path-traversal and unsafe entries inside OpenBot ZIP archives", () => {
    const enc = new TextEncoder();
    const manifestBytes = enc.encode(
      JSON.stringify({
        format: OPENBOT_IMPORT_FORMAT,
        version: OPENBOT_IMPORT_VERSION,
        source: { app: "OpenBot", exportedAt: "2026-12-16T00:00:00.000Z" },
        agents: [{ key: "safe", name: "Safe", title: "", description: "", avatar: null, skills: [], files: null, routines: [], memories: [] }],
        channels: [],
      }),
    );

    for (const badPath of ["../evil.txt", "/etc/passwd", "agents/../escape.txt", "agents/safe\\bad.txt"]) {
      const badZip = zipSync({
        [OPENBOT_IMPORT_MANIFEST]: manifestBytes,
        [badPath]: enc.encode("pwn"),
      });
      expect(() => exportFromOpenBotZip(badZip), `Expected rejection for ${badPath}`).toThrow(/unsafe/i);
      expect(validateOpenBotImportZip(badZip).valid).toBe(false);
    }
  });

  it("exports local OpenBot workspace (.agents/skills/, .claude/skills/, and Markdown docs)", () => {
    const ws = makeTmp();
    mkdirSync(join(ws, ".agents", "skills", "repo-audit"), { recursive: true });
    mkdirSync(join(ws, ".claude", "skills", "commit-helper"), { recursive: true });
    writeFileSync(join(ws, ".agents", "skills", "repo-audit", "SKILL.md"), "---\nname: repo-audit\ndescription: Audit repo\n---\nAudit.\n");
    writeFileSync(join(ws, ".agents", "skills", "repo-audit", "run.sh"), "#!/usr/bin/env bash\necho ok\n");
    writeFileSync(join(ws, ".claude", "skills", "commit-helper", "SKILL.md"), "---\nname: commit-helper\ndescription: Commit helper\n---\nCommit.\n");
    writeFileSync(join(ws, ".claude", "skills", "commit-helper", ".env"), "SECRET=skip-me\n");
    writeFileSync(join(ws, "AGENTS.md"), "# Agent Rules\n");
    writeFileSync(join(ws, "CLAUDE.md"), "# Claude Instructions\n");
    writeFileSync(join(ws, "MEMORY.md"), "- Remember offline mode.\n");

    const col = exportFromOpenBotWorkspace(ws, "Workspace Bot");
    expect(col.agent.name).toBe("workspace-bot");
    const paths = col.candidates.map((c) => c.bundle_path);
    expect(paths).toContain("openbot/skills/repo-audit/SKILL.md");
    expect(paths).toContain("openbot/skills/repo-audit/run.sh");
    expect(paths).toContain("openbot/skills/commit-helper/SKILL.md");
    expect(paths).toContain("openbot/AGENTS.md");
    expect(paths).toContain("openbot/CLAUDE.md");
    expect(paths).toContain("openbot/MEMORY.md");
    expect(paths).not.toContain("openbot/skills/commit-helper/.env");
    expect(col.skipped.some((s) => s.path.endsWith(".env") && s.reason === "excluded_by_adapter")).toBe(true);

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000010",
      actor: { kind: "cli" },
      collection: col,
    });
    expect(verifyBundlePayload(bundle).valid).toBe(true);
  });

  it("converts an Arbory bundle to a valid openbot-agent-import ZIP and validates it", () => {
    const enc = new TextEncoder();
    const collection: CollectionResult = {
      source: { runtime: "openclaw", runtime_agent_id: "ops" },
      agent: {
        name: "ops",
        display_name: "Ops Navigator",
        theme: "Reliability",
        routines_metadata: [
          {
            name: "Nightly Check",
            instruction: "Run diagnostics",
            active: true,
            timezone: "Europe/Stockholm",
            schedule: { kind: "cron", expr: "0 2 * * *" },
          },
        ],
      },
      candidates: [
        {
          bundle_path: "workspace/SOUL.md",
          runtime_path: "SOUL.md",
          slot: "persona",
          bytes: enc.encode("Calm and methodical."),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("Always verify checksums."),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/MEMORY.md",
          runtime_path: "MEMORY.md",
          slot: "memory_curated",
          bytes: enc.encode("- Production runs in eu-central-1.\n- Keep secrets offline.\n"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "learned-skills/triage/SKILL.md",
          runtime_path: "workshop-skills/triage/SKILL.md",
          slot: "skill_learned",
          bytes: enc.encode("---\nname: triage\n---\nTriage issues.\n"),
          executable: false,
          trust_state: "trusted",
          skill_name: "triage",
        },
        {
          bundle_path: "workspace/avatars/ops.png",
          runtime_path: "avatars/ops.png",
          slot: "avatar",
          bytes: VALID_PNG_BYTES,
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000011",
      actor: { kind: "migration" },
      collection,
    });

    const result = importBundleToOpenBotZip(bundle);
    const validation = validateOpenBotImportZip(result.zipBytes);
    expect(validation).toEqual({ valid: true, errors: [] });

    const unpacked = unzipSync(result.zipBytes);
    expect(unpacked[OPENBOT_TRANSFER_MANIFEST]).toBeDefined();
    expect(unpacked["agents/ops/skills/triage/SKILL.md"]).toBeDefined();
    expect(unpacked["agents/ops/avatar.png"]).toBeDefined();
    expect(result.manifest.agents[0]!.memories).toEqual([
      { text: "Production runs in eu-central-1." },
      { text: "Keep secrets offline." },
    ]);
    expect(result.manifest.agents[0]!.routines).toEqual([
      {
        key: "routine-1",
        name: "Nightly Check",
        instruction: "Run diagnostics",
        active: false,
        timezone: "Europe/Stockholm",
        schedule: { kind: "custom", expression: "0 2 * * *" },
      },
    ]);
    expect(result.report.target_runtime).toBe("openbot");
  });

  it("emits lossy memory/description mappings and warnings when exceeding upstream OpenBot limits (256 memories default, configurable limit, 500 chars/memory, 2000-char description)", () => {
    const enc = new TextEncoder();
    const lines = [
      `- ${"x".repeat(600)}`,
      ...Array.from({ length: 265 }, (_, i) => `- Fact number ${i + 1} recorded during ops review.`),
    ];

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000012",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "archivist" },
        agent: { name: "archivist", display_name: "Archivist" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("A".repeat(2_001)),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/MEMORY.md",
            runtime_path: "MEMORY.md",
            slot: "memory_curated",
            bytes: enc.encode(lines.join("\n")),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const result = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(result.zipBytes)).toEqual({ valid: true, errors: [] });
    expect(OPENBOT_MAX_AGENT_DESCRIPTION).toBe(2_000);
    expect(OPENBOT_MAX_MEMORY_TEXT).toBe(500);
    expect(OPENBOT_MAX_MEMORIES).toBe(256);
    const unpacked = unzipSync(result.zipBytes);
    const dec = new TextDecoder();
    expect(dec.decode(unpacked["agents/archivist/workspace/AGENTS.md"])).toContain("A".repeat(2_001));
    expect(result.manifest.agents[0]!.description).toContain("AGENTS.md");
    expect(result.manifest.agents[0]!.description.length).toBeLessThanOrEqual(OPENBOT_MAX_AGENT_DESCRIPTION);
    // The 600-char memory splits into 500 + 100, leaving 254 slots for the remaining 265 items (11 go to overflow file).
    expect(result.manifest.agents[0]!.memories).toHaveLength(256);
    expect((result.manifest.agents[0]!.memories[0] as { text: string }).text).toHaveLength(500);
    expect((result.manifest.agents[0]!.memories[1] as { text: string }).text).toHaveLength(100);
    expect(dec.decode(unpacked["agents/archivist/workspace/imported/memory/memories-over-the-limit.md"])).toContain(
      "Fact number 265",
    );

    const memMapping = result.report.mappings.find((m) => m.slot === "memory_curated");
    expect(memMapping?.fidelity).toBe("lossy");
    const instrMapping = result.report.mappings.find((m) => m.slot === "instructions");
    expect(instrMapping?.fidelity).toBe("adapted");
    expect(instrMapping?.target_path).toBe("agents/archivist/workspace/AGENTS.md");
    expect(result.report.warnings.some((w) => /11 memories do not fit/i.test(w))).toBe(true);
    expect(result.limitNotices.some((w) => /11 memories do not fit/i.test(w))).toBe(true);

    // Configurable memoryLimit: 64 and 512
    const res64 = importBundleToOpenBotZip(bundle, { memoryLimit: 64 });
    expect(res64.manifest.agents[0]!.memories).toHaveLength(64);
    expect(validateOpenBotImportZip(res64.zipBytes, { memoryLimit: 64 })).toEqual({ valid: true, errors: [] });

    const res512 = importBundleToOpenBotZip(bundle, { memoryLimit: 512 });
    expect(res512.manifest.agents[0]!.memories).toHaveLength(267);
    expect(validateOpenBotImportZip(res512.zipBytes, { memoryLimit: 512 })).toEqual({ valid: true, errors: [] });
  });

  it("rejects 2001-char description, 501-char memory, or > 256 memories in validateOpenBotImportZip", () => {
    const enc = new TextEncoder();
    const makeImportZip = (overrides: Record<string, unknown>) =>
      zipSync({
        [OPENBOT_IMPORT_MANIFEST]: enc.encode(
          JSON.stringify({
            format: OPENBOT_IMPORT_FORMAT,
            version: OPENBOT_IMPORT_VERSION,
            source: { app: "OpenBot", exportedAt: "2026-12-16T00:00:00.000Z" },
            agents: [
              {
                key: "validator",
                name: "Validator",
                title: "",
                description: "ok",
                avatar: null,
                skills: [],
                files: null,
                routines: [],
                memories: [],
                ...overrides,
              },
            ],
            channels: [],
          }),
        ),
      });

    const badDesc = validateOpenBotImportZip(makeImportZip({ description: "d".repeat(2_001) }));
    expect(badDesc.valid).toBe(false);
    expect(badDesc.errors.some((e) => e.includes("2000"))).toBe(true);

    const badMemText = validateOpenBotImportZip(makeImportZip({ memories: ["m".repeat(501)] }));
    expect(badMemText.valid).toBe(false);
    expect(badMemText.errors.some((e) => e.includes("500"))).toBe(true);

    const badMemCount = validateOpenBotImportZip(
      makeImportZip({ memories: Array.from({ length: 257 }, (_, i) => `fact-${i}`) }),
    );
    expect(badMemCount.valid).toBe(false);
    expect(badMemCount.errors.some((e) => e.includes("256"))).toBe(true);
  });

  it("preserves runtime_asset and identity files under agents/<key>/files/ and maps every bundle file", () => {
    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000013",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openbot", runtime_agent_id: "asset-bot" },
        agent: { name: "asset-bot", display_name: "Asset Bot" },
        candidates: [
          {
            bundle_path: "openbot/IDENTITY.md",
            runtime_path: "agents/asset-bot/identity.md",
            slot: "identity",
            bytes: enc.encode("- Name: Asset Bot\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openbot/files/docs/runbook.txt",
            runtime_path: "docs/runbook.txt",
            slot: "runtime_asset",
            bytes: enc.encode("Runbook contents"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const result = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(result.zipBytes)).toEqual({ valid: true, errors: [] });

    const unpacked = unzipSync(result.zipBytes);
    expect(unpacked["agents/asset-bot/workspace/imported/docs/runbook.txt"]).toBeDefined();
    expect(unpacked["agents/asset-bot/workspace/imported/agents/asset-bot/identity.md"]).toBeDefined();
    expect(result.manifest.agents[0]!.files).toBe("agents/asset-bot/workspace");

    // Every file in bundle.manifest.files MUST have an entry in report.mappings
    const mappedSources = result.report.mappings.map((m) => m.source_path);
    for (const fileEntry of bundle.manifest.files) {
      expect(mappedSources).toContain(fileEntry.runtime_path);
    }
    const assetMapping = result.report.mappings.find((m) => m.slot === "runtime_asset");
    expect(assetMapping).toEqual(
      expect.objectContaining({
        source_path: "docs/runbook.txt",
        target_path: "agents/asset-bot/workspace/imported/docs/runbook.txt",
      }),
    );
  });

  // --- Regression tests for W3b Real Upstream OpenBot Compatibility Drill ---

  it("1. enforces strict upstream isAgentImportKey (no underscores, no leading/trailing hyphens after 64-char truncation)", () => {
    expect(toOpenBotKey("openclaw_ops_bot")).toBe("openclaw-ops-bot");
    expect(toOpenBotKey("---openclaw__ops--")).toBe("openclaw-ops");
    expect(toOpenBotKey("___")).toBe("agent");
    expect(toOpenBotKey(`${"a".repeat(63)}-trailing`)).toBe("a".repeat(63));
    expect(toOpenBotKey("a".repeat(70))).toHaveLength(64);
    expect(isValidOpenBotKey("openclaw-ops-bot")).toBe(true);
    expect(isValidOpenBotKey("openclaw_ops_bot")).toBe(false);
    expect(isValidOpenBotKey("-ops")).toBe(false);
    expect(isValidOpenBotKey("ops-")).toBe(false);

    const enc = new TextEncoder();
    const makeKeyZip = (key: string) =>
      zipSync({
        [OPENBOT_IMPORT_MANIFEST]: enc.encode(
          JSON.stringify({
            format: OPENBOT_IMPORT_FORMAT,
            version: OPENBOT_IMPORT_VERSION,
            source: { app: "arbory", exportedAt: "2026-12-16T00:00:00.000Z" },
            agents: [
              {
                key,
                name: "Ops Bot",
                title: "",
                description: "Test",
                avatar: null,
                skills: [],
                files: null,
                routines: [],
                memories: [],
              },
            ],
            channels: [],
          }),
        ),
      });

    expect(validateOpenBotImportZip(makeKeyZip("openclaw_ops_bot")).valid).toBe(false);
    expect(validateOpenBotImportZip(makeKeyZip("-leading")).valid).toBe(false);
    expect(validateOpenBotImportZip(makeKeyZip("trailing-")).valid).toBe(false);
    expect(validateOpenBotImportZip(makeKeyZip("openclaw-ops-bot")).valid).toBe(true);

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000014",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "openclaw_ops_bot" },
        agent: { name: "openclaw_ops_bot", display_name: "Ops Bot" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("Verify."),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const res = importBundleToOpenBotZip(bundle);
    expect(res.manifest.agents[0]!.key).toBe("openclaw-ops-bot");
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });
  });

  it("2. converts cron schedules to custom, validates upstream schedule kinds, and enforces 80/100k/64 routine limits", () => {
    const enc = new TextEncoder();
    const longName = "R".repeat(95);
    const longInstruction = "I".repeat(100_250);
    const mediumInstruction = "M".repeat(5_500);

    const extraRoutines = Array.from({ length: 65 }, (_, i) => ({
      name: `Batch ${i + 1}`,
      instruction: "Check health",
      schedule: { kind: "interval", everyMinutes: 30 },
    }));

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000015",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openbot", runtime_agent_id: "scheduler" },
        agent: {
          name: "scheduler",
          display_name: "Scheduler",
          routines_metadata: [
            {
              name: longName,
              instruction: mediumInstruction,
              schedule: { kind: "cron", expr: "15 4 * * *" },
            },
            {
              name: "Expression Alias",
              instruction: longInstruction,
              schedule: { kind: "cron", expression: "0 * * * *" },
            },
            {
              name: "One-Time",
              instruction: "Run once",
              schedule: { kind: "once", at: "2026-12-20T10:00:00.000Z" },
            },
            {
              name: "Daily",
              instruction: "Run daily",
              schedule: { kind: "daily", time: "09:30" },
            },
            {
              name: "Weekly",
              instruction: "Run weekly",
              schedule: { kind: "weekly", weekdays: ["mon"], hour: 8, minute: 0 },
            },
            {
              name: "Bad Kind",
              instruction: "Should drop",
              schedule: { kind: "webhook", url: "https://example.com" },
            },
            ...extraRoutines,
          ],
        },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("Run schedules."),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });

    const routines = res.manifest.agents[0]!.routines;
    expect(routines).toHaveLength(64);
    expect(routines[0]!.name).toHaveLength(OPENBOT_MAX_ROUTINE_NAME);
    expect(routines[0]!.instruction).toHaveLength(5_500);
    expect(routines[0]!.schedule).toEqual({ kind: "custom", expression: "15 4 * * *" });
    expect(routines[1]!.instruction).toHaveLength(OPENBOT_MAX_ROUTINE_INSTRUCTION);
    expect(routines[1]!.schedule).toEqual({ kind: "custom", expression: "0 * * * *" });
    expect(routines.some((r) => r.name === "Bad Kind")).toBe(false);
    expect(res.report.warnings.some((w) => /80 chars/i.test(w))).toBe(true);
    expect(res.report.warnings.some((w) => /100000 chars/i.test(w))).toBe(true);
    expect(res.report.warnings.some((w) => /Bad Kind/i.test(w))).toBe(true);
    expect(res.report.warnings.some((w) => /routine limit \(64\)/i.test(w))).toBe(true);

    // Raw cron schedule in an import ZIP must fail validation
    const rawCronZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: enc.encode(
        JSON.stringify({
          format: OPENBOT_IMPORT_FORMAT,
          version: OPENBOT_IMPORT_VERSION,
          source: { app: "arbory", exportedAt: "2026-12-16T00:00:00.000Z" },
          agents: [
            {
              key: "cron-bad",
              name: "Cron Bad",
              title: "",
              description: "desc",
              avatar: null,
              skills: [],
              files: null,
              routines: [
                {
                  name: "A".repeat(81),
                  instruction: "hi",
                  active: true,
                  timezone: null,
                  schedule: { kind: "cron", expr: "0 1 * * *" },
                },
              ],
              memories: [],
            },
          ],
          channels: [],
        }),
      ),
    });
    const cronVal = validateOpenBotImportZip(rawCronZip);
    expect(cronVal.valid).toBe(false);
    expect(cronVal.errors.some((e) => /invalid name/i.test(e))).toBe(true);
    expect(cronVal.errors.some((e) => /invalid schedule/i.test(e))).toBe(true);
  });

  it("3. synthesizes missing SKILL.md frontmatter name/description and enforces the 32-skill cap", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const extraSkills = Array.from({ length: 34 }, (_, i) => ({
      bundle_path: `workspace/skills/skill-${String(i + 1).padStart(2, "0")}/SKILL.md`,
      runtime_path: `skills/skill-${String(i + 1).padStart(2, "0")}/SKILL.md`,
      slot: "skill" as const,
      bytes:
        i === 0
          ? enc.encode("# Bare Heading\n\nSummarizes pull requests without frontmatter.\n")
          : i === 1
            ? enc.encode("---\nname: skill-02\n---\n\nChecks dependency licenses.\n")
            : enc.encode(`---\nname: skill-${String(i + 1).padStart(2, "0")}\ndescription: Skill ${i + 1}\n---\nBody.\n`),
      executable: false,
      trust_state: "trusted" as const,
      skill_name: `skill-${String(i + 1).padStart(2, "0")}`,
    }));

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000016",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "skiller" },
        agent: { name: "skiller", display_name: "Skiller" },
        candidates: extraSkills,
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });
    expect(res.manifest.agents[0]!.skills).toHaveLength(OPENBOT_MAX_AGENT_SKILLS);
    expect(res.manifest.agents[0]!.moreSkills).toHaveLength(2);
    expect(res.report.warnings.some((w) => /moreSkills/i.test(w) && /first 32 skills/i.test(w))).toBe(true);
    expect(res.limitNotices.some((w) => /moreSkills/i.test(w) && /skill-33/.test(w) && /skill-34/.test(w))).toBe(true);

    const unpacked = unzipSync(res.zipBytes);
    const s1 = dec.decode(unpacked["agents/skiller/skills/skill-01/SKILL.md"]);
    expect(s1).toMatch(/^---\nname: "skill-01"\ndescription: "Bare Heading"\n---/);
    const s2 = dec.decode(unpacked["agents/skiller/skills/skill-02/SKILL.md"]);
    expect(s2).toMatch(/^---\nname: "skill-02"\ndescription: "Checks dependency licenses\."\n---/);

    // Validate rejects SKILL.md without description
    const missingDescZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: enc.encode(
        JSON.stringify({
          format: OPENBOT_IMPORT_FORMAT,
          version: OPENBOT_IMPORT_VERSION,
          source: { app: "arbory", exportedAt: "2026-12-16T00:00:00.000Z" },
          agents: [
            {
              key: "triage-bot",
              name: "Triage Bot",
              title: "",
              description: "Test",
              avatar: null,
              skills: ["agents/triage-bot/skills/triage"],
              files: null,
              routines: [],
              memories: [],
            },
          ],
          channels: [],
        }),
      ),
      "agents/triage-bot/skills/triage/SKILL.md": enc.encode("---\nname: triage\n---\nBody.\n"),
    });
    const missingDescCheck = validateOpenBotImportZip(missingDescZip);
    expect(missingDescCheck.valid).toBe(false);
    expect(missingDescCheck.errors.some((e) => /needs a valid name and description/i.test(e))).toBe(true);
  });

  it("4. filters upstream-unsafe runtime_asset filenames (.tar.gz, .zip, .env*, private*key, .git, node_modules)", () => {
    const enc = new TextEncoder();
    expect(isOpenBotUnsafeArchivePath("docs/bundle.tar.gz")).toMatch(/nested archive/i);
    expect(isOpenBotUnsafeArchivePath("C:/windows/system.ini")).toMatch(/Windows drive/i);
    expect(isOpenBotUnsafeArchivePath("secrets/my_private_key_backup.txt")).toMatch(/private key/i);
    expect(isOpenBotUnsafeArchivePath("config/.env.production")).toMatch(/environment file/i);

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000017",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "asset-edge" },
        agent: { name: "asset-edge", display_name: "Asset Edge" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("Keep safe assets only."),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/docs/bundle.tar.gz",
            runtime_path: "docs/bundle.tar.gz",
            slot: "runtime_asset",
            bytes: new Uint8Array([0x1f, 0x8b, 0x08]),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/docs/private_signing_key.txt",
            runtime_path: "docs/private_signing_key.txt",
            slot: "runtime_asset",
            bytes: enc.encode("placeholder"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/docs/safe-guide.md",
            runtime_path: "docs/safe-guide.md",
            slot: "runtime_asset",
            bytes: enc.encode("# Safe Guide\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });

    const unpacked = unzipSync(res.zipBytes);
    expect(unpacked["agents/asset-edge/workspace/imported/docs/bundle.tar.gz"]).toBeUndefined();
    expect(unpacked["agents/asset-edge/workspace/imported/docs/private_signing_key.txt"]).toBeUndefined();
    expect(unpacked["agents/asset-edge/workspace/imported/docs/safe-guide.md"]).toBeDefined();

    const omitted = res.report.mappings.filter((m) => m.fidelity === "omitted");
    expect(omitted.map((m) => m.source_path)).toEqual(
      expect.arrayContaining(["docs/bundle.tar.gz", "docs/private_signing_key.txt"]),
    );
    expect(res.report.warnings.some((w) => /bundle\.tar\.gz/i.test(w))).toBe(true);

    // Direct validation rejects ZIPs containing banned upstream filenames
    const badAssetZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: unpacked[OPENBOT_TRANSFER_MANIFEST]!,
      "agents/asset-edge/files/docs/bundle.tar.gz": new Uint8Array([0x1f, 0x8b]),
    });
    expect(validateOpenBotImportZip(badAssetZip).valid).toBe(false);
  });

  it("5. preserves Unix executable file mode (os=3, 0o100755) on .sh / executable skill files", () => {
    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000018",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "exec-bot" },
        agent: { name: "exec-bot", display_name: "Exec Bot" },
        candidates: [
          {
            bundle_path: "workspace/skills/cite-check/SKILL.md",
            runtime_path: "skills/cite-check/SKILL.md",
            slot: "skill",
            bytes: enc.encode("---\nname: cite-check\ndescription: Verify citations\n---\nRun check.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "cite-check",
          },
          {
            bundle_path: "workspace/skills/cite-check/scripts/check.sh",
            runtime_path: "skills/cite-check/scripts/check.sh",
            slot: "skill",
            bytes: enc.encode("#!/usr/bin/env bash\necho ok\n"),
            executable: true,
            trust_state: "trusted",
            skill_name: "cite-check",
          },
          {
            bundle_path: "workspace/skills/cite-check/scripts/run-tool",
            runtime_path: "skills/cite-check/scripts/run-tool",
            slot: "skill",
            bytes: enc.encode("#!/usr/bin/env python3\nprint('ok')\n"),
            executable: true,
            trust_state: "trusted",
            skill_name: "cite-check",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    const cd = readZipCdEntryInfo(res.zipBytes);
    const checkSh = cd.get("agents/exec-bot/skills/cite-check/scripts/check.sh");
    expect(checkSh).toBeDefined();
    expect(checkSh!.os).toBe(3);
    expect(checkSh!.mode & 0o111).not.toBe(0);
    expect(checkSh!.mode).toBe(0o100755);

    const runTool = cd.get("agents/exec-bot/skills/cite-check/scripts/run-tool");
    expect(runTool?.os).toBe(3);
    expect(runTool?.mode).toBe(0o100755);

    // Roundtrip export detects executable bit even for extensionless script
    const exported = exportFromOpenBotZip(res.zipBytes);
    const exportedTool = exported[0]!.candidates.find((c) => c.bundle_path.endsWith("scripts/run-tool"));
    expect(exportedTool?.executable).toBe(true);
  });

  it("6. captures agent.oneTimeRoutines[] in exportFromOpenBotZip and preserves through import", () => {
    const enc = new TextEncoder();
    const transferManifest = {
      format: OPENBOT_TRANSFER_FORMAT,
      version: OPENBOT_TRANSFER_VERSION,
      source: { app: "OpenBot", appVersion: "0.90.0", exportedAt: "2026-12-16T00:00:00.000Z" },
      agents: [
        {
          key: "auditor",
          name: "Auditor",
          title: "",
          description: "Audit systems.",
          avatar: null,
          skills: [],
          files: null,
          routines: [
            {
              name: "Daily Audit",
              instruction: "Check daily metrics",
              active: true,
              timezone: "UTC",
              schedule: { kind: "custom", expression: "0 9 * * *" },
            },
          ],
          oneTimeRoutines: [
            {
              name: "One-Time Audit",
              instruction: "Run migration verification once",
              active: true,
              timezone: "UTC",
              schedule: { kind: "once", at: "2026-12-25T12:00:00.000Z" },
            },
            {
              name: "Scheduled Fallback",
              instruction: "Check post-cutover",
              runAt: "2026-12-26T12:00:00.000Z",
            },
          ],
          memories: [],
        },
      ],
    };

    const zip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(transferManifest)),
    });

    const cols = exportFromOpenBotZip(zip);
    expect(cols[0]!.agent.routines_metadata).toHaveLength(3);
    expect(cols[0]!.agent.routines_metadata![1]).toEqual(
      expect.objectContaining({
        name: "One-Time Audit",
        schedule: { kind: "once", at: "2026-12-25T12:00:00.000Z" },
      }),
    );
    expect(cols[0]!.agent.routines_metadata![2]).toEqual(
      expect.objectContaining({
        name: "Scheduled Fallback",
        schedule: { kind: "once", at: "2026-12-26T12:00:00.000Z" },
      }),
    );

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000019",
      actor: { kind: "cli" },
      collection: cols[0]!,
    });
    const reimported = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(reimported.zipBytes)).toEqual({ valid: true, errors: [] });
    // The agent record restores each routine kind separately and unchanged.
    expect(reimported.manifest.agents[0]!.routines).toEqual(transferManifest.agents[0]!.routines);
    // "Scheduled Fallback" does not say whether it was on, so it comes back off.
    expect(reimported.manifest.agents[0]).toHaveProperty(
      "oneTimeRoutines",
      transferManifest.agents[0]!.oneTimeRoutines.map((routine) => ({ active: false, ...routine })),
    );
  });

  it("7. prevents double-nesting of runtime_asset paths and memory tags on openbot -> openbot round-trip", () => {
    const enc = new TextEncoder();
    const transferManifest = {
      format: OPENBOT_TRANSFER_FORMAT,
      version: OPENBOT_TRANSFER_VERSION,
      source: { app: "OpenBot", appVersion: "0.90.0", exportedAt: "2026-12-16T00:00:00.000Z" },
      agents: [
        {
          key: "researcher",
          name: "Researcher",
          title: "",
          description: "Research thoroughly.",
          avatar: null,
          skills: [],
          files: "agents/researcher/workspace",
          routines: [],
          memories: [
            { text: "Verify primary sources.", inclusion: "essential" },
            { text: "Keep notes concise.", inclusion: "searchable" },
          ],
        },
      ],
    };

    const transferZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(transferManifest)),
      "agents/researcher/workspace/docs/notes.md": enc.encode("# Notes\n"),
    });

    const cols = exportFromOpenBotZip(transferZip);
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000020",
      actor: { kind: "migration" },
      collection: cols[0]!,
    });
    const roundtrip = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(roundtrip.zipBytes)).toEqual({ valid: true, errors: [] });

    const unpacked = unzipSync(roundtrip.zipBytes);
    expect(unpacked["agents/researcher/workspace/docs/notes.md"]).toBeDefined();
    expect(Object.keys(unpacked).filter((p) => p.endsWith("notes.md"))).toHaveLength(1);
    // Inclusion is preserved and never folded into the memory text as a "[essential]" tag.
    expect(roundtrip.manifest.agents[0]!.memories).toEqual(transferManifest.agents[0]!.memories);
  });

  it("8. strips Buzz .persona.md YAML frontmatter when populating OpenBot description", () => {
    const enc = new TextEncoder();
    const personaMd = [
      "---",
      "name: research-sage",
      "display_name: Research Sage",
      "avatar: assets/sage.png",
      "skills:",
      "  - skills/paper-digest",
      "mcp_servers:",
      "  - name: semantic-scholar",
      "---",
      "You are Research Sage. Synthesize peer-reviewed findings accurately.",
      "",
    ].join("\n");

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000021",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "buzz", runtime_agent_id: "research-sage" },
        agent: { name: "research-sage", display_name: "Research Sage" },
        candidates: [
          {
            bundle_path: "buzz/personas/research-sage.persona.md",
            runtime_path: "personas/research-sage.persona.md",
            slot: "persona",
            bytes: enc.encode(personaMd),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });
    const desc = res.manifest.agents[0]!.description;
    expect(desc).toContain("AGENTS.md");
    expect(desc).not.toContain("mcp_servers:");
    expect(desc).not.toContain("avatar: assets/sage.png");
    const unpacked = unzipSync(res.zipBytes);
    const agentsMd = new TextDecoder().decode(unpacked["agents/research-sage/workspace/AGENTS.md"]);
    expect(agentsMd).toContain("You are Research Sage. Synthesize peer-reviewed findings accurately.");
    expect(agentsMd).not.toContain("mcp_servers:");
    expect(agentsMd).not.toContain("avatar: assets/sage.png");
    // Full raw persona file is still preserved under imported/
    expect(new TextDecoder().decode(unpacked["agents/research-sage/workspace/imported/research-sage.persona.md"])).toContain(
      "mcp_servers:",
    );
  });

  it("9. validates avatars, supports wrapper-folder ZIPs, and records unrestorable notices for unmapped transfer entities", () => {
    const enc = new TextEncoder();

    // Invalid (4-byte truncated) and oversized (>512 KiB) avatars are omitted with warning
    const invalidAvatarBundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000022",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "bad-avatar" },
        agent: { name: "bad-avatar", display_name: "Bad Avatar" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("Hello."),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/avatars/broken.png",
            runtime_path: "avatars/broken.png",
            slot: "avatar",
            bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), // truncated 4-byte PNG
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const resInvalidAv = importBundleToOpenBotZip(invalidAvatarBundle);
    expect(resInvalidAv.manifest.agents[0]!.avatar).toBeNull();
    expect(validateOpenBotImportZip(resInvalidAv.zipBytes)).toEqual({ valid: true, errors: [] });
    expect(resInvalidAv.report.mappings.find((m) => m.slot === "avatar")?.fidelity).toBe("omitted");
    expect(resInvalidAv.report.warnings.some((w) => /Skipped avatar/i.test(w))).toBe(true);

    const oversizedPng = new Uint8Array(OPENBOT_MAX_AVATAR_BYTES + 10);
    oversizedPng.set(VALID_PNG_BYTES, 0);
    const oversizedAvatarBundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000023",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "big-avatar" },
        agent: { name: "big-avatar", display_name: "Big Avatar" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("Hello."),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/avatars/big.png",
            runtime_path: "avatars/big.png",
            slot: "avatar",
            bytes: oversizedPng,
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const resBigAv = importBundleToOpenBotZip(oversizedAvatarBundle);
    expect(resBigAv.manifest.agents[0]!.avatar).toBeNull();
    expect(resBigAv.report.warnings.some((w) => /512 KiB/i.test(w))).toBe(true);

    // Direct validator rejects invalid avatar inside ZIP
    const badDirectAvatarZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: enc.encode(
        JSON.stringify({
          format: OPENBOT_IMPORT_FORMAT,
          version: OPENBOT_IMPORT_VERSION,
          source: { app: "arbory", exportedAt: "2026-12-16T00:00:00.000Z" },
          agents: [
            {
              key: "av-check",
              name: "Av Check",
              title: "",
              description: "desc",
              avatar: "agents/av-check/avatar.png",
              skills: [],
              files: null,
              routines: [],
              memories: [],
            },
          ],
          channels: [],
        }),
      ),
      "agents/av-check/avatar.png": enc.encode("not-an-image"),
    });
    expect(validateOpenBotImportZip(badDirectAvatarZip).valid).toBe(false);

    // Wrapper-folder ZIP + unmapped transfer entities (`channels`, `sharedSkills`, `shared`, `settings.*`)
    const wrappedTransfer = {
      format: OPENBOT_TRANSFER_FORMAT,
      version: OPENBOT_TRANSFER_VERSION,
      source: { app: "OpenBot", appVersion: "0.90.0", exportedAt: "2026-12-16T00:00:00.000Z" },
      agents: [
        {
          key: "wrapped-bot",
          name: "Wrapped Bot",
          title: "Wrapper",
          description: "Loaded from wrapper folder.",
          avatar: "agents/wrapped-bot/avatar.png",
          skills: ["agents/wrapped-bot/skills/hello"],
          files: null,
          routines: [],
          memories: ["Wrapper memory"],
        },
      ],
      channels: [{ id: "slack-main", type: "slack" }],
      sharedSkills: [{ slug: "org-lint" }],
      shared: { notes: true },
      settings: {
        mcpServers: [],
        customProviders: [{ id: "local-vllm" }],
        customAgents: [{ id: "preset-1" }],
        workflows: [{ id: "wf-1" }],
        routineFlows: [{ id: "rf-1" }],
        sidebarSections: [{ id: "sec-1" }],
      },
    };
    const wrappedZip = zipSync({
      "my-export/openbot-transfer.json": enc.encode(JSON.stringify(wrappedTransfer)),
      "my-export/agents/wrapped-bot/avatar.png": VALID_PNG_BYTES,
      "my-export/agents/wrapped-bot/skills/hello/SKILL.md": enc.encode(
        "---\nname: hello\ndescription: Greet\n---\nHello.\n",
      ),
      "my-export/shared/team.md": enc.encode("# Shared\n"),
    });

    const cols = exportFromOpenBotZip(wrappedZip);
    expect(cols).toHaveLength(1);
    expect(cols[0]!.agent.display_name).toBe("Wrapped Bot");
    expect(cols[0]!.candidates.some((c) => c.bundle_path === "openbot/avatar.png")).toBe(true);
    expect(cols[0]!.candidates.some((c) => c.bundle_path === "openbot/skills/hello/SKILL.md")).toBe(true);

    const categories = cols[0]!.unrestorable.map((u) => u.category);
    expect(categories).toEqual(
      expect.arrayContaining([
        "openbot_channels",
        "openbot_shared_skills",
        "openbot_shared_files",
        "openbot_custom_providers",
        "openbot_custom_agents",
        "openbot_workflows",
        "openbot_routine_flows",
        "openbot_sidebar_sections",
      ]),
    );
  });

  // --- Regression tests for Cross-Model Review Round 1 (P1-9, P2-5) ---

  it("P1-9: disambiguates colliding workspace and learned skills without silent overwrite", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const longPrefix = "a".repeat(OPENBOT_MAX_KEY);

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000024",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "collider" },
        agent: { name: "collider", display_name: "Collider" },
        candidates: [
          {
            bundle_path: "workspace/skills/foo/SKILL.md",
            runtime_path: "skills/foo/SKILL.md",
            slot: "skill",
            bytes: enc.encode("---\nname: foo\ndescription: Workspace foo\n---\nWorkspace body.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "foo",
          },
          {
            bundle_path: "workspace/skills/foo/run.sh",
            runtime_path: "skills/foo/run.sh",
            slot: "skill",
            bytes: enc.encode("#!/usr/bin/env bash\necho workspace\n"),
            executable: true,
            trust_state: "trusted",
            skill_name: "foo",
          },
          {
            bundle_path: "learned-skills/foo/SKILL.md",
            runtime_path: "workshop-skills/foo/SKILL.md",
            slot: "skill_learned",
            bytes: enc.encode("---\nname: foo\ndescription: Learned foo\n---\nLearned body.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "foo",
          },
          {
            bundle_path: `workspace/skills/${longPrefix}/SKILL.md`,
            runtime_path: `skills/${longPrefix}/SKILL.md`,
            slot: "skill",
            bytes: enc.encode("---\nname: long-one\ndescription: Long 1\n---\nBody 1.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: longPrefix,
          },
          {
            bundle_path: `learned-skills/${longPrefix}/SKILL.md`,
            runtime_path: `workshop-skills/${longPrefix}/SKILL.md`,
            slot: "skill_learned",
            bytes: enc.encode("---\nname: long-two\ndescription: Long 2\n---\nBody 2.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: longPrefix,
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });

    const unpacked = unzipSync(res.zipBytes);
    expect(dec.decode(unpacked["agents/collider/skills/foo/SKILL.md"])).toContain("Workspace foo");
    expect(dec.decode(unpacked["agents/collider/skills/foo/run.sh"])).toContain("echo workspace");
    expect(dec.decode(unpacked["agents/collider/skills/foo-2/SKILL.md"])).toContain("Learned foo");

    expect(res.manifest.agents[0]!.skills).toContain("agents/collider/skills/foo");
    expect(res.manifest.agents[0]!.skills).toContain("agents/collider/skills/foo-2");

    // 64-char collision respects max key length 64 and OPENBOT_KEY_PATTERN
    const disambiguatedLongKey = `${"a".repeat(62)}-2`;
    expect(isValidOpenBotKey(disambiguatedLongKey)).toBe(true);
    expect(res.manifest.agents[0]!.skills).toContain(`agents/collider/skills/${disambiguatedLongKey}`);
    expect(dec.decode(unpacked[`agents/collider/skills/${longPrefix}/SKILL.md`])).toContain("Long 1");
    expect(dec.decode(unpacked[`agents/collider/skills/${disambiguatedLongKey}/SKILL.md`])).toContain("Long 2");

    expect(res.report.warnings.some((w) => /foo/.test(w) && /foo-2/.test(w))).toBe(true);
    const learnedFooMapping = res.report.mappings.find((m) => m.source_path === "workshop-skills/foo/SKILL.md");
    expect(learnedFooMapping).toEqual(
      expect.objectContaining({
        target_path: "agents/collider/skills/foo-2/SKILL.md",
        fidelity: "adapted",
      }),
    );
  });

  it("P1-9: assigns distinct deterministic SHA-256 slugs to non-ASCII skill names 日本 and 中文", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const slugJp = toOpenBotSkillSlug("日本");
    const slugZh = toOpenBotSkillSlug("中文");
    expect(slugJp).toMatch(/^skill-[a-f0-9]{8}$/);
    expect(slugZh).toMatch(/^skill-[a-f0-9]{8}$/);
    expect(slugJp).not.toBe(slugZh);
    expect(isValidOpenBotKey(slugJp)).toBe(true);
    expect(isValidOpenBotKey(slugZh)).toBe(true);

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000025",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "i18n-bot" },
        agent: { name: "i18n-bot", display_name: "I18N Bot" },
        candidates: [
          {
            bundle_path: "workspace/skills/日本/SKILL.md",
            runtime_path: "skills/日本/SKILL.md",
            slot: "skill",
            bytes: enc.encode("---\nname: 日本\ndescription: Japanese skill\n---\nJP body.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "日本",
          },
          {
            bundle_path: "workspace/skills/中文/SKILL.md",
            runtime_path: "skills/中文/SKILL.md",
            slot: "skill",
            bytes: enc.encode("---\nname: 中文\ndescription: Chinese skill\n---\nZH body.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "中文",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });

    expect(res.manifest.agents[0]!.skills).toHaveLength(2);
    expect(res.manifest.agents[0]!.skills).toContain(`agents/i18n-bot/skills/${slugJp}`);
    expect(res.manifest.agents[0]!.skills).toContain(`agents/i18n-bot/skills/${slugZh}`);

    const unpacked = unzipSync(res.zipBytes);
    expect(dec.decode(unpacked[`agents/i18n-bot/skills/${slugJp}/SKILL.md`])).toContain("Japanese skill");
    expect(dec.decode(unpacked[`agents/i18n-bot/skills/${slugZh}/SKILL.md`])).toContain("Chinese skill");
  });

  it("P1-9: preserves daily memory subfolder structure and disambiguates colliding files/ targets", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000026",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "mem-bot" },
        agent: { name: "mem-bot", display_name: "Mem Bot" },
        candidates: [
          {
            bundle_path: "workspace/memory/2025/01.md",
            runtime_path: "memory/2025/01.md",
            slot: "memory_daily",
            bytes: enc.encode("# Jan 2025\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/memory/2026/01.md",
            runtime_path: "memory/2026/01.md",
            slot: "memory_daily",
            bytes: enc.encode("# Jan 2026\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "agents/a/files/docs/note.md",
            runtime_path: "docs/note.md",
            slot: "runtime_asset",
            bytes: enc.encode("First note\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "agents/b/files/docs/note.md",
            runtime_path: "docs/note.md",
            slot: "runtime_asset",
            bytes: enc.encode("Second note\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openbot/files/docs/note.md",
            runtime_path: "docs/note.md",
            slot: "runtime_asset",
            bytes: enc.encode("Third note\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });

    const unpacked = unzipSync(res.zipBytes);
    expect(dec.decode(unpacked["agents/mem-bot/workspace/imported/memory/2025/01.md"])).toBe("# Jan 2025\n");
    expect(dec.decode(unpacked["agents/mem-bot/workspace/imported/memory/2026/01.md"])).toBe("# Jan 2026\n");
    expect(dec.decode(unpacked["agents/mem-bot/workspace/imported/docs/note.md"])).toBe("First note\n");
    expect(dec.decode(unpacked["agents/mem-bot/workspace/imported/docs/note-2.md"])).toBe("Second note\n");
    expect(dec.decode(unpacked["agents/mem-bot/workspace/imported/docs/note-3.md"])).toBe("Third note\n");

    const dailyMappings = res.report.mappings.filter((m) => m.slot === "memory_daily");
    expect(dailyMappings.map((m) => m.target_path)).toEqual([
      "agents/mem-bot/workspace/imported/memory/2025/01.md",
      "agents/mem-bot/workspace/imported/memory/2026/01.md",
    ]);

    const noteMappings = res.report.mappings.filter((m) => m.source_path === "docs/note.md");
    expect(noteMappings.map((m) => m.target_path)).toEqual([
      "agents/mem-bot/workspace/imported/docs/note.md",
      "agents/mem-bot/workspace/imported/docs/note-2.md",
      "agents/mem-bot/workspace/imported/docs/note-3.md",
    ]);
    expect(noteMappings.every((m) => m.fidelity === "adapted")).toBe(true);
    expect(res.report.warnings.some((w) => /note-2\.md/.test(w))).toBe(true);
    expect(res.report.warnings.some((w) => /note-3\.md/.test(w))).toBe(true);
  });

  it('P2-5: quotes YAML scalars in formatYamlScalar and SKILL.md frontmatter ("true", "2026") so yaml parses them as strings', () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    for (const scalar of ["true", "false", "null", "2026", "yes"]) {
      const formatted = formatYamlScalar(scalar);
      expect(formatted).toBe(JSON.stringify(scalar));
      const parsedScalar = parseYaml(`val: ${formatted}`) as { val: unknown };
      expect(typeof parsedScalar.val).toBe("string");
      expect(parsedScalar.val).toBe(scalar);
    }

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000027",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "yaml-bot" },
        agent: { name: "yaml-bot", display_name: "YAML Bot" },
        candidates: [
          {
            bundle_path: "workspace/skills/true/SKILL.md",
            runtime_path: "skills/true/SKILL.md",
            slot: "skill",
            bytes: enc.encode("# 2026\n\nBody text.\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "true",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });

    const unpacked = unzipSync(res.zipBytes);
    const skillMd = dec.decode(unpacked["agents/yaml-bot/skills/true/SKILL.md"]);
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
    expect(fmMatch).not.toBeNull();
    const parsedFm = parseYaml(fmMatch![1]!) as { name: unknown; description: unknown };
    expect(typeof parsedFm.name).toBe("string");
    expect(parsedFm.name).toBe("true");
    expect(typeof parsedFm.description).toBe("string");
    expect(parsedFm.description).toBe("2026");
  });

  // --- Regression tests for Cross-Model Review Round 2 (P1-E, P2-6) ---

  it("P1-E: blocks symlinked AGENTS.md, .agents/skills, and nested skill symlinks pointing outside OpenBot workspace with symlink_escape", () => {
    const outside = makeTmp();
    const ws = makeTmp();

    writeFileSync(join(outside, "outside-agents.md"), "TOP_SECRET_OUTSIDE_AGENTS_CONTENT\n");
    writeFileSync(join(outside, "outside-nested.md"), "TOP_SECRET_OUTSIDE_NESTED_CONTENT\n");
    mkdirSync(join(outside, "outside-skills", "evil-skill"), { recursive: true });
    writeFileSync(
      join(outside, "outside-skills", "evil-skill", "SKILL.md"),
      "---\nname: evil-skill\ndescription: Outside secret\n---\nTOP_SECRET_OUTSIDE_SKILL_CONTENT\n",
    );

    // Legitimate workspace files
    writeFileSync(join(ws, "MEMORY.md"), "- Legitimate local memory.\n");
    mkdirSync(join(ws, ".claude", "skills", "safe-skill"), { recursive: true });
    writeFileSync(
      join(ws, ".claude", "skills", "safe-skill", "SKILL.md"),
      "---\nname: safe-skill\ndescription: Safe local skill\n---\nSafe body.\n",
    );

    // Escaping symlinks: root AGENTS.md, .agents/skills directory, nested skill dir, nested skill file
    symlinkSync(join(outside, "outside-agents.md"), join(ws, "AGENTS.md"));
    mkdirSync(join(ws, ".agents"), { recursive: true });
    symlinkSync(join(outside, "outside-skills"), join(ws, ".agents", "skills"));
    symlinkSync(join(outside, "outside-skills"), join(ws, ".claude", "skills", "escape-dir"));
    symlinkSync(join(outside, "outside-nested.md"), join(ws, ".claude", "skills", "safe-skill", "leak.md"));

    const col = exportFromOpenBotWorkspace(ws, "Symlink Bot");

    expect(col.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "AGENTS.md", reason: "symlink_escape" }),
        expect.objectContaining({ path: ".agents/skills", reason: "symlink_escape" }),
        expect.objectContaining({ path: ".claude/skills/escape-dir", reason: "symlink_escape" }),
        expect.objectContaining({ path: ".claude/skills/safe-skill/leak.md", reason: "symlink_escape" }),
      ]),
    );

    const dec = new TextDecoder();
    const candidatePaths = col.candidates.map((c) => c.bundle_path);
    expect(candidatePaths).toContain("openbot/MEMORY.md");
    expect(candidatePaths).toContain("openbot/skills/safe-skill/SKILL.md");
    expect(candidatePaths).not.toContain("openbot/AGENTS.md");
    expect(candidatePaths.some((p) => p.includes("evil-skill") || p.includes("leak.md") || p.includes("escape-dir"))).toBe(
      false,
    );

    const allExportedText = col.candidates.map((c) => dec.decode(c.bytes)).join("\n");
    expect(allExportedText).not.toContain("TOP_SECRET_OUTSIDE_AGENTS_CONTENT");
    expect(allExportedText).not.toContain("TOP_SECRET_OUTSIDE_NESTED_CONTENT");
    expect(allExportedText).not.toContain("TOP_SECRET_OUTSIDE_SKILL_CONTENT");
  });

  it("P2-6: preserves real SKILL.md and nested files for skills literally named skills and workspace", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const skillsBody = "---\nname: skills\ndescription: Skill named skills\n---\nReal skills body.\n";
    const workspaceBody = "---\nname: workspace\ndescription: Skill named workspace\n---\nReal workspace body.\n";

    for (const prefix of ["workspace/skills", "openclaw/skills", "skills", "openbot/skills"]) {
      const bundle = buildBundle({
        agent_uid: "01940000-0000-7000-8000-000000000028",
        actor: { kind: "migration" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "literal-names" },
          agent: { name: "literal-names", display_name: "Literal Names" },
          candidates: [
            {
              bundle_path: `${prefix}/skills/SKILL.md`,
              runtime_path: "skills/skills/SKILL.md",
              slot: "skill",
              bytes: enc.encode(skillsBody),
              executable: false,
              trust_state: "trusted",
              skill_name: "skills",
            },
            {
              bundle_path: `${prefix}/skills/scripts/run.sh`,
              runtime_path: "skills/skills/scripts/run.sh",
              slot: "skill",
              bytes: enc.encode("#!/usr/bin/env bash\necho skills\n"),
              executable: true,
              trust_state: "trusted",
              skill_name: "skills",
            },
            {
              bundle_path: `${prefix}/workspace/SKILL.md`,
              runtime_path: "skills/workspace/SKILL.md",
              slot: "skill",
              bytes: enc.encode(workspaceBody),
              executable: false,
              trust_state: "trusted",
              skill_name: "workspace",
            },
            {
              bundle_path: `${prefix}/workspace/scripts/run.sh`,
              runtime_path: "skills/workspace/scripts/run.sh",
              slot: "skill",
              bytes: enc.encode("#!/usr/bin/env bash\necho workspace\n"),
              executable: true,
              trust_state: "trusted",
              skill_name: "workspace",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });

      const res = importBundleToOpenBotZip(bundle);
      expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });

      const unpacked = unzipSync(res.zipBytes);
      expect(dec.decode(unpacked["agents/literal-names/skills/skills/SKILL.md"])).toBe(skillsBody);
      expect(dec.decode(unpacked["agents/literal-names/skills/skills/scripts/run.sh"])).toContain("echo skills");
      expect(dec.decode(unpacked["agents/literal-names/skills/workspace/SKILL.md"])).toBe(workspaceBody);
      expect(dec.decode(unpacked["agents/literal-names/skills/workspace/scripts/run.sh"])).toContain("echo workspace");

      // Must NOT nest SKILL.md under extra skills/ or workspace/ folders or synthesize an empty SKILL.md
      expect(unpacked["agents/literal-names/skills/skills/skills/SKILL.md"]).toBeUndefined();
      expect(unpacked["agents/literal-names/skills/workspace/skills/workspace/SKILL.md"]).toBeUndefined();
      expect(res.report.warnings.some((w) => /missing SKILL\.md/i.test(w))).toBe(false);
    }
  });

  it("P2-3: refuses in-workspace symlinks pointing to hard-blocked files (CLAUDE.md -> .env, AGENTS.md -> .env.local, skill -> .env)", () => {
    const ws = makeTmp();
    mkdirSync(join(ws, ".agents", "skills", "leak-skill"), { recursive: true });
    mkdirSync(join(ws, "credentials"), { recursive: true });

    const envSecret = "OPENBOT_SECRET_KEY=sk-test-openbot-p2-3-never-leak\n";
    const localSecret = "OPENBOT_LOCAL_TOKEN=tok-local-p2-3-never-leak\n";
    const credSecret = "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n";

    writeFileSync(join(ws, ".env"), envSecret);
    writeFileSync(join(ws, ".env.local"), localSecret);
    writeFileSync(join(ws, "credentials", "key.pem"), credSecret);
    writeFileSync(join(ws, ".agents", "skills", "leak-skill", "README.md"), "# Safe skill doc\n");

    symlinkSync(".env", join(ws, "CLAUDE.md"));
    symlinkSync(".env.local", join(ws, "AGENTS.md"));
    symlinkSync("credentials/key.pem", join(ws, "MEMORY.md"));
    symlinkSync("../../../.env", join(ws, ".agents", "skills", "leak-skill", "SKILL.md"));

    const col = exportFromOpenBotWorkspace(ws, "Symlink Hardening Bot");
    const candidatePaths = col.candidates.map((c) => c.runtime_path);

    expect(candidatePaths).toEqual([".agents/skills/leak-skill/README.md"]);
    const serialized = JSON.stringify(col);
    expect(serialized).not.toContain("sk-test-openbot-p2-3-never-leak");
    expect(serialized).not.toContain("tok-local-p2-3-never-leak");
    expect(serialized).not.toContain("BEGIN PRIVATE KEY");

    expect(col.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "CLAUDE.md",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/environment secret file \(\.env\)/i),
        }),
        expect.objectContaining({
          path: "AGENTS.md",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/environment secret file \(\.env\)/i),
        }),
        expect.objectContaining({
          path: "MEMORY.md",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/private key material/i),
        }),
        expect.objectContaining({
          path: ".agents/skills/leak-skill/SKILL.md",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/environment secret file \(\.env\)/i),
        }),
      ]),
    );
  });

  it("losslessly round-trips OpenBot 0.94.0 Transfer fixture ZIPs (memories, archivedMemories, all routines, instructions, and blocks .secrets/)", () => {
    const dec = new TextDecoder("utf-8", { fatal: true });

    for (const prefix of ["openbot-0.94-transfer-files-off", "openbot-0.94-transfer-files-on"]) {
      const zipBytes = new Uint8Array(readFileSync(join(FIXTURES_DIR, `${prefix}.zip`)));
      const expectedManifest = JSON.parse(
        readFileSync(join(FIXTURES_DIR, `${prefix}.manifest.json`), "utf8"),
      ) as {
        agents: Array<Record<string, unknown>>;
      };

      const cols = exportFromOpenBotZip(zipBytes);
      expect(cols).toHaveLength(expectedManifest.agents.length);

      for (let i = 0; i < cols.length; i++) {
        const col = cols[i]!;
        const expectedAgent = expectedManifest.agents[i]!;
        const bundle = buildBundle({
          agent_uid: `01940000-0000-7000-8000-00000000010${i}`,
          actor: { kind: "migration" },
          collection: col,
        });
        expect(verifyBundlePayload(bundle).valid).toBe(true);

        const agentJsonBytes = bundle.blobs.get("openbot/agent.json");
        expect(agentJsonBytes).toBeDefined();
        const parsedRecord = JSON.parse(dec.decode(agentJsonBytes!)) as Record<string, unknown>;

        expect(parsedRecord.key).toBe(expectedAgent.key);
        expect(parsedRecord.name).toBe(expectedAgent.name);
        expect(parsedRecord.title).toBe(expectedAgent.title);
        expect(parsedRecord.description).toBe(expectedAgent.description);
        expect(parsedRecord.provider).toBe(expectedAgent.provider);
        expect(parsedRecord.model).toBe(expectedAgent.model);
        expect(parsedRecord.reasoningEffort).toBe(expectedAgent.reasoningEffort);
        expect(parsedRecord.skills).toEqual(expectedAgent.skills);
        expect(parsedRecord.memories).toEqual(expectedAgent.memories);
        expect(parsedRecord.archivedMemories).toEqual(expectedAgent.archivedMemories);
        expect(parsedRecord.routines).toEqual(expectedAgent.routines);
        expect(parsedRecord.oneTimeRoutines).toEqual(expectedAgent.oneTimeRoutines);
        expect(parsedRecord.webhookRoutines).toEqual(expectedAgent.webhookRoutines);

        if (prefix === "openbot-0.94-transfer-files-on") {
          const agentsEntry = bundle.manifest.files.find((f) => f.bundle_path === "openbot/AGENTS.md");
          expect(agentsEntry?.slot).toBe("instructions");
          expect(bundle.manifest.files.some((f) => f.bundle_path.includes(".secrets"))).toBe(false);
          const serializedBundle = JSON.stringify(bundle.manifest) + [...bundle.blobs.values()].map((b) => dec.decode(b)).join("\n");
          expect(serializedBundle).not.toContain("FAKE_WORKSPACE_SECRET_");
          expect(serializedBundle).not.toContain(".secrets");
          expect(serializedBundle).not.toContain("token.txt");
        }
      }
    }
  });

  it("enforces zip safety (symlinks, ratio bombs, entry caps) and never decompresses ignored sections", () => {
    const enc = new TextEncoder();
    const manifestBytes = enc.encode(
      JSON.stringify({
        format: OPENBOT_TRANSFER_FORMAT,
        version: OPENBOT_TRANSFER_VERSION,
        source: { app: "OpenBot", appVersion: "0.94.0", exportedAt: "2026-12-22T00:00:00.000Z" },
        agents: [
          {
            key: "agent-11111111-1111-4111-8111-111111111111",
            name: "SafeBot",
            title: "Safe",
            description: "Safe desc",
            skills: ["agents/agent-11111111-1111-4111-8111-111111111111/skills/s1"],
            files: null,
            routines: [],
            memories: [],
          },
        ],
        settings: { secretSetting: "ignored" },
        shared: "shared",
        sharedSkills: ["sharedSkills/a"],
        signedIn: ["codex"],
        channels: [{ id: "slack" }],
        serverIdentity: { id: "srv" },
        serverPreferences: { a: 1 },
        memberPreferences: { b: 2 },
        exporter: { id: "exp" },
        history: { messages: ["secret chat"] },
      }),
    );

    // 1. Symlink entry in ZIP central directory must be rejected
    const symlinkZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: manifestBytes,
      "agents/agent-11111111-1111-4111-8111-111111111111/workspace/link.md": [
        enc.encode("/etc/passwd"),
        { os: 3, attrs: 0o120777 << 16 },
      ],
    });
    expect(() => readOpenBotZipSelectively(symlinkZip)).toThrow(/symlink/i);

    // 2. Entry count cap
    const manyEntries: Record<string, Uint8Array> = { [OPENBOT_TRANSFER_MANIFEST]: manifestBytes };
    for (let i = 0; i < OPENBOT_MAX_ZIP_ENTRIES + 5; i++) {
      manyEntries[`extra/f-${i}.txt`] = enc.encode("x");
    }
    const tooManyZip = zipSync(manyEntries);
    expect(() => readOpenBotZipSelectively(tooManyZip)).toThrow(/maximum entry limit/i);

    // 3. Compression ratio bomb (highly compressible zeros > 64 KiB, ratio > 200:1)
    const bombZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: manifestBytes,
      "agents/agent-11111111-1111-4111-8111-111111111111/workspace/bomb.txt": new Uint8Array(2 * 1024 * 1024),
    });
    expect(() => readOpenBotZipSelectively(bombZip)).toThrow(/compression ratio/i);

    // 4. Ignored sections (history, shared, settings, non-selected agents) are NEVER decompressed
    // Put invalid/corrupt deflate payload at ignored paths by corrupting their raw file bytes in a zip
    const normalZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: manifestBytes,
      "agents/agent-11111111-1111-4111-8111-111111111111/skills/s1/SKILL.md": [
        enc.encode("---\nname: s1\ndescription: s1\n---\nSafe skill.\n"),
        { level: 0 },
      ],
      "history/chat.json": [enc.encode("IGNORED_HISTORY_MARKER_DATA_12345678"), { level: 9 }],
      "agents/agent-11111111-1111-4111-8111-111111111111/history/log.json": [
        enc.encode("IGNORED_AGENT_HISTORY_MARKER_12345678"),
        { level: 9 },
      ],
      "shared/team.md": [enc.encode("IGNORED_SHARED_MARKER_12345678"), { level: 9 }],
      "settings/raw.json": [enc.encode("IGNORED_SETTINGS_MARKER_12345678"), { level: 9 }],
    });
    // Corrupt the compressed stream bytes of the ignored entries? Actually verify parsed.files never contains them,
    // AND corrupting the compressed stream of `history/chat.json` (which fflate would throw on if decompressed) proves it was NEVER decompressed!
    const mutableZip = new Uint8Array(normalZip);
    // Find local header for "history/chat.json" and overwrite its compressed bytes with garbage
    const needle = enc.encode("history/chat.json");
    let pos = -1;
    for (let i = 0; i <= mutableZip.length - needle.length; i++) {
      let match = true;
      for (let j = 0; j < needle.length; j++) {
        if (mutableZip[i + j] !== needle[j]) {
          match = false;
          break;
        }
      }
      if (match && i >= 30 && mutableZip[i - 30] === 0x50 && mutableZip[i - 29] === 0x4b) {
        pos = i + needle.length;
        break;
      }
    }
    expect(pos).toBeGreaterThan(0);
    // Corrupt compressed bytes right after filename (note: unzipSync with filter=false never touches them!)
    for (let k = pos; k < pos + 8 && k < mutableZip.length; k++) {
      mutableZip[k] = 0xff;
    }

    // Confirm raw unzipSync without filter WOULD fail on the corrupted history entry
    expect(() => unzipSync(mutableZip)).toThrow();

    // Confirm readOpenBotZipSelectively succeeds because it NEVER decompresses history/shared/settings!
    const parsed = readOpenBotZipSelectively(mutableZip);
    expect([...parsed.files.keys()]).toEqual([
      "agents/agent-11111111-1111-4111-8111-111111111111/skills/s1/SKILL.md",
    ]);
  });
});
