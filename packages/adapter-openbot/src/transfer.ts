import {
  canonicalizeJsonValue,
  isUnsafeRelativePath,
  isValidUtf8,
  normalizeBundleRelativePath,
  NESTED_REPOSITORY_DETAIL,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  NOT_UTF8_NAME_NOTE,
  stringifyCanonicalJson,
  type RoutineMetadata,
  type SkippedEntry,
} from "@arbory/core";
import { isHardBlockedFilePath } from "@arbory/scanner";
import { unzipSync } from "fflate";
import { findRepositoryRoots, getOpenBotExclusionReason } from "./exclusions.js";
import { readExportLimits } from "./limits.js";

export const OPENBOT_TRANSFER_MANIFEST = "openbot-transfer.json";
export const OPENBOT_TRANSFER_FORMAT = "openbot-instance-transfer";
export const OPENBOT_TRANSFER_VERSION = 1;

export const OPENBOT_IMPORT_MANIFEST = "openbot-import.json";
export const OPENBOT_IMPORT_FORMAT = "openbot-agent-import";
export const OPENBOT_IMPORT_VERSION = 1;

// Memory guards for the reader (`readOpenBotZipSelectively` / `exportFromOpenBotZip`), not OpenBot's limits.
export const OPENBOT_MAX_ZIP_ENTRIES = 5_000;
export const OPENBOT_MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024;
export const OPENBOT_MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024;
export const OPENBOT_MAX_ZIP_RATIO = 200;
const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES = 64 * 1024;

export interface ZipCentralDirLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxRatio: number;
}

const DEFAULT_ZIP_LIMITS: ZipCentralDirLimits = {
  maxEntries: OPENBOT_MAX_ZIP_ENTRIES,
  maxEntryBytes: OPENBOT_MAX_ZIP_ENTRY_BYTES,
  maxTotalBytes: OPENBOT_MAX_ZIP_TOTAL_BYTES,
  maxRatio: OPENBOT_MAX_ZIP_RATIO,
};

const UNIX_ZIP_OS = 3;
const MACOS_ZIP_OS = 19;
const POSIX_FILE_TYPE_MASK = 0o170000;
const POSIX_SYMLINK_TYPE = 0o120000;

export interface ZipCentralDirEntry {
  name: string;
  rawName: Uint8Array;
  utf8Flag: boolean;
  validName: boolean;
  os: number;
  mode: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface RawTransferMemory {
  text?: string;
  inclusion?: "essential" | "searchable";
}

export interface RawTransferRoutine {
  key?: string;
  name?: string;
  instruction?: string;
  active?: boolean;
  timezone?: string | null;
  schedule?: unknown;
  at?: string;
  runAt?: string;
  scheduledAt?: string;
  scheduledFor?: string;
  limitPolicy?: unknown;
  missedPolicy?: unknown;
  runIn?: unknown;
  endsAt?: unknown;
  eventType?: unknown;
  filters?: unknown;
  [k: string]: unknown;
}

export interface RawTransferAgent {
  key: string;
  name: string;
  title?: string;
  description?: string;
  avatarSeed?: string | null;
  avatarHue?: number | null;
  avatar?: string | null;
  provider?: string;
  model?: string;
  reasoningEffort?: string | null;
  notifications?: boolean;
  skills?: string[];
  moreSkills?: string[];
  files?: string | null;
  routines?: RawTransferRoutine[];
  oneTimeRoutines?: RawTransferRoutine[];
  webhookRoutines?: RawTransferRoutine[];
  memories?: Array<string | RawTransferMemory>;
  archivedMemories?: string[];
  preferences?: unknown;
  history?: unknown;
  [k: string]: unknown;
}

export interface RawTransferManifest {
  format?: string;
  version?: number;
  source?: { app?: string; appVersion?: string; exportedAt?: string | null };
  agents?: RawTransferAgent[];
  channels?: unknown[];
  shared?: unknown;
  sharedSkills?: unknown[];
  settings?: {
    mcpServers?: Array<{ name?: string; id?: string }>;
    customProviders?: unknown[];
    customAgents?: unknown[];
    workflows?: unknown[];
    routineFlows?: unknown[];
    sidebarSections?: unknown[];
  } | null;
  [k: string]: unknown;
}

const IGNORED_TOP_LEVEL_PREFIXES = new Set([
  "settings",
  "shared",
  "sharedskills",
  "signedin",
  "channels",
  "serveridentity",
  "serverpreferences",
  "memberpreferences",
  "exporter",
  "history",
  "__macosx",
]);

/**
 * Chat history at the top of the archive or of an agent. A skill or a folder that is only named
 * `history` is ordinary content; the archive's own `history/` is in the list above.
 */
const CHAT_HISTORY_RE = /^(?:agents\/[^/]+\/)?chat[-_.]?history|^agents\/[^/]+\/history(?:\/|$)/;

function isIgnoredArchivePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (!norm) return true;
  const segments = norm.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (IGNORED_TOP_LEVEL_PREFIXES.has(segments[0]!)) return true;
  return CHAT_HISTORY_RE.test(segments.join("/"));
}

function isDotSecretsPath(relPath: string): boolean {
  return relPath
    .replace(/\\/g, "/")
    .split("/")
    .some((seg) => seg.toLowerCase() === ".secrets");
}

/**
 * Checks whether a relative archive path violates upstream OpenBot `isUnsafeArchivePath` /
 * `isUnsafeEntry` rules (`.zip`/`.tar`/`.tgz`/`.gz`/`.7z`/`.rar`, `.env*`, `private*key`,
 * `.git`, `node_modules`, `.secrets`, Windows drive prefixes, or path traversal).
 */
export function isOpenBotUnsafeArchivePath(relPath: string): string | null {
  const trimmed = relPath.replace(/\/+$/, "");
  if (!trimmed) return null;
  if (/^[a-z]:/i.test(trimmed)) {
    return "Windows drive-letter path";
  }
  if (isUnsafeRelativePath(trimmed)) {
    return "unsafe relative or traversal path";
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === ".secrets") {
      return `excluded secret directory "${seg}"`;
    }
    if (lower === ".git" || lower === "node_modules") {
      return `excluded directory "${seg}"`;
    }
    if (/^\.env/i.test(seg)) {
      return `environment file "${seg}"`;
    }
    if (/private.*key/i.test(seg)) {
      return `private key filename "${seg}"`;
    }
  }
  const fileName = segments[segments.length - 1] ?? trimmed;
  if (/\.(?:zip|tar|tgz|gz|7z|rar)$/i.test(fileName)) {
    return `nested archive file "${fileName}"`;
  }
  return null;
}

export function isZipEntryExecutable(modeInfo: { os: number; mode: number } | undefined): boolean {
  if (!modeInfo) return false;
  return (modeInfo.os === UNIX_ZIP_OS || modeInfo.os === MACOS_ZIP_OS) && (modeInfo.mode & 0o111) !== 0;
}

function isZipEntrySymlink(os: number, mode: number): boolean {
  return (os === UNIX_ZIP_OS || os === MACOS_ZIP_OS) && (mode & POSIX_FILE_TYPE_MASK) === POSIX_SYMLINK_TYPE;
}

function checkCompressionRatio(
  name: string,
  uncompressedSize: number,
  compressedSize: number,
  maxRatio = OPENBOT_MAX_ZIP_RATIO,
): void {
  if (uncompressedSize > RATIO_CHECK_MIN_UNCOMPRESSED_BYTES) {
    if (compressedSize <= 0 || uncompressedSize / compressedSize > maxRatio) {
      throw new Error(
        `Unsafe archive entry rejected (compression ratio exceeds ${maxRatio}:1): ${name}`,
      );
    }
  }
}

/**
 * Inspects the ZIP Central Directory without decompressing any entry payload.
 * Enforces path safety, symlink rejection, entry count caps, size caps, and ratio bomb checks.
 */
export function inspectZipCentralDirectory(
  zipBytes: Uint8Array,
  limits: ZipCentralDirLimits = DEFAULT_ZIP_LIMITS,
  onEntry?: (entry: ZipCentralDirEntry) => void,
): Map<string, ZipCentralDirEntry> {
  const result = new Map<string, ZipCentralDirEntry>();
  if (zipBytes.length < 22) {
    throw new Error("Invalid ZIP archive: file too small.");
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: false });

  const minOffset = Math.max(0, zipBytes.length - 65_557);
  let eocdOffset = -1;
  for (let i = zipBytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: missing End of Central Directory.");
  }

  const totalEntriesDeclared = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (totalEntriesDeclared === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("Unsupported ZIP64 archive (exceeds safety limits).");
  }
  if (totalEntriesDeclared > limits.maxEntries) {
    throw new Error(`Archive exceeds maximum entry limit (${limits.maxEntries}).`);
  }
  if (cdOffset + cdSize > zipBytes.length) {
    throw new Error("Invalid ZIP archive: central directory out of bounds.");
  }

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let entryCount = 0;
  let totalUncompressedBytes = 0;

  while (cursor + 46 <= cdEnd) {
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: corrupt central directory header.");
    }
    entryCount++;
    if (entryCount > limits.maxEntries) {
      throw new Error(`Archive exceeds maximum entry limit (${limits.maxEntries}).`);
    }

    const os = view.getUint8(cursor + 5);
    const flags = view.getUint16(cursor + 8, true);
    const utf8Flag = (flags & 0x800) !== 0;
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const mode = (externalAttrs >>> 16) & 0xffff;

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > cdEnd) {
      throw new Error("Invalid ZIP archive: central directory entry extends past directory.");
    }
    const rawName = zipBytes.subarray(nameStart, nameEnd);
    const name = decoder.decode(rawName);
    const validName = isValidUtf8(rawName);
    const trimmed = name.replace(/\/+$/, "");

    if (trimmed) {
      if (/^[a-z]:/i.test(trimmed) || isUnsafeRelativePath(trimmed)) {
        throw new Error(`Unsafe archive entry path rejected: ${name}`);
      }
      if (isZipEntrySymlink(os, mode)) {
        throw new Error(`Unsafe archive symlink entry rejected: ${name}`);
      }
    }

    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error(`Unsupported ZIP64 entry size rejected: ${name}`);
    }
    if (uncompressedSize > limits.maxEntryBytes) {
      throw new Error(`Archive entry exceeds size limit (${limits.maxEntryBytes} bytes): ${name}`);
    }
    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > limits.maxTotalBytes) {
      throw new Error(`Archive exceeds maximum expanded size limit (${limits.maxTotalBytes} bytes).`);
    }
    checkCompressionRatio(name, uncompressedSize, compressedSize, limits.maxRatio);

    const entry: ZipCentralDirEntry = {
      name,
      rawName,
      utf8Flag,
      validName,
      os,
      mode,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    };
    const existing = result.get(name);
    if (!existing || validName || !existing.validName) {
      result.set(name, entry);
    }
    onEntry?.(entry);
    cursor = nameEnd + extraLen + commentLen;
  }

  return result;
}

function detectManifestEntryFromCentralDir(
  cdEntries: Map<string, ZipCentralDirEntry>,
  allowImportFormat: boolean,
): { manifestRawName: string; wrapperPrefix: string; formatKind: "transfer" | "import" } {
  if (cdEntries.has(OPENBOT_TRANSFER_MANIFEST)) {
    return { manifestRawName: OPENBOT_TRANSFER_MANIFEST, wrapperPrefix: "", formatKind: "transfer" };
  }
  if (allowImportFormat && cdEntries.has(OPENBOT_IMPORT_MANIFEST)) {
    return { manifestRawName: OPENBOT_IMPORT_MANIFEST, wrapperPrefix: "", formatKind: "import" };
  }

  const nonEmptyKeys = [...cdEntries.keys()].filter((k) => k.replace(/\/+$/, "").length > 0);
  const topSegments = [...new Set(nonEmptyKeys.map((k) => k.split("/")[0]!))].filter(
    (seg) => seg !== "__MACOSX",
  );
  if (topSegments.length === 1) {
    const prefix = `${topSegments[0]!}/`;
    if (cdEntries.has(`${prefix}${OPENBOT_TRANSFER_MANIFEST}`)) {
      return {
        manifestRawName: `${prefix}${OPENBOT_TRANSFER_MANIFEST}`,
        wrapperPrefix: prefix,
        formatKind: "transfer",
      };
    }
    if (allowImportFormat && cdEntries.has(`${prefix}${OPENBOT_IMPORT_MANIFEST}`)) {
      return {
        manifestRawName: `${prefix}${OPENBOT_IMPORT_MANIFEST}`,
        wrapperPrefix: prefix,
        formatKind: "import",
      };
    }
  }

  throw new Error(
    allowImportFormat
      ? `Archive is missing ${OPENBOT_TRANSFER_MANIFEST} and ${OPENBOT_IMPORT_MANIFEST}`
      : `Archive is missing ${OPENBOT_TRANSFER_MANIFEST}`,
  );
}

/**
 * Builds the canonical lossless JSON object for `openbot/agent.json` from an OpenBot export
 * agent record, excluding `history`, inline avatar binary data, and all `preferences` but the
 * settings that limit the agent.
 */
export function buildCanonicalOpenBotAgentRecord(rawAgent: RawTransferAgent): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...rawAgent };
  delete copy.history;
  const limits = readExportLimits(copy.preferences);
  if (limits) copy.preferences = limits;
  else delete copy.preferences;
  if (typeof copy.avatar === "string" && copy.avatar.startsWith("data:")) {
    copy.avatar = null;
  }
  return canonicalizeJsonValue(copy) as Record<string, unknown>;
}

export function serializeCanonicalOpenBotAgentRecord(rawAgent: RawTransferAgent): Uint8Array {
  return new TextEncoder().encode(stringifyCanonicalJson(buildCanonicalOpenBotAgentRecord(rawAgent)));
}

export function mapTransferRoutinesToMetadata(agent: RawTransferAgent): RoutineMetadata[] {
  const routinesMeta: RoutineMetadata[] = [];
  for (const r of agent.routines ?? []) {
    if (!r.name || !r.instruction) continue;
    routinesMeta.push({
      name: r.name,
      instruction: r.instruction,
      active: r.active === true,
      timezone: r.timezone ?? null,
      schedule: r.schedule,
    });
  }
  for (const r of agent.oneTimeRoutines ?? []) {
    if (!r.name || !r.instruction) continue;
    const scheduledAt = r.at ?? r.runAt ?? r.scheduledAt ?? r.scheduledFor;
    const schedule =
      r.schedule && typeof r.schedule === "object"
        ? r.schedule
        : scheduledAt
          ? { kind: "once", at: scheduledAt }
          : { kind: "once" };
    routinesMeta.push({
      name: r.name,
      instruction: r.instruction,
      active: r.active === true,
      timezone: r.timezone ?? null,
      schedule,
    });
  }
  for (const r of agent.webhookRoutines ?? []) {
    if (!r.name || !r.instruction) continue;
    routinesMeta.push({
      name: r.name,
      instruction: r.instruction,
      active: r.active === true,
      timezone: r.timezone ?? null,
      schedule: {
        kind: "webhook",
        ...(r.eventType !== undefined ? { eventType: r.eventType } : {}),
        ...(r.filters !== undefined ? { filters: r.filters } : {}),
      },
    });
  }
  return routinesMeta;
}

export interface ParsedOpenBotZip {
  formatKind: "transfer" | "import";
  manifest: RawTransferManifest;
  selectedAgents: RawTransferAgent[];
  /** Unwrapped relative paths -> decompressed bytes (ONLY selected agents' skills/workspace/files/avatar). */
  files: Map<string, Uint8Array>;
  /** Unwrapped relative paths -> central directory mode info. */
  cdModes: Map<string, ZipCentralDirEntry>;
  /** Unwrapped relative paths present in CD (without decompressing ignored sections). */
  cdPaths: string[];
  /** Per-agent hard-denied entries detected in CD without decompression. */
  deniedByAgent: Map<string, SkippedEntry[]>;
}

const UTF8_DECODER_LOOSE = new TextDecoder("utf-8", { fatal: false });
const MACOSX_PREFIX_BUF = Buffer.from("__MACOSX/", "utf8");

/** Matches what fflate puts in `file.name`: UTF-8 when bit 11 is set, raw latin1 otherwise. */
function fflateExpectedName(entry: ZipCentralDirEntry): string {
  return entry.utf8Flag
    ? UTF8_DECODER_LOOSE.decode(entry.rawName)
    : Buffer.from(entry.rawName.buffer, entry.rawName.byteOffset, entry.rawName.byteLength).toString("latin1");
}

function unzipSelectedEntries(
  zipBytes: Uint8Array,
  allEntries: readonly ZipCentralDirEntry[],
  wanted: ReadonlySet<ZipCentralDirEntry>,
  initialBytes: number,
  options: { maxEntryBytes: number; maxTotalBytes: number; maxRatio: number; entryLabel: string },
): Map<ZipCentralDirEntry, Uint8Array> {
  const result = new Map<ZipCentralDirEntry, Uint8Array>();
  let declaredTotal = initialBytes;
  let actualTotal = initialBytes;

  for (const flag of [true, false]) {
    const byFflateName = new Map<string, ZipCentralDirEntry>();
    for (const entry of wanted) {
      if (entry.utf8Flag === flag) {
        byFflateName.set(fflateExpectedName(entry), entry);
      }
    }
    if (byFflateName.size === 0) continue;

    let idx = 0;
    const unzipped = unzipSync(zipBytes, {
      filter: (file) => {
        const entry = allEntries[idx++];
        if (!entry || file.name !== fflateExpectedName(entry)) {
          throw new Error("Invalid ZIP archive: central directory entry mismatch.");
        }
        if (entry.utf8Flag !== flag || !wanted.has(entry)) return false;
        if (file.originalSize > options.maxEntryBytes) {
          throw new Error(`${options.entryLabel} exceeds size limit (${options.maxEntryBytes} bytes): ${entry.name}`);
        }
        declaredTotal += file.originalSize;
        if (declaredTotal > options.maxTotalBytes) {
          throw new Error(`Archive exceeds maximum expanded size limit (${options.maxTotalBytes} bytes).`);
        }
        checkCompressionRatio(entry.name, file.originalSize, entry.compressedSize, options.maxRatio);
        return true;
      },
    });

    for (const [ffName, bytes] of Object.entries(unzipped)) {
      const entry = byFflateName.get(ffName);
      if (!entry) {
        throw new Error("Invalid ZIP archive: unexpected extracted entry.");
      }
      if (bytes.byteLength > options.maxEntryBytes) {
        throw new Error(`${options.entryLabel} exceeds size limit (${options.maxEntryBytes} bytes): ${entry.name}`);
      }
      actualTotal += bytes.byteLength;
      if (actualTotal > options.maxTotalBytes) {
        throw new Error(`Archive exceeds maximum expanded size limit (${options.maxTotalBytes} bytes).`);
      }
      checkCompressionRatio(entry.name, bytes.byteLength, entry.compressedSize, options.maxRatio);
      result.set(entry, bytes);
    }
  }

  return result;
}

/** Finds the first invalid-UTF-8 segment of `relRaw`, returning its folder prefix if it is not the last segment. */
function findFirstInvalidFolderPrefix(relRaw: Uint8Array): Uint8Array | null {
  let start = 0;
  for (let i = 0; i <= relRaw.length; i++) {
    if (i === relRaw.length || relRaw[i] === 0x2f) {
      if (i > start && !isValidUtf8(relRaw.subarray(start, i))) {
        return i < relRaw.length ? relRaw.subarray(0, i) : null;
      }
      start = i + 1;
    }
  }
  return null;
}

/**
 * Safely and selectively reads an OpenBot Transfer (or Import) ZIP archive.
 * Never decompresses `settings`, `shared`, `sharedSkills`, `signedIn`, `channels`,
 * `serverIdentity`, `serverPreferences`, `memberPreferences`, `exporter`, `history`,
 * chat history files, non-selected agents, or hard-denied secret paths.
 */
export function readOpenBotZipSelectively(
  zipBytes: Uint8Array,
  options?: {
    agentKey?: string;
    allowImportFormat?: boolean;
    allowAvatar?: boolean;
    allowNonWorkspaceFilesPrefix?: boolean;
    manifestOnly?: boolean;
  },
): ParsedOpenBotZip {
  const allowImportFormat = options?.allowImportFormat ?? false;
  const allowAvatar = options?.allowAvatar ?? false;
  const allowNonWorkspaceFilesPrefix = options?.allowNonWorkspaceFilesPrefix ?? false;
  const manifestOnly = options?.manifestOnly ?? false;

  const allEntries: ZipCentralDirEntry[] = [];
  const cdEntries = inspectZipCentralDirectory(zipBytes, DEFAULT_ZIP_LIMITS, (entry) => {
    allEntries.push(entry);
  });
  const { manifestRawName, wrapperPrefix, formatKind } = detectManifestEntryFromCentralDir(
    cdEntries,
    allowImportFormat,
  );
  const manifestEntry = cdEntries.get(manifestRawName)!;
  const wrapperSlashIdx = wrapperPrefix ? manifestEntry.rawName.indexOf(0x2f) : -1;
  const wrapperRawPrefix =
    wrapperPrefix && wrapperSlashIdx >= 0 ? manifestEntry.rawName.subarray(0, wrapperSlashIdx + 1) : new Uint8Array(0);

  // Pass 1: decompress ONLY the manifest file
  const manifestMap = unzipSelectedEntries(zipBytes, allEntries, new Set([manifestEntry]), 0, {
    maxEntryBytes: OPENBOT_MAX_ZIP_ENTRY_BYTES,
    maxTotalBytes: OPENBOT_MAX_ZIP_TOTAL_BYTES,
    maxRatio: OPENBOT_MAX_ZIP_RATIO,
    entryLabel: "Manifest",
  });

  const manifestBytes = manifestMap.get(manifestEntry);
  if (!manifestBytes) {
    throw new Error(`Failed to read ${manifestRawName} from archive.`);
  }
  const manifestTotalBytes = manifestBytes.byteLength;

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const rawManifest = JSON.parse(decoder.decode(manifestBytes)) as RawTransferManifest;
  if (formatKind === "transfer") {
    if (rawManifest.format !== OPENBOT_TRANSFER_FORMAT || rawManifest.version !== OPENBOT_TRANSFER_VERSION) {
      throw new Error(`Unsupported OpenBot transfer manifest: ${String(rawManifest.format)}@${String(rawManifest.version)}`);
    }
  } else {
    if (rawManifest.format !== OPENBOT_IMPORT_FORMAT || rawManifest.version !== OPENBOT_IMPORT_VERSION) {
      throw new Error(`Unsupported OpenBot import manifest: ${String(rawManifest.format)}@${String(rawManifest.version)}`);
    }
  }

  const allAgents = Array.isArray(rawManifest.agents) ? rawManifest.agents : [];
  const selectedAgents = options?.agentKey
    ? allAgents.filter((a) => a.key === options.agentKey)
    : allAgents;

  if (options?.agentKey && selectedAgents.length === 0) {
    throw new Error(`Agent key "${options.agentKey}" not found in OpenBot archive.`);
  }
  if (selectedAgents.length === 0 && !options?.agentKey && allowImportFormat) {
    throw new Error("No agents found in OpenBot archive.");
  }

  // Build exact allowed entry predicates for Pass 2
  const allowedByRel = new Map<string, ZipCentralDirEntry>();
  const deniedByAgent = new Map<string, SkippedEntry[]>();
  const cdModes = new Map<string, ZipCentralDirEntry>();
  const cdPaths: string[] = [];
  const validRepoPaths: string[] = [];
  const unwrappedFiles: Array<{ entry: ZipCentralDirEntry; relRaw: Uint8Array; rel: string; relValid: boolean }> = [];

  for (const cdEntry of allEntries) {
    const rawBuf = Buffer.from(cdEntry.rawName.buffer, cdEntry.rawName.byteOffset, cdEntry.rawName.byteLength);
    if (wrapperRawPrefix.length > 0) {
      if (rawBuf.length < wrapperRawPrefix.length || !rawBuf.subarray(0, wrapperRawPrefix.length).equals(wrapperRawPrefix)) {
        continue;
      }
    }
    const relRaw = wrapperRawPrefix.length > 0 ? cdEntry.rawName.subarray(wrapperRawPrefix.length) : cdEntry.rawName;
    const rel = cdEntry.name.slice(wrapperPrefix.length);
    const relValid = isValidUtf8(relRaw);
    if (relValid) {
      validRepoPaths.push(rel);
    }
    if (rawBuf.length >= MACOSX_PREFIX_BUF.length && rawBuf.subarray(0, MACOSX_PREFIX_BUF.length).equals(MACOSX_PREFIX_BUF)) {
      continue;
    }
    if (!rel || rel.endsWith("/")) continue;
    cdPaths.push(rel);
    if (relValid || !cdModes.has(rel)) {
      cdModes.set(rel, cdEntry);
    }
    unwrappedFiles.push({ entry: cdEntry, relRaw, rel, relValid });
  }

  // Directory entries count too: an empty `.git/` still marks a repository.
  const repositoryRoots = findRepositoryRoots(validRepoPaths);

  for (const agent of selectedAgents) {
    const key = agent.key;
    if (!key || isUnsafeRelativePath(key)) continue;
    const agentDenied: SkippedEntry[] = [];
    const skillsPrefix = `agents/${key}/skills/`;
    const workspacePrefix = `agents/${key}/workspace/`;
    const declaredFilesPrefix =
      allowNonWorkspaceFilesPrefix && agent.files ? `${agent.files.replace(/\/+$/, "")}/` : null;
    const avatarPath = allowAvatar && agent.avatar ? agent.avatar.replace(/^\/+/, "") : null;

    // A nested repository is one below the workspace root, or at or below the skills root.
    // The workspace itself may be a repository.
    const nestedRoots = repositoryRoots.filter(
      (root) =>
        `${root}/`.startsWith(skillsPrefix) ||
        (root.startsWith(workspacePrefix) && root.length > workspacePrefix.length) ||
        (declaredFilesPrefix !== null &&
          root.startsWith(declaredFilesPrefix) &&
          root.length > declaredFilesPrefix.length),
    );
    const reportedRoots = new Set<string>();
    const reportedInvalidFolders = new Set<string>();

    for (const { entry: cdEntry, relRaw, rel, relValid } of unwrappedFiles) {
      if (isIgnoredArchivePath(rel)) continue;

      const isSkill = rel.startsWith(skillsPrefix);
      const isWorkspace = rel.startsWith(workspacePrefix);
      const isDeclaredFile = Boolean(declaredFilesPrefix && rel.startsWith(declaredFilesPrefix));
      const isAvatar = Boolean(avatarPath && relValid && rel === avatarPath);

      if (!isSkill && !isWorkspace && !isDeclaredFile && !isAvatar) {
        continue;
      }

      const nestedRoot = nestedRoots.find((root) => rel.startsWith(`${root}/`));
      if (nestedRoot !== undefined) {
        const rootPrefix = [skillsPrefix, workspacePrefix, declaredFilesPrefix].find(
          (prefix) => prefix && nestedRoot.startsWith(prefix),
        );
        const excludedAnyway = getOpenBotExclusionReason(
          nestedRoot.slice(rootPrefix?.length ?? 0),
          rootPrefix === skillsPrefix ? "skills" : "workspace",
        );
        if (!reportedRoots.has(nestedRoot) && !isDotSecretsPath(nestedRoot)) {
          reportedRoots.add(nestedRoot);
          agentDenied.push({
            path: nestedRoot,
            reason: "excluded_by_adapter",
            detail: excludedAnyway ?? NESTED_REPOSITORY_DETAIL,
          });
        }
        continue;
      }

      const subRel = isSkill
        ? rel.slice(skillsPrefix.length)
        : isWorkspace
          ? rel.slice(workspacePrefix.length)
          : isDeclaredFile
            ? rel.slice(declaredFilesPrefix!.length)
            : rel;
      const hardDeny =
        getOpenBotExclusionReason(subRel, isSkill ? "skills" : "workspace") ??
        isHardBlockedFilePath(rel) ??
        isOpenBotUnsafeArchivePath(subRel);
      if (hardDeny) {
        if (!isDotSecretsPath(rel)) {
          agentDenied.push({
            path: rel,
            reason: "excluded_by_adapter",
            detail: relValid ? hardDeny : `${hardDeny}${NOT_UTF8_NAME_NOTE}`,
          });
        }
        continue;
      }

      if (!relValid) {
        const invalidFolderRaw = findFirstInvalidFolderPrefix(relRaw);
        if (invalidFolderRaw) {
          const folderKey = Buffer.from(
            invalidFolderRaw.buffer,
            invalidFolderRaw.byteOffset,
            invalidFolderRaw.byteLength,
          ).toString("hex");
          if (!reportedInvalidFolders.has(folderKey)) {
            reportedInvalidFolders.add(folderKey);
            agentDenied.push({
              path: UTF8_DECODER_LOOSE.decode(invalidFolderRaw),
              reason: "excluded_by_adapter",
              detail: NOT_UTF8_FOLDER_DETAIL,
            });
          }
        } else {
          agentDenied.push({
            path: rel,
            reason: "excluded_by_adapter",
            detail: NOT_UTF8_NAME_DETAIL,
          });
        }
        continue;
      }

      allowedByRel.set(rel, cdEntry);
    }

    if (agentDenied.length > 0) {
      deniedByAgent.set(key, agentDenied);
    }
  }

  const files = new Map<string, Uint8Array>();
  if (!manifestOnly && allowedByRel.size > 0) {
    const wanted = new Set(allowedByRel.values());
    const unzippedFiles = unzipSelectedEntries(zipBytes, allEntries, wanted, manifestTotalBytes, {
      maxEntryBytes: OPENBOT_MAX_ZIP_ENTRY_BYTES,
      maxTotalBytes: OPENBOT_MAX_ZIP_TOTAL_BYTES,
      maxRatio: OPENBOT_MAX_ZIP_RATIO,
      entryLabel: "Archive entry",
    });
    for (const [rel, entry] of allowedByRel.entries()) {
      const bytes = unzippedFiles.get(entry);
      if (bytes) files.set(rel, bytes);
    }
  }

  return {
    formatKind,
    manifest: rawManifest,
    selectedAgents,
    files,
    cdModes,
    cdPaths,
    deniedByAgent,
  };
}

export function guessOpenBotExportMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".md")) return "text/markdown";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "text/yaml";
  return "text/plain";
}

export function isNonBinaryText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function normalizeBundleRel(p: string): string {
  return normalizeBundleRelativePath(p);
}
