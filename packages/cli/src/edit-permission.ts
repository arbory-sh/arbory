import { sha256Hex, type RuntimeKind } from "@arbory/core";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { shownPath } from "./cli-command.js";

export const EDIT_PERMISSIONS_FILENAME = "edit-permissions.json";
export const EDIT_PERMISSIONS_LOCK_FILENAME = "edit-permissions.lock";
export const EDIT_PERMISSIONS_LOCK_WAIT_MS = 5_000;
const EDIT_PERMISSIONS_LOCK_POLL_MS = 50;
const PAIRING_ID_RE = /^[0-9a-f]{64}$/;
const lockSleepBuffer = new Int32Array(new SharedArrayBuffer(4));

export const PERMISSIONS_UNREADABLE_WARNING =
  "Cannot read edit-permissions.json. Remote edits are disabled for every agent until this file is fixed or removed.";

/**
 * Computes a stable hash binding an `allowed: true` permission to a specific pairing.
 * Never print or log this value.
 */
export function pairingIdOf(serverUrl: string, machineToken: string): string {
  const normalizedServer = serverUrl.replace(/\/+$/, "");
  return sha256Hex(`arbory-pairing/1\n${normalizedServer}\n${machineToken}`);
}

export interface EditPermissionEntry {
  allowed: boolean;
  updated_at: string;
  pairing?: string;
}

export interface EditPermissionDecisionEntry {
  allowed: boolean;
  pairing?: string;
}

export type EditPermissionsState =
  | { readable: true; agents: Map<string, EditPermissionDecisionEntry> }
  | { readable: false };

export type EditPermissionRecordsState =
  | { readable: true; records: Map<string, EditPermissionEntry> }
  | { readable: false };

export type RemoteEditsReason =
  | "runtime"
  | "permissions_unreadable"
  | "agent_on"
  | "agent_off"
  | "host_on_link_on"
  | "host_on_no_link"
  | "host_off"
  | "link_off";

export interface RemoteEditsDecision {
  allowed: boolean;
  reason: RemoteEditsReason;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function getEditPermissionsPath(arboryHome: string): string {
  return join(arboryHome, EDIT_PERMISSIONS_FILENAME);
}

export function getEditPermissionsLockPath(arboryHome: string): string {
  return join(arboryHome, EDIT_PERMISSIONS_LOCK_FILENAME);
}

/**
 * Runs a synchronous read-modify-write under `$ARBORY_HOME/edit-permissions.lock` (`wx`, mode 0600).
 * Never steals an existing lock; waits up to `waitMs` in ~50 ms steps and then throws.
 */
export function withEditPermissionsLock<T>(
  arboryHome: string,
  fn: () => T,
  waitMs = EDIT_PERMISSIONS_LOCK_WAIT_MS,
): T {
  mkdirSync(arboryHome, { recursive: true, mode: 0o700 });
  const lockPath = getEditPermissionsLockPath(arboryHome);
  const deadline = Date.now() + Math.max(0, waitMs);
  let fd: number | null = null;
  let acquired = false;

  try {
    for (;;) {
      try {
        fd = openSync(lockPath, "wx", 0o600);
        acquired = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Nothing was changed: another arbory command is changing the permissions. If none is running, delete ${shownPath(lockPath)}.`,
          );
        }
        Atomics.wait(lockSleepBuffer, 0, 0, Math.min(EDIT_PERMISSIONS_LOCK_POLL_MS, remaining));
      }
    }

    writeFileSync(fd, String(process.pid), "utf8");
    fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = null;

    return fn();
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Keep the original error.
      }
    }
    if (acquired) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Keep the original error.
      }
    }
  }
}

export function readEditPermissionRecords(arboryHome: string): EditPermissionRecordsState {
  try {
    const filePath = getEditPermissionsPath(arboryHome);
    let st;
    try {
      st = lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { readable: true, records: new Map() };
      }
      return { readable: false };
    }
    if (!st.isFile()) return { readable: false };

    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isPlainObject(parsed)) return { readable: false };
    if (parsed.version !== 1) return { readable: false };
    if (!isPlainObject(parsed.agents)) return { readable: false };

    const records = new Map<string, EditPermissionEntry>();
    for (const [uid, entry] of Object.entries(parsed.agents)) {
      if (!isPlainObject(entry)) return { readable: false };
      if (typeof entry.allowed !== "boolean") return { readable: false };
      if (entry.pairing !== undefined && (typeof entry.pairing !== "string" || !PAIRING_ID_RE.test(entry.pairing))) {
        return { readable: false };
      }
      const updatedAt = typeof entry.updated_at === "string" ? entry.updated_at : "";
      const record: EditPermissionEntry = { allowed: entry.allowed, updated_at: updatedAt };
      if (entry.pairing !== undefined) {
        record.pairing = entry.pairing;
      }
      records.set(uid, record);
    }
    return { readable: true, records };
  } catch {
    return { readable: false };
  }
}

/**
 * Loads per-agent edit permissions from `$ARBORY_HOME/edit-permissions.json`.
 * Never throws. A missing file is readable and empty; any error or bad shape is NOT readable.
 */
export function loadEditPermissions(arboryHome: string): EditPermissionsState {
  const state = readEditPermissionRecords(arboryHome);
  if (!state.readable) return { readable: false };
  const agents = new Map<string, EditPermissionDecisionEntry>();
  for (const [uid, entry] of state.records) {
    agents.set(
      uid,
      entry.pairing !== undefined ? { allowed: entry.allowed, pairing: entry.pairing } : { allowed: entry.allowed },
    );
  }
  return { readable: true, agents };
}

/**
 * Writes `edit-permissions.json` atomically via an exclusive temp file in the same directory, mode 0600.
 */
export function writeEditPermissions(
  arboryHome: string,
  records: ReadonlyMap<string, EditPermissionEntry>,
): string {
  const filePath = getEditPermissionsPath(arboryHome);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const agents = Object.create(null) as Record<string, EditPermissionEntry>;
  for (const [uid, entry] of records) {
    agents[uid] =
      entry.pairing !== undefined
        ? { allowed: entry.allowed, updated_at: entry.updated_at, pairing: entry.pairing }
        : { allowed: entry.allowed, updated_at: entry.updated_at };
  }
  const content = JSON.stringify({ version: 1, agents }, null, 2) + "\n";

  const tmpPath = join(dir, `.edit-permissions-${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | null = null;
  let tempCreated = false;
  let renamed = false;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    tempCreated = true;
    writeFileSync(fd, content, "utf8");
    fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, filePath);
    renamed = true;
    chmodSync(filePath, 0o600);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Keep the original error.
      }
    }
    if (!renamed && tempCreated) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Keep the original error.
      }
    }
  }
  return filePath;
}

/**
 * Removes all `allowed: true` entries while keeping `allowed: false` entries.
 * If the file is unreadable, renames it aside so a later hand-repair cannot open agents to a new pairing.
 */
export function clearAllowedEditPermissions(arboryHome: string): {
  closed: number;
  movedDamaged: boolean;
} {
  const state = readEditPermissionRecords(arboryHome);
  if (!state.readable) {
    const filePath = getEditPermissionsPath(arboryHome);
    const backupPath = `${filePath}.damaged-${Date.now()}`;
    renameSync(filePath, backupPath);
    return { closed: 0, movedDamaged: true };
  }
  let removed = 0;
  for (const [uid, entry] of [...state.records.entries()]) {
    if (entry.allowed === true) {
      state.records.delete(uid);
      removed++;
    }
  }
  if (removed > 0) {
    writeEditPermissions(arboryHome, state.records);
  }
  return { closed: removed, movedDamaged: false };
}

/**
 * Single rule deciding whether remote edits (and accepted notes) may be applied for an agent.
 * An `allowed: true` entry applies only when its `pairing` matches the caller's captured `pairingId`.
 * An `allowed: false` entry always closes the agent for every pairing.
 */
export function decideRemoteEdits(params: {
  agent: { runtime: RuntimeKind; agent_uid: string };
  hostOptedIn: boolean;
  link?: { remote_edits_allowed?: unknown } | null;
  permissions: EditPermissionsState;
  pairingId: string | null;
}): RemoteEditsDecision {
  if (params.agent.runtime !== "openclaw") {
    return { allowed: false, reason: "runtime" };
  }
  if (!params.permissions.readable) {
    return { allowed: false, reason: "permissions_unreadable" };
  }
  const entry = params.permissions.agents.get(params.agent.agent_uid);
  if (entry) {
    if (entry.allowed === false) {
      return { allowed: false, reason: "agent_off" };
    }
    if (params.pairingId !== null && entry.pairing === params.pairingId) {
      return { allowed: true, reason: "agent_on" };
    }
    // An "on" entry without a matching pairing counts as no entry.
  }
  if (!params.hostOptedIn) {
    return { allowed: false, reason: "host_off" };
  }
  if (params.link) {
    const linkAllowed = params.link.remote_edits_allowed === true;
    return { allowed: linkAllowed, reason: linkAllowed ? "host_on_link_on" : "link_off" };
  }
  return { allowed: true, reason: "host_on_no_link" };
}
