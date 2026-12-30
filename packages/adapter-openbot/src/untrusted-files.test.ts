import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bundleSourceOf,
  type BundleFileEntry,
  type BundlePayload,
  type BundleSource,
  type CollectedCandidateFile,
  type MigrationCompatibilityReport,
} from "@arbory/core";
import { importBundleToOpenBotZip, streamOpenBotZip, validateOpenBotImportZip } from "./index.js";
import { bundleOf, candidate, PNG_BYTES } from "./stream-cases.js";

const CLOCK = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));
const VALID_RUNTIMES = new Set(["openclaw", "openbot", "buzz", "generic"]);
const VALID_FIDELITY = new Set(["exact", "adapted", "lossy", "omitted"]);
const REPORT_KEYS = [
  "source_runtime",
  "target_runtime",
  "agent_uid",
  "agent_name",
  "generated_at",
  "mappings",
  "warnings",
  "unrestorable",
  "next_steps",
].sort();

function assertMigrationReportShape(report: MigrationCompatibilityReport): void {
  expect(Object.keys(report).sort()).toEqual(REPORT_KEYS);
  expect(VALID_RUNTIMES.has(report.source_runtime)).toBe(true);
  expect(VALID_RUNTIMES.has(report.target_runtime)).toBe(true);
  expect(report.agent_uid.length).toBeGreaterThanOrEqual(8);
  expect(report.agent_name.length).toBeGreaterThanOrEqual(1);
  expect(Number.isNaN(Date.parse(report.generated_at))).toBe(false);
  for (const m of report.mappings) {
    expect(Object.keys(m).sort()).toEqual(["fidelity", "note", "slot", "source_path", "target_path"]);
    expect(m.slot.length).toBeGreaterThanOrEqual(1);
    expect(m.source_path.length).toBeGreaterThanOrEqual(1);
    expect(m.target_path === null || typeof m.target_path === "string").toBe(true);
    expect(VALID_FIDELITY.has(m.fidelity)).toBe(true);
    expect(typeof m.note).toBe("string");
  }
  for (const w of report.warnings) expect(typeof w).toBe("string");
  for (const u of report.unrestorable) {
    expect(Object.keys(u).sort()).toEqual(["category", "summary"]);
    expect(u.category.length).toBeGreaterThanOrEqual(1);
    expect(u.summary.length).toBeGreaterThanOrEqual(1);
  }
  for (const s of report.next_steps) expect(typeof s).toBe("string");
}

async function collectChunks(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    parts.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function assertNoSentinelsInOpenBotOutput(
  zipBytes: Uint8Array,
  manifest: unknown,
  report: unknown,
  sentinels: readonly string[],
): string {
  const entries = unzipSync(zipBytes);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const pieces: string[] = [JSON.stringify(manifest), JSON.stringify(report)];

  for (const [name, bytes] of Object.entries(entries)) {
    pieces.push(name);
    const text = decoder.decode(bytes);
    pieces.push(text);
    if (name.endsWith(".json")) {
      pieces.push(JSON.stringify(JSON.parse(text)));
    }
  }
  const combined = pieces.join("\n");
  for (const s of sentinels) {
    expect(combined, `sentinel leaked: ${s}`).not.toContain(s);
  }
  return combined;
}

function allSlotsQuarantinedBundle(): { bundle: BundlePayload; sentinels: string[]; quarantinedPaths: string[]; unknownSentinel: string } {
  const sentinels = [
    "Q_SENTINEL_MEM_CURATED_101",
    "Q_SENTINEL_MEM_DAILY_102",
    "Q_SENTINEL_ENGRAM_103",
    "Q_SENTINEL_CORE_104",
    "Q_SENTINEL_USER_105",
    "Q_SENTINEL_AGENTS_106",
    "Q_SENTINEL_SOUL_107",
    "Q_SENTINEL_ID_NAME_108",
    "Q_SENTINEL_ID_THEME_109",
    "Q_SENTINEL_ID_EMOJI_110",
    "Q_SENTINEL_SKILL_MD_111",
    "Q_SENTINEL_SKILL_SH_112",
    "Q_SENTINEL_AVATAR_113",
    "Q_SENTINEL_ASSET_114",
    "q_sentinel_agent_id_115",
  ];
  const unknownSentinel = "UNKNOWN_ALLOWED_FACT_777";
  const avatarBytes = new Uint8Array([
    ...PNG_BYTES,
    ...new TextEncoder().encode("Q_SENTINEL_AVATAR_113"),
  ]);

  const candidates: CollectedCandidateFile[] = [
    candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", `- ${sentinels[0]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/memory/2026-01-01.md", "memory/2026-01-01.md", "memory_daily", `${sentinels[1]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/memory/engram.md", "memory/engram.md", "memory_engram", `- ${sentinels[2]}\n`, { trust_state: "quarantined", engram_slug: "mem/q" }),
    candidate("workspace/memory/core.md", "memory/core.md", "memory_engram", `${sentinels[3]}\n`, { trust_state: "quarantined", engram_slug: "core" }),
    candidate("workspace/USER.md", "USER.md", "user_model", `${sentinels[4]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", `${sentinels[5]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/SOUL.md", "SOUL.md", "persona", `${sentinels[6]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/IDENTITY.md", "IDENTITY.md", "identity", `# Identity\n- Name: ${sentinels[7]}\n- Theme: ${sentinels[8]}\n- Emoji: ${sentinels[9]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/skills/bad-skill/SKILL.md", "skills/bad-skill/SKILL.md", "skill", `---\nname: bad-skill\ndescription: ${sentinels[10]}\n---\n${sentinels[10]}\n`, { trust_state: "quarantined", skill_name: "bad-skill" }),
    candidate("workspace/skills/bad-skill/run.sh", "skills/bad-skill/run.sh", "skill", `#!/bin/sh\necho ${sentinels[11]}\n`, { trust_state: "quarantined", skill_name: "bad-skill", executable: true }),
    candidate("workspace/avatar.png", "avatar.png", "avatar", avatarBytes, { trust_state: "quarantined" }),
    candidate("workspace/assets/doc.txt", "assets/doc.txt", "runtime_asset", `${sentinels[13]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/memory/trusted-note.md", "memory/trusted-note.md", "memory_daily", "Safe trusted daily note.\n", { trust_state: "trusted" }),
    candidate("workspace/memory/unknown-note.md", "memory/unknown-note.md", "memory_daily", `${unknownSentinel}\n`, { trust_state: "unknown" }),
  ];

  const bundle = bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: sentinels[14]! },
    agent: {
      name: sentinels[14]!,
      display_name: sentinels[7]!,
      theme: sentinels[8]!,
      description: sentinels[8]!,
      emoji: sentinels[9]!,
      avatar_path: "workspace/avatar.png",
      model: "model-x",
    },
    candidates,
  });

  const quarantinedPaths = bundle.manifest.files
    .filter((f) => f.trust_state === "quarantined")
    .map((f) => f.runtime_path);

  return { bundle, sentinels, quarantinedPaths, unknownSentinel };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(CLOCK);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("OpenBot converter excludes quarantined files", () => {
  it("excludes every quarantined slot in sync and streamed writers, never reads quarantined blobs, keeps unknown files, and does not mutate input", async () => {
    const { bundle, sentinels, quarantinedPaths, unknownSentinel } = allSlotsQuarantinedBundle();
    const beforeSnapshot = {
      manifest: structuredClone(bundle.manifest),
      blobs: [...bundle.blobs.entries()].map(([k, v]) => [k, new Uint8Array(v)]),
    };

    // Sync
    const syncOut = importBundleToOpenBotZip(bundle);
    const syncCheck = validateOpenBotImportZip(syncOut.zipBytes);
    expect(syncCheck.valid, syncCheck.errors.join("; ")).toBe(true);
    const syncCombined = assertNoSentinelsInOpenBotOutput(syncOut.zipBytes, syncOut.manifest, syncOut.report, sentinels);
    expect(syncCombined).toContain(unknownSentinel);
    expect(syncOut.report.warnings.some((w) => w.includes("Quarantined file in bundle"))).toBe(false);
    expect(syncOut.report.warnings.some((w) => w.includes('"memory/unknown-note.md"'))).toBe(true);

    for (let i = 0; i < quarantinedPaths.length; i++) {
      const m = syncOut.report.mappings[i];
      expect(m?.source_path).toBe(quarantinedPaths[i]);
      expect(m?.fidelity).toBe("omitted");
      expect(m?.target_path).toBeNull();
    }

    assertMigrationReportShape(syncOut.report);

    // Streamed with read spy
    const baseSource = bundleSourceOf(bundle);
    const readPaths: string[] = [];
    const spySource: BundleSource = {
      manifest: baseSource.manifest,
      read(entry: BundleFileEntry, signal?: AbortSignal) {
        readPaths.push(entry.runtime_path);
        return baseSource.read(entry, signal);
      },
    };
    const streamed = await streamOpenBotZip(spySource);
    const streamZipBytes = await collectChunks(streamed.chunks);
    const streamCheck = validateOpenBotImportZip(streamZipBytes);
    expect(streamCheck.valid, streamCheck.errors.join("; ")).toBe(true);
    const streamCombined = assertNoSentinelsInOpenBotOutput(streamZipBytes, streamed.manifest, streamed.report, sentinels);
    expect(streamCombined).toContain(unknownSentinel);
    for (const qPath of quarantinedPaths) {
      expect(readPaths).not.toContain(qPath);
    }

    // Input untouched
    expect(bundle.manifest).toEqual(beforeSnapshot.manifest);
    expect([...bundle.blobs.entries()].map(([k, v]) => [k, new Uint8Array(v)])).toEqual(beforeSnapshot.blobs);
  });

  it("produces the exact same archive bytes with non-identity quarantined files as without them (fixed clock)", () => {
    const trustedOnly = [
      candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", "Safe rules.\n"),
      candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", "- Safe memory.\n"),
    ];
    const withQuarantined = [
      ...trustedOnly,
      candidate("workspace/memory/bad.md", "memory/bad.md", "memory_daily", "Q_BAD_DAILY_TEXT\n", { trust_state: "quarantined" }),
      candidate("workspace/skills/bad/SKILL.md", "skills/bad/SKILL.md", "skill", "---\nname: bad\n---\nQ_BAD_SKILL\n", { trust_state: "quarantined", skill_name: "bad" }),
    ];

    const cleanOut = importBundleToOpenBotZip(
      bundleOf({
        source: { runtime: "openclaw", runtime_agent_id: "same" },
        agent: { name: "same", display_name: "Same Agent" },
        candidates: trustedOnly,
      }),
    );
    const filteredOut = importBundleToOpenBotZip(
      bundleOf({
        source: { runtime: "openclaw", runtime_agent_id: "same" },
        agent: { name: "same", display_name: "Same Agent" },
        candidates: withQuarantined,
      }),
    );

    expect(filteredOut.zipBytes).toEqual(cleanOut.zipBytes);
  });

  it("excludes quarantined workspace file, listed skill, and named avatar in a canonical openbot/agent.json bundle", () => {
    const wsSentinel = "Q_CANON_WS_401";
    const skillSentinel = "Q_CANON_SKILL_402";
    const avatarSentinel = "Q_CANON_AVATAR_403";
    const avatarBytes = new Uint8Array([...PNG_BYTES, ...new TextEncoder().encode(avatarSentinel)]);
    const recordJson = JSON.stringify({
      key: "canon",
      name: "Canon Agent",
      provider: "codex",
      model: "m",
      files: "agents/canon/workspace",
      skills: ["agents/canon/skills/qskill", "agents/canon/skills/good"],
      avatar: "agents/canon/avatar.png",
      memories: [{ text: "Trusted canon memory.", inclusion: "essential" }],
      routines: [],
    });

    const b = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "canon" },
      agent: { name: "canon", display_name: "Canon Agent", avatar_path: "openbot/avatar.png" },
      candidates: [
        candidate("openbot/agent.json", "agents/canon/agent.json", "runtime_asset", recordJson),
        candidate("openbot/files/note.txt", "agents/canon/workspace/note.txt", "runtime_asset", wsSentinel, { trust_state: "quarantined" }),
        candidate("openbot/skills/qskill/SKILL.md", "agents/canon/skills/qskill/SKILL.md", "skill", `---\nname: qskill\ndescription: ${skillSentinel}\n---\n${skillSentinel}\n`, {
          skill_name: "qskill",
          trust_state: "quarantined",
        }),
        candidate("openbot/skills/good/SKILL.md", "agents/canon/skills/good/SKILL.md", "skill", "---\nname: good\ndescription: Safe skill\n---\nSafe body.\n", {
          skill_name: "good",
        }),
        candidate("openbot/avatar.png", "agents/canon/avatar.png", "avatar", avatarBytes, { trust_state: "quarantined" }),
      ],
    });

    const out = importBundleToOpenBotZip(b);
    const check = validateOpenBotImportZip(out.zipBytes);
    expect(check.valid, check.errors.join("; ")).toBe(true);
    assertNoSentinelsInOpenBotOutput(out.zipBytes, out.manifest, out.report, [wsSentinel, skillSentinel, avatarSentinel]);
    expect(out.manifest.agents[0]?.avatar).toBeNull();
    expect(out.manifest.agents[0]?.skills).toEqual(["agents/canon/skills/good"]);
  });

  it("drops openbot/agent.json when a rendering or openbot-connection memory is quarantined, and drops renderings when record is quarantined", () => {
    const recordSentinel = "Q_RECORD_SENTINEL_201";
    const recordJson = JSON.stringify({
      key: "k",
      name: recordSentinel,
      provider: "codex",
      model: "m",
      memories: [{ text: recordSentinel, inclusion: "essential" }],
      routines: [],
    });

    // Case 1: rendering quarantined -> record dropped
    const b1 = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: "Safe" },
      candidates: [
        candidate("openbot/agent.json", "agents/k/agent.json", "runtime_asset", recordJson),
        candidate("openbot/MEMORY.md", "agents/k/memories.md", "memory_curated", recordSentinel, { trust_state: "quarantined" }),
      ],
    });
    const out1 = importBundleToOpenBotZip(b1);
    assertNoSentinelsInOpenBotOutput(out1.zipBytes, out1.manifest, out1.report, [recordSentinel]);
    expect(out1.report.mappings.map((m) => m.source_path)).toEqual(["agents/k/memories.md", "agents/k/agent.json"]);

    // Case 2: record quarantined -> renderings dropped
    const b2 = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: recordSentinel },
      candidates: [
        candidate("openbot/agent.json", "agents/k/agent.json", "runtime_asset", recordJson, { trust_state: "quarantined" }),
        candidate("openbot/IDENTITY.md", "agents/k/identity.md", "identity", recordSentinel),
        candidate("openbot/INSTRUCTIONS.md", "agents/k/instructions.md", "instructions", recordSentinel),
        candidate("openbot/MEMORY.md", "agents/k/memories.md", "memory_curated", recordSentinel),
      ],
    });
    const out2 = importBundleToOpenBotZip(b2);
    assertNoSentinelsInOpenBotOutput(out2.zipBytes, out2.manifest, out2.report, [recordSentinel]);
    expect(out2.report.mappings).toHaveLength(4);
    expect(out2.report.mappings.every((m) => m.fidelity === "omitted")).toBe(true);

    // Case 3: connection memory quarantined -> record dropped
    const b3 = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: "Safe" },
      candidates: [
        candidate("openbot/agent.json", "openbot-connection/agent.json", "runtime_asset", recordJson),
        candidate("openbot/MEMORY.md", "openbot-connection/memories.md", "memory_curated", recordSentinel, { trust_state: "quarantined" }),
      ],
    });
    const out3 = importBundleToOpenBotZip(b3);
    assertNoSentinelsInOpenBotOutput(out3.zipBytes, out3.manifest, out3.report, [recordSentinel]);
  });

  it("keeps an OpenBot own skill out when its marker is quarantined and reports each file once", () => {
    const markerSentinel = "Q_OWN_MARKER_301";
    const ownSkillSentinel = "OWN_SKILL_CONTENT_302";
    const b = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: "K" },
      candidates: [
        candidate("openbot/skills/own/.openbot-managed.json", ".agents/skills/own/.openbot-managed.json", "skill", markerSentinel, {
          skill_name: "own",
          trust_state: "quarantined",
        }),
        candidate("openbot/skills/own/SKILL.md", ".agents/skills/own/SKILL.md", "skill", `---\nname: own\ndescription: x\n---\n${ownSkillSentinel}\n`, {
          skill_name: "own",
        }),
      ],
    });

    const out = importBundleToOpenBotZip(b);
    assertNoSentinelsInOpenBotOutput(out.zipBytes, out.manifest, out.report, [markerSentinel, ownSkillSentinel]);

    const markerMappings = out.report.mappings.filter((m) => m.source_path === ".agents/skills/own/.openbot-managed.json");
    const skillMappings = out.report.mappings.filter((m) => m.source_path === ".agents/skills/own/SKILL.md");
    expect(markerMappings).toHaveLength(1);
    expect(markerMappings[0]?.note).toMatch(/untrusted/i);
    expect(skillMappings).toHaveLength(1);
    expect(skillMappings[0]?.note).toMatch(/skill of OpenBot itself/i);
  });

  it("excludes SKILL.md when only SKILL.md is quarantined and its script is trusted", () => {
    const skillMdSentinel = "Q_ONLY_SKILL_MD_501";
    const b = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "half-q" },
      agent: { name: "half-q", display_name: "Half Q" },
      candidates: [
        candidate("workspace/skills/partial/SKILL.md", "skills/partial/SKILL.md", "skill", `---\nname: partial\ndescription: ${skillMdSentinel}\n---\n${skillMdSentinel}\n`, {
          skill_name: "partial",
          trust_state: "quarantined",
        }),
        candidate("workspace/skills/partial/run.sh", "skills/partial/run.sh", "skill", "#!/bin/sh\necho ok\n", {
          skill_name: "partial",
          executable: true,
        }),
      ],
    });

    const out = importBundleToOpenBotZip(b);
    const check = validateOpenBotImportZip(out.zipBytes);
    expect(check.valid, check.errors.join("; ")).toBe(true);
    assertNoSentinelsInOpenBotOutput(out.zipBytes, out.manifest, out.report, [skillMdSentinel]);
  });

  it("drops openbot/agent.json when quarantined openbot/MEMORY.md has runtime_path MEMORY.md (sync and streamed)", async () => {
    const memSentinel = "Q_MEM_BUNDLE_PATH_ONLY_701";
    const recordJson = JSON.stringify({
      key: "k",
      name: "Safe Name",
      provider: "codex",
      model: "m",
      memories: [{ text: memSentinel, inclusion: "essential" }],
      routines: [],
    });
    const b = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: "Safe Name" },
      candidates: [
        candidate("openbot/agent.json", "agents/k/agent.json", "runtime_asset", recordJson),
        candidate("openbot/MEMORY.md", "MEMORY.md", "memory_curated", memSentinel, { trust_state: "quarantined" }),
      ],
    });

    const syncOut = importBundleToOpenBotZip(b);
    assertNoSentinelsInOpenBotOutput(syncOut.zipBytes, syncOut.manifest, syncOut.report, [memSentinel]);
    expect(syncOut.report.mappings.map((m) => m.source_path)).toEqual(["MEMORY.md", "agents/k/agent.json"]);

    const baseSource = bundleSourceOf(b);
    const readPaths: string[] = [];
    const spySource: BundleSource = {
      manifest: baseSource.manifest,
      read(entry: BundleFileEntry, signal?: AbortSignal) {
        readPaths.push(entry.runtime_path);
        return baseSource.read(entry, signal);
      },
    };
    const streamed = await streamOpenBotZip(spySource);
    const zipBytes = await collectChunks(streamed.chunks);
    assertNoSentinelsInOpenBotOutput(zipBytes, streamed.manifest, streamed.report, [memSentinel]);
    expect(readPaths).not.toContain("MEMORY.md");
    expect(readPaths).not.toContain("agents/k/agent.json");
  });

  it("drops a stored trusted text avatar when IDENTITY.md is quarantined or shares sha256 with a quarantined entry", async () => {
    const sentinel = "OB_OLD_AVATAR_SECRET_903";
    const quarantinedId = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "old-id" },
      agent: { name: "old-id", display_name: "Old Id", avatar_path: "workspace/notes/secret.md" },
      candidates: [
        candidate("workspace/IDENTITY.md", "IDENTITY.md", "identity", "- Name: Old Id\n- Avatar: notes/secret.md\n", {
          trust_state: "quarantined",
        }),
        candidate("workspace/notes/secret.md", "notes/secret.md", "avatar", sentinel, { trust_state: "trusted" }),
      ],
    });
    const out1 = importBundleToOpenBotZip(quarantinedId);
    assertNoSentinelsInOpenBotOutput(out1.zipBytes, out1.manifest, out1.report, [sentinel]);
    const streamed1 = await streamOpenBotZip(bundleSourceOf(quarantinedId));
    assertNoSentinelsInOpenBotOutput(await collectChunks(streamed1.chunks), streamed1.manifest, streamed1.report, [sentinel]);

    const sameSha = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "old-sha" },
      agent: { name: "old-sha", display_name: "Old Sha", avatar_path: "workspace/avatars/dup.md" },
      candidates: [
        candidate("workspace/IDENTITY.md", "IDENTITY.md", "identity", "- Name: Old Sha\n", { trust_state: "trusted" }),
        candidate("workspace/notes/secret.md", "notes/secret.md", "runtime_asset", sentinel, { trust_state: "quarantined" }),
        candidate("workspace/avatars/dup.md", "avatars/dup.md", "avatar", sentinel, { trust_state: "trusted" }),
      ],
    });
    const out2 = importBundleToOpenBotZip(sameSha);
    assertNoSentinelsInOpenBotOutput(out2.zipBytes, out2.manifest, out2.report, [sentinel]);
  });
});
