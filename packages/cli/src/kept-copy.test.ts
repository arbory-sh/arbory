import { describe, expect, it } from "vitest";
import { formatKeptForExport, judgeExportCopy, readCopyItems, type CopyItems } from "./kept-copy.js";

const T1 = "2026-12-01T10:00:00.000Z";
const synthToken = () => ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");

function items(record: Record<string, unknown>): CopyItems {
  const bytes = new TextEncoder().encode(JSON.stringify(record));
  return readCopyItems([], () => bytes);
}

const judge = (last: Record<string, unknown>, next: Record<string, unknown>) =>
  judgeExportCopy({ items: items(last), exportedAt: T1 }, { items: items(next), exportedAt: T1 });

describe("what counts as removed from a copy", () => {
  const routine = { name: "Daily Digest", instruction: "Summarise.", schedule: { kind: "daily" }, active: true };

  it("is not a memory that was archived, or a routine that was switched off", () => {
    const verdict = judge(
      { memories: [{ text: "Likes tea." }], routines: [routine] },
      { archivedMemories: ["Likes tea."], routines: [{ ...routine, active: false, lastRunAt: T1 }] },
    );
    expect(verdict).toEqual({ removed: null });
  });

  it("is one of two equal memories", () => {
    const verdict = judge({ memories: ["A", "A"] }, { memories: ["A"] });
    expect(verdict.removed).toBe("Removed since the last copy: 1 memory. The earlier version is still in Arbory.");
  });

  it("is an edited routine, shown as removed and added", () => {
    const verdict = judge({ routines: [routine] }, { routines: [{ ...routine, instruction: "Summarise briefly." }] });
    expect(verdict.removed).toBe(
      'Removed since the last copy: routine "Daily Digest". Added since then: routine "Daily Digest". The earlier version is still in Arbory.',
    );
  });

  it("never names a routine that looks like a secret", () => {
    const verdict = judge({ routines: [{ ...routine, name: synthToken() }, routine] }, { routines: [routine] });
    expect(verdict.removed).toContain('routine "(name not shown)"');
    expect(verdict.removed).not.toContain(synthToken());
  });

  it("names every removed routine, however many, and only counts memories", () => {
    const named = Array.from({ length: 12 }, (_, i) => ({ ...routine, name: `Routine ${i + 1}` }));
    const verdict = judge({ routines: named, memories: ["A", "B"] }, { routines: [] });
    expect(verdict.removed).toBe(
      `Removed since the last copy: 2 memories, ${named.map((r) => `routine "${r.name}"`).join(", ")}. The earlier version is still in Arbory.`,
    );
  });
});

describe("the line for a copy kept because of an older export", () => {
  const older = (next: string, last: string) =>
    judgeExportCopy({ items: items({}), exportedAt: last }, { items: items({}), exportedAt: next }).keep!;

  it("shows when each export was made, with seconds only when the minutes are the same", () => {
    expect(older(T1, "2026-12-10T10:00:00.000Z").reason).toBe(
      "this export is older than the one of the last copy (this export made: 2026-12-01 10:00 UTC, last copy's export made: 2026-12-10 10:00 UTC)",
    );
    expect(older(T1, "2026-12-01T10:00:30.000Z").reason).toContain(
      "this export made: 2026-12-01 10:00:00 UTC, last copy's export made: 2026-12-01 10:00:30 UTC",
    );
  });

  it("suggests the agent id as the list shows it", () => {
    const line = formatKeptForExport("Atlas", { runtime_agent_id: "agent-7" }, older(T1, "2026-12-10T10:00:00.000Z"));
    expect(line).toContain("run:\n    arbory sync openbot:agent-7 --openbot-export <file> --replace-copy");
  });
});

describe("OpenBot's own skills in a copy of an earlier version", () => {
  const skill = (dir: string, file: string) => ({
    bundle_path: `openbot/${dir}/${file}`,
    runtime_path: `${dir}/${file}`,
    slot: "skill",
    skill_name: dir.split("/").at(-1)!,
  });
  const mine = skill(".agents/skills/mine", "SKILL.md");
  const earlier = [
    mine,
    ...[".agents", ".claude"].flatMap((root) =>
      ["SKILL.md", ".openbot-managed.json"].map((file) => skill(`${root}/skills/openbot-charts`, file)),
    ),
  ];
  const copy = (files: ReturnType<typeof skill>[]) => ({ items: readCopyItems(files, () => undefined), exportedAt: T1 });

  it("are not reported as removed when the next upload leaves them out", () => {
    expect(judgeExportCopy(copy(earlier), copy([mine]))).toEqual({ removed: null });
  });

  it("do not hide a skill of the agent that is gone", () => {
    expect(judgeExportCopy(copy(earlier), copy([])).removed).toBe(
      'Removed since the last copy: skill "mine". The earlier version is still in Arbory.',
    );
  });
});
