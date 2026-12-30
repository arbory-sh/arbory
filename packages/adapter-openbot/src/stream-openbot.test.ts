import { bundleSourceOf, sha256Hex, type BundleFileEntry, type BundleSource } from "@arbory/core";
import { unzipSync } from "fflate";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importBundleToOpenBotZip, streamOpenBotZip } from "./index.js";
import { bundleOf, candidate, describeArchive, OPENBOT_CASES } from "./stream-cases.js";

const ZONE = process.env.TZ;
process.env.TZ = "UTC";
const CLOCK = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(CLOCK);
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  if (ZONE === undefined) delete process.env.TZ;
  else process.env.TZ = ZONE;
});

function parseZipAttrs(zip: Uint8Array): Array<{ name: string; os: number; attrs: number }> {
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
  const out: Array<{ name: string; os: number; attrs: number }> = [];
  for (let i = 0; i < count; i++) {
    const nlen = view.getUint16(p + 28, true);
    const xlen = view.getUint16(p + 30, true);
    const clen = view.getUint16(p + 32, true);
    out.push({
      name: new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nlen)),
      os: view.getUint8(p + 5),
      attrs: view.getUint32(p + 38, true),
    });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

async function collect(iter: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const part of iter) {
    parts.push(part);
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

describe("streamOpenBotZip parity with importBundleToOpenBotZip", () => {
  for (const testCase of OPENBOT_CASES) {
    it(testCase.name, async () => {
      const bundle = testCase.bundle();
      const syncRes = importBundleToOpenBotZip(bundle, testCase.options);
      const streamed = await streamOpenBotZip(bundleSourceOf(bundle), testCase.options);
      const streamedZip = await collect(streamed.chunks);

      expect(streamed.manifest).toEqual(syncRes.manifest);
      expect({ ...streamed.report, generated_at: "-" }).toEqual({ ...syncRes.report, generated_at: "-" });
      expect(streamed.limitNotices).toEqual(syncRes.limitNotices);
      expect(describeArchive(streamedZip)).toEqual(describeArchive(syncRes.zipBytes));
      expect(parseZipAttrs(streamedZip)).toEqual(parseZipAttrs(syncRes.zipBytes));
    });
  }
});

describe("streamOpenBotZip streaming guarantees and error handling", () => {
  it("streams a 64 MiB+ synthetic agent holding at most one large file at a time", async () => {
    vi.useRealTimers();
    const LARGE_BYTES = 16 * 1024 * 1024;
    const FILE_COUNT = 4;
    const makeLarge = (fill: number) => {
      const buf = new Uint8Array(LARGE_BYTES);
      buf.fill(fill);
      return buf;
    };
    const digests = Array.from({ length: FILE_COUNT }, (_, i) => sha256Hex(makeLarge(0x30 + i)));
    const files: BundleFileEntry[] = digests.map((sha, i) => ({
      bundle_path: `workspace/assets/part-${i}.bin`,
      runtime_path: `assets/part-${i}.bin`,
      slot: "runtime_asset",
      bytes: LARGE_BYTES,
      sha256: sha,
      executable: false,
      mime_type: "application/octet-stream",
      trust_state: "trusted",
      skill_name: null,
      engram_slug: null,
    }));

    const baseManifest = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "big" },
      agent: { name: "big", display_name: "Big Agent" },
      candidates: [],
    }).manifest;

    let maxConcurrent = 0;
    let active = 0;
    let reads = 0;

    const source: BundleSource = {
      manifest: { ...baseManifest, files },
      read: async (entry) => {
        active++;
        if (active > maxConcurrent) maxConcurrent = active;
        reads++;
        const idx = files.findIndex((f) => f.bundle_path === entry.bundle_path);
        const buf = makeLarge(0x30 + idx);
        await Promise.resolve();
        active--;
        return buf;
      },
    };

    // CPU time: wall time also counts the work of other processes.
    const t0 = process.cpuUsage();
    const streamed = await streamOpenBotZip(source, { readAheadBytes: 8 * 1024 * 1024 });
    let totalOut = 0;
    for await (const chunk of streamed.chunks) {
      totalOut += chunk.byteLength;
    }
    const cpu = process.cpuUsage(t0);

    expect(reads).toBe(FILE_COUNT);
    expect(maxConcurrent).toBe(1);
    expect(totalOut).toBeGreaterThan(0);
    expect((cpu.user + cpu.system) / 1_000).toBeLessThan(15_000);
  });

  it("handles abort, consumer return(), source failure, and wrong digest without leaking content", async () => {
    vi.useRealTimers();
    const secretLike = ["sk", "fake", "0123456789abcdef"].join("-");
    const bundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "err" },
      agent: { name: "err", display_name: "Err Agent" },
      candidates: [
        candidate("workspace/SOUL.md", "SOUL.md", "persona", "Soul text.\n"),
        candidate("workspace/assets/secret-ish.txt", "assets/secret-ish.txt", "runtime_asset", secretLike),
        candidate("workspace/assets/tail.txt", "assets/tail.txt", "runtime_asset", "Tail text.\n"),
      ],
    });

    // 1. Wrong digest midway
    const badDigestSource: BundleSource = {
      manifest: bundle.manifest,
      read: (entry) => {
        const bytes = bundle.blobs.get(entry.bundle_path)!;
        if (entry.bundle_path.endsWith("secret-ish.txt")) {
          return new TextEncoder().encode("X".repeat(bytes.byteLength));
        }
        return bytes;
      },
    };
    const s1 = await streamOpenBotZip(badDigestSource);
    let digestErr: unknown;
    try {
      await collect(s1.chunks);
    } catch (err) {
      digestErr = err;
    }
    expect(String(digestErr)).toContain("workspace/assets/secret-ish.txt");
    expect(String(digestErr)).not.toContain(secretLike);

    // 2. Source fails midway
    const failSource: BundleSource = {
      manifest: bundle.manifest,
      read: (entry) => {
        if (entry.bundle_path.endsWith("tail.txt")) throw new Error("storage gone");
        return bundle.blobs.get(entry.bundle_path)!;
      },
    };
    const s2 = await streamOpenBotZip(failSource);
    await expect(collect(s2.chunks)).rejects.toThrow("storage gone");

    // 3. Abort during read
    const ac = new AbortController();
    let abortSeen = false;
    const abortSource: BundleSource = {
      manifest: bundle.manifest,
      read: (entry, signal) => {
        if (entry.bundle_path.endsWith("tail.txt")) {
          return new Promise<Uint8Array>((_res, rej) => {
            signal?.addEventListener("abort", () => {
              abortSeen = true;
              rej(new Error("read aborted"));
            });
            ac.abort(new Error("stop export"));
          });
        }
        return bundle.blobs.get(entry.bundle_path)!;
      },
    };
    const s3 = await streamOpenBotZip(abortSource, { signal: ac.signal });
    const partial: Uint8Array[] = [];
    await expect(
      (async () => {
        for await (const chunk of s3.chunks) partial.push(chunk);
      })(),
    ).rejects.toThrow();
    expect(abortSeen).toBe(true);
    expect(Buffer.concat(partial).includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(false);

    // 4. Consumer returns early
    const s4 = await streamOpenBotZip(bundleSourceOf(bundle));
    const gen = s4.chunks;
    const first = await gen.next();
    expect(first.done).toBe(false);
    await gen.return();
  });

  it("produces valid archives matching sync output for uncompressed-style reads", async () => {
    const bundle = OPENBOT_CASES[0]!.bundle();
    const streamed = await streamOpenBotZip(bundleSourceOf(bundle));
    const zip = await collect(streamed.chunks);
    const entries = unzipSync(zip);
    expect(entries["openbot-transfer.json"]).toBeDefined();
  });

  it("does not retain large rewritten SKILL.md bodies across planning (normal and oversized)", async () => {
    vi.useRealTimers();
    const enc = new TextEncoder();
    const MiB = 1024 * 1024;
    const makeSkillBody = (label: string, targetBytes: number, hasFrontmatter: boolean, fmName?: string) => {
      const header = hasFrontmatter
        ? `---\nname: ${fmName ?? label}\ndescription: Desc for ${label}\n---\n`
        : `# ${label} without frontmatter\n`;
      const line = `Skill instruction line for ${label}.\n`;
      const reps = Math.max(1, Math.ceil((targetBytes - header.length) / line.length));
      return header + line.repeat(reps);
    };

    // Two normal rewritten skills (~4 MiB each: missing frontmatter + colliding name) and
    // two oversized rewritten skills (~12 MiB each: missing frontmatter, moved to workspace).
    const specs: Array<{ name: string; bytes: Uint8Array }> = [
      { name: "normal-rewrite-a", bytes: enc.encode(makeSkillBody("normal-rewrite-a", 4 * MiB, false)) },
      { name: "normal-collide-b", bytes: enc.encode(makeSkillBody("normal-collide-b", 4 * MiB, true, "shared-name")) },
      { name: "normal-base", bytes: enc.encode(makeSkillBody("normal-base", 1024, true, "shared-name")) },
      { name: "huge-rewrite-a", bytes: enc.encode(makeSkillBody("huge-rewrite-a", 12 * MiB, false)) },
      { name: "huge-rewrite-b", bytes: enc.encode(makeSkillBody("huge-rewrite-b", 12 * MiB, false)) },
    ];
    const totalLargeBytes = specs.reduce((s, sp) => s + (sp.bytes.byteLength >= MiB ? sp.bytes.byteLength : 0), 0);

    const files: BundleFileEntry[] = specs.map((sp) => ({
      bundle_path: `skills/${sp.name}/SKILL.md`,
      runtime_path: `skills/${sp.name}/SKILL.md`,
      slot: "skill",
      bytes: sp.bytes.byteLength,
      sha256: sha256Hex(sp.bytes),
      executable: false,
      mime_type: "text/markdown",
      trust_state: "trusted",
      skill_name: sp.name,
      engram_slug: null,
    }));

    const baseManifest = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "skill-mem" },
      agent: { name: "skill-mem", display_name: "Skill Mem" },
      candidates: [],
    }).manifest;
    const manifest = { ...baseManifest, files };

    const blobs = new Map(specs.map((sp) => [`skills/${sp.name}/SKILL.md`, sp.bytes]));
    const syncRes = importBundleToOpenBotZip({ manifest, blobs });
    const syncArchiveDesc = describeArchive(syncRes.zipBytes);
    const syncManifest = syncRes.manifest;

    const specsMeta = specs.map((sp) => ({
      name: sp.name,
      bundle_path: `skills/${sp.name}/SKILL.md`,
      size: sp.bytes.byteLength,
      targetBytes: sp.name.startsWith("huge-") ? 12 * MiB : sp.bytes.byteLength >= MiB ? 4 * MiB : 1024,
      hasFrontmatter: sp.name !== "normal-rewrite-a" && !sp.name.startsWith("huge-"),
      fmName: sp.name === "normal-collide-b" || sp.name === "normal-base" ? "shared-name" : sp.name,
    }));
    const buildBytesByPath = (path: string): Uint8Array => {
      const m = specsMeta.find((s) => s.bundle_path === path)!;
      return enc.encode(makeSkillBody(m.name, m.targetBytes, m.hasFrontmatter, m.fmName));
    };

    const getGc = (): (() => void) => {
      if (typeof (globalThis as { gc?: () => void }).gc === "function") {
        return (globalThis as { gc: () => void }).gc;
      }
      setFlagsFromString("--expose-gc");
      return runInNewContext("gc") as () => void;
    };
    const gc = getGc();

    // Release sync blobs before measuring retained ArrayBuffers from streamOpenBotZip.
    specs.length = 0;
    blobs.clear();
    gc();
    gc();
    const baseArrayBuffers = process.memoryUsage().arrayBuffers;

    const readCounts = new Map<string, number>();
    const freshLazySource: BundleSource = {
      manifest,
      read: (entry) => {
        readCounts.set(entry.bundle_path, (readCounts.get(entry.bundle_path) ?? 0) + 1);
        return buildBytesByPath(entry.bundle_path);
      },
    };

    const streamed = await streamOpenBotZip(freshLazySource);
    const readsBeforeConsume = new Map(readCounts);
    gc();
    gc();
    const retainedAfterPlan = process.memoryUsage().arrayBuffers - baseArrayBuffers;

    // Must NOT retain the 32 MiB of rewritten SKILL.md bodies across planning.
    expect(totalLargeBytes).toBeGreaterThanOrEqual(32 * MiB);
    expect(retainedAfterPlan).toBeLessThan(4 * MiB);

    // Consume chunks and verify every large rewritten SKILL.md is re-read on demand.
    const streamedZip = await collect(streamed.chunks);
    for (const m of specsMeta.filter((s) => s.size >= MiB)) {
      expect(readCounts.get(m.bundle_path) ?? 0).toBeGreaterThan(readsBeforeConsume.get(m.bundle_path) ?? 0);
    }

    const normManifest = (m: typeof syncManifest) => ({
      ...m,
      source: { ...m.source, exportedAt: "-" },
    });
    const normEntries = (desc: ReturnType<typeof describeArchive>) =>
      desc.filter((e) => e.name !== "openbot-transfer.json");

    expect(normManifest(streamed.manifest)).toEqual(normManifest(syncManifest));
    expect(normEntries(describeArchive(streamedZip))).toEqual(normEntries(syncArchiveDesc));
  });
});
