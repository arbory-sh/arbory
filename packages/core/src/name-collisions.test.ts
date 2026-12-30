/**
 * Names that a disk treats as one. The checks use made-up disks (`foldingDisk`) so that they work on a
 * disk that tells case apart, and a few tests use the real disk and branch on what it does: on a
 * Mac they prove the real behaviour.
 */
import { chmodSync, existsSync, lstatSync, linkSync, mkdirSync, symlinkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { itWhereCaseIsApart } from "../../../test/real-disk.js";
import {
  buildBundle,
  decodeBundleZip,
  describeNameClashes,
  encodeBundleZip,
  findNameClashes,
  foldPath,
  nameOnDisk,
  NameClashError,
  probeDiskNames,
  WriteLedger,
  writeBundleDirectory,
  type DiskNameCheck,
} from "./index.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-names-test-")));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

/**
 * A disk that ignores case and Unicode form: names with one folded key are one name, and a file is
 * in the way of a folder of the same folded name.
 */
const foldingDisk: DiskNameCheck = (_dir, names) => {
  const parent = names.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const keys = names.map(foldPath);
  names.forEach((_, i) =>
    names.forEach((__, j) => {
      if (i !== j && (keys[i] === keys[j] || keys[j]!.startsWith(`${keys[i]}/`))) parent[find(i)] = find(j);
    }),
  );
  const groups = new Map<number, string[]>();
  names.forEach((name, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), name]));
  return [...groups.values()];
};

/** A disk that tells every name apart. */
const exactDisk: DiskNameCheck = (_dir, names) => names.map((n) => [n]);

/** Whether the real disk of the temporary folder ignores case, found by looking at it. */
function realDiskIgnoresCase(dir: string): boolean {
  const probe = join(dir, "CaseProbe.txt");
  writeFileSync(probe, "x");
  try {
    return existsSync(join(dir, "caseprobe.txt"));
  } finally {
    rmSync(probe, { force: true });
  }
}

function realDiskIgnoresUnicodeForm(dir: string): boolean {
  const probe = join(dir, "caf\u00e9.txt");
  writeFileSync(probe, "x");
  try {
    return existsSync(join(dir, "cafe\u0301.txt"));
  } finally {
    rmSync(probe, { force: true });
  }
}

const probeFolders = (dir: string) => readdirSync(dir).filter((n) => n.startsWith(".arbory-probe-"));

describe("findNameClashes: which names are one name for the disk", () => {
  it("asks the disk about nothing when no two names look alike", () => {
    let asked = 0;
    const check: DiskNameCheck = (_d, names) => (asked++, names.map((n) => [n]));
    expect(findNameClashes(["AGENTS.md", "MEMORY.md", "memory/a.md", "skills/x/SKILL.md"], makeTmp(), check)).toEqual([]);
    expect(asked).toBe(0);
    expect(findNameClashes(["A.md"], makeTmp(), check)).toEqual([]);
    // The same name twice is one name, not a clash.
    expect(findNameClashes(["A.md", "A.md"], makeTmp(), check)).toEqual([]);
    expect(asked).toBe(0);
  });

  it("finds other case, in both orders, and says why", () => {
    for (const names of [
      ["MEMORY.md", "memory.md"],
      ["memory.md", "MEMORY.md"],
    ]) {
      const clashes = findNameClashes(names, makeTmp(), foldingDisk);
      expect(clashes).toEqual([{ names, why: "differ only in upper and lower case" }]);
    }
    expect(describeNameClashes(findNameClashes(["MEMORY.md", "memory.md"], makeTmp(), foldingDisk))).toEqual([
      '"MEMORY.md", "memory.md": differ only in upper and lower case',
    ]);
  });

  it("keeps the names apart on a disk that tells them apart, also when they look alike", () => {
    expect(findNameClashes(["MEMORY.md", "memory.md", "Skills/a.md", "skills/a.md"], makeTmp(), exactDisk)).toEqual([]);
  });

  it("finds three names in one group, and two groups at once", () => {
    const clashes = findNameClashes(["MEMORY.md", "notes.md", "memory.md", "Memory.md", "Notes.md"], makeTmp(), foldingDisk);
    expect(clashes.map((c) => c.names)).toEqual([
      ["MEMORY.md", "memory.md", "Memory.md"],
      ["notes.md", "Notes.md"],
    ]);
    // A disk that tells only some names apart: the answer of the disk decides.
    const partly: DiskNameCheck = (_d, names) => [names.filter((n) => n !== "Memory.md"), ["Memory.md"]];
    expect(findNameClashes(["MEMORY.md", "memory.md", "Memory.md"], makeTmp(), partly).map((c) => c.names)).toEqual([["MEMORY.md", "memory.md"]]);
  });

  it("finds two names that differ only in a parent folder", () => {
    const clashes = findNameClashes(["Skills/a.md", "skills/a.md", "skills/b.md"], makeTmp(), foldingDisk);
    expect(clashes.map((c) => c.names)).toEqual([["Skills/a.md", "skills/a.md"]]);
  });

  it("finds one character written in two Unicode forms", () => {
    const nfc = "caf\u00e9.md";
    const nfd = "cafe\u0301.md";
    const clashes = findNameClashes([nfc, nfd], makeTmp(), foldingDisk);
    expect(clashes).toEqual([{ names: [nfc, nfd], why: "are the same characters in two Unicode forms" }]);
  });

  it("finds a file with the name of a folder of another file", () => {
    // The same name fails on every disk, so the disk is not asked.
    const exact = findNameClashes(["foo", "foo/x.md"], makeTmp(), () => {
      throw new Error("asked");
    });
    expect(exact).toEqual([{ names: ["foo", "foo/x.md"], why: "one is a file and the other is a folder with the same name" }]);
    // Another case is a clash only when the disk says so.
    expect(findNameClashes(["foo", "Foo/x.md"], makeTmp(), foldingDisk).map((c) => c.names)).toEqual([["foo", "Foo/x.md"]]);
    expect(findNameClashes(["foo", "Foo/x.md"], makeTmp(), exactDisk)).toEqual([]);
  });

  it("treats the names as colliding when the disk cannot be asked", () => {
    const broken: DiskNameCheck = () => {
      throw new Error("no disk");
    };
    expect(findNameClashes(["A.md", "a.md"], makeTmp(), broken).map((c) => c.names)).toEqual([["A.md", "a.md"]]);
  });

  it("says that the disk could not be asked, with the error, and does not claim a reason it does not know", () => {
    const readOnly: DiskNameCheck = () => {
      throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
    };
    const [clash] = findNameClashes(["A.md", "a.md"], makeTmp(), readOnly);
    expect(clash!.why).toBe("this disk could not be asked (EROFS), so the names are treated as one file to be safe");
    expect(clash!.why).not.toContain("upper and lower case");
  });
});

describe("the probe that asks the disk", () => {
  it("leaves no folder behind, also when the target does not exist and when it fails", () => {
    const dir = makeTmp();
    probeDiskNames(dir, ["A.md", "a.md"]);
    expect(probeFolders(dir)).toEqual([]);

    // A target that is not made yet: the probe runs in the nearest folder that exists.
    probeDiskNames(join(dir, "not", "made", "yet"), ["A.md", "a.md"]);
    expect(probeFolders(dir)).toEqual([]);
    expect(existsSync(join(dir, "not"))).toBe(false);

    // An error inside the probe: the folder is removed, and the names are then treated as colliding.
    const tooLong = "x".repeat(300);
    expect(() => probeDiskNames(dir, ["ok.md", tooLong])).toThrow();
    expect(probeFolders(dir)).toEqual([]);
    expect(findNameClashes([`${tooLong}.md`, `${tooLong.toUpperCase()}.md`], dir).length).toBe(1);
    expect(probeFolders(dir)).toEqual([]);
  });

  it("answers as the real disk does (on a Mac this proves the real behaviour)", () => {
    const dir = makeTmp();
    const ignoresCase = realDiskIgnoresCase(dir);
    const clashes = findNameClashes(["MEMORY.md", "memory.md"], dir);
    expect(clashes.length).toBe(ignoresCase ? 1 : 0);

    const folders = findNameClashes(["Skills/a.md", "skills/a.md"], dir);
    expect(folders.length).toBe(ignoresCase ? 1 : 0);

    const three = findNameClashes(["MEMORY.md", "memory.md", "Memory.md"], dir);
    expect(three.map((c) => c.names.length)).toEqual(ignoresCase ? [3] : []);

    const unicode = findNameClashes(["caf\u00e9.md", "cafe\u0301.md"], dir);
    expect(unicode.length).toBe(realDiskIgnoresUnicodeForm(dir) ? 1 : 0);

    // A file against a folder of another case.
    expect(findNameClashes(["foo", "Foo/x.md"], dir).length).toBe(ignoresCase ? 1 : 0);
    // The same name as a file and as a folder fails on every disk.
    expect(findNameClashes(["foo", "foo/x.md"], dir).length).toBe(1);
    expect(probeFolders(dir)).toEqual([]);
  });
});

describe("what the disk holds now", () => {
  it("tells the name that the disk lists, and nothing for a file that is not there", () => {
    const dir = makeTmp();
    mkdirSync(join(dir, "Skills"));
    writeFileSync(join(dir, "Skills", "A.md"), "x");
    writeFileSync(join(dir, "memory.md"), "x");
    expect(nameOnDisk(dir, "Skills/A.md")).toBe("Skills/A.md");
    expect(nameOnDisk(dir, "memory.md")).toBe("memory.md");
    expect(nameOnDisk(dir, "nothing.md")).toBeNull();
    // Another case of a name that is listed: the listed name is the answer, on any disk.
    expect(nameOnDisk(dir, "MEMORY.md")).toBe("memory.md");
    expect(nameOnDisk(dir, "skills/a.md")).toBe("Skills/A.md");
    // Another Unicode form is the same name.
    writeFileSync(join(dir, "caf\u00e9.md"), "x");
    expect(nameOnDisk(dir, "cafe\u0301.md")).toBe("cafe\u0301.md");
  });
});

describe("the record of what one run has written", () => {
  it("knows a file that is reached through another name", () => {
    const dir = makeTmp();
    const ledger = new WriteLedger();
    writeFileSync(join(dir, "first.md"), "x");
    ledger.record(join(dir, "first.md"), "first.md");
    expect(ledger.earlierName(join(dir, "first.md"))).toBe("first.md");
    // A hard link is the same file under a second name, as a name of another case is on a disk that
    // ignores case. (The second name differs by more than case: a disk that ignores case refuses a
    // hard link to a name of another case.)
    linkSync(join(dir, "first.md"), join(dir, "second.md"));
    expect(ledger.earlierName(join(dir, "second.md"))).toBe("first.md");
    // A file that was not written by this run, and a file that is not there.
    writeFileSync(join(dir, "other.md"), "x");
    expect(ledger.earlierName(join(dir, "other.md"))).toBeNull();
    expect(ledger.earlierName(join(dir, "nothing.md"))).toBeNull();
  });
});

describe("writeBundleDirectory with names that the disk treats as one", () => {
  const enc = new TextEncoder();
  const bundleOf = (paths: string[]) =>
    buildBundle({
      agent_uid: "01940000-0000-7000-8000-0000000000aa",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: paths.map((p) => ({
          bundle_path: `workspace/${p}`,
          runtime_path: p,
          slot: "instructions" as const,
          bytes: enc.encode(`text of ${p}`),
          executable: false,
          trust_state: "trusted" as const,
        })),
        skipped: [],
        unrestorable: [],
      },
    });
  const tree = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string, prefix: string) => {
      for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        out.push(`${prefix}${e.name}${e.isDirectory() ? "/" : ""}`);
        if (e.isDirectory()) walk(join(d, e.name), `${prefix}${e.name}/`);
      }
    };
    walk(dir, "");
    return out;
  };

  it("refuses before the first write, names the files, says to use a .zip, and leaves nothing", () => {
    const base = makeTmp();
    const out = join(base, "not-made-yet", "bundle");
    const bundle = bundleOf(["MEMORY.md", "memory.md", "AGENTS.md"]);
    let error: unknown;
    try {
      writeBundleDirectory(bundle, out, { nameCheck: foldingDisk });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(NameClashError);
    const message = (error as Error).message;
    expect(message).toContain('"workspace/MEMORY.md", "workspace/memory.md"');
    expect(message).toContain("differ only in upper and lower case");
    expect(message).toContain("Nothing was written");
    expect(message).toContain("Save the bundle as a .zip file");
    expect(message).not.toContain("AGENTS.md");
    // No file, no folder and no probe folder is left.
    expect(readdirSync(base)).toEqual([]);

    // The same into a folder that is there: nothing is added to it.
    mkdirSync(out, { recursive: true });
    expect(() => writeBundleDirectory(bundle, out, { nameCheck: foldingDisk })).toThrow(NameClashError);
    expect(tree(out)).toEqual([]);
  });

  it("a .zip file holds both names, as the error message says", () => {
    const bundle = bundleOf(["MEMORY.md", "memory.md"]);
    const decoded = decodeBundleZip(encodeBundleZip(bundle));
    expect([...decoded.blobs.keys()].sort()).toEqual(["workspace/MEMORY.md", "workspace/memory.md"]);
    expect(new TextDecoder().decode(decoded.blobs.get("workspace/memory.md"))).toBe("text of memory.md");
    expect(new TextDecoder().decode(decoded.blobs.get("workspace/MEMORY.md"))).toBe("text of MEMORY.md");
  });

  it("refuses names in folders, three names and a file against a folder", () => {
    for (const paths of [
      ["Skills/a.md", "skills/a.md"],
      ["MEMORY.md", "memory.md", "Memory.md"],
      ["foo", "Foo/x.md"],
      ["caf\u00e9.md", "cafe\u0301.md"],
    ]) {
      const base = makeTmp();
      expect(() => writeBundleDirectory(bundleOf(paths), join(base, "b"), { nameCheck: foldingDisk })).toThrow(NameClashError);
      expect(readdirSync(base)).toEqual([]);
    }
  });

  itWhereCaseIsApart("writes exactly what it wrote before on a disk that tells the names apart", () => {
    const base = makeTmp();
    const paths = ["MEMORY.md", "memory.md", "Skills/a.md", "skills/a.md", "AGENTS.md"];
    writeBundleDirectory(bundleOf(paths), join(base, "exact"), { nameCheck: exactDisk });
    expect(tree(join(base, "exact"))).toEqual([
      "arbory.yaml",
      "files/",
      "files/workspace/",
      "files/workspace/AGENTS.md",
      "files/workspace/MEMORY.md",
      "files/workspace/Skills/",
      "files/workspace/Skills/a.md",
      "files/workspace/memory.md",
      "files/workspace/skills/",
      "files/workspace/skills/a.md",
    ]);
    expect(readFileSync(join(base, "exact", "files", "workspace", "memory.md"), "utf8")).toBe("text of memory.md");
    expect(readFileSync(join(base, "exact", "files", "workspace", "MEMORY.md"), "utf8")).toBe("text of MEMORY.md");
  });

  it("does what the real disk allows (on a Mac this proves the real behaviour)", () => {
    const base = makeTmp();
    const out = join(base, "real");
    const bundle = bundleOf(["MEMORY.md", "memory.md"]);
    if (realDiskIgnoresCase(base)) {
      expect(() => writeBundleDirectory(bundle, out)).toThrow(/one file/);
      expect(readdirSync(base)).toEqual([]);
    } else {
      writeBundleDirectory(bundle, out);
      expect(readFileSync(join(out, "files", "workspace", "MEMORY.md"), "utf8")).toBe("text of MEMORY.md");
      expect(readFileSync(join(out, "files", "workspace", "memory.md"), "utf8")).toBe("text of memory.md");
    }
  });

  it("does not need the disk when no two names look alike", () => {
    const base = makeTmp();
    writeBundleDirectory(bundleOf(["AGENTS.md", "SOUL.md"]), join(base, "plain"), {
      nameCheck: () => {
        throw new Error("the disk was asked");
      },
    });
    expect(lstatSync(join(base, "plain", "files", "workspace", "SOUL.md")).isFile()).toBe(true);
  });
});

describe("names that reach one file through a link", () => {
  it("the record follows a link to the file that a write reaches", () => {
    const dir = makeTmp();
    const ledger = new WriteLedger();
    writeFileSync(join(dir, "b.md"), "x");
    symlinkSync("b.md", join(dir, "a.md"));
    ledger.record(join(dir, "b.md"), "b.md");
    expect(ledger.earlierName(join(dir, "a.md"))).toBe("b.md");
    // The other way round: the file is written through the link first.
    const ledger2 = new WriteLedger();
    ledger2.record(join(dir, "a.md"), "a.md");
    expect(ledger2.earlierName(join(dir, "b.md"))).toBe("a.md");
  });

  it("finds a file and a link to it, a linked folder, and nothing for names that are apart", () => {
    const dir = makeTmp();
    writeFileSync(join(dir, "b.md"), "x");
    symlinkSync("b.md", join(dir, "a.md"));
    mkdirSync(join(dir, "other"));
    symlinkSync("other", join(dir, "dir"));
    writeFileSync(join(dir, "c.md"), "x");
    const clashes = findNameClashes(["a.md", "b.md", "c.md", "dir/x.md", "other/x.md", "other/y.md"], dir, exactDisk);
    expect(clashes).toEqual([
      { names: ["a.md", "b.md"], why: "reach the same file through a link" },
      { names: ["dir/x.md", "other/x.md"], why: "reach the same file through a link" },
    ]);
    expect(findNameClashes(["b.md", "c.md", "other/y.md"], dir, exactDisk)).toEqual([]);
    // A folder that is not there yet: nothing is read and nothing is found.
    expect(findNameClashes(["a.md", "b.md"], join(dir, "not-there"), exactDisk)).toEqual([]);
  });

  it("writeBundleDirectory refuses a bundle whose two names meet in a link, and writes nothing", () => {
    const base = makeTmp();
    const out = join(base, "bundle");
    mkdirSync(join(out, "files", "workspace"), { recursive: true });
    writeFileSync(join(out, "files", "workspace", "b.md"), "old b");
    symlinkSync("b.md", join(out, "files", "workspace", "a.md"));
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-0000000000aa",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: ["a.md", "b.md"].map((p) => ({
          bundle_path: `workspace/${p}`,
          runtime_path: p,
          slot: "instructions" as const,
          bytes: new TextEncoder().encode(`text of ${p}`),
          executable: false,
          trust_state: "trusted" as const,
        })),
        skipped: [],
        unrestorable: [],
      },
    });
    expect(() => writeBundleDirectory(bundle, out)).toThrow(/reach the same file through a link/);
    expect(readFileSync(join(out, "files", "workspace", "b.md"), "utf8")).toBe("old b");
    expect(existsSync(join(out, "arbory.yaml"))).toBe(false);
  });
});

describe("the place of the probe is inside the target", () => {
  it("does not probe through a link that leads out of the target", () => {
    const base = makeTmp();
    const outside = join(base, "outside");
    mkdirSync(outside);
    const root = join(base, "root");
    mkdirSync(root);
    symlinkSync(outside, join(root, "files"));
    // The probe place is checked before it is made: it fails, and the caller treats the names as colliding.
    expect(() => probeDiskNames(join(root, "files"), ["A.md", "a.md"], root)).toThrow(/outside/);
    expect(readdirSync(outside)).toEqual([]);
    expect(findNameClashes(["A.md", "a.md"], join(root, "files"), probeDiskNames, root).map((c) => c.names)).toEqual([["A.md", "a.md"]]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("writeBundleDirectory stops with a path error when files is a link out of the target", () => {
    const base = makeTmp();
    const outside = join(base, "outside");
    mkdirSync(outside);
    const out = join(base, "bundle");
    mkdirSync(out);
    symlinkSync(outside, join(out, "files"));
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-0000000000aa",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: ["MEMORY.md", "memory.md"].map((p) => ({
          bundle_path: `workspace/${p}`,
          runtime_path: p,
          slot: "instructions" as const,
          bytes: new TextEncoder().encode(`text of ${p}`),
          executable: false,
          trust_state: "trusted" as const,
        })),
        skipped: [],
        unrestorable: [],
      },
    });
    expect(() => writeBundleDirectory(bundle, out)).toThrow(/escapes root boundary/);
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(out)).toEqual(["files"]);
  });

  it("writeBundleDirectory does not write the manifest through a link that leads out of the target", () => {
    const base = makeTmp();
    const outside = join(base, "outside");
    mkdirSync(outside);
    const out = join(base, "bundle");
    mkdirSync(out);
    symlinkSync(join(outside, "taken.yaml"), join(out, "arbory.yaml"));
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-0000000000aa",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions" as const,
            bytes: new TextEncoder().encode("rules"),
            executable: false,
            trust_state: "trusted" as const,
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    expect(() => writeBundleDirectory(bundle, out)).toThrow(/escapes root boundary/);
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(out, "files"))).toBe(false);
  });

  it("a probe in a target whose parent is a link stays in the real target", () => {
    const base = makeTmp();
    const real = join(base, "real");
    mkdirSync(real);
    symlinkSync(real, join(base, "alias"));
    const names = ["A.md", "a.md"];
    expect(() => probeDiskNames(join(base, "alias", "target", "files"), names, join(base, "alias", "target"))).not.toThrow();
    expect(readdirSync(real)).toEqual([]);
  });
});

describe("a disk that cannot be written", () => {
  const writable = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
  const bundle = () =>
    buildBundle({
      agent_uid: "01940000-0000-7000-8000-0000000000aa",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: ["MEMORY.md", "memory.md"].map((p) => ({
          bundle_path: `workspace/${p}`,
          runtime_path: p,
          slot: "instructions" as const,
          bytes: new TextEncoder().encode(`text of ${p}`),
          executable: false,
          trust_state: "trusted" as const,
        })),
        skipped: [],
        unrestorable: [],
      },
    });

  it.skipIf(!writable)("a read-only target: the error says that the disk could not be asked, and nothing is left", () => {
    const base = makeTmp();
    const out = join(base, "bundle");
    mkdirSync(out);
    chmodSync(out, 0o500);
    try {
      let error: unknown;
      try {
        writeBundleDirectory(bundle(), out);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(NameClashError);
      expect((error as Error).message).toContain("this disk could not be asked (EACCES)");
      expect((error as Error).message).toContain("Nothing was written");
    } finally {
      chmodSync(out, 0o700);
    }
    expect(readdirSync(out)).toEqual([]);
  });
});
