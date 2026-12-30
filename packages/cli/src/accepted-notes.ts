import {
  assertPathInsideRoot,
  sha256Hex,
  type BundleManifest,
  type BundlePayload,
  type FileSlot,
  type RuntimeKind,
} from "@arbory/core";
import { loadArboryIgnore, matchesIgnorePattern, scanCandidateBytes } from "@arbory/scanner";
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fetchSafeRead } from "./safe-reads.js";

export const NOTE_MAX_BYTES = 5 * 1024;
export const NOTE_CONFIRMATIONS_MAX_BYTES = 4 * 1024 * 1024;
export const NOTE_CONFIRMATIONS_MAX_ENTRIES = 10_000;
export const NOTE_CONFIRMATIONS_TIMEOUT_MS = 10_000;
export const NOTE_SAMPLE_PATH = "memory/2026-01-01-note-00000000.md";

const NOTE_PATH_RE = /^memory\/(\d{4})-(\d{2})-(\d{2})-note-[0-9a-f]{8}\.md$/;
const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const REQUEST_ID_RE = /^[0-9a-f]{32}$/;

export type NoteAction = "accepted" | "undone";

export interface NoteConfirmationEntry {
  sha256: string;
  action: NoteAction;
}

export type NoteConfirmations = ReadonlyMap<string, NoteConfirmationEntry>;

export interface NoteConfirmationsFetchResult {
  confirmations: NoteConfirmations | null;
  problem?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Exact accepted-note path check (no normalization, no case folding) with real calendar date validation.
 */
export function isNotePath(relPath: string): boolean {
  const match = NOTE_PATH_RE.exec(relPath);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Strictly validates the `arbory-notes/1` response payload for a single agent.
 * Returns null if anything in the payload is invalid.
 */
export function parseNoteConfirmations(
  raw: unknown,
  agentUid: string,
  requestId: string,
): NoteConfirmations | null {
  if (!REQUEST_ID_RE.test(requestId)) return null;
  if (!isPlainObject(raw)) return null;
  if (raw.format !== "arbory-notes/1") return null;
  if (raw.agent_uid !== agentUid) return null;
  if (raw.request !== requestId) return null;
  if (!Array.isArray(raw.notes)) return null;
  if (raw.notes.length > NOTE_CONFIRMATIONS_MAX_ENTRIES) return null;

  const map = new Map<string, NoteConfirmationEntry>();
  for (const item of raw.notes) {
    if (!isPlainObject(item)) return null;
    if (typeof item.path !== "string" || !isNotePath(item.path)) return null;
    if (typeof item.sha256 !== "string" || !SHA256_LOWER_HEX_RE.test(item.sha256)) return null;
    if (item.action !== "accepted" && item.action !== "undone") return null;
    if (map.has(item.path)) return null;
    map.set(item.path, { sha256: item.sha256, action: item.action });
  }
  return map;
}

export function isPathAbsentLstat(absPath: string): boolean {
  try {
    lstatSync(absPath);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** True when `memory` inside `wsRoot` is absent or a real directory (not a symlink or file). */
export function isMemoryDirSafe(wsRoot: string): boolean {
  try {
    let st;
    try {
      st = lstatSync(join(wsRoot, "memory"));
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** True when `memory` inside `wsRoot` exists and is a real directory (not a symlink). */
export function isMemoryDirRealFolder(wsRoot: string): boolean {
  try {
    const st = lstatSync(join(wsRoot, "memory"));
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Fails closed (returns true) if `.arboryignore` cannot be read. */
export function isNoteIgnored(wsRoot: string, relPath: string): boolean {
  try {
    const patterns = loadArboryIgnore(wsRoot);
    return patterns.length > 0 && matchesIgnorePattern(relPath, patterns);
  } catch {
    return true;
  }
}

/**
 * Whether this agent's workspace can accept notes structurally (independent of edit permissions).
 * Never throws; any error returns false.
 */
export function canTakeNotes(
  agent: { runtime: RuntimeKind; workspace_path: string },
  options?: { knownNotesReadable?: boolean },
): boolean {
  try {
    if (agent.runtime !== "openclaw") return false;
    if (options?.knownNotesReadable === false) return false;
    const wsRoot = resolve(agent.workspace_path);
    if (!isMemoryDirSafe(wsRoot)) return false;
    if (isNoteIgnored(wsRoot, NOTE_SAMPLE_PATH)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Single gate controlling whether a new accepted note may be written automatically.
 * Never throws; any error returns false.
 */
export function mayWriteNote(params: {
  agent: { runtime: RuntimeKind };
  wsRoot: string;
  relPath: string;
  bundlePath: string;
  slot: FileSlot;
  bytes: Uint8Array;
  remoteSha: string;
  executable: boolean;
  confirmations: NoteConfirmations | null | undefined;
  agreedFileShas: Readonly<Record<string, string>> | undefined;
  knownNotes: ReadonlySet<string> | undefined;
}): boolean {
  try {
    if (params.agent.runtime !== "openclaw") return false;
    if (!isNotePath(params.relPath)) return false;
    if (params.bundlePath !== `workspace/${params.relPath}`) return false;
    if (params.executable) return false;
    if (params.bytes.byteLength < 1 || params.bytes.byteLength > NOTE_MAX_BYTES) return false;
    // Validate strict UTF-8.
    new TextDecoder("utf-8", { fatal: true }).decode(params.bytes);

    if (!params.confirmations) return false;
    const entry = params.confirmations.get(params.relPath);
    if (!entry || entry.action !== "accepted") return false;
    const actualSha = sha256Hex(params.bytes);
    if (actualSha !== params.remoteSha || actualSha !== entry.sha256) return false;

    if (params.agreedFileShas === undefined) return false;
    if (Object.hasOwn(params.agreedFileShas, params.bundlePath)) return false;
    if (params.knownNotes?.has(params.relPath)) return false;

    if (!isMemoryDirSafe(params.wsRoot)) return false;
    const absDest = assertPathInsideRoot(params.wsRoot, params.relPath);
    if (!isPathAbsentLstat(absDest)) return false;
    if (isNoteIgnored(params.wsRoot, params.relPath)) return false;

    const findings = scanCandidateBytes({
      bundle_path: params.bundlePath,
      runtime_path: params.relPath,
      slot: params.slot,
      bytes: params.bytes,
    });
    if (findings.length > 0) return false;

    return true;
  } catch {
    return false;
  }
}

/**
 * Single gate controlling whether an undone note may be removed automatically.
 * Never throws; any error returns false.
 */
export function mayRemoveNote(params: {
  agent: { runtime: RuntimeKind };
  wsRoot: string;
  relPath: string;
  bundlePath: string;
  baseExecutable: boolean;
  confirmations: NoteConfirmations | null | undefined;
  agreedFileShas: Readonly<Record<string, string>> | undefined;
}): boolean {
  try {
    if (params.agent.runtime !== "openclaw") return false;
    if (!isNotePath(params.relPath)) return false;
    if (params.bundlePath !== `workspace/${params.relPath}`) return false;
    if (params.baseExecutable) return false;
    if (!params.confirmations) return false;
    const entry = params.confirmations.get(params.relPath);
    if (!entry || entry.action !== "undone") return false;

    if (params.agreedFileShas === undefined) return false;
    if (!Object.hasOwn(params.agreedFileShas, params.bundlePath)) return false;
    const agreedSha = params.agreedFileShas[params.bundlePath];
    if (typeof agreedSha !== "string" || agreedSha !== entry.sha256) return false;

    if (!isMemoryDirRealFolder(params.wsRoot)) return false;
    const absDest = assertPathInsideRoot(params.wsRoot, params.relPath);
    const st = lstatSync(absDest);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if ((st.mode & 0o111) !== 0) return false;

    const diskBytes = new Uint8Array(readFileSync(absDest));
    if (sha256Hex(diskBytes) !== agreedSha) return false;

    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true when `remoteManifest` has at least one note add or removal candidate
 * worth confirming with the API.
 */
export function hasNoteCandidate(params: {
  agent: { runtime: RuntimeKind; workspace_path: string };
  remoteManifest: Pick<BundleManifest, "files">;
  agreedFileShas: Readonly<Record<string, string>> | undefined;
  knownNotes?: ReadonlySet<string>;
  onlyPaths?: ReadonlySet<string>;
}): boolean {
  try {
    if (params.agent.runtime !== "openclaw") return false;
    if (params.agreedFileShas === undefined) return false;
    const wsRoot = resolve(params.agent.workspace_path);

    const remoteNotes = new Set<string>();
    for (const f of params.remoteManifest.files) {
      if (!f.bundle_path.startsWith("workspace/")) continue;
      const relPath = f.bundle_path.slice("workspace/".length);
      if (!isNotePath(relPath)) continue;
      remoteNotes.add(relPath);

      if (params.onlyPaths && !params.onlyPaths.has(relPath)) continue;
      if (Object.hasOwn(params.agreedFileShas, f.bundle_path)) continue;
      if (params.knownNotes?.has(relPath)) continue;
      const absDest = assertPathInsideRoot(wsRoot, relPath);
      if (isPathAbsentLstat(absDest)) {
        return true;
      }
    }

    for (const [bundlePath, agreedSha] of Object.entries(params.agreedFileShas)) {
      if (!bundlePath.startsWith("workspace/")) continue;
      const relPath = bundlePath.slice("workspace/".length);
      if (!isNotePath(relPath)) continue;
      if (remoteNotes.has(relPath)) continue;
      if (params.onlyPaths && !params.onlyPaths.has(relPath)) continue;
      if (!SHA256_LOWER_HEX_RE.test(agreedSha)) continue;
      const absDest = assertPathInsideRoot(wsRoot, relPath);
      if (!isPathAbsentLstat(absDest)) {
        return true;
      }
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Returns true if any path in `pendingPaths` currently passes `mayWriteNote` or `mayRemoveNote`.
 */
export function anyPendingNotePassesGate(params: {
  agent: { runtime: RuntimeKind; workspace_path: string };
  remoteBundle: BundlePayload;
  pendingPaths: ReadonlySet<string>;
  confirmations: NoteConfirmations | null;
  agreedFileShas: Readonly<Record<string, string>> | undefined;
  knownNotes: ReadonlySet<string> | undefined;
  baseExecutableForPath: (relPath: string) => boolean;
}): boolean {
  if (!params.confirmations || params.agreedFileShas === undefined) return false;
  const wsRoot = resolve(params.agent.workspace_path);
  const remoteByBundlePath = new Map(params.remoteBundle.manifest.files.map((f) => [f.bundle_path, f]));

  for (const relPath of params.pendingPaths) {
    if (!isNotePath(relPath)) continue;
    const bundlePath = `workspace/${relPath}`;
    const remoteEntry = remoteByBundlePath.get(bundlePath);
    if (remoteEntry) {
      const remoteBytes = params.remoteBundle.blobs.get(bundlePath);
      if (!remoteBytes) continue;
      if (
        mayWriteNote({
          agent: params.agent,
          wsRoot,
          relPath,
          bundlePath,
          slot: remoteEntry.slot,
          bytes: remoteBytes,
          remoteSha: remoteEntry.sha256,
          executable: remoteEntry.executable,
          confirmations: params.confirmations,
          agreedFileShas: params.agreedFileShas,
          knownNotes: params.knownNotes,
        })
      ) {
        return true;
      }
    } else if (
      mayRemoveNote({
        agent: params.agent,
        wsRoot,
        relPath,
        bundlePath,
        baseExecutable: params.baseExecutableForPath(relPath),
        confirmations: params.confirmations,
        agreedFileShas: params.agreedFileShas,
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fetches and validates note confirmations from `GET /api/v1/sync/agents/:uid/notes`.
 * Never throws; enforces a 10 s total timeout, refuses redirects, and caps body size at 4 MiB.
 */
export async function fetchNoteConfirmationsHttp(
  serverUrl: string,
  machineToken: string,
  agentUid: string,
): Promise<NoteConfirmationsFetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOTE_CONFIRMATIONS_TIMEOUT_MS);
  try {
    const requestId = randomBytes(16).toString("hex");
    const url = `${serverUrl.replace(/\/+$/, "")}/api/v1/sync/agents/${encodeURIComponent(agentUid)}/notes?request=${requestId}`;
    // Node 22 supports `cache: "no-store"` at runtime, though this @types/node omits it from RequestInit.
    const init = {
      method: "GET",
      headers: {
        Authorization: `Bearer ${machineToken}`,
        Accept: "application/json",
        "Cache-Control": "no-store",
      },
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    } as RequestInit;
    const res = await fetchSafeRead(url, init);
    if (res.status !== 200) {
      void res.body?.cancel().catch(() => {});
      return { confirmations: null, problem: `HTTP ${res.status}` };
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > NOTE_CONFIRMATIONS_MAX_BYTES) {
          void reader.cancel().catch(() => {});
          return { confirmations: null, problem: "response too large" };
        }
        chunks.push(value);
      }
    }

    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const parsed: unknown = JSON.parse(text);
    const confirmations = parseNoteConfirmations(parsed, agentUid, requestId);
    if (!confirmations) {
      return { confirmations: null, problem: "invalid response" };
    }
    return { confirmations };
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
      return { confirmations: null, problem: "timeout" };
    }
    if (err instanceof SyntaxError) {
      return { confirmations: null, problem: "invalid json" };
    }
    if (err instanceof TypeError && /utf-8|decode/i.test(err.message)) {
      return { confirmations: null, problem: "invalid utf-8" };
    }
    return { confirmations: null, problem: "network error" };
  } finally {
    clearTimeout(timer);
  }
}
