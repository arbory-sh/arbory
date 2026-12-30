import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hardLinkCount, hardLinkWarnings, writeFileAtomicFromChunks, writeFileInsideRoot } from "./atomic-write.js";
import { buildBundle, writeBundleDirectory } from "./bundle.js";

const fsHook = vi.hoisted(() => ({
  linkErrorCode: null as string | null,
  renameCalls: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      if (fsHook.linkErrorCode) {
        const err = new Error(`${fsHook.linkErrorCode}: hard links unsupported`) as NodeJS.ErrnoException;
        err.code = fsHook.linkErrorCode;
        throw err;
      }
      return actual.linkSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      fsHook.renameCalls += 1;
      return actual.renameSync(...args);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      if (fsHook.linkErrorCode) {
        const err = new Error(`${fsHook.linkErrorCode}: hard links unsupported`) as NodeJS.ErrnoException;
        err.code = fsHook.linkErrorCode;
        throw err;
      }
      return actual.link(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      fsHook.renameCalls += 1;
      return actual.rename(...args);
    },
  };
});

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-atomic-test-")));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  fsHook.linkErrorCode = null;
  fsHook.renameCalls = 0;
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const enc = new TextEncoder();

function hasMkfifo(): boolean {
  if (process.platform === "win32") return false;
  const res = spawnSync("mkfifo", ["--version"], { stdio: "ignore" });
  return res.error === undefined;
}

function makeFifo(fifoPath: string): boolean {
  const res = spawnSync("mkfifo", [fifoPath], { stdio: "ignore" });
  return res.error === undefined && res.status === 0;
}

function listTmpLeftovers(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".tmp")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

describe("hardLinkCount", () => {
  it("counts links for regular files (following leaf symlinks) and returns 0 otherwise", () => {
    const base = makeTmp();
    const file = join(base, "file.txt");
    const hard = join(base, "hard.txt");
    const sym = join(base, "sym.txt");
    const sub = join(base, "sub");
    mkdirSync(sub);

    expect(hardLinkCount(file)).toBe(0);
    expect(hardLinkCount(sub)).toBe(0);

    writeFileSync(file, "hello");
    expect(hardLinkCount(file)).toBe(1);

    linkSync(file, hard);
    expect(hardLinkCount(file)).toBe(2);
    expect(hardLinkCount(hard)).toBe(2);

    symlinkSync(file, sym);
    expect(hardLinkCount(sym)).toBe(2);

    rmSync(hard);
    expect(hardLinkCount(file)).toBe(1);
    expect(hardLinkCount(sym)).toBe(1);
  });
});

describe("hardLinkWarnings", () => {
  it("returns [] for a missing root and emits exact warnings in order only for hard-linked files", () => {
    const base = makeTmp();
    expect(hardLinkWarnings(join(base, "missing"), ["a.txt"])).toEqual([]);

    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(join(root, "sub"), { recursive: true });
    mkdirSync(outside);

    writeFileSync(join(root, "plain.txt"), "one");
    writeFileSync(join(outside, "ext.txt"), "two");
    linkSync(join(outside, "ext.txt"), join(root, "sub", "linked.txt"));

    expect(hardLinkWarnings(root, ["plain.txt", "missing.txt"])).toEqual([]);
    expect(hardLinkWarnings(root, ["plain.txt", "sub/linked.txt", "missing.txt"])).toEqual([
      '"sub/linked.txt" had more than one name on this disk (a hard link). Only the name in this folder was replaced; the other name keeps the old content.',
    ]);
  });
});

describe("writeFileInsideRoot", () => {
  it("writes to a name that starts with two dots, and refuses a path that leaves the root", () => {
    const root = join(makeTmp(), "root");
    mkdirSync(root);
    for (const noReplace of [false, true]) {
      const rel = `..demo/${noReplace}.txt`;
      writeFileInsideRoot(root, rel, "ok", { noReplace });
      expect(readFileSync(join(root, rel), "utf8")).toBe("ok");
      for (const bad of ["../x.txt", "..demo/../../x.txt"]) {
        expect(() => writeFileInsideRoot(root, bad, "pwn", { noReplace }), bad).toThrow(/escapes root boundary/);
      }
    }
  });

  it("replaces a hard-linked file without modifying the outside file", () => {
    const base = makeTmp();
    const outsideDir = join(base, "outside");
    const root = join(base, "root");
    mkdirSync(outsideDir);
    mkdirSync(root);

    const outsideFile = join(outsideDir, "secret.txt");
    const insideLink = join(root, "target.txt");
    writeFileSync(outsideFile, "outside-original");
    linkSync(outsideFile, insideLink);

    const beforeIno = statSync(outsideFile, { bigint: true }).ino;
    expect(statSync(outsideFile).nlink).toBe(2);

    writeFileInsideRoot(root, insideLink, "new-content");

    expect(readFileSync(outsideFile, "utf8")).toBe("outside-original");
    expect(readFileSync(insideLink, "utf8")).toBe("new-content");
    expect(statSync(insideLink, { bigint: true }).ino).not.toBe(beforeIno);
    expect(statSync(outsideFile, { bigint: true }).ino).toBe(beforeIno);
    expect(statSync(outsideFile).nlink).toBe(1);
    expect(listTmpLeftovers(root)).toEqual([]);
  });

  it("uses 0o600 by default, honours requested mode for new files, keeps existing mode, and drops setuid", () => {
    const base = makeTmp();
    const root = join(base, "root");
    mkdirSync(root);

    const defaultNew = join(root, "default.txt");
    writeFileInsideRoot(root, defaultNew, "a");
    expect(statSync(defaultNew).mode & 0o777).toBe(0o600);

    const execNew = join(root, "run.sh");
    writeFileInsideRoot(root, execNew, "#!/bin/sh\n", { mode: 0o700 });
    expect(statSync(execNew).mode & 0o777).toBe(0o700);

    const existing = join(root, "existing.txt");
    writeFileSync(existing, "old");
    chmodSync(existing, 0o644);
    writeFileInsideRoot(root, existing, "new", { mode: 0o700 });
    expect(statSync(existing).mode & 0o777).toBe(0o644);

    if (process.platform !== "win32") {
      const setuid = join(root, "setuid.txt");
      writeFileSync(setuid, "old");
      chmodSync(setuid, 0o4644);
      writeFileInsideRoot(root, setuid, "new");
      expect(statSync(setuid).mode & 0o7777).toBe(0o644);
    }
  });

  it("writes through a leaf symlink inside root and leaves the symlink in place", () => {
    const base = makeTmp();
    const outsideDir = join(base, "outside");
    const root = join(base, "root");
    mkdirSync(outsideDir);
    mkdirSync(root);

    const outsideFile = join(outsideDir, "other.txt");
    const realInside = join(root, "real.txt");
    const linkInside = join(root, "alias.txt");
    writeFileSync(outsideFile, "outside-keep");
    linkSync(outsideFile, realInside);
    symlinkSync("real.txt", linkInside);

    const oldIno = statSync(realInside, { bigint: true }).ino;
    writeFileInsideRoot(root, linkInside, "updated-through-link");

    expect(lstatSync(linkInside).isSymbolicLink()).toBe(true);
    expect(readFileSync(realInside, "utf8")).toBe("updated-through-link");
    expect(statSync(realInside, { bigint: true }).ino).not.toBe(oldIno);
    expect(readFileSync(outsideFile, "utf8")).toBe("outside-keep");
    expect(statSync(outsideFile).nlink).toBe(1);
  });

  it("refuses leaf and parent symlinks that lead outside the root", () => {
    const base = makeTmp();
    const outside = join(base, "outside");
    const root = join(base, "root");
    mkdirSync(outside);
    mkdirSync(root);

    const outsideFile = join(outside, "target.txt");
    writeFileSync(outsideFile, "keep");
    const leafOut = join(root, "leaf-out.txt");
    symlinkSync(outsideFile, leafOut);
    expect(() => writeFileInsideRoot(root, leafOut, "pwn")).toThrow(/escapes root boundary/);
    expect(readFileSync(outsideFile, "utf8")).toBe("keep");

    const parentOut = join(root, "dir-out");
    symlinkSync(outside, parentOut);
    expect(() => writeFileInsideRoot(root, join(parentOut, "new.txt"), "pwn")).toThrow(/escapes root boundary/);
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
  });

  it.skipIf(!hasMkfifo())("refuses a FIFO without blocking", () => {
    const base = makeTmp();
    const root = join(base, "root");
    mkdirSync(root);
    const fifo = join(root, "pipe");
    if (!makeFifo(fifo)) return;

    expect(() => writeFileInsideRoot(root, fifo, "data")).toThrow(/non-regular file/i);
    expect(listTmpLeftovers(root)).toEqual([]);
  });

  it("throws EISDIR for a directory target", () => {
    const base = makeTmp();
    const root = join(base, "root");
    const sub = join(root, "dir");
    mkdirSync(sub, { recursive: true });
    expect(() => writeFileInsideRoot(root, sub, "data")).toThrow(/EISDIR/);
    expect(() => writeFileInsideRoot(root, root, "data")).toThrow(/EISDIR/);
  });

  it("handles filenames near the 255-byte limit", () => {
    const base = makeTmp();
    const root = join(base, "root");
    mkdirSync(root);
    const longName = `${"a".repeat(246)}.txt`;
    expect(longName.length).toBe(250);
    const target = join(root, longName);
    writeFileInsideRoot(root, target, "long-ok");
    expect(readFileSync(target, "utf8")).toBe("long-ok");
    expect(listTmpLeftovers(root)).toEqual([]);
  });

  it("removes the temp file and preserves the target when writing fails", () => {
    const base = makeTmp();
    const root = join(base, "root");
    mkdirSync(root);
    const target = join(root, "keep.txt");
    writeFileSync(target, "original");

    expect(() => writeFileInsideRoot(root, target, undefined as unknown as string)).toThrow();
    expect(readFileSync(target, "utf8")).toBe("original");
    expect(listTmpLeftovers(root)).toEqual([]);
  });
});

describe("writeFileAtomicFromChunks with rootDir", () => {
  it("replaces a hard-linked file without modifying the outside file", async () => {
    const base = makeTmp();
    const outsideDir = join(base, "outside");
    const root = join(base, "root");
    mkdirSync(outsideDir);
    mkdirSync(root);

    const outsideFile = join(outsideDir, "outside.txt");
    const insideLink = join(root, "inside.txt");
    writeFileSync(outsideFile, "outside-old");
    linkSync(outsideFile, insideLink);
    const beforeIno = statSync(outsideFile, { bigint: true }).ino;

    await writeFileAtomicFromChunks(insideLink, [enc.encode("new "), enc.encode("value")], { rootDir: root });

    expect(readFileSync(outsideFile, "utf8")).toBe("outside-old");
    expect(statSync(outsideFile).nlink).toBe(1);
    expect(readFileSync(insideLink, "utf8")).toBe("new value");
    expect(statSync(insideLink, { bigint: true }).ino).not.toBe(beforeIno);
    expect(listTmpLeftovers(root)).toEqual([]);
  });

  it("does not write outside when the parent folder is swapped for an outside symlink mid-stream", async () => {
    const base = makeTmp();
    const root = join(base, "root");
    const parent = join(root, "sub");
    const moved = join(base, "moved-sub");
    const outside = join(base, "outside");
    mkdirSync(parent, { recursive: true });
    mkdirSync(outside);
    const target = join(parent, "data.txt");
    writeFileSync(target, "old");

    async function* swappingChunks() {
      yield enc.encode("fresh");
      // Swap the parent directory for a symlink to outside while the writer holds it.
      renameSync(parent, moved);
      symlinkSync(outside, parent);
      yield enc.encode("-data");
    }

    const hasProcSelfFd = process.platform === "linux" && existsSync("/proc/self/fd");
    if (hasProcSelfFd) {
      await expect(writeFileAtomicFromChunks(target, swappingChunks(), { rootDir: root })).resolves.toBeUndefined();
      expect(readdirSync(outside)).toEqual([]);
      expect(readFileSync(join(moved, "data.txt"), "utf8")).toBe("fresh-data");
      expect(listTmpLeftovers(moved)).toEqual([]);
    } else {
      await expect(writeFileAtomicFromChunks(target, swappingChunks(), { rootDir: root })).rejects.toThrow();
      expect(readdirSync(outside)).toEqual([]);
    }
  });

  it("keeps leftover temp files at mode 0600 on the non-/proc/self/fd fallback when the parent is swapped mid-stream", async () => {
    const base = makeTmp();
    const root = join(base, "root");
    const parent = join(root, "sub");
    const moved = join(base, "moved-sub");
    const outside = join(base, "outside");
    mkdirSync(parent, { recursive: true });
    mkdirSync(outside);
    const target = join(parent, "data.txt");
    writeFileSync(target, "old");
    chmodSync(target, 0o644);

    async function* swappingChunks() {
      yield enc.encode("fresh");
      // Swap the parent directory for a symlink to outside while the writer holds it.
      renameSync(parent, moved);
      symlinkSync(outside, parent);
      yield enc.encode("-data");
    }

    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "darwin",
      configurable: true,
    });
    try {
      await expect(writeFileAtomicFromChunks(target, swappingChunks(), { rootDir: root })).rejects.toThrow();
    } finally {
      if (originalPlatform) {
        Object.defineProperty(process, "platform", originalPlatform);
      }
    }

    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(moved, "data.txt"), "utf8")).toBe("old");
    const leftovers = listTmpLeftovers(moved);
    expect(leftovers.length).toBeGreaterThan(0);
    for (const tmp of leftovers) {
      expect(lstatSync(tmp).mode & 0o777).toBe(0o600);
    }
  });

  it("removes temp file and leaves destination intact when rename fails with EISDIR", async () => {
    const base = makeTmp();
    const root = join(base, "root");
    mkdirSync(root);
    const target = join(root, "slot");
    writeFileSync(target, "old");

    async function* swapToDir() {
      yield enc.encode("partial");
      rmSync(target);
      mkdirSync(target);
      yield enc.encode("-more");
    }

    await expect(writeFileAtomicFromChunks(target, swapToDir(), { rootDir: root })).rejects.toThrow(/EISDIR/);
    expect(statSync(target).isDirectory()).toBe(true);
    expect(listTmpLeftovers(root)).toEqual([]);
  });

  it("keeps existing permission bits, drops setuid, and cleans up on error or abort", async () => {
    const base = makeTmp();
    const root = join(base, "root");
    mkdirSync(root);

    const target = join(root, "mode.txt");
    writeFileSync(target, "old");
    chmodSync(target, process.platform !== "win32" ? 0o4644 : 0o644);
    await writeFileAtomicFromChunks(target, [enc.encode("new")], { rootDir: root });
    expect(statSync(target).mode & 0o7777).toBe(0o644);

    async function* failing() {
      yield enc.encode("partial");
      throw new Error("boom");
    }
    await expect(writeFileAtomicFromChunks(target, failing(), { rootDir: root })).rejects.toThrow("boom");
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(listTmpLeftovers(root)).toEqual([]);

    const ac = new AbortController();
    async function* aborting() {
      yield enc.encode("partial");
      ac.abort(new Error("aborted"));
      yield enc.encode("more");
    }
    await expect(
      writeFileAtomicFromChunks(target, aborting(), { rootDir: root, signal: ac.signal }),
    ).rejects.toThrow("aborted");
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(listTmpLeftovers(root)).toEqual([]);
  });
});

describe("writeBundleDirectory with hard-linked targets", () => {
  it("replaces hard-linked arbory.yaml and bundle files without modifying outside files", () => {
    const base = makeTmp();
    const outsideDir = join(base, "outside");
    const outDir = join(base, "bundle");
    mkdirSync(outsideDir);
    mkdirSync(join(outDir, "files", "workspace"), { recursive: true });

    const outsideManifest = join(outsideDir, "manifest.yaml");
    const outsideAgent = join(outsideDir, "agent.md");
    writeFileSync(outsideManifest, "outside-manifest");
    writeFileSync(outsideAgent, "outside-agent");

    const insideManifest = join(outDir, "arbory.yaml");
    const insideAgent = join(outDir, "files", "workspace", "AGENTS.md");
    linkSync(outsideManifest, insideManifest);
    linkSync(outsideAgent, insideAgent);

    const manifestIno = statSync(outsideManifest, { bigint: true }).ino;
    const agentIno = statSync(outsideAgent, { bigint: true }).ino;

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-0000000000dd",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("new-agent-rules"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const warnings: string[] = [];
    const contentsAtCallback: Array<{ manifest: string; agent: string }> = [];
    writeBundleDirectory(bundle, outDir, {
      onWarning: (message) => {
        contentsAtCallback.push({
          manifest: readFileSync(insideManifest, "utf8"),
          agent: readFileSync(insideAgent, "utf8"),
        });
        warnings.push(message);
      },
    });

    expect(warnings).toEqual([
      '"arbory.yaml" had more than one name on this disk (a hard link). Only the name in this folder was replaced; the other name keeps the old content.',
      '"files/workspace/AGENTS.md" had more than one name on this disk (a hard link). Only the name in this folder was replaced; the other name keeps the old content.',
    ]);
    expect(contentsAtCallback).toEqual([
      { manifest: "outside-manifest", agent: "outside-agent" },
      { manifest: "outside-manifest", agent: "outside-agent" },
    ]);

    expect(readFileSync(outsideManifest, "utf8")).toBe("outside-manifest");
    expect(readFileSync(outsideAgent, "utf8")).toBe("outside-agent");
    expect(statSync(outsideManifest).nlink).toBe(1);
    expect(statSync(outsideAgent).nlink).toBe(1);

    expect(readFileSync(insideAgent, "utf8")).toBe("new-agent-rules");
    expect(readFileSync(insideManifest, "utf8")).toContain("01940000-0000-7000-8000-0000000000dd");
    expect(statSync(insideManifest, { bigint: true }).ino).not.toBe(manifestIno);
    expect(statSync(insideAgent, { bigint: true }).ino).not.toBe(agentIno);
    expect(listTmpLeftovers(outDir)).toEqual([]);

    const cleanDir = join(base, "clean-bundle");
    mkdirSync(join(cleanDir, "files", "workspace"), { recursive: true });
    writeFileSync(join(cleanDir, "arbory.yaml"), "plain-manifest");
    writeFileSync(join(cleanDir, "files", "workspace", "AGENTS.md"), "plain-agent");
    const cleanWarnings: string[] = [];
    writeBundleDirectory(bundle, cleanDir, { onWarning: (message) => cleanWarnings.push(message) });
    expect(cleanWarnings).toEqual([]);
  });
});

describe("noReplace option", () => {
  it("writes fresh files normally with nlink=1 and leaves no temp file", async () => {
    const base = makeTmp();
    const root = join(base, "root");
    mkdirSync(root);

    const syncTarget = join(root, "sync.txt");
    writeFileInsideRoot(root, syncTarget, "sync-data", { mode: 0o700, noReplace: true });
    expect(readFileSync(syncTarget, "utf8")).toBe("sync-data");
    expect(statSync(syncTarget).nlink).toBe(1);
    expect(statSync(syncTarget).mode & 0o777).toBe(0o700);

    const rootedTarget = join(root, "rooted.txt");
    await writeFileAtomicFromChunks(rootedTarget, [enc.encode("chunk-1 "), enc.encode("chunk-2")], {
      rootDir: root,
      mode: 0o600,
      noReplace: true,
    });
    expect(readFileSync(rootedTarget, "utf8")).toBe("chunk-1 chunk-2");
    expect(statSync(rootedTarget).nlink).toBe(1);

    const plainTarget = join(base, "plain.txt");
    await writeFileAtomicFromChunks(plainTarget, [enc.encode("plain-data")], {
      mode: 0o600,
      noReplace: true,
    });
    expect(readFileSync(plainTarget, "utf8")).toBe("plain-data");
    expect(statSync(plainTarget).nlink).toBe(1);

    expect(listTmpLeftovers(base)).toEqual([]);
  });

  it("refuses existing files, symlinks, dangling symlinks, and FIFOs without following or modifying them", async () => {
    const base = makeTmp();
    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(root);
    mkdirSync(outside);

    const existing = join(root, "existing.txt");
    writeFileSync(existing, "KEEP_EXISTING");

    const realTarget = join(outside, "real.txt");
    writeFileSync(realTarget, "KEEP_REAL");
    const liveLink = join(root, "live-link.txt");
    symlinkSync(realTarget, liveLink);

    const missingTarget = join(outside, "missing.txt");
    const danglingLink = join(root, "dangling-link.txt");
    symlinkSync(missingTarget, danglingLink);

    const cases: Array<{ path: string; label: string }> = [
      { path: existing, label: "existing file" },
      { path: liveLink, label: "live symlink" },
      { path: danglingLink, label: "dangling symlink" },
    ];

    const fifo = join(root, "pipe");
    if (hasMkfifo() && makeFifo(fifo)) {
      cases.push({ path: fifo, label: "fifo" });
    }

    for (const c of cases) {
      let syncErr: NodeJS.ErrnoException | null = null;
      try {
        writeFileInsideRoot(root, c.path, "NEW", { noReplace: true });
      } catch (err) {
        syncErr = err as NodeJS.ErrnoException;
      }
      expect(syncErr?.code, `writeFileInsideRoot (${c.label})`).toBe("EEXIST");

      await expect(
        writeFileAtomicFromChunks(c.path, [enc.encode("NEW")], { rootDir: root, noReplace: true }),
        `writeFileAtomicFromChunks rootDir (${c.label})`,
      ).rejects.toMatchObject({ code: "EEXIST" });

      await expect(
        writeFileAtomicFromChunks(c.path, [enc.encode("NEW")], { noReplace: true }),
        `writeFileAtomicFromChunks plain (${c.label})`,
      ).rejects.toMatchObject({ code: "EEXIST" });
    }

    expect(readFileSync(existing, "utf8")).toBe("KEEP_EXISTING");
    expect(lstatSync(liveLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(realTarget, "utf8")).toBe("KEEP_REAL");
    expect(lstatSync(danglingLink).isSymbolicLink()).toBe(true);
    expect(existsSync(missingTarget)).toBe(false);
    expect(listTmpLeftovers(base)).toEqual([]);
  });

  it("refuses with EEXIST when a file or symlink appears while chunks are being written", async () => {
    const base = makeTmp();
    const root = join(base, "root");
    const outside = join(base, "outside");
    mkdirSync(root);
    mkdirSync(outside);

    for (const useRootDir of [true, false]) {
      const target = join(root, `race-${useRootDir ? "root" : "plain"}.txt`);
      async function* appearingFile() {
        yield enc.encode("part-1");
        writeFileSync(target, "RACER_BYTES");
        yield enc.encode("-part-2");
      }
      await expect(
        writeFileAtomicFromChunks(
          target,
          appearingFile(),
          useRootDir ? { rootDir: root, noReplace: true } : { noReplace: true },
        ),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(readFileSync(target, "utf8")).toBe("RACER_BYTES");

      const linkTarget = join(root, `race-link-${useRootDir ? "root" : "plain"}.txt`);
      const danglingTo = join(outside, `never-created-${useRootDir ? "root" : "plain"}.txt`);
      async function* appearingLink() {
        yield enc.encode("part-1");
        symlinkSync(danglingTo, linkTarget);
        yield enc.encode("-part-2");
      }
      await expect(
        writeFileAtomicFromChunks(
          linkTarget,
          appearingLink(),
          useRootDir ? { rootDir: root, noReplace: true } : { noReplace: true },
        ),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(lstatSync(linkTarget).isSymbolicLink()).toBe(true);
      expect(existsSync(danglingTo)).toBe(false);
    }

    expect(listTmpLeftovers(base)).toEqual([]);
  });

  it.each(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"])(
    "falls back to COPYFILE_EXCL (never rename) when hard links fail with %s",
    async (code) => {
      const base = makeTmp();
      const root = join(base, "root");
      mkdirSync(root);
      fsHook.linkErrorCode = code;
      fsHook.renameCalls = 0;

      // Fresh writes succeed via copyFile(..., COPYFILE_EXCL)
      const syncFresh = join(root, "sync-fresh.txt");
      writeFileInsideRoot(root, syncFresh, "sync-fallback", { noReplace: true });
      expect(readFileSync(syncFresh, "utf8")).toBe("sync-fallback");

      const rootedFresh = join(root, "rooted-fresh.txt");
      await writeFileAtomicFromChunks(rootedFresh, [enc.encode("rooted-fallback")], {
        rootDir: root,
        noReplace: true,
      });
      expect(readFileSync(rootedFresh, "utf8")).toBe("rooted-fallback");

      const plainFresh = join(base, "plain-fresh.txt");
      await writeFileAtomicFromChunks(plainFresh, [enc.encode("plain-fallback")], { noReplace: true });
      expect(readFileSync(plainFresh, "utf8")).toBe("plain-fallback");

      // Race where target appears mid-write still fails with EEXIST and preserves racer
      const raced = join(root, "raced.txt");
      async function* appearing() {
        yield enc.encode("ours");
        writeFileSync(raced, "RACER");
      }
      await expect(
        writeFileAtomicFromChunks(raced, appearing(), { rootDir: root, noReplace: true }),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(readFileSync(raced, "utf8")).toBe("RACER");

      const plainRaced = join(base, "plain-raced.txt");
      async function* plainAppearing() {
        yield enc.encode("ours");
        writeFileSync(plainRaced, "PLAIN_RACER");
      }
      await expect(
        writeFileAtomicFromChunks(plainRaced, plainAppearing(), { noReplace: true }),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(readFileSync(plainRaced, "utf8")).toBe("PLAIN_RACER");

      // Never falls back to rename
      expect(fsHook.renameCalls).toBe(0);
      expect(listTmpLeftovers(base)).toEqual([]);
    },
  );

  it("keeps default overwrite and symlink-following behaviour unchanged when noReplace is omitted", async () => {
    const base = makeTmp();
    const root = join(base, "root");
    mkdirSync(root);

    const file = join(root, "target.txt");
    writeFileSync(file, "old");
    writeFileInsideRoot(root, file, "new-sync");
    expect(readFileSync(file, "utf8")).toBe("new-sync");

    await writeFileAtomicFromChunks(file, [enc.encode("new-rooted")], { rootDir: root });
    expect(readFileSync(file, "utf8")).toBe("new-rooted");

    const link = join(root, "link.txt");
    symlinkSync("target.txt", link);
    await writeFileAtomicFromChunks(link, [enc.encode("through-link")]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("through-link");
    expect(listTmpLeftovers(base)).toEqual([]);
  });
});
