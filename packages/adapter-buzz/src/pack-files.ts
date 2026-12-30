import {
  assertPathInsideRoot,
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  DRIVE_NAME_DETAIL,
  hasNonUtf8Path,
  isUnsafeRelativePath,
  isValidUtf8,
  LINK_THROUGH_NOT_UTF8_DETAIL,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  realPathText,
  type SkippedEntry,
} from "@arbory/core";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

export type PackPathKind = "file" | "folder";

export type PackPathLookup =
  | { status: "ok"; abs: string }
  | { status: "missing" }
  | { status: "left_out"; skip: SkippedEntry };

type NativeRealResult =
  | { invalidUtf8: true }
  | { invalidUtf8: false; text: string }
  | null;

function nativeRealPath(absPath: string): NativeRealResult {
  let buf: Buffer;
  try {
    buf = realpathSync.native(absPath, { encoding: "buffer" });
  } catch {
    return null;
  }
  if (!isValidUtf8(buf)) {
    return { invalidUtf8: true };
  }
  return { invalidUtf8: false, text: buf.toString("utf8") };
}

function isInsideRealRoot(root: string, nativeReal: string): boolean {
  const realRoot = realPathText(root);
  return nativeReal === realRoot || nativeReal.startsWith(realRoot + sep);
}

function unsafeNameDetail(rel: string, kind: PackPathKind): string | null {
  const hasBackslash = rel.includes("\\");
  const hasDrive = /^[A-Za-z]:/.test(rel);
  if (!hasBackslash && !hasDrive) return null;
  if (rel.includes("\0") || rel.startsWith("/")) return null;
  if (rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  if (hasBackslash) {
    return kind === "folder" ? BACKSLASH_FOLDER_DETAIL : BACKSLASH_NAME_DETAIL;
  }
  return DRIVE_NAME_DETAIL;
}

function linkThroughNotUtf8Skip(path: string): SkippedEntry {
  return {
    path,
    reason: "symlink_escape",
    detail: LINK_THROUGH_NOT_UTF8_DETAIL,
  };
}

/**
 * Checks a link found during a directory walk using the same native realpath checks as `lookupPackPath`.
 * Returns a skip entry when the link leads through invalid UTF-8 or disagrees with the text check;
 * throws if the link normally escapes `root`.
 */
export function checkPackLink(root: string, absLink: string, relPath: string): SkippedEntry | null {
  const nativeReal = nativeRealPath(absLink);
  if (nativeReal?.invalidUtf8) {
    return linkThroughNotUtf8Skip(relPath);
  }
  assertPathInsideRoot(root, relPath);
  if (nativeReal && !isInsideRealRoot(root, nativeReal.text)) {
    return linkThroughNotUtf8Skip(relPath);
  }
  return null;
}

/**
 * Resolves a pack-relative reference without reading files with unusual names or following links
 * that resolve differently via raw bytes vs UTF-8 text.
 */
export function lookupPackPath(
  root: string,
  rel: string,
  kind: PackPathKind,
  shownPath = rel,
  options?: { skipUnsafeCheck?: boolean },
): PackPathLookup {
  if (!options?.skipUnsafeCheck && isUnsafeRelativePath(rel)) {
    const detail = unsafeNameDetail(rel, kind);
    // Missing on disk: callers still handle unsafe paths as before.
    if (detail && (lstatSync(join(root, rel), { throwIfNoEntry: false }) || hasNonUtf8Path(root, rel))) {
      return { status: "left_out", skip: { path: shownPath, reason: "excluded_by_adapter", detail } };
    }
    return { status: "missing" };
  }

  const nativeReal = nativeRealPath(join(root, rel));
  if (nativeReal?.invalidUtf8) {
    return { status: "left_out", skip: linkThroughNotUtf8Skip(shownPath) };
  }

  const abs = assertPathInsideRoot(root, rel);

  if (nativeReal && !isInsideRealRoot(root, nativeReal.text)) {
    // The UTF-8 boundary check resolved a different file than the OS opens.
    return { status: "left_out", skip: linkThroughNotUtf8Skip(shownPath) };
  }

  if (!existsSync(abs)) {
    if (hasNonUtf8Path(root, rel)) {
      return {
        status: "left_out",
        skip: {
          path: shownPath,
          reason: "excluded_by_adapter",
          detail: kind === "folder" ? NOT_UTF8_FOLDER_DETAIL : NOT_UTF8_NAME_DETAIL,
        },
      };
    }
    return { status: "missing" };
  }

  return { status: "ok", abs };
}
