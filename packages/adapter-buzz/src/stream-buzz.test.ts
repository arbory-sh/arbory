import { bundleSourceOf, foldPath, NameClashError, sha256Hex, type BundleFileEntry, type BundleSource, type DiskNameCheck } from "@arbory/core";
import { scanTextForSecrets } from "@arbory/scanner";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _fitJsonRecordPrefix,
  _truncateUtf8ByCodePoints,
  importBundleToBuzzPack,
  streamBuzzPack,
  writeBuzzPackStream,
  type BuzzPackStream,
} from "./index.js";
import { BUZZ_CASES, bundleOf, candidate } from "./stream-cases.js";

const enc = new TextEncoder();
const CLOCK = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));
const tmpDirs: string[] = [];
const makeTmp = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-buzz-stream-")));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.useRealTimers();
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

async function collectAsync(iter: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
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

const foldingDisk: DiskNameCheck = (_dir, names) => {
  const groups = new Map<string, string[]>();
  for (const name of names) groups.set(foldPath(name), [...(groups.get(foldPath(name)) ?? []), name]);
  return [...groups.values()];
};

const realDiskIgnoresCase = (dir: string): boolean => {
  writeFileSync(join(dir, "CaseProbe.txt"), "x");
  try {
    return existsSync(join(dir, "caseprobe.txt"));
  } finally {
    rmSync(join(dir, "CaseProbe.txt"), { force: true });
  }
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function refTruncateUtf8(text: string, maxBytes: number): string {
  const cps = Array.from(text);
  let best = "";
  for (let i = 0; i <= cps.length; i++) {
    const s = cps.slice(0, i).join("");
    if (Buffer.byteLength(s, "utf8") <= maxBytes) best = s;
    else break;
  }
  return best;
}

function refFitJsonRecord(
  text: string,
  buildRecord: (value: string) => unknown,
  maxBytes: number,
  allowEmpty = false,
): { endIdx: number; text: string } {
  const cps = Array.from(text);
  let bestEnd = -1;
  let bestText = "";
  const start = allowEmpty ? 0 : 1;
  for (let i = start; i <= cps.length; i++) {
    const s = cps.slice(0, i).join("");
    if (Buffer.byteLength(JSON.stringify(buildRecord(s)), "utf8") <= maxBytes) {
      bestEnd = s.length;
      bestText = s;
    } else {
      break;
    }
  }
  if (bestEnd < 0) throw new Error("overhead exceeds limit");
  return { endIdx: bestEnd, text: bestText };
}

describe("single-pass UTF-8 and JSON prefix fit", () => {
  it("matches reference implementation across ASCII, astral, lone surrogates, controls, quotes and backslashes", () => {
    const alphabet = [
      "a",
      "Z",
      '"',
      "\\",
      "/",
      "\b",
      "\t",
      "\n",
      "\f",
      "\r",
      "\x00",
      "\x01",
      "\x1b",
      "\x1f",
      "é",
      "€",
      "中",
      "\u2028",
      "\u2029",
      "🚀",
      "𝄞",
      "\ud800",
      "\ud83d",
      "\udc00",
      "\ude80",
    ];
    const rand = mulberry32(42);
    const buildRec = (value: string) => ({ slug: "mem/test", value });

    for (let trial = 0; trial < 120; trial++) {
      const len = Math.floor(rand() * 30);
      let s = "";
      for (let i = 0; i < len; i++) {
        s += alphabet[Math.floor(rand() * alphabet.length)]!;
      }

      const fullUtf8 = Buffer.byteLength(s, "utf8");
      for (const maxBytes of [0, 1, 2, 3, 4, 5, 6, Math.floor(fullUtf8 / 2), fullUtf8 - 1, fullUtf8, fullUtf8 + 5]) {
        expect(_truncateUtf8ByCodePoints(s, maxBytes)).toBe(refTruncateUtf8(s, maxBytes));
      }

      const fullJson = Buffer.byteLength(JSON.stringify(buildRec(s)), "utf8");
      const overhead = Buffer.byteLength(JSON.stringify(buildRec("")), "utf8");
      for (const maxJson of [overhead, overhead + 1, overhead + 2, overhead + 5, overhead + 6, Math.floor(fullJson / 2), fullJson - 1, fullJson, fullJson + 10]) {
        if (maxJson < overhead) {
          expect(() => _fitJsonRecordPrefix(s, 0, buildRec, maxJson, true)).toThrow();
        } else {
          const expected = refFitJsonRecord(s, buildRec, maxJson, true);
          expect(_fitJsonRecordPrefix(s, 0, buildRec, maxJson, true)).toEqual(expected);
        }
      }
    }
  });
});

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

describe("streamBuzzPack parity with importBundleToBuzzPack", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(CLOCK);
  });

  for (const testCase of BUZZ_CASES.filter((c) => (c.targetMode ?? "pack") === "pack")) {
    it(`${testCase.name} (files)`, async () => {
      const bundle = testCase.bundle();
      const syncOut = importBundleToBuzzPack(bundle, { targetMode: "pack" });
      const streamed = await streamBuzzPack(bundleSourceOf(bundle));

      expect(streamed.paths).toEqual([...syncOut.files.keys()]);
      expect(streamed.manifest).toEqual(syncOut.manifest);
      expect({ ...streamed.report, generated_at: "-" }).toEqual({ ...syncOut.report, generated_at: "-" });

      const streamedFiles = new Map<string, Uint8Array>();
      for await (const entry of streamed.files) {
        const bytes = entry.data instanceof Uint8Array ? entry.data : await collectAsync(entry.data);
        streamedFiles.set(entry.name, bytes);
      }
      expect([...streamedFiles.keys()]).toEqual([...syncOut.files.keys()]);
      for (const [path, bytes] of syncOut.files.entries()) {
        expect(Buffer.from(streamedFiles.get(path)!).equals(bytes)).toBe(true);
      }
    });

    it(`${testCase.name} (zipChunks)`, async () => {
      const bundle = testCase.bundle();
      const syncOut = importBundleToBuzzPack(bundle, { targetMode: "pack" });
      const streamed = await streamBuzzPack(bundleSourceOf(bundle));
      const zip = await collectAsync(streamed.zipChunks());
      const entries = unzipSync(zip);

      expect(Object.keys(entries)).toEqual([...syncOut.files.keys()]);
      for (const [path, bytes] of syncOut.files.entries()) {
        expect(Buffer.from(entries[path]!).equals(bytes)).toBe(true);
      }
    });
  }
});

describe("streamBuzzPack streaming guarantees, secrets, and writeBuzzPackStream", () => {
  it("streams a 64 MiB+ synthetic agent holding at most one large file at a time", async () => {
    const LARGE_BYTES = 16 * 1024 * 1024;
    const FILE_COUNT = 4;
    const makeLarge = (fill: number) => {
      const buf = new Uint8Array(LARGE_BYTES);
      buf.fill(fill);
      return buf;
    };
    const digests = Array.from({ length: FILE_COUNT }, (_, i) => sha256Hex(makeLarge(0x41 + i)));
    const files: BundleFileEntry[] = digests.map((sha, i) => ({
      bundle_path: `workspace/assets/blob-${i}.bin`,
      runtime_path: `assets/blob-${i}.bin`,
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
      source: { runtime: "openclaw", runtime_agent_id: "big-buzz" },
      agent: { name: "big-buzz", display_name: "Big Buzz" },
      candidates: [],
    }).manifest;

    let active = 0;
    let maxConcurrent = 0;
    let reads = 0;
    const source: BundleSource = {
      manifest: { ...baseManifest, files },
      read: async (entry) => {
        active++;
        if (active > maxConcurrent) maxConcurrent = active;
        reads++;
        const idx = files.findIndex((f) => f.bundle_path === entry.bundle_path);
        const buf = makeLarge(0x41 + idx);
        await Promise.resolve();
        active--;
        return buf;
      },
    };

    // CPU time: wall time also counts the work of other processes.
    const t0 = process.cpuUsage();
    const streamed = await streamBuzzPack(source, { readAheadBytes: 8 * 1024 * 1024 });
    let totalBytes = 0;
    for await (const chunk of streamed.zipChunks()) totalBytes += chunk.byteLength;
    const cpu = process.cpuUsage(t0);

    expect(reads).toBe(FILE_COUNT);
    expect(maxConcurrent).toBe(1);
    expect(totalBytes).toBeGreaterThan(0);
    expect((cpu.user + cpu.system) / 1_000).toBeLessThan(15_000);
  });

  it("refuses secrets during planning before yielding any file and never leaks the value", async () => {
    const fakeSecret = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const bundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "leak" },
      agent: { name: "leak", display_name: "Leak Check" },
      candidates: [
        candidate("workspace/SOUL.md", "SOUL.md", "persona", "Harmless persona.\n"),
        candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", `Remember ${fakeSecret}\n`),
      ],
    });
    let err: unknown;
    try {
      await streamBuzzPack(bundleSourceOf(bundle));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(fakeSecret);
    expect(String(err)).toMatch(/secret/i);
  });

  it("writes .plugin/plugin.json last and cleans up on error or abort", async () => {
    const bundle = BUZZ_CASES[0]!.bundle();
    const outDir = makeTmp();
    const streamed = await streamBuzzPack(bundleSourceOf(bundle));
    await writeBuzzPackStream(streamed, outDir);
    expect(existsSync(join(outDir, ".plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(outDir, "buzz-nip-ae-engrams.jsonl"))).toBe(true);

    // Abort midway: .plugin/plugin.json must NOT exist!
    const abortDir = join(makeTmp(), "aborted-pack");
    const ac = new AbortController();
    const pluginSeenDuringWrite = { value: false };
    let idx = 0;
    const fakeStream: BuzzPackStream = {
      manifest: streamed.manifest,
      report: streamed.report,
      list: streamed.list,
      paths: [".plugin/plugin.json", "instructions.md", "tail.md"],
      files: (async function* () {
        yield { name: ".plugin/plugin.json", data: enc.encode('{"id":"x"}') };
        yield {
          name: "instructions.md",
          data: (async function* () {
            yield enc.encode("part1");
            pluginSeenDuringWrite.value = existsSync(join(abortDir, ".plugin", "plugin.json"));
            idx++;
            ac.abort(new Error("cut off"));
            yield enc.encode("part2");
          })(),
        };
        yield { name: "tail.md", data: enc.encode("never") };
      })(),
      zipChunks: async function* () {
        yield new Uint8Array(0);
      },
    };
    await expect(writeBuzzPackStream(fakeStream, abortDir, { signal: ac.signal })).rejects.toThrow("cut off");
    expect(idx).toBe(1);
    expect(pluginSeenDuringWrite.value).toBe(false);
    expect(existsSync(join(abortDir, ".plugin", "plugin.json"))).toBe(false);
    expect(existsSync(join(abortDir, "instructions.md"))).toBe(false);
    expect(readdirSync(abortDir)).toEqual([]);
  });

  it("handles wrong digest and abort during zipChunks() without writing central directory", async () => {
    const bundle = BUZZ_CASES[0]!.bundle();
    const secretLike = ["sk", "dummy", "9876543210fedcba"].join("-");
    const assetEntry = bundle.manifest.files.find((f) => f.slot === "runtime_asset")!;
    const badSource: BundleSource = {
      manifest: bundle.manifest,
      read: (entry) => {
        const bytes = bundle.blobs.get(entry.bundle_path)!;
        if (entry.bundle_path === assetEntry.bundle_path) {
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(enc.encode(secretLike).subarray(0, bytes.byteLength));
          return copy;
        }
        return bytes;
      },
    };
    const streamed = await streamBuzzPack(badSource);
    const partial: Uint8Array[] = [];
    let err: unknown;
    try {
      for await (const chunk of streamed.zipChunks()) partial.push(chunk);
    } catch (e) {
      err = e;
    }
    expect(String(err)).toContain(assetEntry.bundle_path);
    expect(String(err)).not.toContain(secretLike);
    expect(Buffer.concat(partial).includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(false);
  });

  it("spools combined buzz-nip-ae-engrams.jsonl cleanly with many memory files and leaves no temp files", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLOCK);

    const listZipTempFiles = () =>
      readdirSync(tmpdir()).filter((name) => name.startsWith("arbory-zip-") && name.endsWith(".tmp"));
    const before = new Set(listZipTempFiles());

    // Build 10 varied memory files (~3.2 MiB uncompressed) so compressed engrams exceed both
    // a small override (16 KiB) and the default 2 MiB spool threshold.
    const makeSafeNoisyText = (bytes: number, seed: number): string => {
      const alphabet = "bcdfghjklmnpqrstvwxyz";
      let x = (seed >>> 0) || 1;
      const out: string[] = [];
      let total = 0;
      while (total < bytes) {
        const lineChars: string[] = [];
        const lineLen = Math.min(90, Math.max(10, bytes - total - 1));
        for (let i = 0; i < lineLen; i++) {
          x ^= x << 13;
          x >>>= 0;
          x ^= x >>> 17;
          x ^= x << 5;
          x >>>= 0;
          if (i > 0 && i % 7 === 0) lineChars.push(" ");
          else lineChars.push(alphabet[x % alphabet.length]!);
        }
        const line = lineChars.join("") + "\n";
        out.push(line);
        total += line.length;
      }
      return out.join("").slice(0, bytes);
    };

    const memCandidates = Array.from({ length: 10 }, (_, i) =>
      candidate(
        `workspace/memory/chunk-${i}.md`,
        `memory/chunk-${i}.md`,
        "memory_engram",
        makeSafeNoisyText(320 * 1024, 1000 + i),
        { engram_slug: `mem/chunk-${i}` },
      ),
    );
    const bundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "spool-buzz" },
      agent: { name: "spool-buzz", display_name: "Spool Buzz" },
      candidates: [
        candidate("workspace/SOUL.md", "SOUL.md", "persona", "Spooling test persona.\n"),
        ...memCandidates,
      ],
    });

    const syncOut = importBundleToBuzzPack(bundle, { targetMode: "pack" });
    const expectedEngrams = syncOut.files.get("buzz-nip-ae-engrams.jsonl")!;
    expect(expectedEngrams.byteLength).toBeGreaterThan(2 * 1024 * 1024);

    // Default threshold (2 MiB): valid output, matches sync bytes, no leaked temp files
    const sDefault = await streamBuzzPack(bundleSourceOf(bundle));
    const zipDefault = await collectAsync(sDefault.zipChunks());
    expect(listZipTempFiles().filter((name) => !before.has(name))).toEqual([]);

    // Small threshold (16 KiB): bit-for-bit identical ZIP output, no leaked temp files
    const sSmall = await streamBuzzPack(bundleSourceOf(bundle));
    const zipSmall = await collectAsync(sSmall.zipChunks({ maxBufferedEntryBytes: 16 * 1024 }));
    expect(listZipTempFiles().filter((name) => !before.has(name))).toEqual([]);
    expect(Buffer.from(zipSmall).equals(zipDefault)).toBe(true);

    const extracted = unzipSync(zipSmall);
    expect(Object.keys(extracted)).toEqual([...syncOut.files.keys()]);
    expect(Buffer.from(extracted["buzz-nip-ae-engrams.jsonl"]!).equals(expectedEngrams)).toBe(true);
  });

  it("refuses name clashes before creating directory or writing files (case-insensitive & symlink)", async () => {
    const base = makeTmp();
    const out = join(base, "later", "pack");
    let closed = false;
    const fakeStream = (paths: string[]): BuzzPackStream => ({
      manifest: { id: "x", name: "X", version: "1.0.0", personas: ["p.persona.md"] },
      report: {} as BuzzPackStream["report"],
      list: {} as BuzzPackStream["list"],
      paths,
      files: (async function* () {
        try {
          for (const p of paths) yield { name: p, data: enc.encode(`text of ${p}`) };
        } finally {
          closed = true;
        }
      })(),
      zipChunks: async function* () {
        yield new Uint8Array(0);
      },
    });

    await expect(
      writeBuzzPackStream(fakeStream([".plugin/plugin.json", "skills/demo/Notes.md", "skills/demo/notes.md"]), out, {
        nameCheck: foldingDisk,
      }),
    ).rejects.toThrow(NameClashError);
    expect(readdirSync(base)).toEqual([]);
    // Unstarted generator never runs finally, so verify real streamBuzzPack closes reader via abort signal
    expect(closed).toBe(false);

    const clashBundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "clash" },
      agent: { name: "clash", display_name: "Clash" },
      candidates: [
        candidate("workspace/assets/Notes.md", "assets/Notes.md", "runtime_asset", "upper"),
        candidate("workspace/assets/notes.md", "assets/notes.md", "runtime_asset", "lower"),
      ],
    });
    const clashStream = await streamBuzzPack(bundleSourceOf(clashBundle));
    await expect(writeBuzzPackStream(clashStream, out, { nameCheck: foldingDisk })).rejects.toThrow(NameClashError);
    expect(readdirSync(base)).toEqual([]);
    // Calling files.next() after writer cleanup must yield done (reader closed)
    expect((await clashStream.files.next()).done).toBe(true);

    // Symlink clash
    const symOut = join(base, "sym");
    mkdirSync(symOut);
    writeFileSync(join(symOut, "instructions.md"), "old");
    symlinkSync("instructions.md", join(symOut, "persona.md"));
    await expect(writeBuzzPackStream(fakeStream(["instructions.md", "persona.md"]), symOut)).rejects.toThrow(
      NameClashError,
    );
    expect(readFileSync(join(symOut, "instructions.md"), "utf8")).toBe("old");

    // Real disk check
    const realOut = join(base, "real");
    const realStream = fakeStream(["skills/demo/Notes.md", "skills/demo/notes.md"]);
    if (realDiskIgnoresCase(base)) {
      await expect(writeBuzzPackStream(realStream, realOut)).rejects.toThrow(NameClashError);
      expect(readdirSync(base)).not.toContain("real");
    } else {
      await writeBuzzPackStream(realStream, realOut);
      expect(readFileSync(join(realOut, "skills", "demo", "Notes.md"), "utf8")).toBe("text of skills/demo/Notes.md");
      expect(readFileSync(join(realOut, "skills", "demo", "notes.md"), "utf8")).toBe("text of skills/demo/notes.md");
    }
  });

  it("replaces hard-linked files including .plugin/plugin.json without modifying outside files", async () => {
    const base = makeTmp();
    const outside = join(base, "outside");
    const out = join(base, "pack");
    mkdirSync(outside);
    mkdirSync(join(out, ".plugin"), { recursive: true });
    mkdirSync(join(out, "skills", "demo"), { recursive: true });

    const outManifest = join(outside, "plugin.json");
    const outNote = join(outside, "note.md");
    writeFileSync(outManifest, '{"old":true}');
    writeFileSync(outNote, "outside-note");

    const packManifest = join(out, ".plugin", "plugin.json");
    const packNote = join(out, "skills", "demo", "SKILL.md");
    linkSync(outManifest, packManifest);
    linkSync(outNote, packNote);

    const manifestIno = statSync(outManifest, { bigint: true }).ino;
    const noteIno = statSync(outNote, { bigint: true }).ino;

    const fakeStream: BuzzPackStream = {
      manifest: { id: "x", name: "X", version: "1.0.0", personas: ["p.persona.md"] },
      report: {} as BuzzPackStream["report"],
      list: {} as BuzzPackStream["list"],
      paths: [".plugin/plugin.json", "skills/demo/SKILL.md"],
      files: (async function* () {
        yield { name: ".plugin/plugin.json", data: enc.encode('{"new":true}') };
        yield { name: "skills/demo/SKILL.md", data: enc.encode("new-skill") };
      })(),
      zipChunks: async function* () {
        yield new Uint8Array(0);
      },
    };

    const warnings: string[] = [];
    const contentsAtCallback: Array<{ manifest: string; note: string }> = [];
    await writeBuzzPackStream(fakeStream, out, {
      onWarning: (message) => {
        contentsAtCallback.push({
          manifest: readFileSync(packManifest, "utf8"),
          note: readFileSync(packNote, "utf8"),
        });
        warnings.push(message);
      },
    });

    expect(warnings).toEqual([
      '".plugin/plugin.json" had more than one name on this disk (a hard link). Only the name in this folder was replaced; the other name keeps the old content.',
      '"skills/demo/SKILL.md" had more than one name on this disk (a hard link). Only the name in this folder was replaced; the other name keeps the old content.',
    ]);
    expect(contentsAtCallback).toEqual([
      { manifest: '{"old":true}', note: "outside-note" },
      { manifest: '{"old":true}', note: "outside-note" },
    ]);

    expect(readFileSync(outManifest, "utf8")).toBe('{"old":true}');
    expect(readFileSync(outNote, "utf8")).toBe("outside-note");
    expect(statSync(outManifest).nlink).toBe(1);
    expect(statSync(outNote).nlink).toBe(1);

    expect(readFileSync(packManifest, "utf8")).toBe('{"new":true}');
    expect(readFileSync(packNote, "utf8")).toBe("new-skill");
    expect(statSync(packManifest, { bigint: true }).ino).not.toBe(manifestIno);
    expect(statSync(packNote, { bigint: true }).ino).not.toBe(noteIno);
    expect(readdirSync(join(out, ".plugin")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(join(out, "skills", "demo")).filter((n) => n.endsWith(".tmp"))).toEqual([]);

    const cleanOut = join(base, "clean-pack");
    mkdirSync(join(cleanOut, ".plugin"), { recursive: true });
    mkdirSync(join(cleanOut, "skills", "demo"), { recursive: true });
    writeFileSync(join(cleanOut, ".plugin", "plugin.json"), '{"plain":true}');
    writeFileSync(join(cleanOut, "skills", "demo", "SKILL.md"), "plain-note");
    const cleanStream: BuzzPackStream = {
      manifest: { id: "x", name: "X", version: "1.0.0", personas: ["p.persona.md"] },
      report: {} as BuzzPackStream["report"],
      list: {} as BuzzPackStream["list"],
      paths: [".plugin/plugin.json", "skills/demo/SKILL.md"],
      files: (async function* () {
        yield { name: ".plugin/plugin.json", data: enc.encode('{"new":true}') };
        yield { name: "skills/demo/SKILL.md", data: enc.encode("new-skill") };
      })(),
      zipChunks: async function* () {
        yield new Uint8Array(0);
      },
    };
    const cleanWarnings: string[] = [];
    await writeBuzzPackStream(cleanStream, cleanOut, {
      onWarning: (message) => cleanWarnings.push(message),
    });
    expect(cleanWarnings).toEqual([]);
  });
});

describe("streamBuzzPack event-loop yielding and cross-border secret scans", () => {
  const makeHarmlessText = (len: number, unit = "note "): string => {
    const out = unit.repeat(Math.ceil(len / unit.length)).slice(0, len);
    return out;
  };

  const makeToken = (): string => ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
  // Fixed 20-char length so even a 1-char split across a part border hides it from either part alone.
  const makeBorderToken = (): string => ["AKIA", "Z9K8M7N6P5Q4R3S2"].join("");
  const makePem = (): string =>
    [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");

  const getEngramParts = (bundle: ReturnType<typeof bundleOf>, slugPrefix: string): string[] => {
    const out = importBundleToBuzzPack(bundle, { targetMode: "pack" });
    return out.engrams
      .filter((e): e is { slug: string; value: string } => e.slug.startsWith(slugPrefix) && "value" in e && typeof e.value === "string")
      .map((e) => e.value);
  };

  const spliceWrapped = (base: string, index: number, insert: string): { baseWithPlaceholder: string; withSecret: string } => {
    const placeholder = insert.replace(/[^\n]/g, "x");
    const wrappedPlaceholder = ` ${placeholder} `;
    const wrappedInsert = ` ${insert} `;
    const replaceRange = (s: string, start: number, replacement: string) =>
      s.slice(0, start) + replacement + s.slice(start + replacement.length);
    return {
      baseWithPlaceholder: replaceRange(base, index - 1, wrappedPlaceholder),
      withSecret: replaceRange(base, index - 1, wrappedInsert),
    };
  };

  it("answers HTTP requests while planning a 4 MiB memory file", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const ping = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const req = httpGet({ host: "127.0.0.1", port, path: "/ping", agent: false }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve(body));
        });
        req.on("error", reject);
      });

    try {
      const bundle = bundleOf({
        source: { runtime: "openclaw", runtime_agent_id: "yield-http" },
        agent: { name: "yield-http", display_name: "Yield HTTP" },
        candidates: [
          candidate("workspace/memory/big.md", "memory/big.md", "memory_engram", makeHarmlessText(4 * 1024 * 1024, "harmless text line.\n"), {
            engram_slug: "mem/big",
          }),
        ],
      });

      let done = false;
      const planPromise = streamBuzzPack(bundleSourceOf(bundle)).finally(() => {
        done = true;
      });

      let answeredBeforeDone = 0;
      while (!done) {
        const body = await ping();
        expect(body).toBe("ok");
        if (!done) answeredBeforeDone++;
      }

      const streamed = await planPromise;
      // Drain to close the reader cleanly.
      for await (const _ of streamed.files) {
        // consume
      }
      expect(answeredBeforeDone).toBeGreaterThanOrEqual(3);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("turns the event loop at least once per small memory file", async () => {
    const fileCount = 100;
    const candidates = Array.from({ length: fileCount }, (_, i) =>
      candidate(`workspace/memory/s-${i}.md`, `memory/s-${i}.md`, "memory_engram", `small harmless entry ${i}`, {
        engram_slug: `mem/s-${i}`,
      }),
    );
    const bundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "many-small" },
      agent: { name: "many-small", display_name: "Many Small" },
      candidates,
    });

    let turns = 0;
    let running = true;
    const tick = () => {
      if (!running) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);

    try {
      const streamed = await streamBuzzPack(bundleSourceOf(bundle));
      for await (const _ of streamed.files) {
        // consume
      }
    } finally {
      running = false;
    }

    expect(turns).toBeGreaterThanOrEqual(fileCount);
  });

  it("detects tokens and PEM blocks split across part borders (ASCII, multi-byte, parts 1-2 and 2-3)", async () => {
    const token = makeBorderToken();
    const pem = makePem();
    const pemHeader = "-----BEGIN OPENSSH PRIVATE KEY-----";

    const makeBundle = (text: string) =>
      bundleOf({
        source: { runtime: "openclaw", runtime_agent_id: "border-check" },
        agent: { name: "border-check", display_name: "Border Check" },
        candidates: [
          candidate("workspace/memory/notes.md", "memory/notes.md", "memory_engram", text, {
            engram_slug: "mem/notes",
          }),
        ],
      });

    const assertBorderDetected = async (text: string, secret: string, partIndex: number, desc: string) => {
      const b = makeBundle(text);
      const syncErr = (() => {
        try {
          importBundleToBuzzPack(b, { targetMode: "pack" });
          return undefined;
        } catch (e) {
          return e;
        }
      })();
      expect(syncErr, `${desc} (sync)`).toBeInstanceOf(Error);
      expect(String(syncErr)).not.toContain(secret);
      expect(String(syncErr)).toMatch(/buzz-nip-ae-engrams\.jsonl#.+\.\./);

      let asyncErr: unknown;
      try {
        await streamBuzzPack(bundleSourceOf(b));
      } catch (e) {
        asyncErr = e;
      }
      expect(asyncErr, `${desc} (stream)`).toBeInstanceOf(Error);
      expect(String(asyncErr)).not.toContain(secret);
      expect(String(asyncErr)).toMatch(/buzz-nip-ae-engrams\.jsonl#.+\.\./);

      // Show neither adjacent part alone triggers the scanner.
      const parts = getEngramParts(makeBundle(text.replace(secret, secret.replace(/[^\n]/g, "x"))), "mem/notes");
      expect(parts.length).toBeGreaterThanOrEqual(partIndex + 2);
      const p1Len = parts[partIndex]!.length;
      const start = parts.slice(0, partIndex).reduce((acc, p) => acc + p.length, 0);
      const p1 = text.slice(start, start + p1Len);
      const p2 = text.slice(start + p1Len, start + p1Len + parts[partIndex + 1]!.length);
      expect(scanTextForSecrets("partA", p1), `${desc} (left part alone)`).toEqual([]);
      expect(scanTextForSecrets("partB", p2), `${desc} (right part alone)`).toEqual([]);
    };

    // ASCII 3-part baseline
    const asciiBase = makeHarmlessText(160 * 1024, "harmless note ");
    const asciiParts = getEngramParts(makeBundle(asciiBase), "mem/notes");
    expect(asciiParts.length).toBe(3);
    const border12 = asciiParts[0]!.length;
    const border23 = border12 + asciiParts[1]!.length;

    const offsets = (border: number, len: number): Array<[string, number]> => [
      ["1 char before border", border - 1],
      ["middle of token", border - Math.floor(len / 2)],
      ["1 char after border", border - len + 1],
    ];

    for (const [label, pos] of offsets(border12, token.length)) {
      const { withSecret } = spliceWrapped(asciiBase, pos, token);
      await assertBorderDetected(withSecret, token, 0, `ASCII border 1-2 (${label})`);
    }
    for (const [label, pos] of offsets(border23, token.length)) {
      const { withSecret } = spliceWrapped(asciiBase, pos, token);
      await assertBorderDetected(withSecret, token, 1, `ASCII border 2-3 (${label})`);
    }

    // Multi-byte 3-part text: find border with ASCII placeholder so byte lengths match when token replaces it.
    const multiBase = makeHarmlessText(90 * 1024, "café 中 🚀 ");
    const multiPartsInit = getEngramParts(makeBundle(multiBase), "mem/notes");
    expect(multiPartsInit.length).toBe(3);
    const multiBorder12Init = multiPartsInit[0]!.length;
    const isLowSurrogate = (s: string, i: number) => {
      const c = s.charCodeAt(i);
      return c >= 0xdc00 && c <= 0xdfff;
    };
    const buildMulti = (pos: number) => {
      const { baseWithPlaceholder, withSecret } = spliceWrapped(multiBase, pos, token);
      const border = getEngramParts(makeBundle(baseWithPlaceholder), "mem/notes")[0]!.length;
      return { baseWithPlaceholder, withSecret, border };
    };
    let multiPos = multiBorder12Init - Math.floor(token.length / 2);
    if (isLowSurrogate(multiBase, multiPos - 1)) multiPos++;
    let multi = buildMulti(multiPos);
    // Re-center token on the exact border after placeholder substitution if UTF-8 length shifted it.
    multiPos = multi.border - Math.floor(token.length / 2);
    if (isLowSurrogate(multiBase, multiPos - 1)) multiPos++;
    multi = buildMulti(multiPos);
    expect(multiPos).toBeLessThan(multi.border);
    expect(multiPos + token.length).toBeGreaterThan(multi.border);
    await assertBorderDetected(multi.withSecret, token, 0, "multi-byte border 1-2 (middle)");

    // PEM block with header before the border and body after it.
    const pemPos = border12 - pemHeader.length;
    const pemSpliced = spliceWrapped(asciiBase, pemPos, pem);
    const pemParts = getEngramParts(makeBundle(pemSpliced.baseWithPlaceholder), "mem/notes");
    expect(pemParts[0]!.length).toBe(border12);
    await assertBorderDetected(pemSpliced.withSecret, pem, 0, "PEM header/body across border 1-2");
  });

  it("still detects tokens at start, middle, and end of a part", async () => {
    const token = makeToken();
    const base = makeHarmlessText(160 * 1024, "harmless note ");
    const makeBundle = (text: string) =>
      bundleOf({
        source: { runtime: "openclaw", runtime_agent_id: "in-part" },
        agent: { name: "in-part", display_name: "In Part" },
        candidates: [
          candidate("workspace/memory/notes.md", "memory/notes.md", "memory_engram", text, {
            engram_slug: "mem/notes",
          }),
        ],
      });

    const parts = getEngramParts(makeBundle(base), "mem/notes");
    expect(parts.length).toBe(3);
    const p2Start = parts[0]!.length;
    const p2End = p2Start + parts[1]!.length;

    for (const [label, pos] of [
      ["start", p2Start],
      ["middle", Math.floor((p2Start + p2End) / 2)],
      ["end", p2End - token.length],
    ] as const) {
      const { withSecret } = spliceWrapped(base, pos, token);
      const b = makeBundle(withSecret);
      expect(() => importBundleToBuzzPack(b, { targetMode: "pack" }), `sync ${label}`).toThrow(/secret/i);
      let asyncErr: unknown;
      try {
        await streamBuzzPack(bundleSourceOf(b));
      } catch (e) {
        asyncErr = e;
      }
      expect(asyncErr, `stream ${label}`).toBeInstanceOf(Error);
      expect(String(asyncErr)).not.toContain(token);
      expect(String(asyncErr)).not.toContain("..");
    }
  });

  it("preserves clean 3-part engrams identically", async () => {
    const text = makeHarmlessText(160 * 1024, "clean memory line.\n").trim();
    const bundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "clean-three" },
      agent: { name: "clean-three", display_name: "Clean Three" },
      candidates: [
        candidate("workspace/memory/notes.md", "memory/notes.md", "memory_engram", text, {
          engram_slug: "mem/notes",
        }),
      ],
    });
    const syncOut = importBundleToBuzzPack(bundle, { targetMode: "pack" });
    const memEngrams = syncOut.engrams.filter(
      (e): e is { slug: string; value: string } => e.slug.startsWith("mem/notes") && "value" in e && typeof e.value === "string",
    );
    expect(memEngrams.length).toBe(3);
    expect(memEngrams.map((e) => e.value).join("")).toBe(text);

    const streamed = await streamBuzzPack(bundleSourceOf(bundle));
    let streamedJsonl: Uint8Array = new Uint8Array(0);
    for await (const entry of streamed.files) {
      const data = entry.data instanceof Uint8Array ? entry.data : await collectAsync(entry.data);
      if (entry.name === "buzz-nip-ae-engrams.jsonl") streamedJsonl = data;
    }
    expect(Buffer.from(streamedJsonl).equals(syncOut.files.get("buzz-nip-ae-engrams.jsonl")!)).toBe(true);
  });

  it("rejects and closes the reader when aborted during the scan", async () => {
    const bundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "abort-scan" },
      agent: { name: "abort-scan", display_name: "Abort Scan" },
      candidates: [
        candidate("workspace/memory/first.md", "memory/first.md", "memory_engram", makeHarmlessText(2 * 1024 * 1024, "harmless text line.\n"), {
          engram_slug: "mem/first",
        }),
        candidate("workspace/memory/second.md", "memory/second.md", "memory_engram", "second file", {
          engram_slug: "mem/second",
        }),
      ],
    });

    const ac = new AbortController();
    const reason = new Error("caller aborted scan");
    let readerSignal: AbortSignal | undefined;
    const readPaths: string[] = [];
    const source: BundleSource = {
      manifest: bundle.manifest,
      read(file, signal) {
        readerSignal = signal;
        readPaths.push(file.bundle_path);
        return bundle.blobs.get(file.bundle_path)!;
      },
    };

    // Abort on the second event-loop turn, partway through scanning first.md.
    setImmediate(() => setImmediate(() => ac.abort(reason)));

    await expect(streamBuzzPack(source, { signal: ac.signal })).rejects.toBe(reason);
    expect(readPaths).toEqual(["workspace/memory/first.md"]);
    expect(readerSignal?.aborted).toBe(true);
  });
});
