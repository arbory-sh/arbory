/**
 * What the real temporary disk does with names, found by asking it once. Tests that need a disk that
 * tells upper and lower case apart (a Linux disk, or a case-sensitive Mac volume) run only there, and
 * say why in the name of the skipped test. Tests that make a name of another case must not rename it
 * with one `rename()`: on some disks that does nothing, so `renameCase` goes through a temporary name.
 */
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";

/** Whether the disk of `dir` holds `CaseProbe.txt` and `caseprobe.txt` as one file. */
export function diskIgnoresCase(dir: string): boolean {
  const probe = join(dir, "CaseProbe.txt");
  writeFileSync(probe, "x");
  try {
    return existsSync(join(dir, "caseprobe.txt"));
  } finally {
    rmSync(probe, { force: true });
  }
}

function askTemporaryFolder(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "arbory-disk-probe-"));
  try {
    return diskIgnoresCase(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** True when the real temporary folder tells upper and lower case apart. */
export const DISK_TELLS_CASE_APART = !askTemporaryFolder();

export const NOT_CASE_APART_REASON = "this disk does not tell upper and lower case apart";

/** `it` for a test that needs a disk that tells case apart; the reason is in the name when it is skipped. */
export const itWhereCaseIsApart = (name: string, fn: () => void | Promise<void>): void =>
  it.skipIf(!DISK_TELLS_CASE_APART)(DISK_TELLS_CASE_APART ? name : `${name} [skipped: ${NOT_CASE_APART_REASON}]`, fn);

/** Renames a file or folder to a name that differs only by case, on every kind of disk. */
export function renameCase(from: string, to: string): void {
  const through = `${from}.arbory-rename`;
  renameSync(from, through);
  renameSync(through, to);
}
