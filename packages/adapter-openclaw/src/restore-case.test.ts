/**
 * OpenClaw restore with names that the disk treats as one file (EP-8696). Made-up disks work on a
 * disk that tells case apart; a few tests use the real disk and branch on what it does, so that on a
 * Mac they prove the real behaviour.
 */
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBundle, foldPath, type BundlePayload, type DiskNameCheck, type FileSlot } from "@arbory/core";
import { OpenClawAdapter } from "./index.js";
import { itWhereCaseIsApart } from "../../../test/real-disk.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-case-test-")));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const enc = new TextEncoder();

/** A disk that ignores case and Unicode form, and where a file is in the way of a folder of that name. */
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
const exactDisk: DiskNameCheck = (_dir, names) => names.map((n) => [n]);

function bundleOf(files: Array<[string, string]>): BundlePayload {
  return buildBundle({
    agent_uid: "01940000-0000-7000-8000-0000000000bb",
    actor: { kind: "cli" },
    collection: {
      source: { runtime: "openclaw", runtime_agent_id: "main" },
      agent: { name: "main", display_name: "Main" },
      candidates: files.map(([path, text]) => ({
        bundle_path: `workspace/${path}`,
        runtime_path: path,
        slot: (path.toLowerCase() === "memory.md" ? "memory_curated" : "instructions") as FileSlot,
        bytes: enc.encode(text),
        executable: false,
        trust_state: "trusted" as const,
      })),
      skipped: [],
      unrestorable: [],
    },
  });
}

function adapterIn(root: string): OpenClawAdapter {
  return new OpenClawAdapter({ homeDir: join(root, "home"), env: { ARBORY_HOME: join(root, "arbory") } });
}

function realDiskIgnoresCase(dir: string): boolean {
  writeFileSync(join(dir, "CaseProbe.txt"), "x");
  try {
    return existsSync(join(dir, "caseprobe.txt"));
  } finally {
    rmSync(join(dir, "CaseProbe.txt"), { force: true });
  }
}

const filesOn = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string, prefix: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name), `${prefix}${e.name}/`);
      else out.push(`${prefix}${e.name}`);
    }
  };
  walk(dir, "");
  return out.sort();
};

/** The files that hold text: a link is not one, it only leads to one. */
const textFilesOn = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string, prefix: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(join(d, e.name), `${prefix}${e.name}/`);
      else out.push(`${prefix}${e.name}`);
    }
  };
  walk(dir, "");
  return out.sort();
};

const MEMORY_WARNING = (kept: string, other: string, written: string) =>
  `"${kept}" and "${other}" are one file on this disk (differ only in upper and lower case). "${kept}" kept its name; "${other}" was written as "${written}" so that nothing is lost. ` +
  `OpenClaw does not read "${written}" in place of "${kept}": open "${written}" and merge what you need into "${kept}" by hand.`;

describe("restore into a folder where two names are one file", () => {
  it("keeps the name that OpenClaw prefers, in both orders, and writes the other under a free name", async () => {
    for (const files of [
      [["MEMORY.md", "UPPER"], ["memory.md", "lower"]],
      [["memory.md", "lower"], ["MEMORY.md", "UPPER"]],
    ] as Array<Array<[string, string]>>) {
      const root = makeTmp();
      const target = join(root, "ws");
      const adapter = adapterIn(root);
      const bundle = bundleOf(files);
      const result = await adapter.restore(bundle, { target_dir: target, name_check: foldingDisk });

      expect(result.restored_files).toEqual(["IDENTITY.md", "MEMORY.md", "memory-2.md"]);
      expect(result.warnings).toContain(MEMORY_WARNING("MEMORY.md", "memory.md", "memory-2.md"));
      expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toBe("UPPER");
      expect(readFileSync(join(target, "memory-2.md"), "utf8")).toBe("lower");
      expect(result.next_steps).toContain(
        'Open "memory-2.md" and merge what you need into "MEMORY.md" by hand, then delete "memory-2.md". This disk treats "memory.md" and "MEMORY.md" as one file.',
      );
      // The report shows the names on the disk.
      const report = adapter.buildImportReport(bundle, result);
      const targets = Object.fromEntries(report.mappings.map((m) => [m.source_path, m.target_path]));
      expect(targets).toEqual({ "MEMORY.md": "MEMORY.md", "memory.md": "memory-2.md" });
      expect(report.warnings).toContain(MEMORY_WARNING("MEMORY.md", "memory.md", "memory-2.md"));
    }
  });

  it("handles three names in one group and two groups at once", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const bundle = bundleOf([
      ["memory.md", "b"],
      ["MEMORY.md", "a"],
      ["Memory.md", "c"],
      ["notes.md", "n1"],
      ["Notes.md", "n2"],
    ]);
    const result = await adapterIn(root).restore(bundle, { target_dir: target, name_check: foldingDisk });
    // The name that OpenClaw prefers keeps its place; of two names that it does not know, the one that
    // comes first in the bundle does.
    const order = bundle.manifest.files.map((f) => f.runtime_path);
    expect(order).toEqual(["MEMORY.md", "Memory.md", "Notes.md", "memory.md", "notes.md"]);
    expect(filesOn(target)).toEqual(["IDENTITY.md", "MEMORY.md", "Memory-3.md", "Notes.md", "memory-2.md", "notes-2.md"]);
    expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toBe("a");
    expect(readFileSync(join(target, "memory-2.md"), "utf8")).toBe("b");
    expect(readFileSync(join(target, "Memory-3.md"), "utf8")).toBe("c");
    expect(readFileSync(join(target, "Notes.md"), "utf8")).toBe("n2");
    expect(readFileSync(join(target, "notes-2.md"), "utf8")).toBe("n1");
    expect(result.restored_files).toEqual(filesOn(target));
    expect(result.warnings.filter((w) => w.includes("are one file on this disk")).length).toBe(3);
  });

  it("handles folders that differ only in case, a Unicode form and a file against a folder", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const nfc = "memory/caf\u00e9.md";
    const nfd = "memory/cafe\u0301.md";
    const bundle = bundleOf([
      ["Skills/a.md", "S"],
      ["skills/a.md", "s"],
      [nfc, "composed"],
      [nfd, "decomposed"],
      ["foo", "a file"],
      ["Foo/x.md", "in a folder"],
    ]);
    const result = await adapterIn(root).restore(bundle, { target_dir: target, name_check: foldingDisk });
    const names = filesOn(target);
    const order = bundle.manifest.files.map((f) => f.runtime_path);
    const firstOf = (a: string, b: string) => (order.indexOf(a) < order.indexOf(b) ? a : b);
    const secondOf = (a: string, b: string) => (firstOf(a, b) === a ? b : a);
    // Every text is on the disk once, and every name that was restored is on the disk.
    const texts = names.filter((n) => n !== "IDENTITY.md").map((n) => readFileSync(join(target, n), "utf8"));
    expect(texts.sort()).toEqual(["S", "a file", "composed", "decomposed", "in a folder", "s"]);
    expect(result.restored_files).toEqual(names);
    // Folders: the first folder name keeps its place, and the file of the other goes to a free name.
    const skillKept = firstOf("Skills/a.md", "skills/a.md");
    expect(names).toContain(skillKept);
    // (On a disk that ignores case there is one folder, with the name that the disk lists: that name is
    // reported. On a disk that tells case apart, the file of the second name is in the second folder.)
    const skillFolders = readdirSync(target).filter((n) => n.toLowerCase() === "skills");
    const loserFolder = skillFolders.length === 1 ? skillFolders[0]! : secondOf("Skills/a.md", "skills/a.md").split("/")[0]!;
    expect(names).toContain(`${loserFolder}/a-2.md`);
    // Unicode forms: one keeps its name, the other gets `-2`.
    expect(names).toContain(firstOf(nfc, nfd));
    expect(names).toContain(secondOf(nfc, nfd).replace(".md", "-2.md"));
    // A file against a folder: the file moves; the folder keeps its name.
    expect(names).toContain("foo-2");
    expect(names).toContain("Foo/x.md");
    expect(readFileSync(join(target, "foo-2"), "utf8")).toBe("a file");
    expect(result.warnings.some((w) => w.includes("are the same characters in two Unicode forms"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("one is a file and the other is a folder with the same name") || w.includes("differ only in upper and lower case"))).toBe(true);
  });

  itWhereCaseIsApart("writes exactly what it wrote before on a disk that tells the names apart", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const files: Array<[string, string]> = [
      ["MEMORY.md", "UPPER"],
      ["memory.md", "lower"],
      ["Skills/a.md", "S"],
      ["skills/a.md", "s"],
    ];
    const bundle = bundleOf(files);
    const result = await adapterIn(root).restore(bundle, { target_dir: target, name_check: exactDisk });
    // The output of the earlier version: every name as it is, and no warning about names.
    expect(result.restored_files).toEqual(["IDENTITY.md", "MEMORY.md", "Skills/a.md", "memory.md", "skills/a.md"]);
    expect(result.warnings).toEqual([]);
    expect(result.next_steps.some((s) => s.includes("merge"))).toBe(false);
    expect(result.restored_names).toMatchObject({ "workspace/MEMORY.md": "MEMORY.md", "workspace/memory.md": "memory.md" });
    expect(filesOn(target)).toEqual(["IDENTITY.md", "MEMORY.md", "Skills/a.md", "memory.md", "skills/a.md"]);
    const targets = adapterIn(root).buildImportReport(bundle, result).mappings.map((m) => m.target_path);
    expect(targets).toEqual(["MEMORY.md", "Skills/a.md", "memory.md", "skills/a.md"]);
  });

  it("does not ask the disk when no two names look alike, and keeps the old exact-name rule", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const asked: string[] = [];
    const result = await adapterIn(root).restore(
      bundleOf([
        ["AGENTS.md", "rules"],
        ["SOUL.md", "soul"],
      ]),
      {
        target_dir: target,
        name_check: (_d, names) => {
          asked.push(...names);
          return names.map((n) => [n]);
        },
      },
    );
    expect(asked).toEqual([]);
    expect(result.restored_files).toEqual(["AGENTS.md", "IDENTITY.md", "SOUL.md"]);
  });

  it("leaves no probe folder in the target", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    await adapterIn(root).restore(bundleOf([["MEMORY.md", "UPPER"], ["memory.md", "lower"]]), { target_dir: target });
    expect(readdirSync(target).filter((n) => n.startsWith(".arbory-probe-"))).toEqual([]);
  });

  it("finds two names that meet in a hard link before the first write, and loses no text", async () => {
    // `b.md` is a second name of the file `a.md` (a hard link): the disk check says the names are
    // apart, but both names reach one file. (The names differ by more than case: a disk that ignores
    // case refuses a hard link to a name of another case.)
    const root = makeTmp();
    const target = join(root, "ws");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "a.md"), "old");
    linkSync(join(target, "a.md"), join(target, "b.md"));
    const result = await adapterIn(root).restore(bundleOf([["a.md", "first"], ["b.md", "second"]]), {
      target_dir: target,
      force: true,
      name_check: exactDisk,
    });
    // `a.md` comes first in the bundle and keeps its place; `b.md` goes to a free name.
    expect(readFileSync(join(target, "a.md"), "utf8")).toBe("first");
    expect(readFileSync(join(target, "b-2.md"), "utf8")).toBe("second");
    expect(
      result.warnings.some(
        (w) => w.includes('"a.md" and "b.md" are one file on this disk (reach the same file through a link)') && w.includes('"b.md" was written as "b-2.md"'),
      ),
    ).toBe(true);
    expect(result.restored_files).toContain("b-2.md");
  });
});

describe("restore into a folder where a link joins two planned names", () => {
  it("a link to a file: with --force the two texts never end in one file, and the person is told", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "b.md"), "old b");
    symlinkSync("b.md", join(target, "a.md"));
    const result = await adapterIn(root).restore(bundleOf([["a.md", "text a"], ["b.md", "text b"]]), {
      target_dir: target,
      force: true,
    });
    const texts = textFilesOn(target)
      .filter((n) => n !== "IDENTITY.md")
      .map((n) => readFileSync(join(target, n), "utf8"));
    expect(texts.filter((t) => t === "text a").length).toBe(1);
    expect(texts.filter((t) => t === "text b").length).toBe(1);
    expect(result.warnings.some((w) => w.includes("reach the same file through a link") && w.includes("so that nothing is lost"))).toBe(true);
    expect(result.restored_files).toContain("b-2.md");
    expect(readFileSync(join(target, "b-2.md"), "utf8")).toBe("text b");
    // The old content of the file that the link leads to is saved before it is replaced.
    expect(result.backup_path).toBeTruthy();
  });

  it("a linked folder: the two folders' files never end in one file", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    mkdirSync(join(target, "other"), { recursive: true });
    symlinkSync("other", join(target, "dir"));
    const result = await adapterIn(root).restore(bundleOf([["dir/x.md", "text dir"], ["other/x.md", "text other"]]), {
      target_dir: target,
      force: true,
    });
    const onDisk = textFilesOn(target).filter((n) => !n.startsWith("IDENTITY"));
    const texts = onDisk.map((n) => readFileSync(join(target, n), "utf8")).sort();
    expect(texts).toEqual(["text dir", "text other"]);
    expect(result.warnings.some((w) => w.includes("reach the same file through a link"))).toBe(true);
  });
});

describe("a free name never takes a name that is in use", () => {
  it("skips the name of a folder in the plan", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const result = await adapterIn(root).restore(
      bundleOf([["MEMORY.md", "UPPER"], ["memory.md", "lower"], ["memory-2.md/notes.md", "in a folder"]]),
      { target_dir: target, name_check: foldingDisk },
    );
    expect(filesOn(target)).toEqual(["IDENTITY.md", "MEMORY.md", "memory-2.md/notes.md", "memory-3.md"]);
    expect(readFileSync(join(target, "memory-3.md"), "utf8")).toBe("lower");
    expect(result.restored_files).toEqual(filesOn(target));
  });

  it("skips a file or folder that is in the target already, also with --force, and never replaces it", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    mkdirSync(join(target, "memory-3.md"), { recursive: true });
    writeFileSync(join(target, "memory-3.md", "keep.txt"), "folder text");
    writeFileSync(join(target, "memory-2.md"), "my own file");
    const result = await adapterIn(root).restore(bundleOf([["MEMORY.md", "UPPER"], ["memory.md", "lower"]]), {
      target_dir: target,
      force: true,
      name_check: foldingDisk,
    });
    expect(readFileSync(join(target, "memory-2.md"), "utf8")).toBe("my own file");
    expect(readFileSync(join(target, "memory-3.md", "keep.txt"), "utf8")).toBe("folder text");
    expect(readFileSync(join(target, "memory-4.md"), "utf8")).toBe("lower");
    expect(result.restored_files).toContain("memory-4.md");
  });
});

describe("the generated IDENTITY.md", () => {
  it("an IDENTITY.md that the bundle brings is an ordinary file: a folder of the same name moves it to a free name", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const result = await adapterIn(root).restore(bundleOf([["IDENTITY.md", "my identity"], ["IDENTITY.md/a.md", "in a folder"]]), {
      target_dir: target,
      name_check: exactDisk,
    });
    expect(readFileSync(join(target, "IDENTITY.md", "a.md"), "utf8")).toBe("in a folder");
    expect(readFileSync(join(target, "IDENTITY-2.md"), "utf8")).toBe("my identity");
    expect(result.restored_files).toEqual(["IDENTITY-2.md", "IDENTITY.md/a.md"]);
    expect(result.warnings.some((w) => w.includes('"IDENTITY.md" was written as "IDENTITY-2.md"') || w.includes('"IDENTITY.md" and "IDENTITY.md/a.md"'))).toBe(true);
  });

  it("is not written through a link that leads out of the target, and nothing is written at all", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const outside = join(root, "outside");
    mkdirSync(target, { recursive: true });
    mkdirSync(outside);
    symlinkSync(join(outside, "gone.md"), join(target, "IDENTITY.md"));
    await expect(
      adapterIn(root).restore(bundleOf([["AGENTS.md", "rules"]]), { target_dir: target, force: true }),
    ).rejects.toThrow(/escapes root boundary/);
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(target, "AGENTS.md"))).toBe(false);
  });

  it("is not generated when the plan holds identity.md and the disk treats the names as one", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const result = await adapterIn(root).restore(bundleOf([["identity.md", "my identity"]]), {
      target_dir: target,
      name_check: foldingDisk,
    });
    expect(filesOn(target)).toEqual(["identity.md"]);
    expect(readFileSync(join(target, "identity.md"), "utf8")).toBe("my identity");
    expect(result.restored_files).toEqual(["identity.md"]);
  });

  it("is not made next to an identity.md that is in the target, on a disk that ignores case (real disk)", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "identity.md"), "mine");
    const result = await adapterIn(root).restore(bundleOf([["AGENTS.md", "rules"]]), { target_dir: target, force: true });
    if (realDiskIgnoresCase(root)) {
      expect(filesOn(target)).toEqual(["AGENTS.md", "identity.md"]);
      expect(readFileSync(join(target, "identity.md"), "utf8")).toBe("mine");
    } else {
      expect(filesOn(target)).toEqual(["AGENTS.md", "IDENTITY.md", "identity.md"]);
    }
    expect(result.restored_files).not.toContain("identity.md");
  });
});

describe("restore on the real disk (on a Mac these prove the real behaviour)", () => {
  it("never loses a text: both names are on the disk, or one is under a free name", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    const result = await adapterIn(root).restore(bundleOf([["MEMORY.md", "UPPER"], ["memory.md", "lower"]]), { target_dir: target });
    const onDisk = readdirSync(target);
    const texts = result.restored_files
      .filter((n) => n !== "IDENTITY.md")
      .map((n) => {
        expect(onDisk).toContain(n); // restored_files shows the names that are on the disk
        return readFileSync(join(target, n), "utf8");
      })
      .sort();
    expect(texts).toEqual(["UPPER", "lower"]);
    if (realDiskIgnoresCase(root)) {
      expect(result.restored_files).toEqual(["IDENTITY.md", "MEMORY.md", "memory-2.md"]);
      expect(result.warnings.some((w) => w.includes("are one file on this disk"))).toBe(true);
    } else {
      expect(result.restored_files).toEqual(["IDENTITY.md", "MEMORY.md", "memory.md"]);
      expect(result.warnings).toEqual([]);
    }
  });

  it("with --force, backs up and reports the file that is replaced, under the name the disk holds", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "memory.md"), "old");
    const result = await adapterIn(root).restore(bundleOf([["MEMORY.md", "new"]]), { target_dir: target, force: true });
    if (realDiskIgnoresCase(root)) {
      expect(result.backup_path).toBeTruthy();
      // One file: it keeps the name `memory.md`, holds the new text, and the old text is in the backup.
      expect(result.restored_files).toContain("memory.md");
      expect(result.restored_files).not.toContain("MEMORY.md");
      expect(readFileSync(join(target, "memory.md"), "utf8")).toBe("new");
      expect(readFileSync(join(result.backup_path!, "memory.md"), "utf8")).toBe("old");
      expect(result.warnings.some((w) => w.includes('"MEMORY.md" replaced the file "memory.md"'))).toBe(true);
    } else {
      // Two files: nothing is replaced, so nothing is backed up.
      expect(readFileSync(join(target, "memory.md"), "utf8")).toBe("old");
      expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toBe("new");
    }
  });

  it("with --force, still backs up a file that has the same name", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "MEMORY.md"), "old");
    const result = await adapterIn(root).restore(bundleOf([["MEMORY.md", "new"]]), { target_dir: target, force: true });
    expect(readFileSync(join(result.backup_path!, "MEMORY.md"), "utf8")).toBe("old");
    expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toBe("new");
    expect(result.warnings).toEqual([]);
  });
});

describe("a disk that stops being writable in the middle of a restore", () => {
  const canTest = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;

  it.skipIf(!canTest)("stops with the error of the disk, keeps what was written, and leaves no probe folder", async () => {
    const root = makeTmp();
    const target = join(root, "ws");
    mkdirSync(join(target, "memory"), { recursive: true });
    chmodSync(join(target, "memory"), 0o500);
    try {
      // The names that look alike make the disk be asked first; then `AGENTS.md` is written, and the
      // write into the read-only folder `memory` fails.
      await expect(
        adapterIn(root).restore(
          bundleOf([["AGENTS.md", "rules"], ["Notes.md", "a"], ["notes.md", "b"], ["memory/2026-12-23.md", "day"]]),
          { target_dir: target, force: true },
        ),
      ).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(join(target, "memory"), 0o700);
    }
    expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toBe("rules");
    expect(readdirSync(target).filter((n) => n.startsWith(".arbory-probe-"))).toEqual([]);
    expect(readdirSync(join(target, "memory"))).toEqual([]);
  });
});

describe("restore with --force over hard-linked files", () => {
  it("replaces top-level and subfolder hard links without modifying outside files and warns", async () => {
    const root = makeTmp();
    const outside = join(root, "outside");
    const target = join(root, "ws");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(target, "memory"), { recursive: true });

    const outTop = join(outside, "agents-outside.md");
    const outSub = join(outside, "daily-outside.md");
    writeFileSync(outTop, "outside-top-old");
    writeFileSync(outSub, "outside-sub-old");

    const topPath = join(target, "AGENTS.md");
    const subPath = join(target, "memory", "2026-01-01.md");
    linkSync(outTop, topPath);
    linkSync(outSub, subPath);

    const outTopIno = statSync(outTop, { bigint: true }).ino;
    const outSubIno = statSync(outSub, { bigint: true }).ino;

    const result = await adapterIn(root).restore(
      bundleOf([
        ["AGENTS.md", "new-top"],
        ["memory/2026-01-01.md", "new-sub"],
      ]),
      { target_dir: target, force: true },
    );

    expect(readFileSync(outTop, "utf8")).toBe("outside-top-old");
    expect(readFileSync(outSub, "utf8")).toBe("outside-sub-old");
    expect(statSync(outTop).nlink).toBe(1);
    expect(statSync(outSub).nlink).toBe(1);

    expect(readFileSync(topPath, "utf8")).toBe("new-top");
    expect(readFileSync(subPath, "utf8")).toBe("new-sub");
    expect(statSync(topPath, { bigint: true }).ino).not.toBe(outTopIno);
    expect(statSync(subPath, { bigint: true }).ino).not.toBe(outSubIno);

    expect(result.backup_path).toBeTruthy();
    expect(readFileSync(join(result.backup_path!, "AGENTS.md"), "utf8")).toBe("outside-top-old");
    expect(readFileSync(join(result.backup_path!, "memory", "2026-01-01.md"), "utf8")).toBe("outside-sub-old");

    expect(result.warnings.some((w) => w.includes('"AGENTS.md"') && w.includes("hard link"))).toBe(true);
    expect(result.warnings.some((w) => w.includes('"memory/2026-01-01.md"') && w.includes("hard link"))).toBe(true);

    expect(readdirSync(target).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(join(target, "memory")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(result.backup_path!).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(join(result.backup_path!, "memory")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});
