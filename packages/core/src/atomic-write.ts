import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { copyFile, link, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { sha256Hex } from "./hash.js";
import { foldPath } from "./name-collisions.js";
import { assertPathInsideRoot, resolveWorkspaceDestination } from "./path-safety.js";

export interface AtomicWriteOptions {
  /** Mode for a newly created regular file (default 0o600). Existing files keep their mode. */
  mode?: number;
  signal?: AbortSignal;
  /** When set, resolve and write through a verified parent directory strictly inside this root. */
  rootDir?: string;
  /** Never replace an existing entry (file, directory, symlink including dangling, or special file); fail with EEXIST. */
  noReplace?: boolean;
}

const DIR_OPEN_FLAGS =
  (constants.O_RDONLY ?? 0) |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

function isInsideCanonicalRoot(canonicalRoot: string, absPath: string): boolean {
  return absPath === canonicalRoot || absPath.startsWith(canonicalRoot + sep);
}

function makeTempName(): string {
  return `.arbory-${randomBytes(12).toString("hex")}.tmp`;
}

function eisdirError(targetPath: string): NodeJS.ErrnoException {
  const err = new Error(`EISDIR: illegal operation on a directory, open '${targetPath}'`) as NodeJS.ErrnoException;
  err.code = "EISDIR";
  return err;
}

const HARD_LINK_UNSUPPORTED_CODES = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EMLINK",
]);

function eexistError(targetPath: string): NodeJS.ErrnoException {
  const err = new Error(`EEXIST: file already exists, open '${targetPath}'`) as NodeJS.ErrnoException;
  err.code = "EEXIST";
  err.path = targetPath;
  return err;
}

function commitTempNoReplaceSync(tempPath: string, destPath: string, displayPath: string): void {
  try {
    linkSync(tempPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw eexistError(displayPath);
    }
    if (code && HARD_LINK_UNSUPPORTED_CODES.has(code)) {
      try {
        copyFileSync(tempPath, destPath, constants.COPYFILE_EXCL);
      } catch (copyErr) {
        if ((copyErr as NodeJS.ErrnoException).code === "EEXIST") {
          throw eexistError(displayPath);
        }
        throw copyErr;
      }
      return;
    }
    throw err;
  }
}

async function commitTempNoReplace(tempPath: string, destPath: string, displayPath: string): Promise<void> {
  try {
    await link(tempPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw eexistError(displayPath);
    }
    if (code && HARD_LINK_UNSUPPORTED_CODES.has(code)) {
      try {
        await copyFile(tempPath, destPath, constants.COPYFILE_EXCL);
      } catch (copyErr) {
        if ((copyErr as NodeJS.ErrnoException).code === "EEXIST") {
          throw eexistError(displayPath);
        }
        throw copyErr;
      }
      return;
    }
    throw err;
  }
}

/**
 * Number of directory entries pointing at the regular file `absPath` (follows a leaf symlink,
 * as `writeFileInsideRoot` does). Returns 0 when missing or not a regular file.
 */
export function hardLinkCount(absPath: string): number {
  try {
    const st = statSync(absPath);
    return st.isFile() ? st.nlink : 0;
  } catch {
    return 0;
  }
}

/**
 * Returns one warning message for each path under `rootDir` whose regular file has more than
 * one hard link (`hardLinkCount > 1`). Reads metadata only and never throws (a missing root
 * returns `[]`).
 */
export function hardLinkWarnings(rootDir: string, relPaths: Iterable<string>): string[] {
  try {
    if (!statSync(rootDir).isDirectory()) return [];
  } catch {
    return [];
  }
  const warnings: string[] = [];
  for (const relPath of relPaths) {
    try {
      if (hardLinkCount(join(rootDir, relPath)) > 1) {
        warnings.push(
          `"${relPath}" had more than one name on this disk (a hard link). Only the name in this folder was replaced; the other name keeps the old content.`,
        );
      }
    } catch {
      // Metadata-only check; never throw.
    }
  }
  return warnings;
}

interface VerifiedParent {
  /** Directory prefix for lstat/readdir/open/rename/unlink (`/proc/self/fd/<fd>` on Linux when verified). */
  baseDir: string;
  recheck(): void;
  close(): void;
}

function makeVerifiedParent(
  canonicalRoot: string,
  baseDir: string,
  realParent: string,
  targetPath: string,
  fd: number | null,
  expectedDev: bigint,
  expectedIno: bigint,
  usingProcFd: boolean,
): VerifiedParent {
  let currentFd = fd;
  return {
    baseDir,
    recheck() {
      if (usingProcFd) return;
      const currentReal = realpathSync(realParent);
      if (!isInsideCanonicalRoot(canonicalRoot, currentReal)) {
        throw new Error(`Path escapes root boundary: ${targetPath}`);
      }
      const current = lstatSync(currentReal, { bigint: true });
      if (current.dev !== expectedDev || current.ino !== expectedIno) {
        const err = new Error(`Parent directory changed during write: ${realParent}`) as NodeJS.ErrnoException;
        err.code = "ESTALE";
        throw err;
      }
    },
    close() {
      if (currentFd === null) return;
      const toClose = currentFd;
      currentFd = null;
      try {
        closeSync(toClose);
      } catch {
        // Ignore close errors.
      }
    },
  };
}

// Node has no openat/renameat. Without /proc/self/fd (macOS, Windows) the parent is re-checked by
// dev/ino just before the temp file is opened and before the rename, which leaves a very small
// window and can leave a 0600 temp file behind if another process moves the parent during a write.
function openVerifiedParent(canonicalRoot: string, parentDir: string, targetPath: string): VerifiedParent {
  let fd: number;
  try {
    fd = openSync(parentDir, DIR_OPEN_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Windows cannot open directory handles the POSIX way; fall back to dev/ino re-checks only there.
    if (process.platform === "win32" && (code === "EISDIR" || code === "EPERM" || code === "EACCES")) {
      const realParent = realpathSync(parentDir);
      if (!isInsideCanonicalRoot(canonicalRoot, realParent)) {
        throw new Error(`Path escapes root boundary: ${targetPath}`);
      }
      const pathStats = lstatSync(realParent, { bigint: true });
      if (!pathStats.isDirectory()) {
        const notDir = new Error(`ENOTDIR: not a directory, open '${parentDir}'`) as NodeJS.ErrnoException;
        notDir.code = "ENOTDIR";
        throw notDir;
      }
      return makeVerifiedParent(canonicalRoot, realParent, realParent, targetPath, null, pathStats.dev, pathStats.ino, false);
    }
    throw err;
  }

  try {
    const fdStats = fstatSync(fd, { bigint: true });
    if (!fdStats.isDirectory()) {
      const notDir = new Error(`ENOTDIR: not a directory, open '${parentDir}'`) as NodeJS.ErrnoException;
      notDir.code = "ENOTDIR";
      throw notDir;
    }

    const realParent = realpathSync(parentDir);
    if (!isInsideCanonicalRoot(canonicalRoot, realParent)) {
      throw new Error(`Path escapes root boundary: ${targetPath}`);
    }

    const pathStats = lstatSync(realParent, { bigint: true });
    if (pathStats.dev !== fdStats.dev || pathStats.ino !== fdStats.ino) {
      const err = new Error(`Parent directory changed during write verification: ${parentDir}`) as NodeJS.ErrnoException;
      err.code = "ESTALE";
      throw err;
    }

    let baseDir = realParent;
    let usingProcFd = false;
    if (process.platform === "linux") {
      const procPath = `/proc/self/fd/${fd}`;
      try {
        const procStats = statSync(procPath, { bigint: true });
        if (procStats.dev === fdStats.dev && procStats.ino === fdStats.ino) {
          let fdReal: string | null = null;
          try {
            fdReal = readlinkSync(procPath);
          } catch {
            // procStats already matched fdStats.
          }
          if (fdReal !== null && !isInsideCanonicalRoot(canonicalRoot, fdReal)) {
            throw new Error(`Path escapes root boundary: ${targetPath}`);
          }
          baseDir = procPath;
          usingProcFd = true;
        }
      } catch (err) {
        if ((err as Error).message.startsWith("Path escapes root boundary:")) throw err;
        // /proc may be unavailable; keep realParent with dev/ino re-checks.
      }
    }

    return makeVerifiedParent(
      canonicalRoot,
      baseDir,
      realParent,
      targetPath,
      fd,
      fdStats.dev,
      fdStats.ino,
      usingProcFd,
    );
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // Keep the original error.
    }
    throw err;
  }
}

/**
 * Returns the name the parent directory actually lists for an existing file (exact match first,
 * then the folded-name rule used by `nameOnDisk` when it points to the same dev/ino).
 */
function resolveExistingEntryName(baseDir: string, targetName: string, dev: bigint, ino: bigint): string {
  let names: string[];
  try {
    names = readdirSync(baseDir);
  } catch {
    return targetName;
  }
  if (names.includes(targetName)) return targetName;

  const sameFile = (candidate: string): boolean => {
    try {
      const st = lstatSync(join(baseDir, candidate), { bigint: true });
      return st.dev === dev && st.ino === ino;
    } catch {
      return false;
    }
  };
  const nfcTarget = targetName.normalize("NFC");
  const nfcMatch = names.find((n) => n.normalize("NFC") === nfcTarget && sameFile(n));
  if (nfcMatch !== undefined) return nfcMatch;

  const foldedTarget = foldPath(targetName);
  const foldedMatch = names.find((n) => foldPath(n) === foldedTarget && sameFile(n));
  return foldedMatch ?? targetName;
}

interface PreparedVerifiedWrite {
  parent: VerifiedParent;
  destPath: string;
  tempPath: string;
  displayPath: string;
  finalMode: number;
}

function prepareVerifiedWrite(
  rootDir: string,
  targetPath: string,
  requestedMode?: number,
  noReplace = false,
): PreparedVerifiedWrite {
  const canonicalRoot = realpathSync(rootDir);
  let resolvedTarget: string;
  if (noReplace) {
    const lexicalTarget = isAbsolute(targetPath)
      ? normalize(targetPath)
      : resolve(canonicalRoot, targetPath);
    const lexicalRel = relative(canonicalRoot, lexicalTarget);
    if (!lexicalRel) {
      throw eisdirError(lexicalTarget);
    }
    if (lexicalRel === ".." || lexicalRel.startsWith(`..${sep}`) || isAbsolute(lexicalRel)) {
      throw new Error(`Path escapes root boundary: ${targetPath}`);
    }
    const checkedParent = assertPathInsideRoot(rootDir, dirname(lexicalTarget));
    const parentRel = relative(canonicalRoot, checkedParent).split(sep).join("/");
    // Resolve valid inside-root parent symlinks, but never resolve or follow the leaf entry itself.
    const resolvedParentRel = parentRel
      ? resolveWorkspaceDestination(canonicalRoot, parentRel, { followLeaf: true })
      : "";
    const resolvedParent = resolvedParentRel
      ? join(canonicalRoot, ...resolvedParentRel.split("/"))
      : canonicalRoot;
    resolvedTarget = join(resolvedParent, basename(lexicalTarget));
  } else {
    const checkedTarget = assertPathInsideRoot(rootDir, targetPath);
    const rel = relative(canonicalRoot, checkedTarget).split(sep).join("/");
    if (!rel) {
      throw eisdirError(checkedTarget);
    }
    const resolvedRel = resolveWorkspaceDestination(canonicalRoot, rel, { followLeaf: true });
    resolvedTarget = join(canonicalRoot, ...resolvedRel.split("/"));
  }
  const parentDir = dirname(resolvedTarget);
  const targetName = basename(resolvedTarget);

  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const parent = openVerifiedParent(canonicalRoot, parentDir, targetPath);

  try {
    const entryPath = join(parent.baseDir, targetName);
    let destName = targetName;
    let finalMode = (requestedMode ?? 0o600) & 0o777;

    try {
      const st = lstatSync(entryPath, { bigint: true });
      if (noReplace) {
        throw eexistError(resolvedTarget);
      }
      if (st.isDirectory()) {
        throw eisdirError(resolvedTarget);
      }
      if (st.isSymbolicLink()) {
        const err = new Error(`Refusing to write through unexpected symlink: ${resolvedTarget}`) as NodeJS.ErrnoException;
        err.code = "ELOOP";
        throw err;
      }
      if (!st.isFile()) {
        const err = new Error(`Refusing to write to non-regular file: ${resolvedTarget}`) as NodeJS.ErrnoException;
        err.code = "EINVAL";
        throw err;
      }
      // Keep permission bits only; never preserve setuid, setgid, or sticky bits.
      finalMode = Number(st.mode & 0o777n);
      destName = resolveExistingEntryName(parent.baseDir, targetName, st.dev, st.ino);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    return {
      parent,
      destPath: join(parent.baseDir, destName),
      tempPath: join(parent.baseDir, makeTempName()),
      displayPath: resolvedTarget,
      finalMode,
    };
  } catch (err) {
    parent.close();
    throw err;
  }
}

/**
 * Replaces a regular file strictly inside `rootDir` using an exclusive temp file and rename
 * through a verified parent directory handle. A leaf symlink inside `rootDir` is followed so
 * the file behind it is replaced; links leading outside, swapped symlinks, directories, and
 * non-regular files (FIFOs, sockets, devices) are refused. With `noReplace: true`, any existing
 * entry (including symlinks, dangling symlinks, and special files) fails with EEXIST and is left
 * unchanged.
 */
export function writeFileInsideRoot(
  rootDir: string,
  targetPath: string,
  bytes: Uint8Array | string,
  options: { mode?: number; noReplace?: boolean } = {},
): void {
  const noReplace = Boolean(options.noReplace);
  const { parent, destPath, tempPath, displayPath, finalMode } = prepareVerifiedWrite(
    rootDir,
    targetPath,
    options.mode,
    noReplace,
  );
  let fd: number | null = null;
  let tempCreated = false;
  let renamed = false;

  try {
    parent.recheck();
    fd = openSync(tempPath, "wx", 0o600);
    tempCreated = true;
    writeFileSync(fd, bytes);
    // Recheck before and after chmod (and reset to 0600 on failure) so a swapped-parent leftover stays owner-only.
    parent.recheck();
    if (finalMode !== 0o600) {
      fchmodSync(fd, finalMode);
    }
    parent.recheck();
    closeSync(fd);
    fd = null;
    if (noReplace) {
      commitTempNoReplaceSync(tempPath, destPath, displayPath);
    } else {
      renameSync(tempPath, destPath);
      renamed = true;
    }
  } finally {
    if (fd !== null) {
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // Keep the original error.
      }
      try {
        closeSync(fd);
      } catch {
        // Keep the original error.
      }
    }
    if (tempCreated && (noReplace || !renamed)) {
      try {
        parent.recheck();
        unlinkSync(tempPath);
      } catch {
        // Keep the original error.
      }
    }
    parent.close();
  }
}

export type RemoveIfUnchangedResult =
  | { outcome: "removed" }
  | { outcome: "changed"; kept_as?: string };

/**
 * Creates a brand-new regular file strictly inside `rootDir` without ever replacing an existing
 * file, directory, or symlink (including dangling symlinks). Uses an exclusive temp file and
 * hard-link (`linkSync`), then unlinks the temp name so the created file has one hard link.
 */
export function createFileInsideRoot(
  rootDir: string,
  targetPath: string,
  bytes: Uint8Array | string,
  options: { mode?: number } = {},
): void {
  const checkedTarget = assertPathInsideRoot(rootDir, targetPath);
  const canonicalRoot = realpathSync(rootDir);
  const rel = relative(canonicalRoot, checkedTarget).split(sep).join("/");
  if (!rel) {
    throw eisdirError(checkedTarget);
  }

  const resolvedRel = resolveWorkspaceDestination(canonicalRoot, rel, { followLeaf: false });
  const resolvedTarget = join(canonicalRoot, ...resolvedRel.split("/"));
  const parentDir = dirname(resolvedTarget);
  const targetName = basename(resolvedTarget);
  const finalMode = (options.mode ?? 0o600) & 0o777;

  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const parent = openVerifiedParent(canonicalRoot, parentDir, targetPath);
  const destPath = join(parent.baseDir, targetName);
  const tempPath = join(parent.baseDir, makeTempName());
  let fd: number | null = null;
  let tempCreated = false;
  let tempUnlinked = false;

  try {
    parent.recheck();
    try {
      lstatSync(destPath);
      const existsErr = new Error(`EEXIST: file already exists, open '${resolvedTarget}'`) as NodeJS.ErrnoException;
      existsErr.code = "EEXIST";
      throw existsErr;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    parent.recheck();
    fd = openSync(tempPath, "wx", 0o600);
    tempCreated = true;
    writeFileSync(fd, bytes);
    parent.recheck();
    if (finalMode !== 0o600) {
      fchmodSync(fd, finalMode);
    }
    parent.recheck();
    closeSync(fd);
    fd = null;
    linkSync(tempPath, destPath);
    parent.recheck();
    unlinkSync(tempPath);
    tempUnlinked = true;
  } finally {
    if (fd !== null) {
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // Keep the original error.
      }
      try {
        closeSync(fd);
      } catch {
        // Keep the original error.
      }
    }
    if (tempCreated && !tempUnlinked) {
      try {
        parent.recheck();
        unlinkSync(tempPath);
      } catch {
        // Keep the original error.
      }
    }
    parent.close();
  }
}

/**
 * Removes a regular, non-executable file strictly inside `rootDir` only if its SHA-256 matches
 * `expectedSha256`. Moves the file aside under a visible `<stem>-kept-<8 hex><ext>` name in the
 * verified parent before hashing so even a crash mid-undo leaves the text in a visible memory
 * file; restores it via `linkSync` on mismatch (or leaves it under `kept_as` if the original
 * name was taken again).
 */
export function removeFileInsideRootIfUnchanged(
  rootDir: string,
  targetPath: string,
  expectedSha256: string,
): RemoveIfUnchangedResult {
  const checkedTarget = assertPathInsideRoot(rootDir, targetPath);
  const canonicalRoot = realpathSync(rootDir);
  const rel = relative(canonicalRoot, checkedTarget).split(sep).join("/");
  if (!rel) {
    return { outcome: "changed" };
  }

  const resolvedRel = resolveWorkspaceDestination(canonicalRoot, rel, { followLeaf: false });
  const resolvedTarget = join(canonicalRoot, ...resolvedRel.split("/"));
  const parentDir = dirname(resolvedTarget);
  const targetName = basename(resolvedTarget);
  const parentRel = dirname(resolvedRel);

  let parent: VerifiedParent;
  try {
    parent = openVerifiedParent(canonicalRoot, parentDir, targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { outcome: "changed" };
    }
    throw err;
  }

  const entryPath = join(parent.baseDir, targetName);
  const ext = extname(targetName);
  const stem = ext ? targetName.slice(0, -ext.length) : targetName;
  let keptName: string | null = null;
  let keptPath: string | null = null;
  let keptRel: string | null = null;
  let moved = false;

  const restoreMovedFile = (): { kept_as?: string } => {
    if (!keptPath || !keptRel) return {};
    try {
      parent.recheck();
      linkSync(keptPath, entryPath);
      moved = false;
      unlinkSync(keptPath);
      return {};
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        moved = false;
        return { kept_as: keptRel };
      }
      throw err;
    }
  };

  try {
    parent.recheck();
    let st;
    try {
      st = lstatSync(entryPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { outcome: "changed" };
      }
      throw err;
    }
    if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o111) !== 0) {
      return { outcome: "changed" };
    }

    // Choose a free visible name before moving so a kill mid-undo never strands text in a hidden temp file.
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = `${stem}-kept-${randomBytes(4).toString("hex")}${ext}`;
      const candidatePath = join(parent.baseDir, candidate);
      try {
        lstatSync(candidatePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          keptName = candidate;
          keptPath = candidatePath;
          keptRel = parentRel === "." ? candidate : `${parentRel}/${candidate}`;
          break;
        }
        throw err;
      }
    }
    if (!keptName || !keptPath || !keptRel) {
      throw new Error(`Could not find a free name to keep file during removal: ${targetPath}`);
    }

    parent.recheck();
    try {
      renameSync(entryPath, keptPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { outcome: "changed" };
      }
      throw err;
    }
    moved = true;

    parent.recheck();
    const movedSt = lstatSync(keptPath);
    if (!movedSt.isFile() || movedSt.isSymbolicLink() || (movedSt.mode & 0o111) !== 0) {
      const restored = restoreMovedFile();
      return { outcome: "changed", ...restored };
    }

    const bytes = new Uint8Array(readFileSync(keptPath));
    if (sha256Hex(bytes) !== expectedSha256) {
      const restored = restoreMovedFile();
      return { outcome: "changed", ...restored };
    }

    parent.recheck();
    unlinkSync(keptPath);
    moved = false;
    return { outcome: "removed" };
  } catch (err) {
    if (moved) {
      try {
        restoreMovedFile();
      } catch {
        // Keep the original error; the text remains under the visible kept name.
      }
    }
    throw err;
  } finally {
    parent.close();
  }
}

function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted.");
  err.name = "AbortError";
  return err;
}

/** Follows symlinks (including dangling ones) so a link target's underlying file is replaced. */
function resolveSymlinkTarget(targetPath: string): string {
  let current = resolve(targetPath);
  for (let hops = 0; hops < 40; hops++) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return current;
      throw err;
    }
    if (!lst.isSymbolicLink()) return current;
    const linkTarget = readlinkSync(current);
    current = resolve(dirname(current), linkTarget);
  }
  const err = new Error(`Too many levels of symbolic links: ${targetPath}`);
  (err as NodeJS.ErrnoException).code = "ELOOP";
  throw err;
}

function getAsyncIterator(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): { iter: AsyncIterator<Uint8Array> | Iterator<Uint8Array>; isAsync: boolean } {
  const asyncFn = (chunks as AsyncIterable<Uint8Array>)[Symbol.asyncIterator];
  if (typeof asyncFn === "function") {
    return { iter: asyncFn.call(chunks), isAsync: true };
  }
  return { iter: (chunks as Iterable<Uint8Array>)[Symbol.iterator](), isAsync: false };
}

async function writeChunksToHandle(
  handle: FileHandle,
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<void> {
  const { iter, isAsync } = getAsyncIterator(chunks);
  let done = false;
  try {
    for (;;) {
      if (signal?.aborted) throw abortErrorOf(signal);
      const step = isAsync ? await (iter as AsyncIterator<Uint8Array>).next() : (iter as Iterator<Uint8Array>).next();
      if (step.done) {
        done = true;
        break;
      }
      if (signal?.aborted) throw abortErrorOf(signal);
      const chunk = step.value;
      if (chunk.byteLength === 0) continue;
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (signal?.aborted) throw abortErrorOf(signal);
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) {
          throw new Error("Short write: wrote 0 bytes.");
        }
        offset += bytesWritten;
      }
    }
  } finally {
    if (!done && typeof iter.return === "function") {
      await iter.return();
    }
  }
}

/**
 * Writes chunks to a regular file atomically via a temp file (`wx`, mode 0600, random name)
 * in the same directory followed by rename. Existing files keep their mode, symlinks replace
 * the file behind them, and non-regular files (such as FIFOs or devices) are written directly.
 * With `noReplace: true`, the temp file is committed via hard link (or exclusive copy when hard
 * links are unsupported), never rename, so any existing entry (including symlinks, dangling
 * symlinks, and special files) fails with EEXIST and is left unchanged. On any error or abort
 * the temp file is deleted and an earlier target is left unchanged.
 */
export async function writeFileAtomicFromChunks(
  targetPath: string,
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const signal = options.signal;
  const noReplace = Boolean(options.noReplace);
  if (signal?.aborted) {
    throw abortErrorOf(signal);
  }

  if (options.rootDir !== undefined) {
    const { parent, destPath, tempPath, displayPath, finalMode } = prepareVerifiedWrite(
      options.rootDir,
      targetPath,
      options.mode,
      noReplace,
    );
    let handle: FileHandle | null = null;
    let tempCreated = false;
    let renamed = false;

    try {
      parent.recheck();
      handle = await open(tempPath, "wx", 0o600);
      tempCreated = true;
      await writeChunksToHandle(handle, chunks, signal);
      // Recheck before and after chmod (and reset to 0600 on failure) so a swapped-parent leftover stays owner-only.
      parent.recheck();
      if (finalMode !== 0o600) {
        await handle.chmod(finalMode);
      }
      parent.recheck();
      await handle.close();
      handle = null;
      if (signal?.aborted) {
        throw abortErrorOf(signal);
      }
      if (noReplace) {
        parent.recheck();
        await commitTempNoReplace(tempPath, destPath, displayPath);
      } else {
        await rename(tempPath, destPath);
        renamed = true;
      }
    } finally {
      if (handle) {
        await handle.chmod(0o600).catch(() => undefined);
        await handle.close().catch(() => undefined);
      }
      if (tempCreated && (noReplace || !renamed)) {
        try {
          parent.recheck();
          await unlink(tempPath);
        } catch {
          // Keep the original error.
        }
      }
      parent.close();
    }
    return;
  }

  const resolvedTarget = noReplace ? resolve(targetPath) : resolveSymlinkTarget(targetPath);
  let existingMode: number | undefined;
  let isSpecial = false;

  try {
    const st = noReplace ? lstatSync(resolvedTarget) : statSync(resolvedTarget);
    if (noReplace) {
      throw eexistError(resolvedTarget);
    }
    if (st.isDirectory()) {
      const err = new Error(`EISDIR: illegal operation on a directory, open '${resolvedTarget}'`);
      (err as NodeJS.ErrnoException).code = "EISDIR";
      throw err;
    }
    if (st.isFile()) {
      existingMode = st.mode & 0o7777;
    } else {
      isSpecial = true;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  if (isSpecial) {
    let handle: FileHandle | null = null;
    try {
      handle = await open(resolvedTarget, "w");
      await writeChunksToHandle(handle, chunks, signal);
    } finally {
      await handle?.close().catch(() => undefined);
    }
    return;
  }

  const dir = dirname(resolvedTarget);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.${basename(resolvedTarget)}.${randomBytes(12).toString("hex")}.tmp`);
  let handle: FileHandle | null = null;
  let tempCreated = false;
  let renamed = false;

  try {
    handle = await open(tempPath, "wx", 0o600);
    tempCreated = true;
    await writeChunksToHandle(handle, chunks, signal);
    if (existingMode !== undefined && existingMode !== 0o600) {
      await handle.chmod(existingMode);
    } else if (existingMode === undefined && options.mode !== undefined && options.mode !== 0o600) {
      await handle.chmod(options.mode);
    }
    await handle.close();
    handle = null;
    if (signal?.aborted) {
      throw abortErrorOf(signal);
    }
    if (noReplace) {
      await commitTempNoReplace(tempPath, resolvedTarget, resolvedTarget);
    } else {
      await rename(tempPath, resolvedTarget);
      renamed = true;
    }
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (tempCreated && (noReplace || !renamed)) {
      await unlink(tempPath).catch(() => undefined);
    }
  }
}
