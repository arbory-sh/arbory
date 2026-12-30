import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  bundleSourceOf,
  type BundleFileEntry,
  type BundlePayload,
  type BundleSource,
  type CollectedCandidateFile,
  type CollectionResult,
  type MigrationCompatibilityReport,
} from "@arbory/core";
import {
  importBundleToBuzzPack,
  streamBuzzPack,
  validateBuzzPersonaPack,
  type BuzzAgentMetadataExtension,
} from "./index.js";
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

function unzipSync(zip: Uint8Array): Record<string, Uint8Array> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  expect(eocd).toBeGreaterThanOrEqual(0);
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const out: Record<string, Uint8Array> = {};
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    const method = view.getUint16(p + 10, true);
    const csize = view.getUint32(p + 20, true);
    const nlen = view.getUint16(p + 28, true);
    const xlen = view.getUint16(p + 30, true);
    const clen = view.getUint16(p + 32, true);
    const relOff = view.getUint32(p + 42, true);
    const name = dec.decode(zip.subarray(p + 46, p + 46 + nlen));
    const localNlen = view.getUint16(relOff + 26, true);
    const localXlen = view.getUint16(relOff + 28, true);
    const dataStart = relOff + 30 + localNlen + localXlen;
    const raw = zip.subarray(dataStart, dataStart + csize);
    out[name] = method === 8 ? new Uint8Array(inflateRawSync(raw)) : new Uint8Array(raw);
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

async function collectAsync(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let len = 0;
  for await (const chunk of chunks) {
    parts.push(chunk);
    len += chunk.byteLength;
  }
  const buf = new Uint8Array(len);
  let offset = 0;
  for (const p of parts) {
    buf.set(p, offset);
    offset += p.byteLength;
  }
  return buf;
}

function assertNoSentinelsInBuzzOutput(
  output: {
    files: ReadonlyMap<string, Uint8Array> | Record<string, Uint8Array>;
    manifest: unknown;
    nipApEvent?: unknown;
    engrams?: unknown;
    report: unknown;
  },
  sentinels: readonly string[],
): string {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const pieces: string[] = [
    JSON.stringify(output.manifest),
    JSON.stringify(output.report),
  ];
  if (output.nipApEvent !== undefined) pieces.push(JSON.stringify(output.nipApEvent));
  if (output.engrams !== undefined) pieces.push(JSON.stringify(output.engrams));
  const entries = output.files instanceof Map ? output.files.entries() : Object.entries(output.files);
  for (const [name, bytes] of entries) {
    pieces.push(name);
    const text = decoder.decode(bytes);
    pieces.push(text);
    if (name.endsWith(".json")) {
      pieces.push(JSON.stringify(JSON.parse(text)));
    } else if (name.endsWith(".persona.md") && text.startsWith("---\n")) {
      const end = text.indexOf("\n---\n", 4);
      if (end > 0) {
        pieces.push(JSON.stringify(parseYaml(text.slice(4, end))));
      }
    }
  }
  const combined = pieces.join("\n");
  for (const s of sentinels) {
    expect(combined, `sentinel leaked: ${s}`).not.toContain(s);
  }
  return combined;
}

function allSlotsQuarantinedBundle(): {
  bundle: BundlePayload;
  sentinels: string[];
  quarantinedPaths: string[];
  unknownSentinel: string;
} {
  const sentinels = [
    "BQ_SENTINEL_MEM_CURATED_201",
    "BQ_SENTINEL_MEM_DAILY_202",
    "BQ_SENTINEL_ENGRAM_203",
    "BQ_SENTINEL_CORE_204",
    "BQ_SENTINEL_USER_205",
    "BQ_SENTINEL_AGENTS_206",
    "BQ_SENTINEL_SOUL_207",
    "BQ_SENTINEL_ID_NAME_208",
    "BQ_SENTINEL_ID_THEME_209",
    "BQ_SENTINEL_ID_EMOJI_210",
    "BQ_SENTINEL_SKILL_MD_211",
    "BQ_SENTINEL_SKILL_SH_212",
    "BQ_SENTINEL_AVATAR_213",
    "BQ_SENTINEL_ASSET_214",
    "bq_sentinel_agent_id_215",
  ];
  const unknownSentinel = "BUZZ_UNKNOWN_ALLOWED_888";
  const avatarBytes = new Uint8Array([
    ...PNG_BYTES,
    ...new TextEncoder().encode("BQ_SENTINEL_AVATAR_213"),
  ]);

  const candidates: CollectedCandidateFile[] = [
    candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", `- ${sentinels[0]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/memory/2026-01-01.md", "memory/2026-01-01.md", "memory_daily", `${sentinels[1]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/memory/engram.md", "memory/engram.md", "memory_engram", `${sentinels[2]}\n`, { trust_state: "quarantined", engram_slug: "mem/q" }),
    candidate("workspace/memory/core.md", "memory/core.md", "memory_engram", `${sentinels[3]}\n`, { trust_state: "quarantined", engram_slug: "core" }),
    candidate("workspace/USER.md", "USER.md", "user_model", `${sentinels[4]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", `${sentinels[5]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/SOUL.md", "SOUL.md", "persona", `${sentinels[6]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/IDENTITY.md", "IDENTITY.md", "identity", `# Identity\n- Name: ${sentinels[7]}\n- Theme: ${sentinels[8]}\n- Emoji: ${sentinels[9]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/skills/bad-skill/SKILL.md", "skills/bad-skill/SKILL.md", "skill", `---\nname: bad-skill\n---\n${sentinels[10]}\n`, { trust_state: "quarantined", skill_name: "bad-skill" }),
    candidate("workspace/skills/bad-skill/run.sh", "skills/bad-skill/run.sh", "skill", `#!/bin/sh\necho ${sentinels[11]}\n`, { trust_state: "quarantined", skill_name: "bad-skill", executable: true }),
    candidate("workspace/avatar.png", "avatar.png", "avatar", avatarBytes, { trust_state: "quarantined" }),
    candidate("workspace/assets/doc.txt", "assets/doc.txt", "runtime_asset", `${sentinels[13]}\n`, { trust_state: "quarantined" }),
    candidate("workspace/memory/trusted-note.md", "memory/trusted-note.md", "memory_daily", "Safe Buzz daily note.\n", { trust_state: "trusted" }),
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

describe("Buzz converter excludes quarantined files", () => {
  it("excludes every quarantined slot in pack, relay, streamed files, and zipChunks(), never reads quarantined blobs, keeps unknown files, and does not mutate input", async () => {
    const { bundle, sentinels, quarantinedPaths, unknownSentinel } = allSlotsQuarantinedBundle();
    const beforeSnapshot = {
      manifest: structuredClone(bundle.manifest),
      blobs: [...bundle.blobs.entries()].map(([k, v]) => [k, new Uint8Array(v)]),
    };

    for (const mode of ["pack", "relay"] as const) {
      const out = importBundleToBuzzPack(bundle, { targetMode: mode });
      const combined = assertNoSentinelsInBuzzOutput(out, sentinels);
      expect(combined).toContain(unknownSentinel);
      expect(out.report.warnings.some((w) => w.includes("Quarantined file in bundle"))).toBe(false);
      expect(out.report.warnings.some((w) => w.includes('"memory/unknown-note.md"'))).toBe(true);
      for (let i = 0; i < quarantinedPaths.length; i++) {
        expect(out.report.mappings[i]?.source_path).toBe(quarantinedPaths[i]);
        expect(out.report.mappings[i]?.fidelity).toBe("omitted");
        expect(out.report.mappings[i]?.target_path).toBeNull();
      }
      assertMigrationReportShape(out.report);
    }

    // Streamed `files` with read spy
    const baseSource = bundleSourceOf(bundle);
    const readPaths: string[] = [];
    const spySource: BundleSource = {
      manifest: baseSource.manifest,
      read(entry: BundleFileEntry, signal?: AbortSignal) {
        readPaths.push(entry.runtime_path);
        return baseSource.read(entry, signal);
      },
    };
    const streamed = await streamBuzzPack(spySource);
    const streamedFiles = new Map<string, Uint8Array>();
    for await (const file of streamed.files) {
      streamedFiles.set(file.name, file.data instanceof Uint8Array ? file.data : await collectAsync(file.data));
    }
    const streamCombined = assertNoSentinelsInBuzzOutput(
      { files: streamedFiles, manifest: streamed.manifest, report: streamed.report },
      sentinels,
    );
    expect(streamCombined).toContain(unknownSentinel);
    for (const qPath of quarantinedPaths) {
      expect(readPaths).not.toContain(qPath);
    }

    // Streamed `zipChunks()` with read spy (used by Cloud)
    const zipReadPaths: string[] = [];
    const zipSpySource: BundleSource = {
      manifest: baseSource.manifest,
      read(entry: BundleFileEntry, signal?: AbortSignal) {
        zipReadPaths.push(entry.runtime_path);
        return baseSource.read(entry, signal);
      },
    };
    const zipStreamed = await streamBuzzPack(zipSpySource);
    const zipBytes = await collectAsync(zipStreamed.zipChunks());
    const zipEntries = unzipSync(zipBytes);
    const zipCombined = assertNoSentinelsInBuzzOutput(
      { files: zipEntries, manifest: zipStreamed.manifest, report: zipStreamed.report },
      sentinels,
    );
    expect(zipCombined).toContain(unknownSentinel);
    for (const qPath of quarantinedPaths) {
      expect(zipReadPaths).not.toContain(qPath);
    }

    // Input untouched
    expect(bundle.manifest).toEqual(beforeSnapshot.manifest);
    expect([...bundle.blobs.entries()].map(([k, v]) => [k, new Uint8Array(v)])).toEqual(beforeSnapshot.blobs);
  });

  it("drops buzz_* metadata when a non-OpenClaw persona file is quarantined", () => {
    const sentinels = ["BQ_BUZZ_CFG", "BQ_BUZZ_NIP_AP", "BQ_BUZZ_MCP", "BQ_BUZZ_PERSONA"];
    const agent: CollectionResult["agent"] & BuzzAgentMetadataExtension = {
      name: "q-buzz-persona",
      display_name: "BQ_BUZZ_DISPLAY",
      buzz_persona_config: { author: sentinels[0] },
      buzz_nip_ap: { respond_to: sentinels[1] },
      buzz_mcp_servers: [{ name: sentinels[2]!, command: "echo" }],
    };
    const b = bundleOf({
      source: { runtime: "buzz", runtime_agent_id: "q-buzz-persona" },
      agent,
      candidates: [
        candidate("buzz/personas/a.persona.md", "personas/a.persona.md", "persona", sentinels[3]!, {
          trust_state: "quarantined",
        }),
      ],
    });
    const out = importBundleToBuzzPack(b, { targetMode: "pack" });
    assertNoSentinelsInBuzzOutput(out, [...sentinels, "BQ_BUZZ_DISPLAY"]);
  });

  it("produces the exact same output with non-identity quarantined files as without them (fixed clock)", () => {
    const trustedOnly = [
      candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe persona.\n"),
      candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", "- Safe memory.\n"),
    ];
    const withQuarantined = [
      ...trustedOnly,
      candidate("workspace/memory/bad.md", "memory/bad.md", "memory_daily", "BQ_BAD_DAILY\n", { trust_state: "quarantined" }),
    ];

    const cleanOut = importBundleToBuzzPack(
      bundleOf({
        source: { runtime: "openclaw", runtime_agent_id: "same" },
        agent: { name: "same", display_name: "Same Agent" },
        candidates: trustedOnly,
      }),
    );
    const filteredOut = importBundleToBuzzPack(
      bundleOf({
        source: { runtime: "openclaw", runtime_agent_id: "same" },
        agent: { name: "same", display_name: "Same Agent" },
        candidates: withQuarantined,
      }),
    );

    expect(filteredOut.manifest).toEqual(cleanOut.manifest);
    expect(filteredOut.nipApEvent).toEqual(cleanOut.nipApEvent);
    expect(filteredOut.engrams).toEqual(cleanOut.engrams);
    expect([...filteredOut.files.entries()]).toEqual([...cleanOut.files.entries()]);
  });

  it("handles OpenBot agent.json and rendering quarantine coupling", () => {
    const sentinel = "BQ_OB_RECORD_SENTINEL";
    const recordJson = JSON.stringify({
      key: "k",
      name: sentinel,
      memories: [{ text: sentinel }],
    });
    const b1 = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: "Safe" },
      candidates: [
        candidate("openbot/agent.json", "agents/k/agent.json", "runtime_asset", recordJson),
        candidate("openbot/MEMORY.md", "agents/k/memories.md", "memory_curated", sentinel, { trust_state: "quarantined" }),
      ],
    });
    assertNoSentinelsInBuzzOutput(importBundleToBuzzPack(b1), [sentinel]);

    const b2 = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: sentinel },
      candidates: [
        candidate("openbot/agent.json", "agents/k/agent.json", "runtime_asset", recordJson, { trust_state: "quarantined" }),
        candidate("openbot/IDENTITY.md", "agents/k/identity.md", "identity", sentinel),
      ],
    });
    assertNoSentinelsInBuzzOutput(importBundleToBuzzPack(b2), [sentinel]);

    const b3 = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: "Safe" },
      candidates: [
        candidate("openbot/agent.json", "openbot-connection/agent.json", "runtime_asset", recordJson),
        candidate("openbot/MEMORY.md", "openbot-connection/memories.md", "memory_curated", sentinel, { trust_state: "quarantined" }),
      ],
    });
    assertNoSentinelsInBuzzOutput(importBundleToBuzzPack(b3), [sentinel]);
  });

  it("excludes SKILL.md when only SKILL.md is quarantined and its script is trusted", () => {
    const skillMdSentinel = "BQ_ONLY_SKILL_MD_601";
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

    const out = importBundleToBuzzPack(b, { targetMode: "pack" });
    assertNoSentinelsInBuzzOutput(out, [skillMdSentinel]);

    const tmp = mkdtempSync(join(tmpdir(), "arbory-buzz-q-"));
    try {
      for (const [name, data] of out.files.entries()) {
        const dest = join(tmp, name);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, data);
      }
      expect(validateBuzzPersonaPack(tmp)).toEqual({ valid: true, errors: [] });
      expect(out.files.has("skills/partial/run.sh")).toBe(true);
      expect(out.files.has("skills/partial/SKILL.md")).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("drops openbot/agent.json when quarantined openbot/MEMORY.md has runtime_path MEMORY.md (sync and streamed)", async () => {
    const memSentinel = "BQ_MEM_BUNDLE_PATH_ONLY_801";
    const recordJson = JSON.stringify({
      key: "k",
      name: "Safe Name",
      memories: [{ text: memSentinel }],
    });
    const b = bundleOf({
      source: { runtime: "openbot", runtime_agent_id: "k" },
      agent: { name: "k", display_name: "Safe Name" },
      candidates: [
        candidate("openbot/agent.json", "agents/k/agent.json", "runtime_asset", recordJson),
        candidate("openbot/MEMORY.md", "MEMORY.md", "memory_curated", memSentinel, { trust_state: "quarantined" }),
      ],
    });

    const syncOut = importBundleToBuzzPack(b, { targetMode: "pack" });
    assertNoSentinelsInBuzzOutput(syncOut, [memSentinel]);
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
    const streamed = await streamBuzzPack(spySource);
    const zipBytes = await collectAsync(streamed.zipChunks());
    const zipEntries = unzipSync(zipBytes);
    assertNoSentinelsInBuzzOutput(
      { files: zipEntries, manifest: streamed.manifest, report: streamed.report },
      [memSentinel],
    );
    expect(readPaths).not.toContain("MEMORY.md");
    expect(readPaths).not.toContain("agents/k/agent.json");
  });

  it("omits a trusted text avatar in Buzz (sync and streamed), uses a valid PNG after it, and omits missing avatar bytes", async () => {
    const textSentinel = "BUZZ_TEXT_AVATAR_SECRET_901";
    const textOnly = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "av-text" },
      agent: { name: "av-text", display_name: "Av Text", avatar_path: "workspace/notes/secret.md" },
      candidates: [
        candidate("workspace/notes/secret.md", "notes/secret.md", "avatar", textSentinel, { trust_state: "trusted" }),
      ],
    });
    const syncText = importBundleToBuzzPack(textOnly, { targetMode: "pack" });
    assertNoSentinelsInBuzzOutput(syncText, [textSentinel]);
    expect([...syncText.files.keys()].some((k) => k.startsWith("assets/avatar"))).toBe(false);
    expect(syncText.report.mappings).toContainEqual({
      slot: "avatar",
      source_path: "notes/secret.md",
      target_path: null,
      fidelity: "omitted",
      note: expect.stringMatching(/not a valid PNG\/JPEG\/WebP\/GIF/i),
    });
    expect(syncText.report.warnings.some((w) => w.includes('"notes/secret.md"'))).toBe(true);

    const streamedText = await streamBuzzPack(bundleSourceOf(textOnly));
    const streamedZip = unzipSync(await collectAsync(streamedText.zipChunks()));
    assertNoSentinelsInBuzzOutput(
      { files: streamedZip, manifest: streamedText.manifest, report: streamedText.report },
      [textSentinel],
    );
    expect(Object.keys(streamedZip).some((k) => k.startsWith("assets/avatar"))).toBe(false);

    // A valid PNG after an invalid text avatar is still used.
    const invalidThenValid = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "av-both" },
      agent: { name: "av-both", display_name: "Av Both", avatar_path: "workspace/a-bad.md" },
      candidates: [
        candidate("workspace/a-bad.md", "a-bad.md", "avatar", textSentinel, { trust_state: "trusted" }),
        candidate("workspace/z-good.png", "z-good.png", "avatar", PNG_BYTES, { trust_state: "trusted" }),
      ],
    });
    const syncBoth = importBundleToBuzzPack(invalidThenValid, { targetMode: "pack" });
    assertNoSentinelsInBuzzOutput(syncBoth, [textSentinel]);
    expect(syncBoth.files.get("assets/avatar.png")).toEqual(PNG_BYTES);
    expect(syncBoth.report.mappings.find((m) => m.source_path === "a-bad.md")?.fidelity).toBe("omitted");
    expect(syncBoth.report.mappings.find((m) => m.source_path === "z-good.png")).toMatchObject({
      fidelity: "exact",
      target_path: "assets/avatar.png",
    });

    // Missing blob bytes are rejected before/during planning (sync verifyBundlePayload and stream reader).
    const missingBlobBundle: BundlePayload = {
      manifest: textOnly.manifest,
      blobs: new Map(),
    };
    expect(() => importBundleToBuzzPack(missingBlobBundle, { targetMode: "pack" })).toThrow(/Missing blob/i);
  });

  it("drops a stored trusted text avatar when IDENTITY.md is quarantined or shares sha256 with a quarantined entry", async () => {
    const sentinel = "BUZZ_OLD_AVATAR_SECRET_902";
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
    assertNoSentinelsInBuzzOutput(importBundleToBuzzPack(quarantinedId), [sentinel]);
    const streamedId = await streamBuzzPack(bundleSourceOf(quarantinedId));
    assertNoSentinelsInBuzzOutput(
      { files: unzipSync(await collectAsync(streamedId.zipChunks())), manifest: streamedId.manifest, report: streamedId.report },
      [sentinel],
    );

    const sameSha = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "old-sha" },
      agent: { name: "old-sha", display_name: "Old Sha", avatar_path: "workspace/avatars/dup.md" },
      candidates: [
        candidate("workspace/IDENTITY.md", "IDENTITY.md", "identity", "- Name: Old Sha\n", { trust_state: "trusted" }),
        candidate("workspace/notes/secret.md", "notes/secret.md", "runtime_asset", sentinel, { trust_state: "quarantined" }),
        candidate("workspace/avatars/dup.md", "avatars/dup.md", "avatar", sentinel, { trust_state: "trusted" }),
      ],
    });
    assertNoSentinelsInBuzzOutput(importBundleToBuzzPack(sameSha), [sentinel]);
  });
});
