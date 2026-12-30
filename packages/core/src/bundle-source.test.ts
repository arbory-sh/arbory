import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBundle,
  BundleReader,
  bundleSourceOf,
  runPlanner,
  runPlannerSync,
  sha256Hex,
  verifyBundleManifest,
  verifyBundlePayload,
  writeFileAtomicFromChunks,
  type BundleFileEntry,
  type BundleSource,
  type FilePlanner,
} from "./index.js";

const enc = new TextEncoder();
const tmpDirs: string[] = [];
const makeTmp = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-core-stream-")));
  tmpDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeBundle(files: Array<{ path: string; text: string; trust_state?: "trusted" | "quarantined" }>) {
  return buildBundle({
    agent_uid: "01940000-0000-7000-8000-000000000001",
    snapshot_id: "01940000-0000-7000-8000-000000000002",
    created_at: "2026-01-01T00:00:00.000Z",
    status: "incomplete_secret_blocked",
    actor: { kind: "migration" },
    collection: {
      source: { runtime: "openclaw", runtime_agent_id: "demo" },
      agent: { name: "demo", display_name: "Demo" },
      candidates: files.map((f) => ({
        bundle_path: f.path,
        runtime_path: f.path,
        slot: "memory_curated",
        bytes: enc.encode(f.text),
        executable: false,
        trust_state: f.trust_state ?? "trusted",
      })),
      skipped: [],
      unrestorable: [],
    },
  });
}

describe("verifyBundleManifest and verifyBundlePayload", () => {
  it("keeps exact error/warning order and texts", () => {
    const bundle = makeBundle([
      { path: "a/one.md", text: "one", trust_state: "quarantined" },
      { path: "b/two.md", text: "two", trust_state: "quarantined" },
    ]);
    // Corrupt manifest entry order with an unsafe path, duplicate, and missing blob
    const badManifest = {
      ...bundle.manifest,
      files: [
        bundle.manifest.files[0]!, // missing when removed from blobs
        { ...bundle.manifest.files[1]!, bundle_path: "../escape.md" },
        bundle.manifest.files[1]!,
        bundle.manifest.files[1]!, // duplicate
      ],
    };
    const badBlobs = new Map(bundle.blobs);
    badBlobs.delete("a/one.md");
    const fullRes = verifyBundlePayload({ manifest: badManifest, blobs: badBlobs });
    expect(fullRes.valid).toBe(false);
    expect(fullRes.errors).toEqual([
      "Missing blob for declared file: a/one.md",
      "Unsafe bundle_path in manifest: ../escape.md",
      "Duplicate bundle_path in manifest: b/two.md",
    ]);
    // Missing blob a/one.md does NOT emit quarantined warning in verifyBundlePayload
    expect(fullRes.quarantined_files).toEqual(["b/two.md"]);
    expect(fullRes.warnings).toHaveLength(2);

    const manifestRes = verifyBundleManifest(badManifest);
    expect(manifestRes.valid).toBe(false);
    expect(manifestRes.errors).toEqual([
      "Unsafe bundle_path in manifest: ../escape.md",
      "Duplicate bundle_path in manifest: b/two.md",
    ]);
    expect(manifestRes.quarantined_files).toEqual(["a/one.md", "b/two.md"]);
    expect(manifestRes.warnings).toHaveLength(3);
  });
});

describe("BundleReader and planners", () => {
  it("verifies size and SHA-256 without leaking file content", async () => {
    const secretLike = ["tok", "madeup", "1234567890abcdef"].join("-");
    const bundle = makeBundle([{ path: "mem/a.md", text: secretLike }]);
    const entry = bundle.manifest.files[0]!;

    const wrongSize: BundleSource = {
      manifest: bundle.manifest,
      read: () => enc.encode(secretLike + "X"),
    };
    const reader1 = new BundleReader(wrongSize);
    await expect(reader1.read(entry)).rejects.toThrow(/mem\/a\.md/);
    await reader1.read(entry).catch((err) => {
      expect(String(err)).not.toContain(secretLike);
    });
    await reader1.close();

    const wrongHash: BundleSource = {
      manifest: bundle.manifest,
      read: () => enc.encode("Z".repeat(entry.bytes)),
    };
    const reader2 = new BundleReader(wrongHash);
    await expect(reader2.read(entry)).rejects.toThrow(/SHA-256 mismatch.*mem\/a\.md/);
    await reader2.close();
  });

  it("bounds read-ahead and lets a file larger than readAheadBytes pass alone", async () => {
    const bigData = new Uint8Array(1024);
    bigData.fill(0x41);
    const smallData = new Uint8Array(100);
    smallData.fill(0x42);
    const makeEntry = (path: string, bytes: Uint8Array): BundleFileEntry => ({
      bundle_path: path,
      runtime_path: path,
      slot: "runtime_asset",
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      executable: false,
      mime_type: null,
      trust_state: "trusted",
      skill_name: null,
      engram_slug: null,
    });
    const e1 = makeEntry("s1.bin", smallData);
    const e2 = makeEntry("s2.bin", smallData);
    const eBig = makeEntry("big.bin", bigData);
    const e3 = makeEntry("s3.bin", smallData);
    const dataMap = new Map([
      ["s1.bin", smallData],
      ["s2.bin", smallData],
      ["big.bin", bigData],
      ["s3.bin", smallData],
    ]);

    const started: string[] = [];
    let releaseBig!: () => void;
    const bigGate = new Promise<void>((resolve) => {
      releaseBig = resolve;
    });
    const reader = new BundleReader(
      {
        manifest: { ...makeBundle([]).manifest, files: [e1, e2, eBig, e3] },
        read: async (file) => {
          started.push(file.bundle_path);
          if (file.bundle_path === "big.bin") await bigGate;
          return dataMap.get(file.bundle_path)!;
        },
      },
      { concurrency: 2, readAheadBytes: 250 },
    );

    reader.expect([e1, e2, eBig, e3]);
    // s1 (100) + s2 (100) = 200 <= 250; big (1024) > 250 stops prefetch
    expect(started).toEqual(["s1.bin", "s2.bin"]);
    await reader.read(e1);
    await reader.read(e2);
    expect(started).toEqual(["s1.bin", "s2.bin"]);
    // While big.bin is in flight, s3.bin does NOT start
    const bigPromise = reader.read(eBig);
    expect(started).toEqual(["s1.bin", "s2.bin", "big.bin"]);
    releaseBig();
    await bigPromise;
    // After big.bin is released, s3.bin (100 <= 250) is prefetched
    expect(started).toEqual(["s1.bin", "s2.bin", "big.bin", "s3.bin"]);
    await reader.read(e3);
    expect(started).toEqual(["s1.bin", "s2.bin", "big.bin", "s3.bin"]);
    await reader.close();
  });

  it("does not emit unhandled rejections when a read-ahead fails and is dropped or later read", async () => {
    const bundle = makeBundle([
      { path: "a.md", text: "alpha" },
      { path: "b.md", text: "beta" },
    ]);
    const [a, b] = bundle.manifest.files as [BundleFileEntry, BundleFileEntry];
    const reader = new BundleReader(
      {
        manifest: bundle.manifest,
        read: async (file) => {
          if (file.bundle_path === "a.md") throw new Error("read-ahead boom");
          return bundle.blobs.get(file.bundle_path)!;
        },
      },
      { concurrency: 2 },
    );

    reader.expect([a, b]);
    // Drop a by changing expectations before reading
    await Promise.resolve();
    reader.expect([b]);
    expect(new TextDecoder().decode(await reader.read(b))).toBe("beta");

    // Re-expect a and observe the rejection when read
    reader.expect([a]);
    await expect(reader.read(a)).rejects.toThrow("read-ahead boom");
    await reader.close();
  });

  it("aborts and awaits in-flight reads on signal abort and close()", async () => {
    const bundle = makeBundle([{ path: "slow.md", text: "hello" }]);
    const entry = bundle.manifest.files[0]!;
    let abortedSeen = false;
    let settled = false;
    const ac = new AbortController();

    const reader = new BundleReader(
      {
        manifest: bundle.manifest,
        read: (_file, signal) =>
          new Promise<Uint8Array>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              abortedSeen = true;
              setTimeout(() => {
                settled = true;
                reject(new Error("aborted read"));
              }, 10);
            });
          }),
      },
      { signal: ac.signal },
    );

    const p = reader.read(entry);
    ac.abort(new Error("caller cancelled"));
    await expect(p).rejects.toThrow();
    await reader.close();
    expect(abortedSeen).toBe(true);
    expect(settled).toBe(true);
  });

  it("runs the same planner identically sync and async", async () => {
    const bundle = makeBundle([
      { path: "a.md", text: "first" },
      { path: "b.md", text: "second" },
    ]);
    const makePlanner = (): FilePlanner<string[]> =>
      (function* () {
        yield { expect: bundle.manifest.files };
        const out: string[] = [];
        for (const f of bundle.manifest.files) {
          const bytes = (yield { read: f })!;
          out.push(`${f.bundle_path}:${new TextDecoder().decode(bytes)}`);
        }
        return out;
      })();

    const syncOut = runPlannerSync(makePlanner(), bundle);
    const reader = new BundleReader(bundleSourceOf(bundle), { concurrency: 2 });
    const asyncOut = await runPlanner(makePlanner(), reader);
    await reader.close();
    expect(asyncOut).toEqual(syncOut);
  });

  it("pause lets a setImmediate callback run, honors abort with finally, and is ignored by runPlannerSync", async () => {
    const bundle = makeBundle([{ path: "a.md", text: "alpha" }]);

    // Async: setImmediate queued before runPlanner executes between "before" and "after".
    const events: string[] = [];
    const reader1 = new BundleReader(bundleSourceOf(bundle));
    setImmediate(() => events.push("immediate"));
    const out = await runPlanner(
      (function* (): FilePlanner<string> {
        events.push("before");
        yield { pause: true };
        events.push("after");
        return "ok";
      })(),
      reader1,
    );
    await reader1.close();
    expect(out).toBe("ok");
    expect(events).toEqual(["before", "immediate", "after"]);

    // Abort during pause: rejects with exact abort reason and runs planner finally.
    const ac = new AbortController();
    const reason = new Error("stop during pause");
    let finallyRan = false;
    const reader2 = new BundleReader(bundleSourceOf(bundle), { signal: ac.signal });
    setImmediate(() => ac.abort(reason));
    await expect(
      runPlanner(
        (function* (): FilePlanner<void> {
          try {
            yield { pause: true };
          } finally {
            finallyRan = true;
          }
        })(),
        reader2,
      ),
    ).rejects.toBe(reason);
    expect(finallyRan).toBe(true);
    await reader2.close();

    // Sync runner ignores pause immediately.
    const syncEvents: string[] = [];
    const syncOut = runPlannerSync(
      (function* (): FilePlanner<string> {
        syncEvents.push("before");
        yield { pause: true };
        syncEvents.push("after");
        return "sync-ok";
      })(),
      bundle,
    );
    expect(syncOut).toBe("sync-ok");
    expect(syncEvents).toEqual(["before", "after"]);
  });
});

describe("writeFileAtomicFromChunks", () => {
  it("writes a new file with mode 0600 and preserves an existing file's mode", async () => {
    const dir = makeTmp();
    const fresh = join(dir, "new.zip");
    async function* chunks() {
      yield enc.encode("hello ");
      yield enc.encode("world");
    }
    await writeFileAtomicFromChunks(fresh, chunks());
    expect(readFileSync(fresh, "utf8")).toBe("hello world");
    expect(statSync(fresh).mode & 0o777).toBe(0o600);

    const existing = join(dir, "existing.zip");
    writeFileSync(existing, "old", { mode: 0o644 });
    await writeFileAtomicFromChunks(existing, chunks());
    expect(readFileSync(existing, "utf8")).toBe("hello world");
    expect(statSync(existing).mode & 0o777).toBe(0o644);
  });

  it("replaces the file behind a symlink", async () => {
    const dir = makeTmp();
    const real = join(dir, "real.bin");
    const link = join(dir, "link.bin");
    writeFileSync(real, "old", { mode: 0o640 });
    symlinkSync(real, link);

    await writeFileAtomicFromChunks(link, [enc.encode("new-content")]);
    expect(readFileSync(real, "utf8")).toBe("new-content");
    expect(statSync(real).mode & 0o777).toBe(0o640);
  });

  it("deletes temp file and preserves earlier target on error or abort", async () => {
    const dir = makeTmp();
    const target = join(dir, "keep.zip");
    writeFileSync(target, "original");

    async function* failing() {
      yield enc.encode("partial");
      throw new Error("stream boom");
    }
    await expect(writeFileAtomicFromChunks(target, failing())).rejects.toThrow("stream boom");
    expect(readFileSync(target, "utf8")).toBe("original");
    expect(readdirSync(dir)).toEqual(["keep.zip"]);

    const ac = new AbortController();
    async function* aborting() {
      yield enc.encode("partial");
      ac.abort(new Error("stop now"));
      yield enc.encode("more");
    }
    await expect(writeFileAtomicFromChunks(target, aborting(), { signal: ac.signal })).rejects.toThrow("stop now");
    expect(readFileSync(target, "utf8")).toBe("original");
    expect(readdirSync(dir)).toEqual(["keep.zip"]);
  });

  it("writes directly to non-regular files such as /dev/null", async () => {
    await expect(writeFileAtomicFromChunks("/dev/null", [enc.encode("discard")])).resolves.toBeUndefined();
  });

  it("throws EISDIR for a directory target", async () => {
    const dir = makeTmp();
    const sub = join(dir, "folder");
    mkdirSync(sub);
    await expect(writeFileAtomicFromChunks(sub, [enc.encode("x")])).rejects.toThrow(/EISDIR/);
  });
});
