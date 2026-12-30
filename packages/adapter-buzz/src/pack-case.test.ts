/**
 * Writing a Buzz Persona Pack where two names are one file (EP-8696). The names are part of the format,
 * so they are not changed: the write is refused before the first file, and nothing is left behind.
 */
import { foldPath, NameClashError, type DiskNameCheck } from "@arbory/core";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeBuzzPackToDisk, type BuzzImportOutput } from "./index.js";

const tmpDirs: string[] = [];
const makeTmp = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-buzz-case-")));
  tmpDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const foldingDisk: DiskNameCheck = (_dir, names) => {
  const groups = new Map<string, string[]>();
  for (const name of names) groups.set(foldPath(name), [...(groups.get(foldPath(name)) ?? []), name]);
  return [...groups.values()];
};
const exactDisk: DiskNameCheck = (_dir, names) => names.map((n) => [n]);

const enc = new TextEncoder();
const outputOf = (paths: string[]): BuzzImportOutput =>
  ({ files: new Map(paths.map((p) => [p, enc.encode(`text of ${p}`)])) }) as unknown as BuzzImportOutput;

// The same check as test/real-disk.ts. This package compiles its tests with rootDir "src", so the shared
// file cannot be imported here.
const DISK_TELLS_CASE_APART = (() => {
  const dir = mkdtempSync(join(tmpdir(), "arbory-disk-probe-"));
  try {
    writeFileSync(join(dir, "CaseProbe.txt"), "x");
    return !existsSync(join(dir, "caseprobe.txt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
const itWhereCaseIsApart = (name: string, fn: () => void): void =>
  it.skipIf(!DISK_TELLS_CASE_APART)(DISK_TELLS_CASE_APART ? name : `${name} [skipped: this disk does not tell upper and lower case apart]`, fn);

const realDiskIgnoresCase = (dir: string): boolean => {
  writeFileSync(join(dir, "CaseProbe.txt"), "x");
  try {
    return existsSync(join(dir, "caseprobe.txt"));
  } finally {
    rmSync(join(dir, "CaseProbe.txt"), { force: true });
  }
};

describe("writeBuzzPackToDisk with names that the disk treats as one", () => {
  it("refuses before the first write, names the files, and leaves no file or folder", () => {
    const base = makeTmp();
    const out = join(base, "made", "later", "pack");
    let error: unknown;
    try {
      writeBuzzPackToDisk(outputOf([".plugin/plugin.json", "instructions.md", "skills/demo/Notes.md", "skills/demo/notes.md"]), out, { nameCheck: foldingDisk });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(NameClashError);
    const message = (error as Error).message;
    expect(message).toContain('"skills/demo/Notes.md", "skills/demo/notes.md": differ only in upper and lower case');
    expect(message).toContain("Nothing was written");
    expect(message).toContain("part of the Buzz format");
    expect(message).toContain("Arbory does not rename them");
    expect(message).toContain("a disk that tells upper and lower case apart");
    expect(message).not.toContain("instructions.md");
    expect(readdirSync(base)).toEqual([]);
  });

  it("refuses three names, names in folders and a Unicode form, and leaves the folder as it was", () => {
    for (const paths of [
      ["skills/a/Readme.md", "skills/a/README.md", "skills/a/readme.md"],
      ["skills/Demo/x.md", "skills/demo/x.md"],
      ["skills/a/caf\u00e9.md", "skills/a/cafe\u0301.md"],
    ]) {
      const base = makeTmp();
      const out = join(base, "pack");
      mkdirSync(out);
      writeFileSync(join(out, "keep.txt"), "mine");
      expect(() => writeBuzzPackToDisk(outputOf(paths), out, { nameCheck: foldingDisk })).toThrow(NameClashError);
      expect(readdirSync(out)).toEqual(["keep.txt"]);
      expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("mine");
    }
  });

  itWhereCaseIsApart("writes every file as before on a disk that tells the names apart", () => {
    const base = makeTmp();
    const out = join(base, "pack");
    writeBuzzPackToDisk(outputOf([".plugin/plugin.json", "skills/demo/Notes.md", "skills/demo/notes.md"]), out, { nameCheck: exactDisk });
    expect(readFileSync(join(out, "skills", "demo", "Notes.md"), "utf8")).toBe("text of skills/demo/Notes.md");
    expect(readFileSync(join(out, "skills", "demo", "notes.md"), "utf8")).toBe("text of skills/demo/notes.md");
    expect(existsSync(join(out, ".plugin", "plugin.json"))).toBe(true);
  });

  it("refuses two names that meet in a link inside the folder, and writes nothing", () => {
    const base = makeTmp();
    const out = join(base, "pack");
    mkdirSync(join(out, "skills"), { recursive: true });
    writeFileSync(join(out, "instructions.md"), "old");
    symlinkSync("instructions.md", join(out, "persona.md"));
    let error: unknown;
    try {
      writeBuzzPackToDisk(outputOf(["instructions.md", "persona.md", "skills/a.md"]), out);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(NameClashError);
    expect((error as Error).message).toContain('"instructions.md", "persona.md": reach the same file through a link');
    expect((error as Error).message).toContain("write the pack to a new, empty folder");
    expect(readFileSync(join(out, "instructions.md"), "utf8")).toBe("old");
    expect(existsSync(join(out, "skills", "a.md"))).toBe(false);
  });

  it("does not ask the disk when no two names look alike", () => {
    const base = makeTmp();
    writeBuzzPackToDisk(outputOf(["instructions.md", "skills/demo/SKILL.md"]), join(base, "p"), {
      nameCheck: () => {
        throw new Error("the disk was asked");
      },
    });
    expect(existsSync(join(base, "p", "instructions.md"))).toBe(true);
  });

  it("does what the real disk allows (on a Mac this proves the real behaviour)", () => {
    const base = makeTmp();
    const out = join(base, "real");
    const output = outputOf(["skills/demo/Notes.md", "skills/demo/notes.md"]);
    if (realDiskIgnoresCase(base)) {
      expect(() => writeBuzzPackToDisk(output, out)).toThrow(NameClashError);
      expect(readdirSync(base)).toEqual([]);
    } else {
      writeBuzzPackToDisk(output, out);
      expect(readFileSync(join(out, "skills", "demo", "Notes.md"), "utf8")).toBe("text of skills/demo/Notes.md");
      expect(readFileSync(join(out, "skills", "demo", "notes.md"), "utf8")).toBe("text of skills/demo/notes.md");
    }
  });

  it("replaces hard-linked files including .plugin/plugin.json without modifying outside files", () => {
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

    const warnings: string[] = [];
    const contentsAtCallback: Array<{ manifest: string; note: string }> = [];
    writeBuzzPackToDisk(outputOf([".plugin/plugin.json", "skills/demo/SKILL.md"]), out, {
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

    expect(readFileSync(packManifest, "utf8")).toBe("text of .plugin/plugin.json");
    expect(readFileSync(packNote, "utf8")).toBe("text of skills/demo/SKILL.md");
    expect(statSync(packManifest, { bigint: true }).ino).not.toBe(manifestIno);
    expect(statSync(packNote, { bigint: true }).ino).not.toBe(noteIno);
    expect(readdirSync(join(out, ".plugin")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(join(out, "skills", "demo")).filter((n) => n.endsWith(".tmp"))).toEqual([]);

    const cleanOut = join(base, "clean-pack");
    mkdirSync(join(cleanOut, ".plugin"), { recursive: true });
    mkdirSync(join(cleanOut, "skills", "demo"), { recursive: true });
    writeFileSync(join(cleanOut, ".plugin", "plugin.json"), '{"plain":true}');
    writeFileSync(join(cleanOut, "skills", "demo", "SKILL.md"), "plain-note");
    const cleanWarnings: string[] = [];
    writeBuzzPackToDisk(outputOf([".plugin/plugin.json", "skills/demo/SKILL.md"]), cleanOut, {
      onWarning: (message) => cleanWarnings.push(message),
    });
    expect(cleanWarnings).toEqual([]);
  });
});
