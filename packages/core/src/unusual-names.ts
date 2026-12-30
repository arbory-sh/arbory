import { readdirSync, realpathSync, type Dirent } from "node:fs";
import { sep } from "node:path";
import { isNameSkip } from "./path-safety.js";
import {
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  LINK_THROUGH_NOT_UTF8_DETAIL,
  MEMORY_SLUG_DETAIL,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  NOT_UTF8_NAME_NOTE,
  type SkippedEntry,
} from "./types.js";

const EXTRA_NAMED_LEFT_OUT_DETAILS: ReadonlySet<string> = new Set([
  NOT_UTF8_LINK_DETAIL,
  LINK_THROUGH_NOT_UTF8_DETAIL,
  MEMORY_SLUG_DETAIL,
]);

export interface RawDirEntry {
  name: string;
  validName: boolean;
  dirent: Dirent<Buffer>;
}

/** True when `raw` round-trips cleanly as UTF-8 (unlike TextDecoder, keeps a leading U+FEFF BOM). */
export function isValidUtf8(raw: Uint8Array): boolean {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  return Buffer.from(buf.toString("utf8"), "utf8").equals(buf);
}

/** The real path as text. Throws when it is not valid UTF-8, because the text would then name another file. */
export function realPathText(path: string): string {
  const buf = realpathSync.native(path, { encoding: "buffer" });
  if (!isValidUtf8(buf)) {
    throw new Error(`Path is not valid UTF-8: ${buf.toString("utf8")}`);
  }
  return buf.toString("utf8");
}

/** Lists a directory using raw Buffer names so invalid UTF-8 entries can be detected without colliding with U+FFFD. */
export function listDirEntries(dir: string | Buffer): RawDirEntry[] {
  return readdirSync(dir, { withFileTypes: true, encoding: "buffer" }).map((dirent) => {
    const raw = dirent.name;
    const name = raw.toString("utf8");
    return { name, validName: isValidUtf8(raw), dirent };
  });
}

/**
 * True when `relPath` contains U+FFFD and matches a path under `root` (descending only into real
 * directories by raw bytes) where at least one matched segment is not valid UTF-8.
 */
export function hasNonUtf8Path(root: string, relPath: string): boolean {
  if (!relPath.includes("\uFFFD") || relPath.includes("\0")) return false;
  const segments = relPath.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return false;

  const sepBuf = Buffer.from(sep);
  const sepByte = sepBuf[0];

  const walk = (dirBuf: Buffer, idx: number, sawInvalid: boolean): boolean => {
    let entries: RawDirEntry[];
    try {
      entries = listDirEntries(dirBuf);
    } catch {
      return false;
    }
    const target = segments[idx]!;
    const isLast = idx === segments.length - 1;
    for (const entry of entries) {
      if (entry.name !== target) continue;
      const nextInvalid = sawInvalid || !entry.validName;
      if (isLast) {
        if (nextInvalid) return true;
        continue;
      }
      if (entry.dirent.isSymbolicLink() || !entry.dirent.isDirectory()) continue;
      const needsSep = dirBuf.length > 0 && dirBuf[dirBuf.length - 1] !== sepByte;
      const childBuf = needsSep
        ? Buffer.concat([dirBuf, sepBuf, entry.dirent.name])
        : Buffer.concat([dirBuf, entry.dirent.name]);
      if (walk(childBuf, idx + 1, nextInvalid)) return true;
    }
    return false;
  };

  return walk(Buffer.from(root, "utf8"), 0, false);
}

/** True for entries that should be listed as left out because of their names. */
export function isNamedLeftOut(entry: SkippedEntry): boolean {
  return (
    isNameSkip(entry) ||
    (typeof entry.detail === "string" && EXTRA_NAMED_LEFT_OUT_DETAILS.has(entry.detail))
  );
}

export function unusualNameDetail(name: string, validName: boolean, isFolder = false): string | null {
  if (!validName) return isFolder ? NOT_UTF8_FOLDER_DETAIL : NOT_UTF8_NAME_DETAIL;
  if (name.includes("\\")) return isFolder ? BACKSLASH_FOLDER_DETAIL : BACKSLASH_NAME_DETAIL;
  return null;
}

/** Appends NOT_UTF8_NAME_NOTE to non-directory invalid-UTF-8 skips so they never cover sibling folders. */
export function nonUtf8Detail(detail: string, dirent: Dirent<Buffer>): string {
  return dirent.isDirectory() ? detail : `${detail}${NOT_UTF8_NAME_NOTE}`;
}
