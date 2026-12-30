import { buildSkippedIndex, findCoveringSkip } from "./compare-copies.js";
import { isNameSkip } from "./path-safety.js";
import type { BundlePayload, FileDiffEntry, SnapshotDiff } from "./types.js";

function isLikelyUtf8Text(bytes: Uint8Array): boolean {
  for (let i = 0; i < Math.min(bytes.length, 4096); i++) {
    if (bytes[i] === 0) return false;
  }
  return true;
}

/** The most table cells (old lines times new lines) that the line-by-line diff fills in. */
const MAX_TABLE_CELLS = 250_000;

/**
 * The most lines of a file that is only added or only removed. This case needs no table, so the
 * table limit does not hold it: a file of only newlines would make one output row per line (a
 * 1 MiB file used about 94 MiB, and 25 MiB can stop the process). 100,000 lines is far above a
 * normal text file and keeps the output to a few MB.
 */
const MAX_LINES_ONE_SIDED = 100_000;

/** The number of lines that `text.split("\n")` gives, counted without making the lines. */
function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines++;
  return lines;
}

/**
 * Simple, deterministic line-oriented unified diff for human-readable inspection.
 */
export function buildUnifiedDiff(pathLabel: string, oldText: string, newText: string): string {
  // Counted first, so that a text that is too large is never split into lines.
  const oldCount = countLines(oldText);
  const newCount = countLines(newText);
  const oneSided = oldCount === 0 || newCount === 0;

  // LCS DP for clean readable diffs (bounded to avoid O(n^2) blowups on huge files)
  if (oldCount * newCount > MAX_TABLE_CELLS || (oneSided && Math.max(oldCount, newCount) > MAX_LINES_ONE_SIDED)) {
    return [
      `--- a/${pathLabel}`,
      `+++ b/${pathLabel}`,
      `@@ large file diff (${oldCount} -> ${newCount} lines) @@`,
    ].join("\n");
  }

  const oldLines = oldText.length === 0 ? [] : oldText.split("\n");
  const newLines = newText.length === 0 ? [] : newText.split("\n");
  const m = oldLines.length;
  const n = newLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i]![j] = (dp[i + 1]?.[j + 1] ?? 0) + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
      }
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

export function diffBundles(fromBundle: BundlePayload | null, toBundle: BundlePayload): SnapshotDiff {
  const fromMap = new Map(fromBundle?.manifest.files.map((f) => [f.bundle_path, f]) ?? []);
  const toMap = new Map(toBundle.manifest.files.map((f) => [f.bundle_path, f]));

  const allPaths = [...new Set([...fromMap.keys(), ...toMap.keys()])].sort();
  const toSkippedIndex = buildSkippedIndex(toBundle.manifest.skipped);
  const entries: FileDiffEntry[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;

  const decoder = new TextDecoder("utf-8", { fatal: false });

  for (const p of allPaths) {
    const prev = fromMap.get(p);
    const next = toMap.get(p);

    if (!prev && next) {
      added++;
      const bytes = toBundle.blobs.get(p);
      const unified =
        bytes && isLikelyUtf8Text(bytes)
          ? buildUnifiedDiff(p, "", decoder.decode(bytes))
          : undefined;
      entries.push({
        bundle_path: p,
        runtime_path: next.runtime_path,
        slot: next.slot,
        kind: "added",
        new_sha256: next.sha256,
        new_bytes: next.bytes,
        unified_diff: unified,
      });
    } else if (prev && !next) {
      removed++;
      const bytes = fromBundle?.blobs.get(p);
      const unified =
        bytes && isLikelyUtf8Text(bytes)
          ? buildUnifiedDiff(p, decoder.decode(bytes), "")
          : undefined;
      const covering = findCoveringSkip(prev, toSkippedIndex);
      const leftOut =
        covering && isNameSkip(covering)
          ? { path: covering.path, reason: covering.reason, detail: covering.detail ?? null }
          : undefined;
      entries.push({
        bundle_path: p,
        runtime_path: prev.runtime_path,
        slot: prev.slot,
        kind: "removed",
        old_sha256: prev.sha256,
        old_bytes: prev.bytes,
        unified_diff: unified,
        ...(leftOut ? { left_out: leftOut } : {}),
      });
    } else if (prev && next && prev.sha256 !== next.sha256) {
      modified++;
      const oldBytes = fromBundle?.blobs.get(p);
      const newBytes = toBundle.blobs.get(p);
      const unified =
        oldBytes && newBytes && isLikelyUtf8Text(oldBytes) && isLikelyUtf8Text(newBytes)
          ? buildUnifiedDiff(p, decoder.decode(oldBytes), decoder.decode(newBytes))
          : undefined;
      entries.push({
        bundle_path: p,
        runtime_path: next.runtime_path,
        slot: next.slot,
        kind: "modified",
        old_sha256: prev.sha256,
        new_sha256: next.sha256,
        old_bytes: prev.bytes,
        new_bytes: next.bytes,
        unified_diff: unified,
      });
    }
  }

  return {
    from_snapshot_id: fromBundle?.manifest.snapshot_id ?? null,
    to_snapshot_id: toBundle.manifest.snapshot_id,
    added,
    removed,
    modified,
    entries,
  };
}
