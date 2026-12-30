/**
 * EP-8809: Buzz skill and memory slug disambiguation for 10,000 colliding items must grow linearly.
 * Operation counts (startsWith + Set.has) are asserted instead of tight wall-clock timing.
 */
import { bundleSourceOf } from "@arbory/core";
import { describe, expect, it } from "vitest";
import { streamBuzzPack } from "./index.js";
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

function collidingSkillsBundle(n: number) {
  const files = Array.from({ length: n }, (_, i) =>
    candidate(`skills/dup-${i}/SKILL.md`, `skills/dup-${i}/SKILL.md`, "skill", `d${i}`, { skill_name: "dup" }),
  );
  return bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "buzz-scale" },
    agent: { name: "buzz-scale", display_name: "Buzz Scale" },
    candidates: [candidate("workspace/SOUL.md", "SOUL.md", "persona", "Scale persona.\n"), ...files],
  });
}

function collidingMemoriesBundle(n: number) {
  const files = Array.from({ length: n }, (_, i) =>
    candidate(`workspace/memory/m-${i}.md`, `memory/m-${i}.md`, "memory_engram", `fact ${i}\n`, {
      engram_slug: "mem/same",
    }),
  );
  return bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "buzz-scale" },
    agent: { name: "buzz-scale", display_name: "Buzz Scale" },
    candidates: [candidate("workspace/SOUL.md", "SOUL.md", "persona", "Scale persona.\n"), ...files],
  });
}

const opLimit = (small: OpCounts) => 15 * small.total + 10_000;

describe("Buzz planner scales linearly to 10,000 collisions", () => {
  const SMALL = 1_000;
  const LARGE = 10_000;

  it("handles 10,000 skill folders that give one slug", async () => {
    const small = collidingSkillsBundle(SMALL);
    const large = collidingSkillsBundle(LARGE);

    const s = await countPlanningOps(() => streamBuzzPack(bundleSourceOf(small)));
    const l = await countPlanningOps(
      () => streamBuzzPack(bundleSourceOf(large)),
      opLimit(s.ops),
      "buzz colliding skills",
    );

    expect(l.result.paths).toContain(`skills/dup-${LARGE}/SKILL.md`);
    expect(l.result.report.warnings.length).toBe(LARGE - 1);
  }, 60_000);

  it("handles 10,000 memories that give one slug", async () => {
    const small = collidingMemoriesBundle(SMALL);
    const large = collidingMemoriesBundle(LARGE);

    const s = await countPlanningOps(() => streamBuzzPack(bundleSourceOf(small)));
    const l = await countPlanningOps(
      () => streamBuzzPack(bundleSourceOf(large)),
      opLimit(s.ops),
      "buzz colliding memories",
    );

    expect(l.result.report.mappings.at(-1)?.target_path).toBe(`buzz-nip-ae-engrams.jsonl#mem/same-${LARGE}`);
    expect(l.result.report.warnings.length).toBe(LARGE - 1);
  }, 60_000);
});
