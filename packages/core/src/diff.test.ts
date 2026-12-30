import { describe, expect, it } from "vitest";
import { buildUnifiedDiff } from "./diff.js";

/** The diff as it was before the limit counted lines without splitting: the output of normal diffs must not change. */
function earlierBuildUnifiedDiff(pathLabel: string, oldText: string, newText: string): string {
  const oldLines = oldText.length === 0 ? [] : oldText.split("\n");
  const newLines = newText.length === 0 ? [] : newText.split("\n");
  if (oldLines.length * newLines.length > 250_000) {
    return [`--- a/${pathLabel}`, `+++ b/${pathLabel}`, `@@ large file diff (${oldLines.length} -> ${newLines.length} lines) @@`].join("\n");
  }
  const m = oldLines.length;
  const n = newLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] = oldLines[i] === newLines[j] ? (dp[i + 1]?.[j + 1] ?? 0) + 1 : Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
    }
  }
  const out: string[] = [`--- a/${pathLabel}`, `+++ b/${pathLabel}`];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && oldLines[i] === newLines[j]) {
      out.push(` ${oldLines[i]}`);
      i++;
      j++;
    } else if (j < n && (i === m || (dp[i]?.[j + 1] ?? 0) >= (dp[i + 1]?.[j] ?? 0))) {
      out.push(`+${newLines[j]}`);
      j++;
    } else if (i < m) {
      out.push(`-${oldLines[i]}`);
      i++;
    }
  }
  return out.join("\n");
}

const header = (path: string, from: number, to: number) =>
  [`--- a/${path}`, `+++ b/${path}`, `@@ large file diff (${from} -> ${to} lines) @@`].join("\n");

describe("buildUnifiedDiff", () => {
  it("gives the same output as before for normal diffs, also of added and removed files", () => {
    const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join("\n");
    const cases: Array<[string, string]> = [
      ["", ""],
      ["", "a"],
      ["", "a\nb\n"],
      ["a\nb\n", ""],
      ["\n", ""],
      ["", "\n\n\n"],
      ["a\nb\nc", "a\nx\nc"],
      ["a\nb\nc\n", "a\nb\nc\nd\n"],
      [lines(300, "old"), lines(300, "old").replace("old 150", "new 150")],
      ["", lines(5000, "added")],
      [lines(5000, "removed"), ""],
      ["", lines(99_999, "x")],
      ["", "\n".repeat(50_000)],
      ["a\n".repeat(400), "b\n".repeat(400)],
    ];
    for (const [oldText, newText] of cases) {
      expect(buildUnifiedDiff("f.md", oldText, newText)).toBe(earlierBuildUnifiedDiff("f.md", oldText, newText));
    }
    expect(buildUnifiedDiff("f.md", "", "a\nb\n")).toBe("--- a/f.md\n+++ b/f.md\n+a\n+b\n+");
    const added = buildUnifiedDiff("n.md", "", lines(5000, "line"));
    expect(added.split("\n")).toHaveLength(5002);
    expect(added).toContain("\n+line 4999");
  });

  it("keeps the table limit, and bounds the case where one side is empty", () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`).join("\n");
    expect(buildUnifiedDiff("f", "", lines(100_000)).split("\n")).toHaveLength(100_002);
    expect(buildUnifiedDiff("f", "", lines(100_001))).toBe(header("f", 0, 100_001));
    expect(buildUnifiedDiff("f", lines(100_001), "")).toBe(header("f", 100_001, 0));
    expect(buildUnifiedDiff("f", lines(501), lines(500))).toBe(header("f", 501, 500));
    expect(buildUnifiedDiff("f", lines(500), lines(500)).split("\n").length).toBe(502);
  });

  it("answers fast and with little memory for a large file of newlines, added, removed and changed", () => {
    const newlines = "\n".repeat(2_000_000);
    const heap = () => process.memoryUsage().heapUsed;
    const before = heap();
    const started = process.cpuUsage();
    const added = buildUnifiedDiff("big.txt", "", newlines);
    const removed = buildUnifiedDiff("big.txt", newlines, "");
    const changed = buildUnifiedDiff("big.txt", newlines, `${newlines}x`);
    const cpu = process.cpuUsage(started);
    const grown = heap() - before;
    expect(added).toBe(header("big.txt", 0, 2_000_001));
    expect(removed).toBe(header("big.txt", 2_000_001, 0));
    expect(changed).toBe(header("big.txt", 2_000_001, 2_000_001));
    expect((cpu.user + cpu.system) / 1_000).toBeLessThan(1_000);
    // The line count is made without splitting the text: 2 MiB used about 190 MiB before.
    expect(grown).toBeLessThan(30 * 1024 * 1024);
  });
});
