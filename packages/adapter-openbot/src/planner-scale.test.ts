/**
 * EP-8809: planning work for 10,000 folders must grow linearly, not quadratically or cubically.
 * Operation counts (startsWith + Set.has) are asserted instead of tight wall-clock timing.
 */
import { bundleSourceOf, type CollectedCandidateFile } from "@arbory/core";
import { describe, expect, it } from "vitest";
import { streamOpenBotZip } from "./index.js";
import { bundleOf, candidate } from "./stream-cases.js";

interface OpCounts {
  startsWith: number;
  setHas: number;
  total: number;
}

async function countPlanningOps<T>(
  fn: () => Promise<T>,
  limit?: number,
  label?: string,
): Promise<{ result: T; ops: OpCounts }> {
  const origStartsWith = String.prototype.startsWith;
  const origSetHas = Set.prototype.has;
  let startsWith = 0;
  let setHas = 0;

  const checkLimit = () => {
    if (limit !== undefined && startsWith + setHas > limit) {
      throw new Error(
        `${label ?? "planning"} exceeded op limit ${limit} (startsWith=${startsWith}, setHas=${setHas})`,
      );
    }
  };

  String.prototype.startsWith = function (this: string, searchString: string, position?: number) {
    startsWith++;
    checkLimit();
    return origStartsWith.call(this, searchString, position);
  };
  Set.prototype.has = function (this: Set<unknown>, value: unknown) {
    setHas++;
    checkLimit();
    return origSetHas.call(this, value);
  };

  try {
    const result = await fn();
    return { result, ops: { startsWith, setHas, total: startsWith + setHas } };
  } finally {
    String.prototype.startsWith = origStartsWith;
    Set.prototype.has = origSetHas;
  }
}

function recordBundle(key: string, skills: string[], extraCandidates: CollectedCandidateFile[]) {
  const record = {
    key,
    name: "Scale Agent",
    provider: "codex",
    model: "test-model",
    files: `agents/${key}/workspace`,
    skills,
    memories: [],
    routines: [],
    archivedMemories: [],
    oneTimeRoutines: [],
    webhookRoutines: [],
  };
  return bundleOf({
    source: { runtime: "openbot", runtime_agent_id: key },
    agent: { name: key, display_name: "Scale Agent" },
    candidates: [
      candidate("openbot/agent.json", `agents/${key}/agent.json`, "runtime_asset", JSON.stringify(record)),
      ...extraCandidates,
    ],
  });
}

function bareFoldersBundle(n: number, listed: boolean) {
  const key = "scale";
  const skillRoots = listed ? Array.from({ length: n }, (_, i) => `agents/${key}/skills/bare-${i}`) : [];
  const files = Array.from({ length: n }, (_, i) =>
    candidate(
      `openbot/folder/bare-${i}/notes.md`,
      `.agents/skills/bare-${i}/notes.md`,
      "skill",
      `b${i}`,
      { skill_name: `bare-${i}` },
    ),
  );
  return recordBundle(key, skillRoots, files);
}

function packsPlusFoldersBundle(n: number) {
  const key = "scale";
  const half = Math.floor(n / 2);
  const skillRoots = Array.from({ length: half }, (_, i) => `agents/${key}/skills/p${i}`);
  const packFiles = Array.from({ length: half }, (_, i) =>
    candidate(
      `openbot/packs/p${i}/s${i}/a.md`,
      `agents/${key}/skills/p${i}/skills/s${i}/a.md`,
      "skill",
      `p${i}`,
      { skill_name: `s${i}` },
    ),
  );
  const folderFiles = Array.from({ length: half }, (_, i) =>
    candidate(
      `openbot/folder/s${i}/b.md`,
      `.agents/skills/s${i}/b.md`,
      "skill",
      `f${i}`,
      { skill_name: `s${i}` },
    ),
  );
  return recordBundle(key, skillRoots, [...packFiles, ...folderFiles]);
}

function equalLastNamesBundle(n: number) {
  const key = "scale";
  const skillRoots = Array.from({ length: n }, (_, i) => `agents/${key}/skills/p${i}/foo`);
  const files = Array.from({ length: n }, (_, i) =>
    candidate(
      `openbot/skills/p${i}/foo/note.txt`,
      `agents/${key}/skills/p${i}/foo/note.txt`,
      "skill",
      `content-${i}`,
      { skill_name: "foo" },
    ),
  );
  return recordBundle(key, skillRoots, files);
}

function ownSkillsBundle(n: number) {
  const key = "scale";
  const files: CollectedCandidateFile[] = [];
  for (let i = 0; i < n; i++) {
    files.push(
      candidate(
        `openbot/own/${i}/marker.json`,
        `.agents/skills/own-${i}/.openbot-managed.json`,
        "skill",
        "{}",
        { skill_name: `own-${i}` },
      ),
      candidate(
        `openbot/own/${i}/SKILL.md`,
        `.agents/skills/own-${i}/SKILL.md`,
        "skill",
        `---\nname: own-${i}\ndescription: Own ${i}\n---\n`,
        { skill_name: `own-${i}` },
      ),
    );
  }
  return recordBundle(key, [], files);
}

function repeatedRuntimePathBundle(n: number) {
  // Unique bundle_paths that normalize to the same target after stripOpenBotFilesPrefix,
  // exercising disambiguateFilePath's numbering loop on every entry.
  const files = Array.from({ length: n }, (_, i) =>
    candidate(`agents/p${i}/files/assets/same.txt`, "assets/same.txt", "runtime_asset", `v-${i}`),
  );
  return bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "scale" },
    agent: { name: "scale", display_name: "Scale" },
    candidates: files,
  });
}

const opLimit = (small: OpCounts) => 15 * small.total + 10_000;

describe("OpenBot planner scales linearly to 10,000 folders", () => {
  const SMALL = 1_000;
  const LARGE = 10_000;

  it("handles 10,000 bare folders without SKILL.md", async () => {
    const small = bareFoldersBundle(SMALL, false);
    const large = bareFoldersBundle(LARGE, false);

    const s = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(small)));
    const l = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(large)), opLimit(s.ops), "bare folders");

    const mappings = l.result.report.mappings;
    expect(mappings.find((m) => m.source_path === `.agents/skills/bare-${LARGE - 1}/notes.md`)?.target_path).toBe(
      `agents/scale/workspace/arbory-skills/bare-${LARGE - 1}/notes.md`,
    );
    // 10,000 bare-folder warnings + 1 restored-limits warning.
    expect(l.result.report.warnings.length).toBe(LARGE + 1);
  }, 60_000);

  it("handles 10,000 listed bare folders without SKILL.md", async () => {
    const small = bareFoldersBundle(SMALL, true);
    const large = bareFoldersBundle(LARGE, true);

    const s = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(small)));
    const l = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(large)), opLimit(s.ops), "listed bare folders");

    const mappings = l.result.report.mappings;
    expect(mappings.find((m) => m.source_path === `.agents/skills/bare-${LARGE - 1}/notes.md`)?.target_path).toBe(
      `agents/scale/workspace/arbory-skills/bare-${LARGE - 1}/notes.md`,
    );
    // 10,000 bare-folder warnings + 1 restored-limits warning.
    expect(l.result.report.warnings.length).toBe(LARGE + 1);
  }, 60_000);

  it("handles 5,000 listed packs plus 5,000 folder skills", async () => {
    const small = packsPlusFoldersBundle(SMALL);
    const large = packsPlusFoldersBundle(LARGE);

    const s = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(small)));
    const l = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(large)), opLimit(s.ops), "packs + folders");

    const half = LARGE / 2;
    const mappings = l.result.report.mappings;
    expect(mappings.find((m) => m.source_path === `.agents/skills/s${half - 1}/b.md`)?.target_path).toBe(
      `agents/scale/workspace/arbory-skills/p${half - 1}/skills/s${half - 1}/b.md`,
    );
    // 5,000 pack missing-SKILL.md warnings + 1 restored-limits warning.
    expect(l.result.report.warnings.length).toBe(half + 1);
  }, 60_000);

  it("handles 10,000 listed roots with equal last folder names", async () => {
    const small = equalLastNamesBundle(SMALL);
    const large = equalLastNamesBundle(LARGE);

    const s = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(small)));
    const l = await countPlanningOps(
      () => streamOpenBotZip(bundleSourceOf(large)),
      opLimit(s.ops),
      "equal last folder names",
    );

    const mappings = l.result.report.mappings;
    expect(mappings.find((m) => m.source_path === `agents/scale/skills/p${LARGE - 1}/foo/note.txt`)?.target_path).toBe(
      `agents/scale/workspace/arbory-skills/foo/note-${LARGE}.txt`,
    );
    // 10,000 missing SKILL.md warnings + 9,999 rename warnings + 1 restored-limits warning.
    expect(l.result.report.warnings.length).toBe(LARGE + (LARGE - 1) + 1);
  }, 60_000);

  it("handles 10,000 OpenBot own skills", async () => {
    const small = ownSkillsBundle(SMALL);
    const large = ownSkillsBundle(LARGE);

    const s = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(small)));
    const l = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(large)), opLimit(s.ops), "own skills");

    expect(l.result.report.mappings.length).toBe(LARGE * 2 + 1);
    expect(l.result.report.mappings.filter((m) => m.fidelity === "omitted").length).toBe(LARGE * 2);
  }, 60_000);

  it("handles 10,000 files with one runtime_path", async () => {
    const small = repeatedRuntimePathBundle(SMALL);
    const large = repeatedRuntimePathBundle(LARGE);

    const s = await countPlanningOps(() => streamOpenBotZip(bundleSourceOf(small)));
    const l = await countPlanningOps(
      () => streamOpenBotZip(bundleSourceOf(large)),
      opLimit(s.ops),
      "repeated runtime_path",
    );

    expect(l.result.report.mappings.at(-1)?.target_path).toBe(
      `agents/scale/workspace/imported/assets/same-${LARGE}.txt`,
    );
    // 9,999 disambiguation warnings + 1 missing-model warning + 1 restored-limits warning.
    expect(l.result.report.warnings.length).toBe(LARGE - 1 + 2);
  }, 60_000);
});
