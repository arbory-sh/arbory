import {
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  buildBundle,
  bundleSourceOf,
  compareCopies,
  decodeBundleZip,
  DRIVE_NAME_DETAIL,
  encodeBundleZip,
  isNamedLeftOut,
  LINK_THROUGH_NOT_UTF8_DETAIL,
  MEMORY_SLUG_DETAIL,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  type CollectedCandidateFile,
  type CollectionResult,
  type SkippedEntry,
} from "@arbory/core";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportFromBuzzPersonaPack } from "./index.js";

const isWin = process.platform === "win32";
const itPosix = isWin ? it.skip : it;
const itLinux = process.platform === "linux" ? it : it.skip;
const F = [0xff];

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function bufJoin(...parts: Array<string | number[] | Uint8Array>): Buffer {
  return Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(p, "utf8") : Buffer.from(p))),
  );
}

interface PackFixture {
  top: string;
  pack: string;
  outside: string;
  manifest: Record<string, unknown>;
  fm: string;
  skipDefaultPersona?: boolean;
  engrams?: boolean;
  w: (rel: string | Array<string | number[]>, text?: string) => void;
  mk: (rel: string | Array<string | number[]>) => void;
  ln: (target: string | Buffer, rel: string | Array<string | number[]>) => void;
  exportPack: (opts?: Parameters<typeof exportFromBuzzPersonaPack>[1]) => CollectionResult[];
}

function makePack(setup?: (f: PackFixture) => void): PackFixture {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "arbory-buzz-unusual-")));
  tmpDirs.push(top);
  const pack = join(top, "pack");
  const outside = join(top, "outside");
  for (const d of [".plugin", "personas", "skills/good", "assets/imported"]) {
    mkdirSync(join(pack, d), { recursive: true });
  }
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "private.txt"), "OUTSIDE\n");
  writeFileSync(join(pack, "skills/good/SKILL.md"), "---\nname: good\n---\n");
  writeFileSync(join(pack, "assets/imported/n.md"), "n\n");
  writeFileSync(join(pack, "instructions.md"), "i\n");

  const fixture: PackFixture = {
    top,
    pack,
    outside,
    manifest: { id: "p", name: "P", version: "1", personas: ["personas/a.persona.md"] },
    fm: "name: a\ndisplay_name: A\ndescription: d\n",
    w(rel, text = "x\n") {
      writeFileSync(bufJoin(pack, "/", ...(Array.isArray(rel) ? rel : [rel])), text);
    },
    mk(rel) {
      mkdirSync(bufJoin(pack, "/", ...(Array.isArray(rel) ? rel : [rel])), { recursive: true });
    },
    ln(target, rel) {
      symlinkSync(target, bufJoin(pack, "/", ...(Array.isArray(rel) ? rel : [rel])));
    },
    exportPack(opts) {
      writeFileSync(join(pack, ".plugin/plugin.json"), JSON.stringify(fixture.manifest));
      if (!fixture.skipDefaultPersona) {
        fixture.w("personas/a.persona.md", `---\n${fixture.fm}---\nhi\n`);
      }
      return exportFromBuzzPersonaPack(pack, {
        ...opts,
        ...(fixture.engrams ? { engramsJsonlPath: join(pack, "e.jsonl") } : {}),
      });
    },
  };
  setup?.(fixture);
  return fixture;
}

function pathsOf(col: CollectionResult): string[] {
  return col.candidates.map((c) => c.bundle_path);
}

function assertNoOutsideContent(col: CollectionResult): void {
  for (const c of col.candidates) {
    expect(Buffer.from(c.bytes).toString("utf8")).not.toContain("OUTSIDE");
  }
}

function sortSkips(entries: SkippedEntry[]): SkippedEntry[] {
  return [...entries].sort((a, b) =>
    a.path === b.path ? (a.detail ?? "").localeCompare(b.detail ?? "") : a.path.localeCompare(b.path),
  );
}

const DEFAULT_SAVED = [
  "buzz/personas/a.persona.md",
  "buzz/instructions.md",
  "buzz/skills/good/SKILL.md",
  "buzz/assets/imported/n.md",
];

describe("Buzz pack unusual names and symlink safety", () => {
  itPosix("leaves out backslash and drive-prefix names with exact skipped entries", () => {
    const cases: Array<{
      name: string;
      setup: (f: PackFixture) => void;
      saved?: string[];
      skipped: SkippedEntry[];
    }> = [
      {
        name: "skill file a\\b.md",
        setup: (f) => f.w("skills/good/a\\b.md"),
        skipped: [{ path: "skills/good/a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL }],
      },
      {
        name: "skill folder a\\b",
        setup: (f) => {
          f.mk("skills/a\\b");
          f.w("skills/a\\b/SKILL.md");
        },
        skipped: [{ path: "skills/a\\b", reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL }],
      },
      {
        name: "asset a\\b.md",
        setup: (f) => f.w("assets/imported/a\\b.md"),
        skipped: [{ path: "assets/imported/a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL }],
      },
      {
        name: "asset ..\\x.md",
        setup: (f) => f.w("assets/imported/..\\x.md"),
        skipped: [{ path: "assets/imported/..\\x.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL }],
      },
      {
        name: "declared skill a\\b",
        setup: (f) => {
          f.fm += "skills: ['./skills/a\\b']\n";
          f.mk("skills/a\\b");
          f.w("skills/a\\b/SKILL.md");
        },
        skipped: [{ path: "skills/a\\b", reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL }],
      },
      {
        name: "avatar a\\b.png",
        setup: (f) => {
          f.fm += "avatar: './a\\b.png'\n";
          f.w("a\\b.png");
        },
        skipped: [{ path: "./a\\b.png", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL }],
      },
      {
        name: "avatar C:x.png",
        setup: (f) => {
          f.fm += "avatar: 'C:x.png'\n";
          f.w("C:x.png");
        },
        skipped: [{ path: "C:x.png", reason: "excluded_by_adapter", detail: DRIVE_NAME_DETAIL }],
      },
      {
        name: "instructions a\\b.md",
        setup: (f) => {
          f.manifest.pack_instructions = "a\\b.md";
          f.w("a\\b.md");
        },
        saved: ["buzz/personas/a.persona.md", "buzz/skills/good/SKILL.md", "buzz/assets/imported/n.md"],
        skipped: [{ path: "a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL }],
      },
      {
        name: "mcp a\\b.json",
        setup: (f) => {
          f.manifest.mcp_config = "a\\b.json";
          f.w("a\\b.json", "{}");
        },
        skipped: [{ path: "a\\b.json", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL }],
      },
    ];

    for (const tc of cases) {
      const f = makePack(tc.setup);
      const [col] = f.exportPack();
      expect(pathsOf(col!), tc.name).toEqual(tc.saved ?? DEFAULT_SAVED);
      expect(col!.skipped, tc.name).toEqual(tc.skipped);
    }
  });

  itPosix("keeps a persona file with a backslash in its name working", () => {
    const f = makePack((fx) => {
      fx.skipDefaultPersona = true;
      fx.manifest.personas = ["personas/a\\b.persona.md"];
      fx.w("personas/a\\b.persona.md", `---\n${fx.fm}---\nhi\n`);
    });
    const [col] = f.exportPack();
    expect(pathsOf(col!)).toEqual(DEFAULT_SAVED);
    expect(col!.skipped).toEqual([]);
  });

  itPosix("still throws for unsafe mcp_config that is missing or traverses, and for normal link outside", () => {
    const missingMcp = makePack((f) => {
      f.manifest.mcp_config = "missing\\mcp.json";
    });
    expect(() => missingMcp.exportPack()).toThrow(/Unsafe mcp_config path/);

    const travMcp = makePack((f) => {
      f.manifest.mcp_config = "../.mcp.json";
    });
    expect(() => travMcp.exportPack()).toThrow(/Unsafe mcp_config path/);

    const linkOut = makePack((f) => {
      f.ln(f.outside, "skills/good/l");
    });
    expect(() => linkOut.exportPack()).toThrow(/Symlink escapes root boundary: skills\/good\/l/);
  });

  itPosix("gives no name skips for a clean pack", () => {
    const f = makePack();
    const [col] = f.exportPack();
    expect(pathsOf(col!)).toEqual(DEFAULT_SAVED);
    expect(col!.skipped.filter(isNamedLeftOut)).toEqual([]);
  });

  itLinux("leaves out non-UTF-8 entries, unclaimed folders, and prepared links without reading outside content", () => {
    const cases: Array<{
      name: string;
      setup: (f: PackFixture) => void;
      saved?: string[];
      skipped: SkippedEntry[];
      unordered?: boolean;
    }> = [
      {
        name: "non-utf8 skill file",
        setup: (f) => f.w(["skills/good/b", F, ".md"]),
        skipped: [{ path: "skills/good/b\uFFFD.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL }],
      },
      {
        name: "non-utf8 skill folder",
        setup: (f) => {
          f.mk(["skills/b", F]);
          f.w(["skills/b", F, "/SKILL.md"]);
        },
        skipped: [{ path: "skills/b\uFFFD", reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL }],
      },
      {
        name: "non-utf8 asset",
        setup: (f) => f.w(["assets/imported/b", F, ".md"]),
        skipped: [{ path: "assets/imported/b\uFFFD.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL }],
      },
      {
        name: "non-utf8 link",
        setup: (f) => f.ln("/etc", ["skills/good/b", F]),
        skipped: [{ path: "skills/good/b\uFFFD", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL }],
      },
      {
        name: "persona declares skills; undeclared folders a\\b and non-utf8",
        setup: (f) => {
          f.fm += "skills: ['./skills/good']\n";
          f.mk("skills/a\\b");
          f.w("skills/a\\b/SKILL.md");
          f.mk(["skills/b", F]);
          f.w(["skills/b", F, "/SKILL.md"]);
        },
        unordered: true,
        skipped: [
          { path: "skills/a\\b", reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL },
          { path: "skills/b\uFFFD", reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL },
        ],
      },
      {
        name: "avatar non-utf8",
        setup: (f) => {
          f.fm += "avatar: 'a\uFFFD.png'\n";
          f.w(["a", F, ".png"]);
        },
        skipped: [{ path: "a\uFFFD.png", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL }],
      },
      {
        name: "instructions non-utf8",
        setup: (f) => {
          f.manifest.pack_instructions = "a\uFFFD.md";
          f.w(["a", F, ".md"]);
        },
        saved: ["buzz/personas/a.persona.md", "buzz/skills/good/SKILL.md", "buzz/assets/imported/n.md"],
        skipped: [{ path: "a\uFFFD.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL }],
      },
      {
        name: "prepared link: avatar",
        setup: (f) => {
          f.fm += "avatar: 'l.png'\n";
          f.w("t\uFFFD");
          f.ln(join(f.outside, "private.txt"), ["t", F]);
          f.ln(bufJoin("t", F), "l.png");
        },
        skipped: [{ path: "l.png", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL }],
      },
      {
        name: "prepared link: instr",
        setup: (f) => {
          f.manifest.pack_instructions = "l.md";
          f.w("t\uFFFD");
          f.ln(join(f.outside, "private.txt"), ["t", F]);
          f.ln(bufJoin("t", F), "l.md");
        },
        saved: ["buzz/personas/a.persona.md", "buzz/skills/good/SKILL.md", "buzz/assets/imported/n.md"],
        skipped: [{ path: "l.md", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL }],
      },
      {
        name: "prepared link: skill",
        setup: (f) => {
          f.fm += "skills: ['./skills/l']\n";
          mkdirSync(join(f.pack, "skills/t\uFFFD"));
          f.ln(f.outside, ["skills/t", F]);
          f.ln(bufJoin("t", F), "skills/l");
        },
        unordered: true,
        skipped: [
          { path: "skills/t\uFFFD", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL },
          { path: "skills/l", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL },
        ],
      },
      {
        name: "prepared link: assets",
        setup: (f) => {
          rmSync(join(f.pack, "assets/imported"), { recursive: true });
          mkdirSync(join(f.pack, "assets/t\uFFFD"));
          f.ln(f.outside, ["assets/t", F]);
          f.ln(bufJoin("t", F), "assets/imported");
        },
        saved: ["buzz/personas/a.persona.md", "buzz/instructions.md", "buzz/skills/good/SKILL.md"],
        skipped: [{ path: "assets/imported", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL }],
      },
      {
        name: "prepared link: skillsroot",
        setup: (f) => {
          rmSync(join(f.pack, "skills"), { recursive: true });
          mkdirSync(join(f.pack, "t\uFFFD"));
          f.ln(f.outside, ["t", F]);
          f.ln(bufJoin("t", F), "skills");
        },
        saved: ["buzz/personas/a.persona.md", "buzz/instructions.md", "buzz/assets/imported/n.md"],
        skipped: [{ path: "skills", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL }],
      },
      {
        name: "prepared link: walk",
        setup: (f) => {
          f.w("skills/good/t\uFFFD");
          f.ln(join(f.outside, "private.txt"), ["skills/good/t", F]);
          f.ln(bufJoin("t", F), "skills/good/l.md");
        },
        saved: [
          "buzz/personas/a.persona.md",
          "buzz/instructions.md",
          "buzz/skills/good/SKILL.md",
          "buzz/skills/good/t\uFFFD",
          "buzz/assets/imported/n.md",
        ],
        unordered: true,
        skipped: [
          { path: "skills/good/l.md", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL },
          { path: "skills/good/t\uFFFD", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL },
        ],
      },
      {
        name: "in-pack link to non-utf8 file, no twin",
        setup: (f) => {
          f.w(["skills/good/t", F]);
          f.ln(bufJoin("t", F), "skills/good/l.md");
        },
        unordered: true,
        skipped: [
          { path: "skills/good/l.md", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL },
          { path: "skills/good/t\uFFFD", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
        ],
      },
    ];

    for (const tc of cases) {
      const f = makePack(tc.setup);
      const [col] = f.exportPack();
      assertNoOutsideContent(col!);
      expect(pathsOf(col!), tc.name).toEqual(tc.saved ?? DEFAULT_SAVED);
      if (tc.unordered) {
        expect(sortSkips(col!.skipped), tc.name).toEqual(sortSkips(tc.skipped));
      } else {
        expect(col!.skipped, tc.name).toEqual(tc.skipped);
      }
    }
  });

  it("preserves NFC, NFD, U+FEFF, and emoji names through ZIP bundle write and read back", () => {
    const f = makePack((fx) => {
      fx.mk("skills/caf\u00e9");
      fx.w("skills/caf\u00e9/SKILL.md");
      fx.w("skills/good/cafe\u0301.md");
      fx.w("assets/imported/\ufeffx.md");
      fx.w("assets/imported/\u{1f600}.md");
    });
    const [col] = f.exportPack();
    const expectedPaths = [
      "buzz/personas/a.persona.md",
      "buzz/instructions.md",
      "buzz/skills/caf\u00e9/SKILL.md",
      "buzz/skills/good/SKILL.md",
      "buzz/skills/good/cafe\u0301.md",
      "buzz/assets/imported/n.md",
      "buzz/assets/imported/\ufeffx.md",
      "buzz/assets/imported/\u{1f600}.md",
    ];
    expect(pathsOf(col!)).toEqual(expect.arrayContaining(expectedPaths));
    expect(col!.candidates).toHaveLength(expectedPaths.length);
    expect(col!.skipped).toEqual([]);

    const bundle = buildBundle({
      agent_uid: "agent-buzz-unicode",
      status: "complete",
      actor: { kind: "cli" },
      collection: col!,
    });
    const roundTripped = decodeBundleZip(encodeBundleZip(bundle));
    expect(roundTripped.manifest.files.map((e) => e.bundle_path)).toEqual(
      expect.arrayContaining(expectedPaths),
    );
  });

  itLinux("still saves a skill that the persona declares with the other form of an accent", () => {
    const f = makePack((fx) => {
      fx.mk("skills/caf\u00e9");
      fx.w("skills/caf\u00e9/SKILL.md");
      fx.fm += "skills: ['./skills/cafe\u0301']\n";
    });
    const [col] = f.exportPack();
    expect(pathsOf(col!)).toContain("buzz/skills/caf\u00e9/SKILL.md");
  });

  itLinux("names an avatar whose name has a backslash and is not valid UTF-8", () => {
    const f = makePack((fx) => {
      fx.fm += "avatar: 'a\\b\uFFFD.png'\n";
      fx.w(["a\\b", F, ".png"]);
    });
    const [col] = f.exportPack();
    expect(col!.skipped).toEqual([
      { path: "a\\b\uFFFD.png", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
    ]);
  });

  it("names invalid NIP-AE engram slugs and omits tombstones", () => {
    const f = makePack((fx) => {
      fx.engrams = true;
      fx.w(
        "e.jsonl",
        [
          '{"slug":"mem/ok","value":"1"}',
          '{"slug":"mem/caf\u00e9","value":"2"}',
          '{"slug":"mem/a\\\\b","value":"3"}',
          '{"slug":"mem/tombstone","value":null}',
        ].join("\n"),
      );
    });
    const [col] = f.exportPack();
    expect(pathsOf(col!)).toEqual([...DEFAULT_SAVED, "buzz/engrams/ok.md"]);
    expect(col!.skipped).toEqual([
      { path: "nip-ae:mem/caf\u00e9", reason: "excluded_by_adapter", detail: MEMORY_SLUG_DETAIL },
      { path: "nip-ae:mem/a\\b", reason: "excluded_by_adapter", detail: MEMORY_SLUG_DETAIL },
    ]);
  });

  itLinux("handles the three left-out persona error cases and names a left-out second persona", () => {
    // (a) No personas left
    const onlyBad = makePack((f) => {
      f.skipDefaultPersona = true;
      f.manifest.personas = ["personas/a\uFFFD.persona.md"];
      f.w(["personas/a", F, ".persona.md"], `---\n${f.fm}---\nhi\n`);
    });
    expect(() => onlyBad.exportPack()).toThrow(
      new RegExp(`"personas/a\uFFFD\\.persona\\.md".*${NOT_UTF8_NAME_DETAIL.replace(/\./g, "\\.")}`),
    );

    // (b) personaName given and not found (names left-out persona in error)
    const notFound = makePack((f) => {
      f.manifest.personas = ["personas/a.persona.md", "personas/b\uFFFD.persona.md"];
      f.w(["personas/b", F, ".persona.md"], "---\nname: b\ndisplay_name: B\ndescription: d\n---\nhi\n");
    });
    expect(() => notFound.exportPack({ personaName: "missing" })).toThrow(
      /Persona "missing" not found in Buzz pack\..*"personas\/b\uFFFD\.persona\.md"/,
    );

    // (c) No personaName given and first declared persona is left out
    const firstBad = makePack((f) => {
      f.manifest.personas = ["personas/first\uFFFD.persona.md", "personas/a.persona.md"];
      f.w(["personas/first", F, ".persona.md"], "---\nname: first\ndisplay_name: First\ndescription: d\n---\nhi\n");
    });
    expect(() => firstBad.exportPack()).toThrow(
      /"personas\/first\uFFFD\.persona\.md".*not valid UTF-8/,
    );
    // Explicitly requesting the second persona succeeds and names the left-out first one.
    const [selected] = firstBad.exportPack({ personaName: "a" });
    expect(selected!.agent.name).toBe("a");
    expect(selected!.skipped).toEqual([
      { path: "personas/first\uFFFD.persona.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
    ]);
  });

  itLinux("names an entry once when a folder is walked twice, and twice for distinct raw names with the same shown text", () => {
    const f = makePack((fx) => {
      fx.fm += "skills: ['./skills/good', 'good']\n";
      fx.w("skills/good/a\\b.md");
      fx.w(["skills/good/c", [0xff], ".md"]);
      fx.w(["skills/good/c", [0xfe], ".md"]);
    });
    const [col] = f.exportPack();
    expect(col!.skipped.filter((s) => s.path === "skills/good/a\\b.md")).toHaveLength(1);
    expect(col!.skipped.filter((s) => s.path === "skills/good/c\uFFFD.md")).toHaveLength(2);
    expect(sortSkips(col!.skipped)).toEqual(
      sortSkips([
        { path: "skills/good/a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
        { path: "skills/good/c\uFFFD.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
        { path: "skills/good/c\uFFFD.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
      ]),
    );
  });

  itPosix("marks backslash-aliased paths as check_by_hand and truly deleted paths as delete in compareCopies", async () => {
    const f = makePack((fx) => {
      fx.w("skills/good/a\\b.md");
      fx.w("assets/imported/a\\b.md");
      fx.mk("skills/a\\b");
      fx.w("skills/a\\b/SKILL.md");
    });
    const [afterCol] = f.exportPack();
    const enc = new TextEncoder();
    const cand = (
      bundle_path: string,
      runtime_path: string,
      slot: CollectedCandidateFile["slot"],
      extra: Partial<CollectedCandidateFile> = {},
    ): CollectedCandidateFile => ({
      bundle_path,
      runtime_path,
      slot,
      bytes: enc.encode("old\n"),
      executable: false,
      trust_state: "trusted",
      ...extra,
    });

    const before = buildBundle({
      snapshot_id: "snap-1",
      agent_uid: "agent-buzz-cmp",
      status: "complete",
      actor: { kind: "cli" },
      collection: {
        ...afterCol!,
        candidates: [
          ...afterCol!.candidates,
          cand("buzz/skills/good/a/b.md", "skills/good/a/b.md", "skill", { skill_name: "good" }),
          cand("buzz/assets/imported/a/b.md", "assets/imported/a/b.md", "runtime_asset"),
          cand("buzz/skills/a/b/SKILL.md", "skills/a/b/SKILL.md", "skill", { skill_name: "b" }),
          cand("buzz/skills/good/gone.md", "skills/good/gone.md", "skill", { skill_name: "good" }),
          cand("buzz/assets/imported/gone.md", "assets/imported/gone.md", "runtime_asset"),
          cand("buzz/skills/gone/SKILL.md", "skills/gone/SKILL.md", "skill", { skill_name: "gone" }),
        ],
        skipped: [],
      },
    });
    const after = buildBundle({
      snapshot_id: "snap-2",
      agent_uid: "agent-buzz-cmp",
      status: "complete",
      actor: { kind: "cli" },
      collection: afterCol!,
    });

    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    const actionOf = (bundlePath: string) => cmp.changes.find((c) => c.bundle_path === bundlePath)?.action;
    expect(actionOf("buzz/skills/good/a/b.md")).toBe("check_by_hand");
    expect(actionOf("buzz/assets/imported/a/b.md")).toBe("check_by_hand");
    expect(actionOf("buzz/skills/a/b/SKILL.md")).toBe("check_by_hand");
    expect(actionOf("buzz/skills/good/gone.md")).toBe("delete");
    expect(actionOf("buzz/assets/imported/gone.md")).toBe("delete");
    expect(actionOf("buzz/skills/gone/SKILL.md")).toBe("delete");
  });

  itPosix("says check_by_hand for a declared skill folder that an earlier copy holds with a changed name", async () => {
    for (const ref of ["./skills/a\\b", "a\\b"]) {
      const f = makePack((fx) => {
        fx.fm += `skills: ['${ref}', 'good']\n`;
        fx.mk("skills/a\\b");
        fx.w("skills/a\\b/SKILL.md");
      });
      const [col] = f.exportPack();
      const old = (path: string): CollectedCandidateFile => ({
        bundle_path: `buzz/${path}`,
        runtime_path: path,
        slot: "skill",
        bytes: Buffer.from("old\n"),
        executable: false,
        trust_state: "trusted",
      });
      const base = { agent_uid: "agent-buzz-cmp", actor: { kind: "cli" } as const };
      const before = buildBundle({
        ...base,
        collection: {
          ...col!,
          candidates: [...col!.candidates, old("skills/a/b/SKILL.md"), old("skills/a/gone.md")],
          skipped: [],
        },
      });
      const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(buildBundle({ ...base, collection: col! })));
      const actionOf = (path: string) => cmp.changes.find((c) => c.bundle_path === path)?.action;
      expect(actionOf("buzz/skills/a/b/SKILL.md"), ref).toBe("check_by_hand");
      expect(actionOf("buzz/skills/a/gone.md"), ref).toBe("delete");
    }
  });

  itLinux("names a declared skill that was left out also when another folder with its name is saved", () => {
    const f = makePack((fx) => {
      fx.fm += "skills: ['preferred']\n";
      fx.mk(["store", F]);
      fx.w(["store", F, "/SKILL.md"], "FIRST\n");
      fx.ln(bufJoin("../store", F), "skills/preferred");
      fx.mk("preferred");
      fx.w("preferred/SKILL.md", "OTHER\n");
    });
    const [col] = f.exportPack();
    expect(pathsOf(col!)).toContain("buzz/preferred/SKILL.md");
    expect(col!.skipped).toEqual([
      { path: "skills/preferred", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL },
    ]);
  });

  itLinux("names a left-out shared skill also when a persona declares another folder with the same last name", () => {
    const f = makePack((fx) => {
      fx.fm += "skills: ['other/a\\b', 'other/l', 'good']\n";
      fx.manifest.personas = ["personas/a.persona.md", "personas/b.persona.md"];
      fx.w("personas/b.persona.md", "---\nname: b\ndisplay_name: B\ndescription: d\nskills: ['good']\n---\nhi\n");
      fx.mk("other/l");
      fx.w("other/l/SKILL.md");
      fx.mk("skills/a\\b");
      fx.mk(["store", F]);
      fx.ln(bufJoin("../store", F), "skills/l");
    });
    const cols = f.exportPack();
    expect(cols).toHaveLength(2);
    for (const col of cols) {
      expect(col.skipped.filter(isNamedLeftOut)).toEqual(
        expect.arrayContaining([
          { path: "skills/a\\b", reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL },
          { path: "skills/l", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL },
        ]),
      );
    }
  });
});
