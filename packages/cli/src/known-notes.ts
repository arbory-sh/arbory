import { assertSafeStoreId } from "@arbory/core";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { isNotePath } from "./accepted-notes.js";

export const KNOWN_NOTES_DIRNAME = "known-notes";

export const KNOWN_NOTES_UNREADABLE_WARNING =
  "Cannot read known-notes. Automatic note writes and removals are disabled until this folder is fixed or removed.";

const DIR_OPEN_FLAGS =
  (constants.O_RDONLY ?? 0) |
  (constants.O_DIRECTORY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

const MARKER_CREATE_FLAGS =
  (constants.O_CREAT ?? 0) |
  (constants.O_EXCL ?? 0) |
  (constants.O_WRONLY ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

export type KnownNotesState =
  | { readable: true; agents: ReadonlyMap<string, ReadonlySet<string>> }
  | { readable: false };

export function getKnownNotesPath(arboryHome: string): string {
  return join(arboryHome, KNOWN_NOTES_DIRNAME);
}

function noteFilenameOf(relPath: string): string {
  if (!isNotePath(relPath)) {
    throw new Error(`Invalid note path: ${relPath}`);
  }
  return relPath.slice("memory/".length);
}

function noteRelPathOfFilename(filename: string): string | null {
  const relPath = `memory/${filename}`;
  return isNotePath(relPath) ? relPath : null;
}

function ensureRealDir(dirPath: string): void {
  let existed = true;
  try {
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      const err = new Error(`Not a real directory: ${dirPath}`) as NodeJS.ErrnoException;
      err.code = st.isSymbolicLink() ? "ELOOP" : "ENOTDIR";
      throw err;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
    existed = false;
  }

  if (!existed) {
    try {
      mkdirSync(dirPath, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      const err = new Error(`Not a real directory: ${dirPath}`) as NodeJS.ErrnoException;
      err.code = st.isSymbolicLink() ? "ELOOP" : "ENOTDIR";
      throw err;
    }
    chmodSync(dirPath, 0o700);
  }
}

function openVerifiedDir(dirPath: string): { fd: number; baseDir: string; close: () => void } {
  const fd = openSync(dirPath, DIR_OPEN_FLAGS);
  try {
    const fdStats = fstatSync(fd, { bigint: true });
    if (!fdStats.isDirectory()) {
      const err = new Error(`ENOTDIR: not a directory, open '${dirPath}'`) as NodeJS.ErrnoException;
      err.code = "ENOTDIR";
      throw err;
    }
    const pathStats = lstatSync(dirPath, { bigint: true });
    if (pathStats.isSymbolicLink() || pathStats.dev !== fdStats.dev || pathStats.ino !== fdStats.ino) {
      const err = new Error(`Directory changed during open: ${dirPath}`) as NodeJS.ErrnoException;
      err.code = "ESTALE";
      throw err;
    }
    let baseDir = dirPath;
    if (process.platform === "linux") {
      const procPath = `/proc/self/fd/${fd}`;
      try {
        const procStats = statSync(procPath, { bigint: true });
        if (procStats.dev === fdStats.dev && procStats.ino === fdStats.ino) {
          baseDir = procPath;
        }
      } catch {
        // Fall back to dirPath when /proc is unavailable.
      }
    }
    return {
      fd,
      baseDir,
      close: () => {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      },
    };
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // Keep the original error.
    }
    throw err;
  }
}

function ensureAgentMarkerDir(arboryHome: string, agentUid: string): string {
  assertSafeStoreId(agentUid, "agent_uid");
  // ARBORY_HOME itself may be a symlink (e.g. ~/.arbory -> dotfiles); only known-notes/ and below must be real dirs.
  mkdirSync(arboryHome, { recursive: true, mode: 0o700 });
  const rootDir = getKnownNotesPath(arboryHome);
  ensureRealDir(rootDir);
  const agentDir = join(rootDir, agentUid);
  ensureRealDir(agentDir);
  return agentDir;
}

/**
 * Loads known-note markers from `$ARBORY_HOME/known-notes/<agent_uid>/<note>.md`.
 * Never throws. A missing folder is readable and empty. A non-directory, symlink,
 * or unreadable folder makes the whole state unreadable. Non-note filenames (e.g. `.DS_Store`)
 * are ignored. Markers count by name only, even if not a regular file.
 */
export function loadKnownNotes(arboryHome: string): KnownNotesState {
  try {
    const rootDir = getKnownNotesPath(arboryHome);
    let rootSt;
    try {
      rootSt = lstatSync(rootDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { readable: true, agents: new Map() };
      }
      return { readable: false };
    }
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return { readable: false };

    const agents = new Map<string, Set<string>>();
    for (const uid of readdirSync(rootDir)) {
      try {
        assertSafeStoreId(uid, "agent_uid");
      } catch {
        // Ignore non-agent filenames in known-notes/ such as .DS_Store.
        continue;
      }
      const agentDir = join(rootDir, uid);
      const agentSt = lstatSync(agentDir);
      if (!agentSt.isDirectory() || agentSt.isSymbolicLink()) {
        return { readable: false };
      }
      const noteSet = new Set<string>();
      for (const name of readdirSync(agentDir)) {
        const relPath = noteRelPathOfFilename(name);
        if (relPath) noteSet.add(relPath);
      }
      agents.set(uid, noteSet);
    }
    return { readable: true, agents };
  } catch {
    return { readable: false };
  }
}

/**
 * Atomically reserves a note marker with `O_CREAT | O_EXCL | O_NOFOLLOW` (mode 0600).
 * Returns `true` if this call created the marker, `false` if the name already existed (`EEXIST`).
 * Throws on any other error (e.g. invalid uid, symlink directory, permission error).
 */
export function reserveKnownNote(
  arboryHome: string,
  agentUid: string,
  relPath: string,
): boolean {
  const filename = noteFilenameOf(relPath);
  const agentDirPath = ensureAgentMarkerDir(arboryHome, agentUid);
  const agentDir = openVerifiedDir(agentDirPath);
  try {
    const markerPath = join(agentDir.baseDir, filename);
    let fd: number;
    try {
      fd = openSync(markerPath, MARKER_CREATE_FLAGS, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw err;
    }
    try {
      closeSync(fd);
    } catch {
      // Marker already exists; ignore close error.
    }
    return true;
  } finally {
    agentDir.close();
  }
}

/**
 * Ensures marker files exist for every valid note path in `paths` (`EEXIST` is ignored).
 * Throws on any other error.
 */
export function addKnownNotes(
  arboryHome: string,
  agentUid: string,
  paths: Iterable<string>,
): void {
  assertSafeStoreId(agentUid, "agent_uid");
  const validPaths: string[] = [];
  for (const relPath of paths) {
    if (isNotePath(relPath)) validPaths.push(relPath);
  }
  if (validPaths.length === 0) return;

  const agentDirPath = ensureAgentMarkerDir(arboryHome, agentUid);
  const agentDir = openVerifiedDir(agentDirPath);
  try {
    const existing = new Set(readdirSync(agentDir.baseDir));
    for (const relPath of validPaths) {
      const filename = noteFilenameOf(relPath);
      if (existing.has(filename)) continue;
      const markerPath = join(agentDir.baseDir, filename);
      let fd: number;
      try {
        fd = openSync(markerPath, MARKER_CREATE_FLAGS, 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw err;
      }
      existing.add(filename);
      try {
        closeSync(fd);
      } catch {
        // Marker already exists; ignore close error.
      }
    }
  } finally {
    agentDir.close();
  }
}

/**
 * Removes a note marker file created by this process after a failed write.
 * Never removes a symlink or non-file, and ignores `ENOENT`.
 */
export function removeKnownNote(
  arboryHome: string,
  agentUid: string,
  relPath: string,
): void {
  assertSafeStoreId(agentUid, "agent_uid");
  const filename = noteFilenameOf(relPath);
  const rootDir = getKnownNotesPath(arboryHome);
  const root = (() => {
    try {
      return openVerifiedDir(rootDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  })();
  if (!root) return;
  try {
    const agent = (() => {
      try {
        return openVerifiedDir(join(root.baseDir, agentUid));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    })();
    if (!agent) return;
    try {
      const markerPath = join(agent.baseDir, filename);
      try {
        const st = lstatSync(markerPath);
        if (!st.isFile() || st.isSymbolicLink()) return;
        unlinkSync(markerPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
    } finally {
      agent.close();
    }
  } finally {
    root.close();
  }
}
