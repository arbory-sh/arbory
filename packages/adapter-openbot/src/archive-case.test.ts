/**
 * An OpenBot archive that holds two names which a disk can treat as one file (EP-8696). Nothing is
 * lost in the archive, so the archive is not changed: the person is told.
 */
import { buildBundle, type FileSlot } from "@arbory/core";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { describeArchiveNameClashes, importBundleToOpenBotZip } from "./index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function bundleWith(paths: string[]) {
  return buildBundle({
    agent_uid: "01940000-0000-7000-8000-0000000000cc",
    actor: { kind: "migration" },
    collection: {
      source: { runtime: "openclaw", runtime_agent_id: "main" },
      agent: { name: "atlas", display_name: "Atlas" },
      candidates: paths.map((p) => ({
        bundle_path: `workspace/${p}`,
        runtime_path: p,
        slot: (p.endsWith("SKILL.md") ? "skill" : "runtime_asset") as FileSlot,
        bytes: enc.encode(`text of ${p}`),
        executable: false,
        trust_state: "trusted" as const,
        ...(p.startsWith("skills/") ? { skill_name: p.split("/")[1]! } : {}),
      })),
      skipped: [],
      unrestorable: [],
    },
  });
}

describe("OpenBot archive with names that differ only by case", () => {
  const nameWarnings = (warnings: string[]) => warnings.filter((w) => w.startsWith("The archive holds"));

  it("tells the names, and keeps every file in the archive as it is", () => {
    const paths = ["skills/demo/SKILL.md", "skills/demo/Scripts/a.sh", "skills/demo/scripts/a.sh", "notes/Readme.md", "notes/README.md"];
    const result = importBundleToOpenBotZip(bundleWith(paths));
    const warnings = nameWarnings(result.report.warnings);
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toMatch(/"[^"]*Scripts\/a\.sh" and "[^"]*scripts\/a\.sh"|"[^"]*scripts\/a\.sh" and "[^"]*Scripts\/a\.sh"/);
    expect(warnings[0]).toContain("macOS and Windows by default");
    expect(warnings[0]).toContain("Rename one in the source agent");

    // Nothing is changed in the archive: both names are there, with their own text.
    const entries = unzipSync(result.zipBytes);
    const names = Object.keys(entries);
    const a = names.find((n) => n.endsWith("Scripts/a.sh"))!;
    const b = names.find((n) => n.endsWith("/scripts/a.sh"))!;
    expect(dec.decode(entries[a]!)).toBe("text of skills/demo/Scripts/a.sh");
    expect(dec.decode(entries[b]!)).toBe("text of skills/demo/scripts/a.sh");
    expect(names.some((n) => n.endsWith("notes/Readme.md"))).toBe(true);
    expect(names.some((n) => n.endsWith("notes/README.md"))).toBe(true);
  });

  it("says nothing for two folders that differ only by case when their file names differ: no file is lost", () => {
    const result = importBundleToOpenBotZip(bundleWith(["skills/demo/SKILL.md", "skills/demo/Scripts/a.sh", "skills/demo/scripts/b.sh"]));
    expect(nameWarnings(result.report.warnings)).toEqual([]);
  });

  it("says nothing when no two names look alike, and the archive has the same files", () => {
    const paths = ["skills/demo/SKILL.md", "skills/demo/scripts/b.sh", "notes/README.md"];
    const result = importBundleToOpenBotZip(bundleWith(paths));
    expect(nameWarnings(result.report.warnings)).toEqual([]);
    expect(Object.keys(unzipSync(result.zipBytes)).some((n) => n.endsWith("scripts/b.sh"))).toBe(true);
  });

  it("finds a Unicode form, and lists at most ten groups", () => {
    expect(describeArchiveNameClashes(["a/caf\u00e9.md", "a/cafe\u0301.md", "x.md"])).toHaveLength(1);
    const many = Array.from({ length: 12 }, (_, i) => [`f${i}.md`, `F${i}.md`]).flat();
    expect(describeArchiveNameClashes(many)).toHaveLength(10);
    expect(describeArchiveNameClashes(["a.md", "a.md", "b.md"])).toEqual([]);
  });

  it("finds a file against a folder of the same name, also when only the case differs", () => {
    const warnings = describeArchiveNameClashes(["workspace/foo", "workspace/Foo/a.md", "workspace/other.md"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"workspace/foo" as a file and "workspace/Foo/a.md" in a folder of the same name');
    expect(warnings[0]).toContain("cannot hold both");
    expect(warnings[0]).toContain("Rename one in the source agent");
    // The same case: no computer can hold both.
    const exact = describeArchiveNameClashes(["workspace/foo", "workspace/foo/a.md"]);
    expect(exact).toHaveLength(1);
    expect(exact[0]).toContain("No computer can hold both");
    expect(exact[0]).not.toContain("macOS");
    // A folder with no file of its name, and a file next to a folder, are fine.
    expect(describeArchiveNameClashes(["workspace/foo/a.md", "workspace/foo/b.md", "workspace/foobar"])).toEqual([]);
  });

  it("puts that warning in the import report and keeps the archive as it is", () => {
    const result = importBundleToOpenBotZip(bundleWith(["skills/demo/SKILL.md", "skills/demo/data", "skills/demo/Data/x.json"]));
    const warnings = result.report.warnings.filter((w) => w.startsWith("The archive holds"));
    expect(warnings).toHaveLength(1);
    const names = Object.keys(unzipSync(result.zipBytes));
    expect(names.some((n) => n.endsWith("skills/demo/data"))).toBe(true);
    expect(names.some((n) => n.endsWith("skills/demo/Data/x.json"))).toBe(true);
  });
});
