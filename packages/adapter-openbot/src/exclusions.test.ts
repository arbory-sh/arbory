import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportFromOpenBotWorkspace,
  exportFromOpenBotZip,
  isAllowlistedOpenBotWatchRelPath,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  OpenBotAdapter,
} from "./index.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const enc = new TextEncoder();
const KEY = "agent-11111111-2222-4333-8444-555555555555";

/** Paths (relative to a skill root or a memory folder) that no source may ever send. */
const EXCLUDED_IN_SKILL = [
  "tmp/scratch.md",
  "browser-screenshots/shot.md",
  ".cache/c.md",
  "__pycache__/m.py",
  "cache/c.md",
  ".secrets/token.txt",
  "notes.bak1",
  "NOTES.BAK",
  "old.bak-2",
  "repo/.git/HEAD",
  "repo/SKILL.md",
  "repo/deep/er/file.md",
];
const KEPT_IN_SKILL = ["SKILL.md", "scripts/helper.sh"];
/**
 * Names that differ only by case from a name above (`Scripts` and `TMP`). A disk that ignores case
 * (the default on macOS and Windows) holds both names as one folder, so on a disk they are in a skill
 * of their own (`Capital`). A ZIP file may hold both names in one skill.
 */
const CASE_VARIANT_KEPT = ["Scripts/other.sh"];
const CASE_VARIANT_EXCLUDED = ["TMP/upper.md"];
const CAPITAL_SKILL = "Capital";

function writeTree(root: string, paths: string[]): void {
  for (const p of paths) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), `content of ${p}\n`);
  }
}

/** The skills on a disk: no two names in one folder differ only by case. */
function skillPaths(): string[] {
  return [
    ...[...KEPT_IN_SKILL, ...EXCLUDED_IN_SKILL].map((p) => `foo/${p}`),
    ...["SKILL.md", ...CASE_VARIANT_KEPT, ...CASE_VARIANT_EXCLUDED].map((p) => `${CAPITAL_SKILL}/${p}`),
  ];
}

/** The skill of a ZIP file: both names of each pair are in the one skill. */
function zipSkillPaths(): string[] {
  return [...KEPT_IN_SKILL, ...CASE_VARIANT_KEPT, ...EXCLUDED_IN_SKILL, ...CASE_VARIANT_EXCLUDED].map((p) => `foo/${p}`);
}

function expectNames(runtimePaths: string[], prefix: string, kept: string[], excluded: string[]): void {
  for (const name of kept) expect(runtimePaths, `${prefix}${name} must be kept`).toContain(`${prefix}${name}`);
  for (const name of excluded) expect(runtimePaths, `${prefix}${name} must be excluded`).not.toContain(`${prefix}${name}`);
}

/** `prefix` is the path of skill `foo`, with a closing slash. */
function expectOnlyKept(runtimePaths: string[], prefix: string, where: "disk" | "zip" = "disk"): void {
  if (where === "zip") {
    expectNames(runtimePaths, prefix, [...KEPT_IN_SKILL, ...CASE_VARIANT_KEPT], [...EXCLUDED_IN_SKILL, ...CASE_VARIANT_EXCLUDED]);
    return;
  }
  expectNames(runtimePaths, prefix, KEPT_IN_SKILL, EXCLUDED_IN_SKILL);
  expectNames(runtimePaths, prefix.replace(/foo\/$/, `${CAPITAL_SKILL}/`), ["SKILL.md", ...CASE_VARIANT_KEPT], CASE_VARIANT_EXCLUDED);
}

function buildExportZip(entries: string[]): Uint8Array {
  const manifest = {
    format: OPENBOT_TRANSFER_FORMAT,
    version: OPENBOT_TRANSFER_VERSION,
    source: { appVersion: "0.94.0", exportedAt: "2026-12-22T00:00:00.000Z" },
    agents: [
      {
        key: KEY,
        name: "Atlas",
        title: "",
        description: "",
        skills: [`agents/${KEY}/skills/foo`],
        files: `agents/${KEY}/workspace`,
        routines: [],
        memories: [],
      },
    ],
  };
  const files: Record<string, Uint8Array> = { [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(manifest)) };
  for (const e of entries) files[e] = enc.encode(`content of ${e}\n`);
  return zipSync(files);
}

describe("shared OpenBot exclusion policy (folders, export ZIP entries, skills, workspace)", () => {
  it("applies to folder skills and memory, and keeps skill scripts/ helpers", async () => {
    const root = mkdtempSync(join(tmpdir(), "arbory-excl-"));
    tmpDirs.push(root);
    const ws = join(root, "OpenBot", "Agents", KEY);
    writeTree(join(ws, ".agents", "skills"), skillPaths());
    writeTree(join(ws, "memory"), ["keep.md", "tmp/no.md", "x.bak1.md", "sub/.git/HEAD", "sub/no.md"]);

    const adapter = new OpenBotAdapter({ homeDir: root, env: {} });
    const agent = (await adapter.discover())[0]!;
    const paths = (await adapter.collect(agent)).candidates.map((c) => c.runtime_path);

    expectOnlyKept(paths, ".agents/skills/foo/");
    expect(paths.filter((p) => p.startsWith("memory/"))).toEqual(["memory/keep.md"]);
    expect(isAllowlistedOpenBotWatchRelPath(".agents/skills/foo/scripts/helper.sh")).toBe(true);
    expect(isAllowlistedOpenBotWatchRelPath(".agents/skills/foo/notes.bak1")).toBe(false);
  });

  it("applies to export ZIP skills and workspace entries in both export readers", async () => {
    const skillBase = `agents/${KEY}/skills/`;
    const wsBase = `agents/${KEY}/workspace/`;
    const zip = buildExportZip([
      ...zipSkillPaths().map((p) => `${skillBase}${p}`),
      `${wsBase}AGENTS.md`,
      `${wsBase}memory/keep.md`,
      `${wsBase}memory/tmp/no.md`,
      `${wsBase}memory/x.bak1.md`,
      `${wsBase}memory/sub/.git/HEAD`,
      `${wsBase}memory/sub/no.md`,
      `${wsBase}tmp/no.md`,
      `${wsBase}repo/.git/config`,
      `${wsBase}repo/AGENTS.md`,
    ]);

    // Offline export/import reader
    const exported = exportFromOpenBotZip(zip)[0]!;
    const offlinePaths = exported.candidates.map((c) => c.runtime_path);
    expectOnlyKept(offlinePaths, `${skillBase}foo/`, "zip");
    expect(offlinePaths.filter((p) => p.startsWith(wsBase)).sort()).toEqual([
      `${wsBase}AGENTS.md`,
      `${wsBase}memory/keep.md`,
    ]);

    // Live (scan/sync) reader
    const root = mkdtempSync(join(tmpdir(), "arbory-excl-zip-"));
    tmpDirs.push(root);
    const zipPath = join(root, "export.zip");
    writeFileSync(zipPath, zip);
    const adapter = new OpenBotAdapter({ homeDir: root, env: {}, openbotExport: zipPath });
    const agent = (await adapter.discover())[0]!;
    const live = await adapter.collect(agent);
    const livePaths = live.candidates.map((c) => c.runtime_path);
    expectOnlyKept(livePaths, `${skillBase}foo/`, "zip");
    expect(livePaths.filter((p) => p.startsWith(wsBase)).sort()).toEqual([
      `${wsBase}AGENTS.md`,
      `${wsBase}memory/keep.md`,
    ]);
    expect(JSON.stringify(live.skipped)).not.toContain(".secrets/");
  });

  it("applies to the offline workspace folder export", () => {
    const root = mkdtempSync(join(tmpdir(), "arbory-excl-ws-"));
    tmpDirs.push(root);
    writeTree(join(root, ".agents", "skills"), skillPaths());
    const paths = exportFromOpenBotWorkspace(root).candidates.map((c) => c.runtime_path);
    expectOnlyKept(paths, ".agents/skills/foo/");
  });
});
