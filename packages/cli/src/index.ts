import {
  AgentIdentityRegistry,
  assertPathInsideRoot,
  assertSafeWorkspaceDestination,
  buildBundle,
  bundleSourceOf,
  createFileInsideRoot,
  decodeBundleZip,
  encodeBundleZip,
  findNameClashes,
  isAllowedExecutableWorkspacePath,
  isNameSkip,
  isOpenClawJobsFile,
  isReservedRestorePath,
  isUnsafeRelativePath,
  OPENCLAW_JOBS_BUNDLE_PATH,
  openClawJobsNotReadReason,
  quarantinedFilesRefusalMessage,
  readOpenClawJobs,
  LocalSnapshotStore,
  nameOnDisk,
  normalizeBundleRelativePath,
  parseManifest,
  readBundleDirectory,
  removeFileInsideRootIfUnchanged,
  resolveWorkspaceDestination,
  sha256Hex,
  verifyBundlePayload,
  withoutUntrustedFiles,
  WriteLedger,
  writeBundleDirectory,
  writeFileAtomicFromChunks,
  type BundleManifest,
  type BundlePayload,
  type CollectedCandidateFile,
  type CollectionResult,
  type DirectoryListings,
  type DiscoveredAgent,
  type DiskNameCheck,
  type FileSlot,
  type MigrationCompatibilityReport,
  type RuntimeAdapter,
  type RuntimeKind,
  type SkipReason,
  type SnapshotStatus,
  type TrustState,
  type AgentDiscoverySource,
} from "@arbory/core";
import {
  exportFromBuzzPersonaPack,
  exportFromBuzzRelay,
  importBundleToBuzzPack,
  publishToBuzzRelay,
  streamBuzzPack,
  writeBuzzPackStream,
  type BuzzRelayPublishResult,
} from "@arbory/adapter-buzz";
import {
  BLOB_CHECK_BATCH,
  commitTimeoutMs,
  fetchWhileMoving,
  hostStatusPaths,
  uploadTimeoutMs,
} from "./cloud-limits.js";
import {
  copyHoldsExport,
  copyUsesConnection,
  OPENBOT_CONNECTION_PATH,
  readOpenBotConnectionKey,
  resolveOpenBotMcpDir,
  type OpenBotConnectionState,
  exportFromOpenBotWorkspace,
  exportFromOpenBotZip,
  getOpenBotAllowlistedWatchRoots,
  isAllowlistedOpenBotWatchRelPath,
  OPENBOT_STAGE_B_APPLY_ERROR,
  streamOpenBotZip,
  toOpenBotKey,
} from "@arbory/adapter-openbot";
import type { OpenClawAdapter } from "@arbory/adapter-openclaw";
import {
  RuntimeRegistry,
  detectUnsupportedRuntimeInstallations,
  formatNoAgentsMessage,
  formatUnknownAgentMessage,
  formatUnsupportedRuntimeMessage,
  type DetectedUnsupportedRuntime,
  type LiveRuntimeKind,
  type RuntimeRegistryOptions,
} from "./runtime-registry.js";
import {
  AGENT_NOT_ACCEPTED_MESSAGE,
  AgentNotAcceptedError,
  buildMachineScanPayload,
  classifySyncErrorReason,
  computeScanAgentCoverage,
  computeScanAgentStats,
  describeHeldBackItem,
  exportDay,
  describeIncluded,
  describeNotCopied,
  describePartialCopy,
  DISCOVERY_STATE_MESSAGES,
  formatAgentCoverageSummary,
  formatKeptCoverageSummary,
  formatUnconfirmedBackup,
  formatDeclinedAgentMessage,
  formatHeldBackReport,
  formatNameSkips,
  formatSkippedSummary,
  isPartialCoverage,
  jsonSafePath,
  openClawJobsNotReadLine,
  sanitizeDisplayName,
  sanitizeStateMessage,
  type CoverageStatus,
  type DiscoveryDecision,
  type DiscoveryReasonCode,
  type DiscoveryStateUpdatePayload,
  type DiscoverySyncState,
  type MachineDecisionEntry,
  type MachineScanDiscoveryEntry,
  type MachineScanRequest,
  type MachineScanResponse,
  type ScanAgentCoverage,
  type ScanAgentEntry,
  type ScanAgentStats,
  type ScanCategoryStat,
} from "./scan-protocol.js";
import {
  containsSecret,
  safeHostLabel,
  UNSAFE_DISPLAY_CHARS_RE,
  withSafeDisplayName,
  SECRET_NAME_NOTICE,
} from "./outbound.js";
import {
  BlockError,
  blockSink,
  displayFields,
  displayLine,
  escapeUnsafeChar,
  lineSink,
} from "./display.js";
import {
  collectionOfBundle,
  agentWord,
  formatConflict,
  formatKeptForExport,
  formatNewerInArbory,
  formatPlatformName,
  formatReplacing,
  judgeExportCopy,
  readCopyItems,
  type ConflictCause,
  type CopyVerdict,
} from "./kept-copy.js";
import { isSecretPath, shownPath, suggestCommand } from "./cli-command.js";
import {
  clearAllowedEditPermissions,
  decideRemoteEdits,
  getEditPermissionsLockPath,
  getEditPermissionsPath,
  loadEditPermissions,
  pairingIdOf,
  PERMISSIONS_UNREADABLE_WARNING,
  readEditPermissionRecords,
  withEditPermissionsLock,
  writeEditPermissions,
  type EditPermissionDecisionEntry,
  type EditPermissionEntry,
  type EditPermissionsState,
  type RemoteEditsDecision,
  type RemoteEditsReason,
} from "./edit-permission.js";
import {
  anyPendingNotePassesGate,
  canTakeNotes,
  fetchNoteConfirmationsHttp,
  hasNoteCandidate,
  isNotePath,
  isPathAbsentLstat,
  mayRemoveNote,
  mayWriteNote,
  parseNoteConfirmations,
  type NoteConfirmations,
  type NoteConfirmationsFetchResult,
} from "./accepted-notes.js";
import { fetchSafeRead } from "./safe-reads.js";
import {
  addKnownNotes,
  getKnownNotesPath,
  loadKnownNotes,
  removeKnownNote,
  reserveKnownNote,
  type KnownNotesState,
} from "./known-notes.js";
import {
  openBotLossLine,
  openBotStatusLines,
  scanConnectionState,
  openOpenBotSession,
  refreshOpenBotAgent,
  type OpenBotSession,
  type RefreshedAgent,
} from "./openbot-refresh.js";
import {
  formatSecretFindings,
  isHardBlockedFilePath,
  scanCandidateBytes,
  scanCollection,
  type ScanCollectionOutcome,
  type SecretFinding,
} from "@arbory/scanner";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unwatchFile,
  watch,
  watchFile,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Safe Markdown files eligible for automatic sync-back when remote edits are allowed for an agent
 * (never MEMORY/USER/daily logs, scripts, or notes — notes require explicit API confirmation).
 */
export const SAFE_REMOTE_EDIT_PATTERNS: ReadonlySet<string> = new Set([
  "AGENTS.md",
  "SOUL.md",
  "BOOT.md",
  "IDENTITY.md",
]);

const AUTO_SYNC_SKILL_MD_RE = /^(?:\.[Aa][Gg][Ee][Nn][Tt][Ss]\/)?[Ss][Kk][Ii][Ll][Ll][Ss]\/.+\/SKILL\.md$/;

function isAutoSyncSafePersonaPath(normalizedPath: string): boolean {
  if (!normalizedPath.endsWith(".persona.md")) return false;
  const segments = normalizedPath.split("/");
  const fileName = segments[segments.length - 1] ?? "";
  if (fileName.length <= ".persona.md".length || fileName.startsWith(".")) return false;
  const dirs = segments.slice(0, -1);
  const insideAgentsSkills = dirs.length >= 2 && dirs[0] === ".agents" && dirs[1] === "skills";
  const startIdx = insideAgentsSkills ? 2 : 0;
  for (let i = startIdx; i < dirs.length; i++) {
    if (dirs[i]!.startsWith(".")) return false;
  }
  return true;
}

export function isAutoSyncSafeRemoteEdit(runtimePath: string, executable: boolean): boolean {
  if (executable) return false;
  if (isUnsafeRelativePath(runtimePath)) return false;
  if (isReservedRestorePath(runtimePath)) return false;
  if (SAFE_REMOTE_EDIT_PATTERNS.has(runtimePath)) return true;
  const normalized = runtimePath.normalize("NFC");
  if (AUTO_SYNC_SKILL_MD_RE.test(normalized)) return true;
  if (isAutoSyncSafePersonaPath(normalized)) return true;
  return false;
}

function assertSafeRemoteWorkspaceEntries(
  bundle: BundlePayload,
  wsRoot: string,
  action: "apply" | "preview",
): void {
  for (const remoteEntry of bundle.manifest.files) {
    if (!remoteEntry.bundle_path.startsWith("workspace/")) continue;
    const relPath = normalizeBundleRelativePath(remoteEntry.bundle_path.slice("workspace/".length));
    assertSafeWorkspaceDestination(wsRoot, relPath, {
      executable: remoteEntry.executable,
      followLeaf: false,
      action,
    });
    assertPathInsideRoot(wsRoot, relPath);
  }
}

export function loadBundleAuto(bundlePath: string): BundlePayload {
  const abs = resolve(bundlePath);
  if (!existsSync(abs)) {
    throw new Error(`Bundle path does not exist: ${shownPath(abs)}`);
  }
  const st = statSync(abs);
  if (st.isDirectory()) {
    return readBundleDirectory(abs);
  }
  return decodeBundleZip(new Uint8Array(readFileSync(abs)));
}

export function saveBundleAuto(
  bundle: BundlePayload,
  outPath: string,
  options?: { onWarning?: (message: string) => void },
): void {
  const abs = resolve(outPath);
  if (abs.endsWith(".zip")) {
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    writeFileSync(abs, encodeBundleZip(bundle), { mode: 0o600 });
  } else {
    writeBundleDirectory(bundle, abs, options?.onWarning ? { onWarning: options.onWarning } : undefined);
  }
}

export interface ExportCommandParams {
  from: RuntimeKind;
  sourcePath?: string;
  stateDir?: string;
  openbotRoot?: string;
  outPath?: string;
  agentKey?: string;
  engramsPath?: string;
  allowlistHashes?: ReadonlySet<string>;
  arboryHome?: string;
  identityRegistry?: AgentIdentityRegistry;
  relayUrl?: string;
  ownerSecretKeyHex?: string;
  agentPubkeyHex?: string;
  onWarning?: (message: string) => void;
}

export async function runExport(params: ExportCommandParams): Promise<{
  bundle: BundlePayload;
  warnings: string[];
  /** Notes about the skills that are never copied. */
  notes: string[];
}> {
  knowOpenBotKey();
  const registry =
    params.identityRegistry ??
    new AgentIdentityRegistry(join(getArboryHome(params.arboryHome), "identities.json"));
  let collection: CollectionResult;
  let agentUid: string;

  if (params.from === "openclaw") {
    const discoveryStateDir = params.stateDir ?? params.sourcePath;
    if (!discoveryStateDir && !params.agentKey) {
      throw new Error("OpenClaw export requires sourcePath or agentKey.");
    }
    const runtimeRegistry = new RuntimeRegistry({
      stateDir: discoveryStateDir,
      openbotRoot: params.openbotRoot,
      arboryHome: params.arboryHome,
      identityRegistry: registry,
    });
    const adapter = runtimeRegistry.getAdapter("openclaw");
    const discovered = await adapter.discover({ stateDir: discoveryStateDir });
    const target = params.agentKey
      ? runtimeRegistry.matchSelector(discovered, params.agentKey)[0]
      : discovered[0];
    if (!target) {
      if (!params.sourcePath) {
        throw new Error(`Agent not found: ${params.agentKey ?? "(default)"}`);
      }
      // Fallback: treat sourcePath directly as an OpenClaw workspace directory
      const runtimeAgentId = params.agentKey ?? "main";
      const resolvedSource = resolve(params.sourcePath);
      const idRec = registry.resolveOrCreate({
        runtime: "openclaw",
        runtime_agent_id: runtimeAgentId,
        workspace_path: resolvedSource,
      });
      agentUid = idRec.agent_uid;
      const fallbackAgent: DiscoveredAgent = {
        agent_uid: agentUid,
        runtime: "openclaw",
        runtime_agent_id: runtimeAgentId,
        display_name: runtimeAgentId,
        workspace_path: resolvedSource,
        warnings: [],
      };
      collection = await adapter.collect(fallbackAgent, { stateDir: params.stateDir });
    } else {
      agentUid = target.agent_uid;
      collection = await adapter.collect(target, { stateDir: discoveryStateDir });
    }
  } else if (params.from === "openbot") {
    if (!params.sourcePath && params.agentKey) {
      const runtimeRegistry = new RuntimeRegistry({
        stateDir: params.stateDir,
        openbotRoot: params.openbotRoot,
        arboryHome: params.arboryHome,
        identityRegistry: registry,
      });
      const discovered = await runtimeRegistry.discoverAll({ runtime: "openbot" });
      const target = runtimeRegistry.matchSelector(discovered, params.agentKey)[0];
      if (!target) {
        throw new Error(`Agent not found: ${params.agentKey}`);
      }
      agentUid = target.agent_uid;
      collection = await runtimeRegistry.getAdapter("openbot").collect(target);
    } else {
      if (!params.sourcePath) {
        throw new Error("OpenBot export requires sourcePath.");
      }
      const abs = resolve(params.sourcePath);
      if (statSync(abs).isDirectory()) {
        collection = exportFromOpenBotWorkspace(abs, params.agentKey);
      } else {
        const results = exportFromOpenBotZip(new Uint8Array(readFileSync(abs)), { agentKey: params.agentKey });
        collection = results[0]!;
      }
      const runtimeAgentId =
        collection.source.runtime_agent_id ?? collection.agent.name ?? params.agentKey ?? "agent";
      agentUid = registry.resolveOrCreate({
        runtime: "openbot",
        runtime_agent_id: runtimeAgentId,
        workspace_path: abs,
      }).agent_uid;
    }
  } else if (params.from === "buzz") {
    if (params.relayUrl) {
      if (!params.ownerSecretKeyHex || !params.agentPubkeyHex) {
        throw new Error("Buzz relay export requires ownerSecretKeyHex and agentPubkeyHex.");
      }
      collection = await exportFromBuzzRelay({
        relayUrl: params.relayUrl,
        ownerSecretKeyHex: params.ownerSecretKeyHex,
        agentPubkeyHex: params.agentPubkeyHex,
        personaSlug: params.agentKey,
      });
      const runtimeAgentId =
        collection.source.runtime_agent_id ?? collection.agent.name ?? params.agentKey ?? "agent";
      const workspacePath = params.sourcePath
        ? resolve(params.sourcePath)
        : `/${params.relayUrl.replace(/[^a-zA-Z0-9._-]+/g, "_")}/${params.agentPubkeyHex}`;
      agentUid = registry.resolveOrCreate({
        runtime: "buzz",
        runtime_agent_id: runtimeAgentId,
        workspace_path: workspacePath,
      }).agent_uid;
    } else {
      if (!params.sourcePath) {
        throw new Error("Buzz export requires sourcePath (or relayUrl).");
      }
      const results = exportFromBuzzPersonaPack(params.sourcePath, {
        personaName: params.agentKey,
        engramsJsonlPath: params.engramsPath,
      });
      collection = results[0]!;
      const runtimeAgentId =
        collection.source.runtime_agent_id ?? collection.agent.name ?? params.agentKey ?? "agent";
      agentUid = registry.resolveOrCreate({
        runtime: "buzz",
        runtime_agent_id: runtimeAgentId,
        workspace_path: resolve(params.sourcePath),
      }).agent_uid;
    }
  } else {
    throw new Error(`Unsupported export source runtime: ${params.from}`);
  }

  // Mandatory client-side secret scan BEFORE writing bundle
  const scan = scanCollection(collection, {
    mode: "strict",
    allowlist_hashes: params.allowlistHashes,
  });
  if (scan.blocked) {
    throw new BlockError(formatSecretFindings(displayFields(scan.findings)));
  }

  const bundle = buildBundle({
    agent_uid: agentUid,
    status: scan.status,
    actor: { kind: "migration" },
    message: `Exported from ${params.from}`,
    collection: scan.collection,
  });

  if (params.outPath) {
    saveBundleAuto(bundle, params.outPath, params.onWarning ? { onWarning: params.onWarning } : undefined);
  }
  const check = verifyBundlePayload(bundle);
  return {
    bundle,
    notes: [...describeNotCopied(collection), ...formatNameSkips(collection.skipped)],
    warnings: check.warnings,
  };
}

export interface ImportCommandParams {
  to: RuntimeKind;
  bundlePath?: string;
  bundle?: BundlePayload;
  outPath?: string;
  force?: boolean;
  noReplace?: boolean;
  allowQuarantined?: boolean;
  existingAgentId?: string;
  arboryHome?: string;
  identityRegistry?: AgentIdentityRegistry;
  relayUrl?: string;
  ownerSecretKeyHex?: string;
  agentSecretKeyHex?: string;
  signal?: AbortSignal;
  now?: Date;
  onWarning?: (message: string) => void;
}

export interface ImportCommandResult {
  report: MigrationCompatibilityReport;
  outPath: string;
  backup_path?: string;
  relayResult?: BuzzRelayPublishResult;
}

/** The agent name that a converted copy uses. The name in the manifest can come from an untrusted file. */
function copyAgentName(bundle: BundlePayload): string {
  const { agent } = withoutUntrustedFiles(bundle.manifest).manifest;
  return agent.name || agent.display_name;
}

export function resolveOpenBotZipPath(outPath: string, bundle: BundlePayload): string {
  const absOut = resolve(outPath);
  if (absOut.endsWith(".zip")) return absOut;
  const safeName = toOpenBotKey(copyAgentName(bundle) || "agent");
  const filename = `${safeName}-openbot-import.zip`;
  if (existsSync(absOut)) {
    return assertPathInsideRoot(absOut, filename);
  }
  const candidate = resolve(absOut, filename);
  const rel = relative(absOut, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Resolved OpenBot archive path escapes output directory: ${filename}`);
  }
  return candidate;
}

function updateCopyIdentityIfTracked(params: {
  runtime: "openbot" | "buzz";
  outPath: string;
  bundle: BundlePayload;
  arboryHome?: string;
  identityRegistry?: AgentIdentityRegistry;
}): void {
  if (params.bundle.manifest.source.runtime === params.runtime) return;
  const registry =
    params.identityRegistry ??
    new AgentIdentityRegistry(join(getArboryHome(params.arboryHome), "identities.json"));
  const canonical = resolve(params.outPath);
  const existing = registry
    .list()
    .find((r) => r.runtime === params.runtime && r.canonical_workspace === canonical);
  if (!existing) return;
  const runtimeAgentId = copyAgentName(params.bundle) || existing.runtime_agent_id;
  registry.resolveCopyIdentity({
    runtime: params.runtime,
    runtime_agent_id: runtimeAgentId,
    workspace_path: canonical,
    copied_from_uid: params.bundle.manifest.agent_uid,
  });
}

export function resolveRestoreIdentityRegistry(
  registry: AgentIdentityRegistry,
  bundle: BundlePayload,
  targetDir: string,
): AgentIdentityRegistry | undefined {
  // Copies from another runtime always get their own identity, so the original record is safe.
  if (bundle.manifest.source.runtime !== "openclaw") {
    return registry;
  }
  const existing = registry.findByUid(bundle.manifest.agent_uid);
  const absTarget = resolve(targetDir);
  if (
    existing &&
    existing.runtime === "openclaw" &&
    existing.canonical_workspace !== absTarget &&
    existsSync(existing.canonical_workspace)
  ) {
    return undefined;
  }
  return registry;
}

export async function runImport(params: ImportCommandParams): Promise<ImportCommandResult> {
  if ((params.bundle !== undefined) === (params.bundlePath !== undefined)) {
    throw new Error("Import requires exactly one of bundle or bundlePath.");
  }
  const bundle = params.bundle ?? loadBundleAuto(params.bundlePath!);
  const check = verifyBundlePayload(bundle);
  if (!check.valid) {
    throw new Error(`Bundle verification failed: ${check.errors.join("; ")}`);
  }
  if (params.to === "openclaw" && check.quarantined_files.length > 0 && !params.allowQuarantined) {
    throw new Error(quarantinedFilesRefusalMessage("import", check.quarantined_files));
  }
  const noteAllowQuarantinedIgnored = (report: MigrationCompatibilityReport): void => {
    if (params.allowQuarantined && check.quarantined_files.length > 0) {
      report.warnings.push(
        "--allow-quarantined works only for OpenClaw targets. Quarantined files were still left out of this copy.",
      );
    }
  };

  if (params.to === "openclaw") {
    if (!params.outPath) {
      throw new Error("OpenClaw import requires outPath.");
    }
    const absOut = resolve(params.outPath);
    const arboryHome = getArboryHome(params.arboryHome);
    const registry =
      params.identityRegistry ??
      new AgentIdentityRegistry(join(arboryHome, "identities.json"));
    const restoreRegistry = resolveRestoreIdentityRegistry(registry, bundle, absOut);
    const runtimeRegistry = new RuntimeRegistry({
      env: { ...process.env, ARBORY_HOME: arboryHome },
      arboryHome,
      identityRegistry: restoreRegistry,
    });
    const adapter = runtimeRegistry.getAdapter("openclaw") as OpenClawAdapter;
    const res = await adapter.restore(bundle, {
      target_dir: absOut,
      force: params.force,
      allow_quarantined: params.allowQuarantined,
      existing_agent_id: params.existingAgentId,
      identity_registry: restoreRegistry,
    });
    const report = adapter.buildImportReport(bundle, res);
    if (res.backup_path) {
      report.warnings.push(`Pre-restore backup saved to: ${shownPath(res.backup_path)}`);
    }
    return {
      report,
      outPath: absOut,
      ...(res.backup_path ? { backup_path: res.backup_path } : {}),
    };
  }

  if (params.to === "openbot") {
    if (!params.outPath) {
      throw new Error("OpenBot import requires outPath.");
    }
    const absOut = resolve(params.outPath);
    const streamed = await streamOpenBotZip(bundleSourceOf(bundle), {
      signal: params.signal,
      ...(params.now ? { now: params.now } : {}),
    });
    if (params.onWarning) {
      for (const notice of streamed.limitNotices) {
        params.onWarning(notice);
      }
    }
    const zipPath = resolveOpenBotZipPath(absOut, bundle);
    mkdirSync(dirname(zipPath), { recursive: true, mode: 0o700 });
    const finalZipPath = absOut.endsWith(".zip")
      ? zipPath
      : assertPathInsideRoot(absOut, basename(zipPath));
    await writeFileAtomicFromChunks(finalZipPath, streamed.chunks, {
      mode: 0o600,
      signal: params.signal,
      noReplace: params.noReplace,
    });
    updateCopyIdentityIfTracked({
      runtime: "openbot",
      outPath: finalZipPath,
      bundle,
      arboryHome: params.arboryHome,
      identityRegistry: params.identityRegistry,
    });
    noteAllowQuarantinedIgnored(streamed.report);
    return { report: streamed.report, outPath: finalZipPath };
  }

  if (params.to === "buzz") {
    if (params.relayUrl) {
      if (!params.ownerSecretKeyHex || !params.agentSecretKeyHex) {
        throw new Error("Buzz relay import requires ownerSecretKeyHex and agentSecretKeyHex.");
      }
      const relayOut = importBundleToBuzzPack(bundle, { targetMode: "relay" });
      const absOut = params.outPath ? resolve(params.outPath) : null;
      if (absOut) {
        const packStream = await streamBuzzPack(bundleSourceOf(bundle), { signal: params.signal });
        await writeBuzzPackStream(packStream, absOut, {
          signal: params.signal,
          ...(params.onWarning ? { onWarning: params.onWarning } : {}),
          ...(params.noReplace !== undefined ? { noReplace: params.noReplace } : {}),
        });
        updateCopyIdentityIfTracked({
          runtime: "buzz",
          outPath: absOut,
          bundle,
          arboryHome: params.arboryHome,
          identityRegistry: params.identityRegistry,
        });
      }
      const relayResult = await publishToBuzzRelay({
        relayUrl: params.relayUrl,
        output: relayOut,
        ownerSecretKeyHex: params.ownerSecretKeyHex,
        agentSecretKeyHex: params.agentSecretKeyHex,
      });
      noteAllowQuarantinedIgnored(relayOut.report);
      return { report: relayOut.report, outPath: absOut ?? params.relayUrl, relayResult };
    }
    if (!params.outPath) {
      throw new Error("Buzz import requires outPath (or relayUrl).");
    }
    const streamed = await streamBuzzPack(bundleSourceOf(bundle), { signal: params.signal });
    const absOut = resolve(params.outPath);
    await writeBuzzPackStream(streamed, absOut, {
      signal: params.signal,
      ...(params.onWarning ? { onWarning: params.onWarning } : {}),
      ...(params.noReplace !== undefined ? { noReplace: params.noReplace } : {}),
    });
    updateCopyIdentityIfTracked({
      runtime: "buzz",
      outPath: absOut,
      bundle,
      arboryHome: params.arboryHome,
      identityRegistry: params.identityRegistry,
    });
    noteAllowQuarantinedIgnored(streamed.report);
    return { report: streamed.report, outPath: absOut };
  }

  throw new Error(`Unsupported import target runtime: ${params.to}`);
}

export interface CloudSyncConfig {
  server_url: string;
  machine_token: string;
  host_id: string;
  allow_remote_edits?: boolean;
}

export interface RemoteApplyResult {
  applied: string[];
  pending_local_approval: string[];
  conflicts: string[];
  pre_write_snapshot_id: string | null;
  /** Why names are a conflict when this disk treats two names as one file. */
  name_notes?: string[];
  /** Note when the reserved OpenClaw jobs file changed remotely (never written on pull). */
  job_notes?: string[];
  /** Relative paths where a concurrently modified note was kept during removal. */
  note_kept_as?: string[];
}

export type HostAgentSyncStatus =
  | "in_sync"
  | "pending_approval"
  | "conflict"
  | "remote_edits_disabled"
  | "error";

export interface ConflictAgreedEntry {
  path: string;
  agreed_sha256: string | null;
}

const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;

function resolveAgreedShaForConflictPath(
  conflictPath: string,
  agreedFileShas: Readonly<Record<string, string>> | undefined,
): string | null {
  if (!agreedFileShas) return null;
  const wsKey = `workspace/${conflictPath}`;
  const hasWsKey = Object.hasOwn(agreedFileShas, wsKey);
  const hasRawKey = conflictPath !== wsKey && Object.hasOwn(agreedFileShas, conflictPath);
  if (hasWsKey && hasRawKey) return null;
  const raw = hasWsKey ? agreedFileShas[wsKey] : hasRawKey ? agreedFileShas[conflictPath] : undefined;
  return typeof raw === "string" && SHA256_LOWER_HEX_RE.test(raw) ? raw : null;
}

/**
 * Builds `conflict_agreed` aligned with the `hostStatusPaths`-filtered `conflict_paths`.
 * Returns `[]` when there are no conflicts or when `hostStatusPaths` dropped any entry.
 */
export function buildConflictAgreed(
  conflictPaths: readonly string[],
  agreedFileShas: Readonly<Record<string, string>> | undefined,
): ConflictAgreedEntry[] {
  if (conflictPaths.length === 0) return [];
  const sent = hostStatusPaths(conflictPaths);
  if (sent.length !== conflictPaths.length) return [];
  return sent.map((path) => ({
    path,
    agreed_sha256: resolveAgreedShaForConflictPath(path, agreedFileShas),
  }));
}

export interface HostAgentStatusPayload {
  host_id: string;
  host_name: string;
  remote_edits_enabled: boolean;
  applied_snapshot_id: string | null;
  pending_snapshot_id: string | null;
  pending_paths: string[];
  conflict_paths: string[];
  conflict_agreed: ConflictAgreedEntry[];
  can_take_notes: boolean;
  status: HostAgentSyncStatus;
  detail: string | null;
}

export interface HostStatusReportResult {
  reported: boolean;
  status?: number;
  error?: string;
}

/**
 * Reports the local host's sync/apply/pending/conflict status for an agent to Arbory Cloud.
 * Treats 404/405 as benign no-ops for backward compatibility and never throws on network errors.
 */
export async function reportHostAgentStatus(
  cfg: CloudSyncConfig,
  agentUid: string,
  payload: HostAgentStatusPayload,
  warn: (msg: string) => void = console.warn,
): Promise<HostStatusReportResult> {
  const safeWarn = lineSink(warn);
  const serverUrl = cfg.server_url.replace(/\/+$/, "");
  const url = `${serverUrl}/api/v1/agents/${encodeURIComponent(agentUid)}/host-status`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.machine_token}`,
        "Content-Type": "application/json",
      },
      // The API refuses longer lists. The detail text keeps the full count.
      body: JSON.stringify((() => {
        const sentConflictPaths = hostStatusPaths(payload.conflict_paths);
        return {
          ...payload,
          pending_paths: hostStatusPaths(payload.pending_paths),
          conflict_paths: sentConflictPaths,
          conflict_agreed:
            sentConflictPaths.length !== payload.conflict_paths.length ? [] : payload.conflict_agreed,
        };
      })()),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404 || res.status === 405) {
      return { reported: false, status: res.status };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const errMsg = `HTTP ${res.status}${text ? `: ${text}` : ""}`;
      safeWarn(`[arbory] Failed to report host status for ${agentUid}: ${errMsg}`);
      return { reported: false, status: res.status, error: errMsg };
    }
    return { reported: true, status: res.status };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    safeWarn(`[arbory] Failed to report host status for ${agentUid}: ${errMsg}`);
    return { reported: false, error: errMsg };
  }
}

/** Waits before a state report is sent again after a network error. */
const STATE_RETRY_DELAYS_MS = [250, 1_000];

/** Only a short machine code from the server is ever printed, never its free text. */
const SERVER_ERROR_CODE_RE = /^[a-z0-9_.-]{1,64}$/i;

/**
 * HTTP sync client talking to Arbory Cloud API with delta blob upload and safe host-opt-in remote edits.
 */
export class CloudSyncClient {
  constructor(private readonly cfg: CloudSyncConfig) {}

  private baseUrl(): string {
    return this.cfg.server_url.replace(/\/+$/, "");
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.cfg.machine_token}`,
      "Content-Type": "application/json",
      ...extra,
    };
  }

  private throwIfAgentNotAccepted(status: number, rawText: string, agentUid: string): void {
    if (status !== 403) return;
    const parsed = tryParseJson(rawText);
    if (parsed?.error === "agent_not_accepted") {
      const msg =
        typeof parsed.message === "string" && parsed.message.trim()
          ? parsed.message.trim()
          : AGENT_NOT_ACCEPTED_MESSAGE;
      throw new AgentNotAcceptedError(agentUid, "pending", msg);
    }
  }

  async postMachineScan(payload: MachineScanRequest): Promise<MachineScanResponse> {
    const res = await fetch(`${this.baseUrl()}/api/v1/machine/scan`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`Machine scan failed (${res.status}): ${raw}`);
    }
    const parsed = JSON.parse(raw) as MachineScanResponse;
    return {
      discoveries: Array.isArray(parsed.discoveries) ? parsed.discoveries : [],
      ...(typeof parsed.web_url === "string" ? { web_url: parsed.web_url } : {}),
    };
  }

  async fetchMachineDecisions(): Promise<MachineDecisionEntry[]> {
    const res = await fetchSafeRead(`${this.baseUrl()}/api/v1/machine/decisions`, {
      headers: { Authorization: `Bearer ${this.cfg.machine_token}` },
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`Fetching machine decisions failed (${res.status}): ${raw}`);
    }
    const parsed = JSON.parse(raw) as { decisions?: MachineDecisionEntry[] };
    return Array.isArray(parsed.decisions) ? parsed.decisions : [];
  }

  async postDiscoveryState(
    agentUid: string,
    payload: DiscoveryStateUpdatePayload,
  ): Promise<{ reported: boolean; status?: number; code?: string; error?: string }> {
    const body: DiscoveryStateUpdatePayload = {
      state: payload.state,
      ...(payload.reason_code ? { reason_code: payload.reason_code } : {}),
      // Caller text is never sent: the message comes from the reason code.
      ...(payload.reason_code ? { message: DISCOVERY_STATE_MESSAGES[payload.reason_code] } : {}),
      ...(payload.held_back_files !== undefined ? { held_back_files: payload.held_back_files } : {}),
      ...(payload.snapshot_id ? { snapshot_id: payload.snapshot_id } : {}),
      ...(payload.coverage ? { coverage: payload.coverage } : {}),
    };
    const res = await fetch(
      `${this.baseUrl()}/api/v1/machine/discoveries/${encodeURIComponent(agentUid)}/state`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const raw = await res.text().catch(() => "");
    this.throwIfAgentNotAccepted(res.status, raw, agentUid);
    if (!res.ok) {
      const serverCode = tryParseJson(raw)?.error;
      const code =
        typeof serverCode === "string" && SERVER_ERROR_CODE_RE.test(serverCode)
          ? `HTTP ${res.status} ${serverCode}`
          : `HTTP ${res.status}`;
      return { reported: false, status: res.status, code, error: `HTTP ${res.status}${raw ? `: ${raw}` : ""}` };
    }
    return { reported: true, status: res.status };
  }

  /**
   * Reports an upload as `added`. Returns null when the server confirmed it, otherwise the reason
   * it did not. A network error is retried briefly first; an answer from the server is not.
   */
  async reportAdded(
    agentUid: string,
    payload: Omit<DiscoveryStateUpdatePayload, "state">,
  ): Promise<string | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.postDiscoveryState(agentUid, { ...payload, state: "added" });
        return res.reported ? null : (res.code ?? `HTTP ${res.status}`);
      } catch (err) {
        if (err instanceof AgentNotAcceptedError) return "HTTP 403 agent_not_accepted";
        const delay = STATE_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) return "network error";
        await sleepMs(delay);
      }
    }
  }

  async assertAgentAccepted(agentUid: string, displayName?: string): Promise<void> {
    const decisions = await this.fetchMachineDecisions();
    const entry = decisions.find((d) => d.agent_uid === agentUid);
    if (entry?.decision === "accepted") {
      return;
    }
    if (entry?.decision === "declined") {
      throw new AgentNotAcceptedError(
        agentUid,
        "declined",
        formatDeclinedAgentMessage(displayName ?? agentUid),
      );
    }
    throw new AgentNotAcceptedError(agentUid, "pending", AGENT_NOT_ACCEPTED_MESSAGE);
  }

  async pushBundle(bundle: BundlePayload): Promise<{ snapshot_id: string; uploaded_blobs: number }> {
    const check = verifyBundlePayload(bundle);
    if (!check.valid) {
      throw new Error(`Refusing to push invalid bundle: ${check.errors.join("; ")}`);
    }

    const agentUid = bundle.manifest.agent_uid;
    await this.assertAgentAccepted(agentUid, bundle.manifest.agent.display_name);

    // 1. Ask server which SHA-256 blobs are missing (delta sync)
    const digests = [...new Set(bundle.manifest.files.map((f) => f.sha256))];
    const missingSet = new Set<string>();
    let checked = 0;
    do {
      const checkRes = await fetch(`${this.baseUrl()}/api/v1/sync/blobs/check`, {
        method: "POST",
        headers: this.headers({ "X-Arbory-Agent-Uid": agentUid }),
        body: JSON.stringify({ digests: digests.slice(checked, checked + BLOB_CHECK_BATCH) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!checkRes.ok) {
        const errText = await checkRes.text();
        this.throwIfAgentNotAccepted(checkRes.status, errText, agentUid);
        throw new Error(`Blob check failed (${checkRes.status}): ${errText}`);
      }
      const { missing } = (await checkRes.json()) as { missing: string[] };
      for (const digest of missing) missingSet.add(digest);
      checked += BLOB_CHECK_BATCH;
    } while (checked < digests.length);

    // 2. Upload only missing blobs
    let uploaded = 0;
    const uploadedDigests = new Set<string>();
    for (const entry of bundle.manifest.files) {
      if (!missingSet.has(entry.sha256) || uploadedDigests.has(entry.sha256)) continue;
      const bytes = bundle.blobs.get(entry.bundle_path);
      if (!bytes) continue;
      await this.assertAgentAccepted(agentUid, bundle.manifest.agent.display_name);
      const upRes = await fetch(`${this.baseUrl()}/api/v1/sync/blobs/${entry.sha256}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${this.cfg.machine_token}`,
          "Content-Type": "application/octet-stream",
          "X-Arbory-Agent-Uid": agentUid,
        },
        body: Buffer.from(bytes),
        signal: AbortSignal.timeout(uploadTimeoutMs(bytes.byteLength)),
      });
      if (!upRes.ok) {
        const errText = await upRes.text();
        this.throwIfAgentNotAccepted(upRes.status, errText, agentUid);
        throw new Error(`Blob upload failed for ${entry.sha256} (${upRes.status}): ${errText}`);
      }
      uploadedDigests.add(entry.sha256);
      uploaded++;
    }

    // 3. Commit immutable snapshot manifest
    await this.assertAgentAccepted(agentUid, bundle.manifest.agent.display_name);
    const commitRes = await fetch(`${this.baseUrl()}/api/v1/sync/snapshots`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ manifest: bundle.manifest, host_id: safeHostLabel(this.cfg.host_id) }),
      signal: AbortSignal.timeout(commitTimeoutMs(bundle.manifest.files.length)),
    });
    if (!commitRes.ok) {
      const errText = await commitRes.text();
      this.throwIfAgentNotAccepted(commitRes.status, errText, agentUid);
      throw new Error(`Snapshot commit failed (${commitRes.status}): ${errText}`);
    }
    const data = (await commitRes.json()) as { snapshot_id: string };
    return { snapshot_id: data.snapshot_id, uploaded_blobs: uploaded };
  }

  async fetchLatestRemoteBundle(agentUid: string): Promise<BundlePayload | null> {
    const { response: res, text } = await fetchWhileMoving(
      `${this.baseUrl()}/api/v1/sync/agents/${encodeURIComponent(agentUid)}/latest`,
      { Authorization: `Bearer ${this.cfg.machine_token}` },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      this.throwIfAgentNotAccepted(res.status, text, agentUid);
      throw new Error(`Fetch latest snapshot failed (${res.status}): ${text}`);
    }
    const refuse = (reason: string): never => {
      const cleaned = sanitizeRemoteErrorText(reason.trimEnd());
      const sentence = /[.…]$/.test(cleaned) ? cleaned : `${cleaned}.`;
      throw new Error(
        `Refusing downloaded bundle for agent ${agentUid}: ${sentence} Nothing was applied. Retry; if this continues, check the server address and pairing, or report it.`,
      );
    };
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return refuse("response body is not valid JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return refuse("response body must be a JSON object");
    }
    const payload = raw as Record<string, unknown>;
    if (!payload.manifest || typeof payload.manifest !== "object" || Array.isArray(payload.manifest)) {
      return refuse("missing or invalid manifest");
    }
    if (!payload.blobs || typeof payload.blobs !== "object" || Array.isArray(payload.blobs)) {
      return refuse("missing or invalid blobs map");
    }
    let manifest: BundleManifest;
    try {
      manifest = parseManifest(JSON.stringify(payload.manifest));
    } catch (err) {
      return refuse((err as Error).message);
    }
    assertRemoteBundleAgent({ manifest, blobs: new Map() }, agentUid);
    const blobEntries = Object.entries(payload.blobs as Record<string, unknown>);
    const blobs = new Map<string, Uint8Array>();
    for (const [bundlePath, b64] of blobEntries) {
      if (typeof b64 !== "string") {
        return refuse(`blob entry ${JSON.stringify(bundlePath)} is not a base64 string`);
      }
      blobs.set(bundlePath, new Uint8Array(Buffer.from(b64, "base64")));
    }
    const bundle: BundlePayload = { manifest, blobs };
    const check = verifyBundlePayload(bundle);
    if (!check.valid) {
      return refuse(check.errors.join("; "));
    }
    return bundle;
  }

  async fetchNoteConfirmations(agentUid: string): Promise<NoteConfirmationsFetchResult> {
    return fetchNoteConfirmationsHttp(this.baseUrl(), this.cfg.machine_token, agentUid);
  }
}

async function fetchNoteConfirmationsIfNeeded(params: {
  client: CloudSyncClient;
  agent: Pick<DiscoveredAgent, "runtime" | "agent_uid" | "workspace_path">;
  remote: BundlePayload;
  editsAllowed: boolean;
  agreedFileShas: Readonly<Record<string, string>> | undefined;
  knownNotes: ReadonlySet<string> | undefined;
  onlyPaths?: ReadonlySet<string>;
  warnOnProblem?: (problem: string) => void;
}): Promise<NoteConfirmations | null> {
  if (!params.editsAllowed) return null;
  if (params.remote.manifest.source.runtime !== params.agent.runtime) return null;
  if (
    !hasNoteCandidate({
      agent: params.agent,
      remoteManifest: params.remote.manifest,
      agreedFileShas: params.agreedFileShas,
      knownNotes: params.knownNotes,
      onlyPaths: params.onlyPaths,
    })
  ) {
    return null;
  }
  const res = await params.client.fetchNoteConfirmations(params.agent.agent_uid);
  if (!res.confirmations && res.problem) {
    params.warnOnProblem?.(res.problem);
  }
  return res.confirmations;
}

const MAX_REMOTE_ERROR_REASON_CHARS = 500;

function sanitizeRemoteErrorText(value: string, maxChars = MAX_REMOTE_ERROR_REASON_CHARS): string {
  const cleaned = value.replace(UNSAFE_DISPLAY_CHARS_RE, escapeUnsafeChar);
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

function assertRemoteBundleAgent(bundle: BundlePayload, expectedAgentUid: string): void {
  const actualAgentUid = bundle.manifest.agent_uid;
  if (actualAgentUid !== expectedAgentUid) {
    const shownActual = sanitizeRemoteErrorText(JSON.stringify(actualAgentUid));
    throw new Error(
      `Refusing downloaded bundle for agent ${expectedAgentUid}: bundle is for agent ${shownActual} instead. Nothing was applied. Retry; if this continues, check the server address and pairing, or report it.`,
    );
  }
}

function assertRemoteBundleRuntime(
  bundle: BundlePayload,
  agent: Pick<DiscoveredAgent, "runtime" | "runtime_agent_id" | "agent_uid">,
): void {
  const actualRuntime = bundle.manifest.source.runtime;
  if (actualRuntime !== agent.runtime) {
    const platform = formatPlatformName(actualRuntime);
    const migrateCmd = suggestCommand("migrate");
    const migrateAdvice = migrateCmd
      ? `If this agent is a copy, make the copy again with \`${migrateCmd}\` into an empty folder so it gets its own identity.`
      : "If this agent is a copy, make the copy again with migrate into an empty folder so it gets its own identity.";
    const command = suggestCommand(`sync ${agentWord(agent)} --replace-copy`);
    const replaceAdvice = command ? `run ${command}` : "sync this agent with --replace-copy";
    throw new Error(
      `Refusing remote bundle for ${formatPlatformName(agent.runtime)} agent ${agent.agent_uid}: Arbory has this identity for an agent on ${platform}. Nothing was applied, and that agent's versions did not change. ${migrateAdvice} Only if this agent is the one that must go on with this history, ${replaceAdvice}. It adds a version on top of the other agent's versions, and deletes nothing.`,
    );
  }
}

const AUTO_PREWRITE_BACKUP_PREFIX = "Auto pre-write backup before applying remote snapshot ";

function isAutoPreWriteBackup(manifest: BundleManifest): boolean {
  return Boolean(manifest.message?.startsWith(AUTO_PREWRITE_BACKUP_PREFIX));
}

/**
 * Resolves the baseline local bundle for concurrent-edit conflict detection using explicit agreed
 * snapshot IDs (or exact `remoteParentSnapshotId` only when no explicit sync-state context exists).
 * Never falls back to an arbitrary newest snapshot in `localStore`.
 */
function resolveRemoteBaselineBundle(params: {
  localStore: LocalSnapshotStore;
  agentUid: string;
  remoteParentSnapshotId: string | null;
  agreedSnapshotIds?: readonly (string | null | undefined)[];
  hasExplicitSyncState?: boolean;
}): BundlePayload | null {
  const { localStore, agentUid, remoteParentSnapshotId, agreedSnapshotIds, hasExplicitSyncState } = params;
  const uniqueAgreedIds: string[] = [];
  for (const id of agreedSnapshotIds ?? []) {
    if (typeof id === "string" && id.length > 0 && !uniqueAgreedIds.includes(id)) {
      uniqueAgreedIds.push(id);
    }
  }

  for (const agreedId of uniqueAgreedIds) {
    const bundle = loadBundleSafe(localStore, agentUid, agreedId);
    if (bundle && !isAutoPreWriteBackup(bundle.manifest)) {
      return bundle;
    }
  }

  if (remoteParentSnapshotId) {
    const allowedBySyncState = !hasExplicitSyncState || uniqueAgreedIds.includes(remoteParentSnapshotId);
    if (allowedBySyncState) {
      const parentBundle = loadBundleSafe(localStore, agentUid, remoteParentSnapshotId);
      if (parentBundle && !isAutoPreWriteBackup(parentBundle.manifest)) {
        return parentBundle;
      }
    }
  }

  return null;
}

function loadBundleSafe(
  localStore: LocalSnapshotStore,
  agentUid: string,
  snapshotId: string | null | undefined,
): BundlePayload | null {
  if (!snapshotId) return null;
  try {
    return localStore.loadBundle(agentUid, snapshotId);
  } catch {
    return null;
  }
}

function normalizePendingApprovalSet(paths?: ReadonlySet<string>): Set<string> | null {
  if (!paths || paths.size === 0) return null;
  return new Set([...paths].map((p) => normalizeBundleRelativePath(p)));
}

function persistAppliedRemoteSnapshot(localStore: LocalSnapshotStore, remoteBundle: BundlePayload): void {
  const alreadyExists = localStore
    .listSnapshots(remoteBundle.manifest.agent_uid)
    .some((s) => s.snapshot_id === remoteBundle.manifest.snapshot_id);
  if (!alreadyExists) {
    localStore.commit(remoteBundle);
  }
}

function inferSlotFromRemovedPath(relPath: string): FileSlot {
  if (relPath === "MEMORY.md") return "memory_curated";
  if (relPath === "USER.md") return "user_model";
  if (relPath.startsWith("memory/")) return "memory_daily";
  if (relPath.startsWith("skills/")) return "skill";
  return "instructions";
}

function buildAgreedFileShasFromManifest(manifest: BundleManifest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of manifest.files) {
    out[normalizeBundleRelativePath(f.bundle_path)] = f.sha256;
  }
  return out;
}

function buildAgreedFileShasForPush(params: {
  manifest: BundleManifest;
  previousAgreedFileShas?: Readonly<Record<string, string>>;
  pendingApprovalPaths?: readonly string[];
}): Record<string, string> {
  const pendingSet = new Set((params.pendingApprovalPaths ?? []).map((p) => normalizeBundleRelativePath(p)));
  if (pendingSet.size === 0) {
    return buildAgreedFileShasFromManifest(params.manifest);
  }

  const next: Record<string, string> = {};
  for (const relPath of pendingSet) {
    const prevSha = params.previousAgreedFileShas?.[`workspace/${relPath}`];
    if (prevSha) {
      next[`workspace/${relPath}`] = prevSha;
    }
  }
  for (const f of params.manifest.files) {
    const bundlePath = normalizeBundleRelativePath(f.bundle_path);
    if (bundlePath.startsWith("workspace/") && pendingSet.has(bundlePath.slice("workspace/".length))) continue;
    next[bundlePath] = f.sha256;
  }
  return next;
}

function computeUpdatedAgreedFileShasAfterRemotePass(params: {
  previousAgreedFileShas?: Readonly<Record<string, string>>;
  wsRoot: string;
  remoteManifest: BundleManifest;
  conflicts: readonly string[];
  pendingApproval: readonly string[];
}): Record<string, string> {
  if (params.conflicts.length === 0 && params.pendingApproval.length === 0) {
    return buildAgreedFileShasFromManifest(params.remoteManifest);
  }

  const next: Record<string, string> = { ...(params.previousAgreedFileShas ?? {}) };
  const conflictSet = new Set(params.conflicts.map((p) => normalizeBundleRelativePath(p)));
  const pendingSet = new Set(params.pendingApproval.map((p) => normalizeBundleRelativePath(p)));
  const remoteRelPaths = new Set<string>();

  for (const remoteEntry of params.remoteManifest.files) {
    remoteRelPaths.add(remoteEntry.bundle_path);
    if (!remoteEntry.bundle_path.startsWith("workspace/")) {
      if (!conflictSet.has(remoteEntry.bundle_path)) next[remoteEntry.bundle_path] = remoteEntry.sha256;
      continue;
    }
    const relPath = normalizeBundleRelativePath(remoteEntry.bundle_path.slice("workspace/".length));
    if (conflictSet.has(relPath)) continue;
    const absDest = assertPathInsideRoot(params.wsRoot, relPath);
    if (!existsSync(absDest)) continue;
    const diskSha = sha256Hex(new Uint8Array(readFileSync(absDest)));
    if (diskSha === remoteEntry.sha256) {
      next[remoteEntry.bundle_path] = remoteEntry.sha256;
    }
  }

  for (const bundlePath of Object.keys(next)) {
    if (remoteRelPaths.has(bundlePath)) continue;
    if (!bundlePath.startsWith("workspace/")) {
      if (!conflictSet.has(bundlePath)) delete next[bundlePath];
      continue;
    }
    const relPath = bundlePath.slice("workspace/".length);
    if (conflictSet.has(relPath) || pendingSet.has(relPath)) continue;
    const absDest = assertPathInsideRoot(params.wsRoot, relPath);
    if (!existsSync(absDest)) {
      delete next[bundlePath];
    }
  }

  return next;
}

interface AgreedBaselineFileInfo {
  sha256: string;
  executable: boolean;
  slot: FileSlot;
}

function collectAgreedWorkspaceBaseline(params: {
  baselineBundle: BundlePayload | null;
  pendingBaselineBundle: BundlePayload | null;
  pendingApprovalSet: ReadonlySet<string> | null;
  agreedFileShas?: Readonly<Record<string, string>>;
}): Map<string, AgreedBaselineFileInfo> {
  const out = new Map<string, AgreedBaselineFileInfo>();
  const baselineByRel = new Map<string, BundleManifest["files"][number]>();
  for (const f of params.baselineBundle?.manifest.files ?? []) {
    if (!f.bundle_path.startsWith("workspace/")) continue;
    baselineByRel.set(normalizeBundleRelativePath(f.bundle_path.slice("workspace/".length)), f);
  }
  const pendingByRel = new Map<string, BundleManifest["files"][number]>();
  for (const f of params.pendingBaselineBundle?.manifest.files ?? []) {
    if (!f.bundle_path.startsWith("workspace/")) continue;
    pendingByRel.set(normalizeBundleRelativePath(f.bundle_path.slice("workspace/".length)), f);
  }

  if (params.agreedFileShas !== undefined) {
    for (const [rawPath, sha] of Object.entries(params.agreedFileShas)) {
      if (!rawPath.startsWith("workspace/")) continue;
      const relPath = normalizeBundleRelativePath(rawPath.slice("workspace/".length));
      const meta = pendingByRel.get(relPath) ?? baselineByRel.get(relPath);
      out.set(relPath, {
        sha256: sha,
        executable: meta?.executable ?? false,
        slot: meta?.slot ?? inferSlotFromRemovedPath(relPath),
      });
    }
    return out;
  }

  for (const [relPath, f] of baselineByRel.entries()) {
    out.set(relPath, {
      sha256: f.sha256,
      executable: f.executable,
      slot: f.slot,
    });
  }
  if (params.pendingApprovalSet) {
    for (const relPath of params.pendingApprovalSet) {
      const pf = pendingByRel.get(relPath);
      if (pf) {
        out.set(relPath, {
          sha256: pf.sha256,
          executable: pf.executable,
          slot: pf.slot,
        });
      }
    }
  }
  return out;
}

/**
 * The name under which this disk holds the file of `relPath`, when that is another name that the disk
 * treats as one with it (other case, or another Unicode form). `null` when nothing is there, when the
 * name is the same, and when the disk tells the two names apart. The disk is asked only when the
 * folder holds a name that looks alike; `nameCheck` is for tests, and the released CLI never passes it.
 */
function otherNameOnDisk(wsRoot: string, relPath: string, listings: DirectoryListings, nameCheck?: DiskNameCheck): string | null {
  const onDisk = nameOnDisk(wsRoot, relPath, listings);
  if (onDisk === null || onDisk === relPath) return null;
  return findNameClashes([relPath, onDisk], wsRoot, nameCheck, wsRoot, false).length > 0 ? onDisk : null;
}

/** What a person can do to use this computer's files as the newest copy, for the notes below. */
function replaceCopyStep(agent: Pick<DiscoveredAgent, "runtime" | "runtime_agent_id" | "agent_uid">): string {
  const command = suggestCommand(`sync ${agentWord(agent)} --replace-copy`);
  return (
    `use this computer's files as the newest copy: ${command ? `run "${command}"` : "sync this agent with --replace-copy"} ` +
    `(with the same --state-dir as before, if you gave one). The copy that is in Arbory now stays in its history`
  );
}

/**
 * Names that this disk treats as one file, for a remote pass that writes and removes files by name.
 *
 * A remote snapshot can hold two names that are one file here (other case, or another Unicode form), and
 * a file can have been renamed here only by case while the snapshot still has the old name. Writing
 * one name and then removing the other would lose the file, and a check with `existsSync` says that a
 * file is there when only its other name is. So nothing is written or removed for such a name, it is a
 * conflict, and a note says why and what a person can do on this computer to clear it (the web app
 * cannot rename a file). The note is true for the state of the disk now: once the person has done
 * what it says, the next pass finds no conflict. The disk is asked only when two names look alike;
 * `nameCheck` is for tests, and the released CLI never passes it.
 *
 * The ways out, by kind:
 * 1. The copy in Arbory holds two names that are one file here: only this computer's files as the
 *    newest copy (`--replace-copy`) can clear it, because this disk cannot hold both.
 * 2. The copy in Arbory renamed a file by case: the person renames the file here to the new name. When
 *    the file here has that name already, there is nothing to do: the old name is not removed.
 * 3. The copy in Arbory removed a file that this disk holds under another case: the person deletes
 *    that file (accepts the removal), or uses `--replace-copy` to keep it.
 * 4. The copy in Arbory has a new file, and this disk holds another file under a name that is one with
 *    it: the person renames the file here to a name that differs by more than case.
 * 5. The copy in Arbory has a file that was agreed, and this disk holds it under another case: the
 *    person renames it back.
 */
class RemoteNameGuard {
  readonly notes: string[] = [];
  private readonly clashed = new Set<string>();
  /** Names of the agreed copy that the new copy renamed by case, when this disk has the new name already. */
  private readonly renamedAway = new Set<string>();
  private readonly listings: DirectoryListings = new Map();
  private readonly remote: Set<string>;
  private readonly baseline: Set<string>;

  constructor(
    private readonly wsRoot: string,
    remotePaths: Iterable<string>,
    baselinePaths: Iterable<string>,
    private readonly agent: Pick<DiscoveredAgent, "runtime" | "runtime_agent_id" | "agent_uid">,
    private readonly nameCheck?: DiskNameCheck,
  ) {
    this.remote = new Set(remotePaths);
    this.baseline = new Set(baselinePaths);
    const names = [...new Set([...this.remote, ...this.baseline])];
    for (const clash of findNameClashes(names, wsRoot, nameCheck, wsRoot, false)) {
      const inRemote = clash.names.filter((n) => this.remote.has(n));
      const others = clash.names.filter((n) => !this.remote.has(n));
      const quoted = (list: readonly string[]) => [...list].sort().map((n) => `"${n}"`).join(" and ");
      if (inRemote.length === 1) {
        // The copy in Arbory renamed a file by case. What the disk holds decides.
        const wanted = inRemote[0]!;
        const held = otherNameOnDisk(wsRoot, wanted, this.listings, nameCheck);
        if (held === null) {
          // The file here has the new name already, or there is none: nothing is in the way.
          for (const name of others) this.renamedAway.add(name);
          continue;
        }
        for (const name of clash.names) this.clashed.add(name);
        this.note(
          `The copy in Arbory renamed ${quoted(others)} to "${wanted}", and the names are one file on this disk (${clash.why}). ` +
            `This disk has the file as "${held}". Nothing was written or removed for it. ` +
            `To go on, rename "${held}" to "${wanted}" on this computer, and then pull again (with arbory sync or arbory apply).`,
        );
        continue;
      }
      for (const name of clash.names) this.clashed.add(name);
      if (inRemote.length >= 2) {
        this.note(
          `${quoted(inRemote)} are one file on this disk (${clash.why}). The copy in Arbory holds both, and this disk can hold only one of them. ` +
            `Nothing was written or removed for them. To go on, ${replaceCopyStep(agent)}.`,
        );
      } else {
        const held = otherNameOnDisk(wsRoot, clash.names[0]!, this.listings, nameCheck) ?? clash.names[0]!;
        this.note(
          `The copy in Arbory removed ${quoted(clash.names)}, which are one file on this disk (${clash.why}). The file is "${held}" here, so it was not removed. ` +
            `To accept the removal, delete "${held}" on this computer, and then pull again (with arbory sync or arbory apply). To keep the file instead, ${replaceCopyStep(agent)}.`,
        );
      }
    }
  }

  private note(text: string): void {
    if (!this.notes.includes(text)) this.notes.push(text);
  }

  /** True for a name of the agreed copy that the new copy renamed: its file is here under the new name, so it is not removed. */
  skipsRemoval(relPath: string): boolean {
    return this.renamedAway.has(relPath);
  }

  /** True when nothing may be written or removed for this name. */
  blocks(relPath: string): boolean {
    if (this.clashed.has(relPath)) return true;
    const held = otherNameOnDisk(this.wsRoot, relPath, this.listings, this.nameCheck);
    if (held === null) return false;
    if (!this.remote.has(relPath)) {
      this.note(
        `The copy in Arbory removed "${relPath}". This disk has the file as "${held}", and the disk treats the two names as one file, so it was not removed. ` +
          `To accept the removal, delete "${held}" on this computer, and then pull again (with arbory sync or arbory apply). To keep the file instead, ${replaceCopyStep(this.agent)}.`,
      );
    } else if (this.baseline.has(relPath)) {
      this.note(
        `The copy in Arbory has "${relPath}". This disk has it as "${held}", and the disk treats the two names as one file. Nothing was written or removed for it. ` +
          `To go on, rename "${held}" back to "${relPath}" on this computer, and then pull again (with arbory sync or arbory apply).`,
      );
    } else {
      this.note(
        `The copy in Arbory has a new file "${relPath}". This disk already has a file "${held}", and the disk treats the two names as one file, so nothing was written for "${relPath}". ` +
          `To go on, rename "${held}" on this computer to a name that differs by more than upper and lower case, and then pull again (with arbory sync or arbory apply): "${relPath}" is then written as a new file.`,
      );
    }
    return true;
  }
}

function hasRemoteBaselineConflict(params: {
  baselineBundle: BundlePayload | null;
  bundlePath: string;
  relPath: string;
  diskSha: string | null;
  remoteSha: string;
  agreedFileShas?: Readonly<Record<string, string>>;
  pendingApprovalSet?: ReadonlySet<string> | null;
  pendingBaselineBundle?: BundlePayload | null;
}): boolean {
  if (params.diskSha === params.remoteSha) return false;
  if (params.agreedFileShas !== undefined) {
    const agreedSha = params.agreedFileShas[params.bundlePath] ?? null;
    return agreedSha !== params.remoteSha && params.diskSha !== agreedSha;
  }

  const effectiveBaseline =
    params.pendingBaselineBundle && params.pendingApprovalSet?.has(params.relPath)
      ? params.pendingBaselineBundle
      : params.baselineBundle;

  if (!effectiveBaseline) {
    // No baseline exists to safely compare against: refuse to overwrite any existing local file
    return params.diskSha !== null;
  }
  const baselineEntry = effectiveBaseline.manifest.files.find(
    (f) => f.bundle_path === params.bundlePath,
  );
  const baselineSha = baselineEntry?.sha256 ?? null;
  return baselineSha !== params.remoteSha && params.diskSha !== baselineSha;
}

function remoteFileMatchesBaseline(params: {
  bundlePath: string;
  remoteSha: string;
  baselineBundle: BundlePayload | null;
  agreedFileShas?: Readonly<Record<string, string>>;
}): boolean {
  const agreedSha = params.agreedFileShas !== undefined
    ? params.agreedFileShas[params.bundlePath]
    : params.baselineBundle?.manifest.files.find((f) => f.bundle_path === params.bundlePath)?.sha256;
  return agreedSha === params.remoteSha;
}

const REMOTE_JOBS_CHANGED_NOTE =
  "The scheduled jobs in this copy changed. Arbory does not write jobs to this agent.";

function remoteJobsNotes(params: {
  remoteBundle: BundlePayload;
  baselineBundle: BundlePayload | null;
  agreedFileShas?: Readonly<Record<string, string>>;
  currentCollection?: CollectionResult;
}): string[] {
  const baselineSha = params.agreedFileShas !== undefined
    ? params.agreedFileShas[OPENCLAW_JOBS_BUNDLE_PATH]
    : params.baselineBundle?.manifest.files.find((f) => f.bundle_path === OPENCLAW_JOBS_BUNDLE_PATH)?.sha256;
  const remoteSha = params.remoteBundle.manifest.files
    .find((f) => f.bundle_path === OPENCLAW_JOBS_BUNDLE_PATH)?.sha256;
  if (baselineSha === remoteSha) return [];
  if (params.currentCollection && remoteSha !== undefined) {
    const localEntry = params.currentCollection.candidates
      .find((f) => f.bundle_path === OPENCLAW_JOBS_BUNDLE_PATH);
    const localSha = localEntry ? sha256Hex(localEntry.bytes) : undefined;
    if (localSha === remoteSha) return [];
  }
  return [REMOTE_JOBS_CHANGED_NOTE];
}

// Non-workspace files are collected for backup, but cannot be written through wsRoot.
// Refuse remote changes until the local collection already matches the remote state.
function nonWorkspaceRemoteConflicts(params: {
  remoteBundle: BundlePayload;
  baselineBundle: BundlePayload | null;
  agreedFileShas?: Readonly<Record<string, string>>;
  currentCollection?: CollectionResult;
}): string[] {
  const isIgnored = (path: string) =>
    path.startsWith("workspace/") || path === OPENCLAW_JOBS_BUNDLE_PATH;
  const baseline = new Map(params.agreedFileShas !== undefined
    ? Object.entries(params.agreedFileShas).filter(([path]) => !isIgnored(path))
    : (params.baselineBundle?.manifest.files ?? [])
      .filter((f) => !isIgnored(f.bundle_path))
      .map((f) => [f.bundle_path, f.sha256] as const));
  const remote = new Map(params.remoteBundle.manifest.files
    .filter((f) => !isIgnored(f.bundle_path))
    .map((f) => [f.bundle_path, f.sha256]));
  const local = params.currentCollection && new Map(params.currentCollection.candidates
    .map((f) => [f.bundle_path, sha256Hex(f.bytes)]));
  return [...new Set([...baseline.keys(), ...remote.keys()])].filter((path) =>
    baseline.get(path) !== remote.get(path) && (!local || local.get(path) !== remote.get(path)),
  );
}

/**
 * Safely applies a newer remote web-edited snapshot onto a local OpenClaw workspace.
 * Enforces the Phase 1 Remote-Write Threat Model:
 * - Rejected unless remote edits are allowed for this agent (`allowRemoteEdits: true`).
 * - Always commits a local pre-write snapshot before the first mutation on disk.
 * - Detects local concurrent modifications and handles file removals safely.
 * - Blocks executable skill scripts / non-safe files unless `approveScripts: true` (via `arbory apply`).
 * - Writes or removes accepted/undone notes only when confirmed by the API and allowed by the note gate.
 * - Writes atomically strictly within canonical workspace root.
 */
export async function applyRemoteSnapshotSafely(params: {
  agent: DiscoveredAgent;
  remoteBundle: BundlePayload;
  localStore: LocalSnapshotStore;
  allowRemoteEdits: boolean;
  approveScripts?: boolean;
  agreedBaselineSnapshotId?: string | null;
  agreedSnapshotIds?: readonly (string | null | undefined)[];
  agreedFileShas?: Readonly<Record<string, string>>;
  hasExplicitSyncState?: boolean;
  pendingBaselineSnapshotId?: string | null;
  pendingApprovalPaths?: ReadonlySet<string>;
  noteConfirmations?: NoteConfirmations | null;
  knownNotes?: ReadonlySet<string>;
  beforeNoteWrite?: (relPath: string) => boolean;
  noteWriteFailed?: (relPath: string) => void;
  /** Only for tests: how to find out which names the disk treats as one. */
  nameCheck?: DiskNameCheck;
}): Promise<RemoteApplyResult> {
  if (params.agent.runtime === "openbot") {
    if (params.allowRemoteEdits) {
      throw new Error(OPENBOT_STAGE_B_APPLY_ERROR);
    }
    return {
      applied: [],
      pending_local_approval: [],
      conflicts: [],
      pre_write_snapshot_id: null,
    };
  }

  if (!params.allowRemoteEdits) {
    return {
      applied: [],
      pending_local_approval: [],
      conflicts: [],
      pre_write_snapshot_id: null,
    };
  }

  const check = verifyBundlePayload(params.remoteBundle);
  if (!check.valid) {
    throw new Error(`Refusing to apply invalid remote bundle: ${sanitizeRemoteErrorText(check.errors.join("; "))}`);
  }
  assertRemoteBundleAgent(params.remoteBundle, params.agent.agent_uid);
  assertRemoteBundleRuntime(params.remoteBundle, params.agent);

  const wsRoot = resolve(params.agent.workspace_path);
  assertSafeRemoteWorkspaceEntries(params.remoteBundle, wsRoot, "apply");
  const localLatest = params.localStore.getLatestSnapshot(params.agent.agent_uid);
  const baselineBundle = resolveRemoteBaselineBundle({
    localStore: params.localStore,
    agentUid: params.agent.agent_uid,
    remoteParentSnapshotId: params.remoteBundle.manifest.parent_snapshot_id,
    agreedSnapshotIds: params.agreedSnapshotIds ?? [params.agreedBaselineSnapshotId],
    hasExplicitSyncState: params.hasExplicitSyncState,
  });
  const pendingBaselineBundle = loadBundleSafe(
    params.localStore,
    params.agent.agent_uid,
    params.pendingBaselineSnapshotId,
  );
  const pendingApprovalSet = normalizePendingApprovalSet(params.pendingApprovalPaths);

  // Collect and scan pre-write state in memory; commit backup lazily only if >= 1 file is mutated
  const adapter = new RuntimeRegistry().getAdapter(params.agent.runtime);
  const currentCollection = await adapter.collect(params.agent);
  const scan = scanCollection(currentCollection, { mode: "daemon" });
  const heldBackSet = new Set(scan.held_back_paths.map((p) => normalizeBundleRelativePath(p)));
  const preWriteBundle = buildBundle({
    agent_uid: params.agent.agent_uid,
    parent_snapshot_id: localLatest?.snapshot_id ?? null,
    status: scan.status,
    actor: { kind: "daemon" },
    message: `${AUTO_PREWRITE_BACKUP_PREFIX}${params.remoteBundle.manifest.snapshot_id}`,
    collection: scan.collection,
  });
  let preWriteCommitted = false;
  const ensurePreWriteBackupCommitted = (): void => {
    if (!preWriteCommitted) {
      params.localStore.commit(preWriteBundle);
      preWriteCommitted = true;
    }
  };

  const applied: string[] = [];
  const pendingApproval: string[] = [];
  const noteKeptAs: string[] = [];
  const conflicts = nonWorkspaceRemoteConflicts({
    remoteBundle: params.remoteBundle, baselineBundle, agreedFileShas: params.agreedFileShas, currentCollection,
  });
  const jobNotes = remoteJobsNotes({
    remoteBundle: params.remoteBundle, baselineBundle, agreedFileShas: params.agreedFileShas, currentCollection,
  });
  const remoteWorkspacePaths = new Set<string>();
  const agreedBaselineMap = collectAgreedWorkspaceBaseline({
    baselineBundle,
    pendingBaselineBundle,
    pendingApprovalSet,
    agreedFileShas: params.agreedFileShas,
  });
  const nameGuard = new RemoteNameGuard(
    wsRoot,
    params.remoteBundle.manifest.files
      .filter((f) => f.bundle_path.startsWith("workspace/"))
      .map((f) => normalizeBundleRelativePath(f.bundle_path.slice("workspace/".length))),
    agreedBaselineMap.keys(),
    params.agent,
    params.nameCheck,
  );
  // The files are replaced by name (a temporary file, then a rename): a link is its own file.
  const ledger = new WriteLedger(false);

  for (const remoteEntry of params.remoteBundle.manifest.files) {
    const remoteBytes = params.remoteBundle.blobs.get(remoteEntry.bundle_path);
    if (!remoteBytes) continue;

    // Only workspace-scoped files are written to wsRoot
    if (!remoteEntry.bundle_path.startsWith("workspace/")) continue;
    const relPath = normalizeBundleRelativePath(remoteEntry.bundle_path.slice("workspace/".length));
    remoteWorkspacePaths.add(relPath);
    const absDest = assertPathInsideRoot(wsRoot, relPath);

    // A name that the disk treats as another name is never written and never removed.
    if (nameGuard.blocks(relPath)) {
      conflicts.push(relPath);
      continue;
    }

    // Check if content actually changed relative to disk
    const existingBytes = existsSync(absDest) ? new Uint8Array(readFileSync(absDest)) : null;
    const diskSha = existingBytes ? sha256Hex(existingBytes) : null;
    if (diskSha === remoteEntry.sha256) continue;
    if (remoteFileMatchesBaseline({
      bundlePath: remoteEntry.bundle_path, remoteSha: remoteEntry.sha256, baselineBundle,
      agreedFileShas: params.agreedFileShas,
    })) continue;

    // Refuse to overwrite a file whose current disk contents were held back from the pre-write backup
    if (heldBackSet.has(relPath)) {
      conflicts.push(relPath);
      continue;
    }

    // Detect concurrent local edit, deletion, untracked creation, or missing baseline
    if (
      hasRemoteBaselineConflict({
        baselineBundle,
        bundlePath: remoteEntry.bundle_path,
        relPath,
        diskSha,
        remoteSha: remoteEntry.sha256,
        agreedFileShas: params.agreedFileShas,
        pendingApprovalSet,
        pendingBaselineBundle,
      })
    ) {
      conflicts.push(relPath);
      continue;
    }

    // Enforce remote-write threat model: non-safe files or executable scripts need explicit terminal approval.
    // Accepted notes are never safe by name; they pass only through `mayWriteNote`.
    const safeAutoByName = isAutoSyncSafeRemoteEdit(relPath, remoteEntry.executable);
    const safeNoteWrite =
      !safeAutoByName &&
      !params.approveScripts &&
      mayWriteNote({
        agent: params.agent,
        wsRoot,
        relPath,
        bundlePath: remoteEntry.bundle_path,
        slot: remoteEntry.slot,
        bytes: remoteBytes,
        remoteSha: remoteEntry.sha256,
        executable: remoteEntry.executable,
        confirmations: params.noteConfirmations,
        agreedFileShas: params.agreedFileShas,
        knownNotes: params.knownNotes,
      });
    const safeAuto = safeAutoByName || safeNoteWrite;
    if (!safeAuto && !params.approveScripts) {
      pendingApproval.push(relPath);
      continue;
    }

    // A second guard: a file never lands on one that this run wrote a moment ago.
    if (ledger.earlierName(absDest) !== null) {
      conflicts.push(relPath);
      continue;
    }
    const useSafeNoteCreate = isNotePath(relPath) && existingBytes === null;
    if (useSafeNoteCreate) {
      let createdMarker = false;
      if (params.beforeNoteWrite) {
        try {
          const reserved = params.beforeNoteWrite(relPath);
          if (!params.approveScripts && !reserved) {
            pendingApproval.push(relPath);
            continue;
          }
          createdMarker = reserved;
        } catch {
          if (!params.approveScripts) {
            pendingApproval.push(relPath);
            continue;
          }
        }
      }
      ensurePreWriteBackupCommitted();
      const createMode = params.approveScripts && remoteEntry.executable ? 0o700 : 0o600;
      try {
        createFileInsideRoot(wsRoot, absDest, remoteBytes, { mode: createMode });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST" || !isPathAbsentLstat(absDest)) {
          conflicts.push(relPath);
        } else {
          if (createdMarker) {
            try {
              params.noteWriteFailed?.(relPath);
            } catch {
              // Keep the marker if rollback fails.
            }
          }
          if (params.approveScripts) {
            throw err;
          }
          pendingApproval.push(relPath);
        }
        continue;
      }
    } else {
      ensurePreWriteBackupCommitted();
      // Atomic write (write temp file in same dir, then rename)
      mkdirSync(dirname(absDest), { recursive: true, mode: 0o700 });
      const tmpPath = `${absDest}.arbory-tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmpPath, remoteBytes, { mode: remoteEntry.executable ? 0o700 : 0o600 });
      renameSync(tmpPath, absDest);
    }
    ledger.record(absDest, relPath);
    applied.push(relPath);
  }

  // Detect and safely handle files present in agreed baseline but removed in remote snapshot
  for (const [relPath, baseInfo] of agreedBaselineMap.entries()) {
    if (remoteWorkspacePaths.has(relPath)) continue;
    if (isReservedRestorePath(relPath)) {
      conflicts.push(relPath);
      continue;
    }
    let resolvedRel: string;
    try {
      resolvedRel = resolveWorkspaceDestination(wsRoot, relPath, { followLeaf: false });
    } catch {
      conflicts.push(relPath);
      continue;
    }
    if (isReservedRestorePath(resolvedRel)) {
      conflicts.push(relPath);
      continue;
    }
    if (
      baseInfo.executable &&
      (!isAllowedExecutableWorkspacePath(relPath) || !isAllowedExecutableWorkspacePath(resolvedRel))
    ) {
      conflicts.push(relPath);
      continue;
    }
    const absDest = assertPathInsideRoot(wsRoot, relPath);
    // The new copy renamed this file by case, and this disk has it under the new name: not a removal.
    if (nameGuard.skipsRemoval(relPath)) continue;
    // The file that is here can be the file that was just written under another name.
    if (nameGuard.blocks(relPath)) {
      conflicts.push(relPath);
      continue;
    }
    if (!existsSync(absDest)) continue;
    if (ledger.earlierName(absDest) !== null) {
      conflicts.push(relPath);
      continue;
    }

    const existingBytes = new Uint8Array(readFileSync(absDest));
    const diskSha = sha256Hex(existingBytes);
    if (heldBackSet.has(relPath) || diskSha !== baseInfo.sha256) {
      conflicts.push(relPath);
      continue;
    }

    const isExecutable = baseInfo.executable || (statSync(absDest).mode & 0o111) !== 0;
    if (
      isExecutable &&
      (!isAllowedExecutableWorkspacePath(relPath) || !isAllowedExecutableWorkspacePath(resolvedRel))
    ) {
      conflicts.push(relPath);
      continue;
    }
    const safeAutoByName = isAutoSyncSafeRemoteEdit(relPath, isExecutable);
    const safeNoteRemove =
      !safeAutoByName &&
      !params.approveScripts &&
      mayRemoveNote({
        agent: params.agent,
        wsRoot,
        relPath,
        bundlePath: normalizeBundleRelativePath(`workspace/${relPath}`),
        baseExecutable: baseInfo.executable,
        confirmations: params.noteConfirmations,
        agreedFileShas: params.agreedFileShas,
      });
    const safeAuto = safeAutoByName || safeNoteRemove;
    if (!safeAuto && !params.approveScripts) {
      pendingApproval.push(relPath);
      continue;
    }

    ensurePreWriteBackupCommitted();
    const useSafeNoteRemove = safeNoteRemove || (Boolean(params.approveScripts) && isNotePath(relPath));
    if (useSafeNoteRemove) {
      let removed;
      try {
        removed = removeFileInsideRootIfUnchanged(wsRoot, absDest, baseInfo.sha256);
      } catch (err) {
        if (params.approveScripts) {
          throw err;
        }
        if (!isPathAbsentLstat(absDest)) {
          pendingApproval.push(relPath);
        } else {
          conflicts.push(relPath);
        }
        continue;
      }
      if (removed.outcome !== "removed") {
        conflicts.push(relPath);
        if (removed.kept_as) {
          noteKeptAs.push(removed.kept_as);
        }
        continue;
      }
    } else {
      rmSync(absDest, { force: true });
    }
    applied.push(relPath);
  }

  return {
    applied,
    pending_local_approval: pendingApproval,
    conflicts,
    pre_write_snapshot_id: preWriteCommitted ? preWriteBundle.manifest.snapshot_id : null,
    ...(nameGuard.notes.length > 0 ? { name_notes: nameGuard.notes } : {}),
    ...(jobNotes.length > 0 ? { job_notes: jobNotes } : {}),
    ...(noteKeptAs.length > 0 ? { note_kept_as: noteKeptAs } : {}),
  };
}

export interface DaemonServiceConfigOptions {
  noOpenBotConnection?: boolean;
  binPath?: string;
  nodePath?: string;
  scope?: "user" | "system";
  user?: string;
  stateDir?: string;
  openbotRoot?: string;
  arboryHome?: string;
  allowRemoteEdits?: boolean;
  intervalMs?: number;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SYSTEMD_USER_RE = /^[a-z_][a-z0-9_-]*[$]?$/;

function assertNoControlChars(value: string | undefined, fieldName: string): void {
  if (value !== undefined && CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid ${fieldName}: control characters are not allowed.`);
  }
}

function quoteSystemdArg(arg: string): string {
  const escaped = arg.replace(/%/g, "%%").replace(/\$/g, () => "$$");
  if (/[\s"'\\]/.test(escaped)) {
    return `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return escaped;
}

function formatSystemdEnv(name: string, value: string): string {
  const escapedValue = value.replace(/%/g, "%%");
  const assignment = `${name}=${escapedValue}`;
  return /[\s"'\\]/.test(assignment)
    ? `Environment="${assignment.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : `Environment=${assignment}`;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function resolveDefaultCliBinJs(): string | null {
  const candidates: string[] = [];
  if (process.argv[1]) {
    candidates.push(process.argv[1]);
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  candidates.push(join(moduleDir, "bin.js"), join(moduleDir, "..", "dist", "bin.js"));

  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const resolved = realpathSync(candidate);
      const name = basename(resolved);
      if (name === "bin.js" || name === "arbory") {
        return resolved;
      }
    } catch {
      // Try next candidate
    }
  }
  if (process.argv[1]) {
    try {
      if (existsSync(process.argv[1])) {
        return realpathSync(process.argv[1]);
      }
    } catch {
      // Ignore
    }
    return resolve(process.argv[1]);
  }
  return null;
}

function resolveDaemonExecTokens(options: DaemonServiceConfigOptions): string[] {
  if (options.binPath !== undefined) {
    if (!isAbsolute(options.binPath)) {
      throw new Error(`Invalid binPath "${shownPath(options.binPath)}": must be an absolute path.`);
    }
    const absBin = resolve(options.binPath);
    if (options.nodePath) {
      return [resolve(options.nodePath), absBin];
    }
    return [absBin];
  }
  const absNode = resolve(options.nodePath ?? process.execPath);
  const cliBinJs = resolveDefaultCliBinJs();
  return cliBinJs ? [absNode, cliBinJs] : [absNode];
}

export function renderDaemonServiceConfig(
  platform: "macos" | "linux",
  optionsOrBinPath?: string | DaemonServiceConfigOptions,
): string {
  const options: DaemonServiceConfigOptions =
    typeof optionsOrBinPath === "string" ? { binPath: optionsOrBinPath } : (optionsOrBinPath ?? {});

  assertNoControlChars(options.user, "user");
  assertNoControlChars(options.stateDir, "stateDir");
  assertNoControlChars(options.openbotRoot, "openbotRoot");
  assertNoControlChars(options.arboryHome, "arboryHome");
  assertNoControlChars(options.binPath, "binPath");
  assertNoControlChars(options.nodePath, "nodePath");

  if (options.user !== undefined && !SYSTEMD_USER_RE.test(options.user)) {
    throw new Error(`Invalid service user "${options.user}": must match /^[a-z_][a-z0-9_-]*[$]?$/.`);
  }

  const execTokens = resolveDaemonExecTokens(options);
  const daemonArgs: string[] = ["daemon"];
  if (options.stateDir) {
    daemonArgs.push("--state-dir", resolve(options.stateDir));
  }
  if (options.openbotRoot) {
    daemonArgs.push("--openbot-root", resolve(options.openbotRoot));
  }
  if (options.allowRemoteEdits) {
    daemonArgs.push("--allow-remote-edits");
  }
  if (options.noOpenBotConnection) {
    daemonArgs.push("--no-openbot-connection");
  }
  if (options.intervalMs !== undefined) {
    if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
      throw new Error(`Invalid intervalMs value: ${options.intervalMs}`);
    }
    daemonArgs.push("--interval-ms", String(options.intervalMs));
  }

  const envEntries: Array<[string, string]> = [];
  if (options.arboryHome) {
    envEntries.push(["ARBORY_HOME", resolve(options.arboryHome)]);
  }
  if (options.stateDir) {
    envEntries.push(["OPENCLAW_STATE_DIR", resolve(options.stateDir)]);
  }
  if (options.openbotRoot) {
    envEntries.push(["OPENBOT_AGENTS_ROOT", resolve(options.openbotRoot)]);
  }

  // The service needs its paths as they are, so none can be left out or replaced.
  const printedPaths = [...execTokens, ...daemonArgs.filter(isAbsolute), ...envEntries.map(([, value]) => value)];
  if (printedPaths.some(isSecretPath)) {
    throw new Error("No service definition is printed: a path in it looks like a secret. Use a path without one.");
  }

  if (platform === "macos") {
    const programArgsXml = [...execTokens, ...daemonArgs]
      .map((arg) => `    <string>${escapeXml(arg)}</string>`)
      .join("\n");
    const envBlock =
      envEntries.length > 0
        ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envEntries
            .map(([k, v]) => `    <key>${escapeXml(k)}</key><string>${escapeXml(v)}</string>`)
            .join("\n")}\n  </dict>\n`
        : "";
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>sh.arbory.daemon</string>
  <key>ProgramArguments</key>
  <array>
${programArgsXml}
  </array>
${envBlock}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/arbory-daemon.log</string>
  <key>StandardErrorPath</key><string>/tmp/arbory-daemon.err.log</string>
</dict>
</plist>
`;
  }

  const scope = options.scope ?? "user";
  if (scope !== "user" && scope !== "system") {
    throw new Error(`Unsupported daemon-config scope: ${String(scope)}. Expected "user" or "system".`);
  }

  for (const [field, path] of [["binPath", options.binPath], ["nodePath", options.nodePath]] as const) {
    if (path?.includes("$")) {
      throw new Error(`Invalid ${field}: $ is not allowed in systemd program paths.`);
    }
  }
  if (execTokens[0]?.includes("$")) {
    throw new Error("Invalid program path: $ is not allowed in systemd program paths.");
  }
  const execStart = [...execTokens, ...daemonArgs].map(quoteSystemdArg).join(" ");
  const envLines = envEntries.map(([k, v]) => formatSystemdEnv(k, v));

  if (scope === "system") {
    const userLine = options.user !== undefined ? `User=${options.user}` : "# User=<non-root-user>";
    const serviceLines = [
      "Type=simple",
      userLine,
      ...envLines,
      `ExecStart=${execStart}`,
      "Restart=on-failure",
      "RestartSec=10",
    ];
    return `[Unit]
Description=Arbory Local Agent Sync Daemon
After=network-online.target
Wants=network-online.target

[Service]
${serviceLines.join("\n")}

[Install]
WantedBy=multi-user.target
`;
  }

  const serviceLines = ["Type=simple", ...envLines, `ExecStart=${execStart}`, "Restart=on-failure", "RestartSec=10"];
  return `# For headless Linux servers, enable lingering so this user unit persists without an active login session:
#   loginctl enable-linger "$USER"
[Unit]
Description=Arbory Local Agent Sync Daemon
After=network.target

[Service]
${serviceLines.join("\n")}

[Install]
WantedBy=default.target
`;
}

export function getArboryHome(explicitHome?: string): string {
  return resolve(explicitHome ?? process.env.ARBORY_HOME ?? join(homedir(), ".arbory"));
}

const MACHINE_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** This machine's random id, or undefined when it has none yet. It says which uploads are its own. */
function readMachineId(home: string): string | undefined {
  const path = join(home, "machine-id");
  if (!existsSync(path)) return undefined;
  const id = readFileSync(path, "utf8").trim();
  return MACHINE_ID_RE.test(id) ? id : undefined;
}

/** Creates the id on first use. It is its own file, so that losing the sync state does not lose it. */
function ensureMachineId(home: string): string {
  const existing = readMachineId(home);
  if (existing) return existing;
  const path = join(home, "machine-id");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const text = `${randomUUID()}\n`;
  try {
    // "wx" keeps the id that another process has just written.
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // A damaged file is replaced.
    if (!readMachineId(home)) writeFileSync(path, text);
  }
  chmodSync(path, 0o600);
  return readMachineId(home)!;
}

function writePrivateJsonFile(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

export interface ArboryCliConfig {
  openbot_export_path?: string;
  /** This machine has used the OpenBot connection. */
  openbot_connection_seen?: boolean;
  /** Web app address from the last scan, and the server that sent it. */
  web_url?: string;
  web_url_server?: string;
  /** The server this machine has sent a scan to. It outlives a lost sync state. */
  scanned_server?: string;
  updated_at?: string;
}

export function loadArboryConfig(arboryHome?: string): ArboryCliConfig | null {
  const cfgPath = join(getArboryHome(arboryHome), "config.json");
  if (!existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as ArboryCliConfig;
  } catch {
    return null;
  }
}

export function saveArboryConfig(cfg: ArboryCliConfig, arboryHome?: string): string {
  const cfgPath = join(getArboryHome(arboryHome), "config.json");
  writePrivateJsonFile(cfgPath, cfg);
  return cfgPath;
}

function rememberScan(home: string, serverUrl: string): void {
  const saved = loadArboryConfig(home);
  if (saved?.scanned_server !== serverUrl) saveArboryConfig({ ...saved, scanned_server: serverUrl }, home);
}

/** False when this machine has no record of an upload or a scan, so that it may have nothing to keep. */
function mayHaveUploaded(home: string, serverUrl: string): boolean {
  return (
    Object.values(loadSyncState(home)).some((state) => state.last_uploaded_snapshot_id) ||
    loadArboryConfig(home)?.scanned_server === serverUrl
  );
}

function rememberWebUrl(home: string, serverUrl: string, webUrl: string): void {
  saveArboryConfig({ ...loadArboryConfig(home), web_url: webUrl, web_url_server: serverUrl }, home);
}

/** The web app address this server gave earlier. The API server's address is not it. */
function knownWebUrl(home: string, serverUrl: string): string | undefined {
  const saved = loadArboryConfig(home);
  return saved?.web_url_server === serverUrl ? saved.web_url?.replace(/\/+$/, "") : undefined;
}

const MISSING_EXPORT_NOTICE = "The OpenBot export file is gone.";

/** One run reads the config many times; it says only once that the remembered export is missing. */
function sayMissingExportOnce(warn: (msg: string) => void): (msg: string) => void {
  let said = false;
  return (msg) => {
    if (msg.startsWith(MISSING_EXPORT_NOTICE)) {
      if (said) return;
      said = true;
    }
    warn(msg);
  };
}

/** True when this machine has uploaded a copy of an OpenBot agent that was made with an export. */
function anyCopyMadeWithExport(arboryHome?: string): boolean {
  try {
    const home = getArboryHome(arboryHome);
    const store = new LocalSnapshotStore(join(home, "store"));
    return Object.keys(loadSyncState(home)).some((uid) => uploadedWithExport(home, store, uid));
  } catch {
    return false;
  }
}

export function resolveEffectiveOpenBotExport(
  explicitPath?: string,
  arboryHome?: string,
  warn?: (msg: string) => void,
): string | undefined {
  if (explicitPath?.trim()) {
    return resolve(explicitPath.trim());
  }
  const saved = loadArboryConfig(arboryHome)?.openbot_export_path?.trim();
  if (!saved) return undefined;
  const resolvedSaved = resolve(saved);
  if (!existsSync(resolvedSaved)) {
    // Said only when it is true: a last copy that was made with an export must exist on this machine.
    warn?.(
      anyCopyMadeWithExport(arboryHome)
        ? `${MISSING_EXPORT_NOTICE} Arbory uses the last copy.`
        : `${MISSING_EXPORT_NOTICE} Export again from OpenBot to get its names, memories and routines.`,
    );
    return undefined;
  }
  return resolvedSaved;
}

export function saveCloudConfig(cfg: CloudSyncConfig, arboryHome?: string): string {
  const cfgPath = join(getArboryHome(arboryHome), "cloud.json");
  writePrivateJsonFile(cfgPath, cfg);
  return cfgPath;
}

export const EXPIRED_PAIRING_CODE_MESSAGE =
  "The pairing code expired before it was approved (codes last 10 minutes). Run the same login command again to get a new code.";

export const DENIED_PAIRING_CODE_MESSAGE =
  "The pairing request was denied. Run the same login command again if you want to request a new pairing code.";

export { formatHeldBackReport };

export {
  AGENT_NOT_ACCEPTED_MESSAGE,
  AgentNotAcceptedError,
  buildMachineScanPayload,
  classifySyncErrorReason,
  computeScanAgentCoverage,
  computeScanAgentStats,
  describeHeldBackItem,
  describeIncluded,
  describeNotCopied,
  formatAgentCoverageSummary,
  formatDeclinedAgentMessage,
  formatSkippedSummary,
  isPartialCoverage,
  openClawJobsNotReadLine,
  sanitizeDisplayName,
  sanitizeStateMessage,
  type CoverageStatus,
  type DiscoveryDecision,
  type DiscoveryReasonCode,
  type DiscoveryStateUpdatePayload,
  type DiscoverySyncState,
  type MachineDecisionEntry,
  type MachineScanDiscoveryEntry,
  type MachineScanRequest,
  type MachineScanResponse,
  type ScanAgentCoverage,
  type ScanAgentEntry,
  type ScanAgentStats,
  type ScanCategoryStat,
};

export {
  RuntimeRegistry,
  detectUnsupportedRuntimeInstallations,
  formatNoAgentsMessage,
  formatUnknownAgentMessage,
  formatUnsupportedRuntimeMessage,
  type DetectedUnsupportedRuntime,
  type LiveRuntimeKind,
  type RuntimeRegistryOptions,
};

/** Tells the secret filter the key of the OpenBot connection, so that it cannot leave in a file. */
function knowOpenBotKey(options?: { env?: Record<string, string | undefined>; homeDir?: string }): void {
  readOpenBotConnectionKey(resolveOpenBotMcpDir({ env: options?.env, homeDir: options?.homeDir }));
}

/** The OpenBot connection for one pass, remembered once used, so that a removed key is not "not set up". */
export async function openOpenBotSessionForHome(
  arboryHome: string,
  options: { env?: Record<string, string | undefined>; homeDir?: string; skip?: boolean; maxAgeMs?: number } = {},
): Promise<OpenBotSession> {
  let seenBefore = loadArboryConfig(arboryHome)?.openbot_connection_seen === true;
  return openOpenBotSession({
    ...options,
    seenBefore,
    onConnected: () => {
      if (seenBefore) return;
      seenBefore = true;
      saveArboryConfig({ ...loadArboryConfig(arboryHome), openbot_connection_seen: true }, arboryHome);
    },
  });
}

export {
  addKnownNotes,
  canTakeNotes,
  decideRemoteEdits,
  getEditPermissionsLockPath,
  getEditPermissionsPath,
  getKnownNotesPath,
  isNotePath,
  loadEditPermissions,
  loadKnownNotes,
  mayRemoveNote,
  mayWriteNote,
  openBotStatusLines,
  pairingIdOf,
  parseNoteConfirmations,
  PERMISSIONS_UNREADABLE_WARNING,
  removeKnownNote,
  reserveKnownNote,
  withEditPermissionsLock,
  type EditPermissionDecisionEntry,
  type EditPermissionEntry,
  type EditPermissionsState,
  type KnownNotesState,
  type NoteConfirmations,
  type NoteConfirmationsFetchResult,
  type RemoteEditsDecision,
  type RemoteEditsReason,
};

export function createRuntimeRegistryForHome(options?: {
  stateDir?: string;
  openbotRoot?: string;
  openbotExport?: string;
  arboryHome?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  identityRegistry?: AgentIdentityRegistry;
  warn?: (msg: string) => void;
}): RuntimeRegistry {
  const home = getArboryHome(options?.arboryHome);
  knowOpenBotKey(options);
  const effectiveOpenBotExport = resolveEffectiveOpenBotExport(
    options?.openbotExport,
    home,
    options?.warn ? lineSink(options.warn) : undefined,
  );
  return new RuntimeRegistry({
    homeDir: options?.homeDir,
    env: options?.env,
    stateDir: options?.stateDir,
    openbotRoot: options?.openbotRoot,
    openbotExport: effectiveOpenBotExport,
    arboryHome: home,
    identityRegistry:
      options && "identityRegistry" in options
        ? options.identityRegistry
        : new AgentIdentityRegistry(join(home, "identities.json")),
  });
}

export async function resolveDiscoveredAgent(
  agentSelector: string,
  options?: { stateDir?: string; openbotRoot?: string; arboryHome?: string },
): Promise<DiscoveredAgent> {
  const registry = createRuntimeRegistryForHome(options);
  return registry.resolveAgent(agentSelector);
}

export async function resolveDiscoveredOpenClawAgent(
  agentSelector: string,
  stateDir?: string,
  arboryHome?: string,
): Promise<DiscoveredAgent> {
  return resolveDiscoveredAgent(agentSelector, { stateDir, arboryHome });
}

export function loadCloudConfigFromHome(arboryHome?: string): CloudSyncConfig {
  const cfgPath = join(getArboryHome(arboryHome), "cloud.json");
  const login = suggestCommand("login");
  const relogin = login ? `re-run \`${login}\`` : "log in again";
  const Relogin = relogin.charAt(0).toUpperCase() + relogin.slice(1);
  if (!existsSync(cfgPath)) {
    throw new Error(
      `Not logged into Arbory Cloud. ${login ? `Run \`${login} --server https://api.arbory.sh --device\`` : "Log in"} first (or pass \`--server <url> --token <token>\` for machine-token pairing).`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
  } catch {
    throw new Error(`Corrupt cloud configuration file; ${relogin}.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid Arbory Cloud config at ${cfgPath}. ${Relogin}.`);
  }
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec.server_url !== "string" ||
    !rec.server_url.trim() ||
    typeof rec.machine_token !== "string" ||
    !rec.machine_token.trim()
  ) {
    throw new Error(
      `Invalid Arbory Cloud config at ${cfgPath}: missing server_url or machine_token. ${Relogin}.`,
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rec.server_url);
  } catch {
    throw new Error(`Invalid Arbory Cloud config at ${cfgPath}: invalid server_url. ${Relogin}.`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(
      `Invalid Arbory Cloud config at ${cfgPath}: server_url must use http or https. ${Relogin}.`,
    );
  }
  return parsed as CloudSyncConfig;
}

export function loadOptionalCloudConfig(arboryHome?: string): CloudSyncConfig | null {
  try {
    return loadCloudConfigFromHome(arboryHome);
  } catch {
    return null;
  }
}

function validateServerUrl(rawServer: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawServer);
  } catch {
    throw new Error(
      `Invalid server URL "${rawServer}". Pass a valid http(s) URL (for hosted Arbory Cloud, use --server https://api.arbory.sh).`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid server URL "${rawServer}": protocol must be http or https (for hosted Arbory Cloud, use --server https://api.arbory.sh).`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

function formatFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const c = cause as { code?: unknown; message?: unknown };
    const parts = [
      typeof c.code === "string" ? c.code : null,
      typeof c.message === "string" ? c.message : null,
    ].filter(Boolean);
    if (parts.length > 0) {
      return `${err.message} (${parts.join(": ")})`;
    }
  }
  return err.message;
}

export function loginWithToken(params: {
  server: string;
  token: string;
  allowRemoteEdits?: boolean;
  hostId?: string;
  arboryHome?: string;
  lockWaitMs?: number;
}): { configPath: string; config: CloudSyncConfig; closed_agents: number; permissions_moved: boolean } {
  const serverUrl = validateServerUrl(params.server);
  const home = getArboryHome(params.arboryHome);
  return withEditPermissionsLock(
    home,
    () => {
      const prev = loadOptionalCloudConfig(home);
      const samePairing =
        prev !== null &&
        prev.server_url.replace(/\/+$/, "") === serverUrl &&
        prev.machine_token === params.token;
      const cleared = samePairing
        ? { closed: 0, movedDamaged: false }
        : clearAllowedEditPermissions(home);
      const config: CloudSyncConfig = {
        server_url: serverUrl,
        machine_token: params.token,
        host_id: params.hostId ?? hostname(),
        allow_remote_edits: Boolean(params.allowRemoteEdits),
      };
      const configPath = saveCloudConfig(config, home);
      return {
        configPath,
        config,
        closed_agents: cleared.closed,
        permissions_moved: cleared.movedDamaged,
      };
    },
    params.lockWaitMs,
  );
}

export interface DeviceAuthPromptInfo {
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in?: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function tryParseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Authenticates this host using the Arbory Cloud OAuth-style device code flow
 * (`/api/v1/auth/device/start` + `/api/v1/auth/device/poll`) and stores the issued
 * machine token in `~/.arbory/cloud.json` with mode `0600`.
 */
export async function loginWithDeviceFlow(params: {
  server: string;
  allowRemoteEdits?: boolean;
  hostId?: string;
  arboryHome?: string;
  pollIntervalMs?: number;
  onPrompt?: (info: DeviceAuthPromptInfo) => void;
  fetchImpl?: typeof fetch;
}): Promise<{ configPath: string; config: CloudSyncConfig; closed_agents: number; permissions_moved: boolean }> {
  const serverUrl = validateServerUrl(params.server);
  const hostId = safeHostLabel(params.hostId ?? hostname());
  const fetchFn = params.fetchImpl ?? fetch;

  let startRes: Response;
  try {
    startRes = await fetchFn(`${serverUrl}/api/v1/auth/device/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host_id: hostId, host_name: hostId }),
    });
  } catch (err) {
    throw new Error(
      `Could not reach Arbory Cloud at ${serverUrl}: ${formatFetchError(err)}. Check your network connection and verify --server (for hosted Arbory Cloud, use --server https://api.arbory.sh).`,
    );
  }
  if (!startRes.ok) {
    throw new Error(
      `Server at ${serverUrl} rejected Arbory device login (HTTP ${startRes.status}). Verify --server points to an Arbory Cloud API (for hosted Arbory Cloud, use --server https://api.arbory.sh).`,
    );
  }

  const startRaw = await startRes.text();
  const startData = tryParseJson(startRaw) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_url?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  } | null;
  if (!startData || typeof startData.device_code !== "string" || !startData.device_code || typeof startData.user_code !== "string" || !startData.user_code) {
    throw new Error(
      `Server at ${serverUrl} returned an unexpected response (not an Arbory Cloud API). Verify --server (for hosted Arbory Cloud, use --server https://api.arbory.sh).`,
    );
  }

  const expiresInSeconds = Math.max(1, typeof startData.expires_in === "number" ? startData.expires_in : 600);
  const verificationUri = startData.verification_uri ?? startData.verification_url ?? `${serverUrl}/device`;
  params.onPrompt?.({
    user_code: startData.user_code,
    verification_uri: verificationUri,
    verification_uri_complete: startData.verification_uri_complete,
    expires_in: expiresInSeconds,
  });

  const expiresInMs = expiresInSeconds * 1000;
  const deadline = Date.now() + expiresInMs;
  let intervalMs = params.pollIntervalMs ?? Math.max(250, (startData.interval ?? 2) * 1000);

  while (Date.now() < deadline) {
    await sleepMs(Math.min(intervalMs, Math.max(10, deadline - Date.now())));

    let pollRes: Response;
    try {
      pollRes = await fetchFn(`${serverUrl}/api/v1/auth/device/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: startData.device_code, host_id: hostId, host_name: hostId }),
      });
    } catch (err) {
      throw new Error(
        `Lost connection to Arbory Cloud at ${serverUrl} while waiting for approval: ${formatFetchError(err)}. Check your network connection and verify --server (for hosted Arbory Cloud, use --server https://api.arbory.sh).`,
      );
    }
    const rawText = await pollRes.text();
    const pollData = tryParseJson(rawText);

    const errCode = typeof pollData?.error === "string" ? pollData.error : null;
    const status = typeof pollData?.status === "string" ? pollData.status : null;

    if (status === "expired" || errCode === "expired" || errCode === "expired_token") {
      throw new Error(EXPIRED_PAIRING_CODE_MESSAGE);
    }
    if (status === "denied" || errCode === "denied" || errCode === "access_denied") {
      throw new Error(DENIED_PAIRING_CODE_MESSAGE);
    }

    if (pollRes.status === 202 || pollRes.status === 428) {
      continue;
    }

    if (pollRes.status === 400) {
      if (errCode === "authorization_pending" || status === "pending" || status === "authorization_pending") {
        continue;
      }
      if (errCode === "slow_down" || status === "slow_down") {
        intervalMs += 2000;
        continue;
      }
      throw new Error(`Device login poll failed (400): ${rawText}`);
    }

    if (!pollRes.ok) {
      throw new Error(`Device login poll failed (${pollRes.status}): ${rawText}`);
    }

    if (status === "pending" || status === "authorization_pending") {
      continue;
    }
    if (status === "slow_down") {
      intervalMs += 2000;
      continue;
    }

    const issuedToken =
      (typeof pollData?.machine_token === "string" && pollData.machine_token) ||
      (typeof pollData?.token === "string" && pollData.token) ||
      (typeof pollData?.access_token === "string" && pollData.access_token) ||
      null;
    if (!issuedToken) {
      throw new Error("Device login approved, but server did not return a machine token.");
    }

    return loginWithToken({
      server: serverUrl,
      token: issuedToken,
      allowRemoteEdits: params.allowRemoteEdits,
      hostId,
      arboryHome: params.arboryHome,
    });
  }

  throw new Error(EXPIRED_PAIRING_CODE_MESSAGE);
}

export interface AgentCloudLink {
  agent_uid: string;
  runtime: RuntimeKind;
  runtime_agent_id: string;
  display_name: string;
  workspace_path: string;
  remote_edits_allowed: boolean;
  linked_at: string;
  updated_at: string;
}

export interface LinksConfigFile {
  version: 1;
  links: Record<string, AgentCloudLink>;
}

export function getLinksPath(arboryHome?: string): string {
  return join(getArboryHome(arboryHome), "links.json");
}

export function loadLinksConfig(arboryHome?: string): LinksConfigFile {
  const linksPath = getLinksPath(arboryHome);
  if (!existsSync(linksPath)) {
    return { version: 1, links: {} };
  }
  const parsed = JSON.parse(readFileSync(linksPath, "utf8")) as Partial<LinksConfigFile> | null;
  return {
    version: 1,
    links: parsed?.links && typeof parsed.links === "object" ? parsed.links : {},
  };
}

export function saveLinksConfig(cfg: LinksConfigFile, arboryHome?: string): string {
  const linksPath = getLinksPath(arboryHome);
  writePrivateJsonFile(linksPath, cfg);
  return linksPath;
}

/**
 * Records an explicit local agent-to-Cloud link (agent_uid + remote_edits_allowed) in `~/.arbory/links.json` (mode 0600).
 */
export async function linkAgent(params: {
  agentSelector: string;
  stateDir?: string;
  openbotRoot?: string;
  allowRemoteEdits?: boolean;
  arboryHome?: string;
}): Promise<{ linksPath: string; link: AgentCloudLink }> {
  const target = await resolveDiscoveredAgent(params.agentSelector, {
    stateDir: params.stateDir,
    openbotRoot: params.openbotRoot,
    arboryHome: params.arboryHome,
  });
  if (target.runtime === "openbot" && params.allowRemoteEdits) {
    throw new Error(OPENBOT_STAGE_B_APPLY_ERROR);
  }
  const existing = loadLinksConfig(params.arboryHome);
  const prior = existing.links[target.agent_uid];
  const now = new Date().toISOString();

  const link: AgentCloudLink = {
    agent_uid: target.agent_uid,
    runtime: target.runtime,
    runtime_agent_id: target.runtime_agent_id,
    display_name: target.display_name,
    workspace_path: target.workspace_path,
    remote_edits_allowed: Boolean(params.allowRemoteEdits),
    linked_at: prior?.linked_at ?? now,
    updated_at: now,
  };
  existing.links[target.agent_uid] = link;
  const linksPath = saveLinksConfig(existing, params.arboryHome);
  return { linksPath, link };
}

/**
 * Allows or disallows automatic remote edits (and accepted notes) for one OpenClaw agent
 * in `$ARBORY_HOME/edit-permissions.json` (mode 0600).
 */
export async function setAgentEditPermission(params: {
  agentSelector: string;
  allowed: boolean;
  stateDir?: string;
  openbotRoot?: string;
  arboryHome?: string;
  lockWaitMs?: number;
}): Promise<{ permissionsPath: string; agent: DiscoveredAgent; allowed: boolean }> {
  const target = await resolveDiscoveredAgent(params.agentSelector, {
    stateDir: params.stateDir,
    openbotRoot: params.openbotRoot,
    arboryHome: params.arboryHome,
  });
  if (target.runtime === "openbot") {
    throw new Error(OPENBOT_STAGE_B_APPLY_ERROR);
  }
  const home = getArboryHome(params.arboryHome);
  const permissionsPath = withEditPermissionsLock(
    home,
    () => {
      let pairing: string | undefined;
      if (params.allowed) {
        const cfg = loadOptionalCloudConfig(home);
        if (!cfg) {
          const login = suggestCommand("login");
          throw new Error(
            `Not logged into Arbory Cloud. ${login ? `Run \`${login} --server https://api.arbory.sh --device\`` : "Log in"} first before running allow-edits.`,
          );
        }
        pairing = pairingIdOf(cfg.server_url, cfg.machine_token);
      }
      const state = readEditPermissionRecords(home);
      if (!state.readable) {
        throw new Error(
          `Cannot update ${shownPath(getEditPermissionsPath(home))}: file is damaged or unreadable. Fix or remove it first; nothing was changed.`,
        );
      }
      state.records.set(target.agent_uid, {
        allowed: params.allowed,
        updated_at: new Date().toISOString(),
        ...(pairing !== undefined ? { pairing } : {}),
      });
      return writeEditPermissions(home, state.records);
    },
    params.lockWaitMs,
  );
  return { permissionsPath, agent: target, allowed: params.allowed };
}

export interface RemoteApplyPreviewItem {
  bundle_path: string;
  runtime_path: string;
  slot: string;
  bytes: number;
  executable: boolean;
  action: "create" | "update" | "delete";
}

export interface RemoteApplyPreview {
  remote_snapshot_id: string;
  auto_sync_files: RemoteApplyPreviewItem[];
  pending_local_approval: RemoteApplyPreviewItem[];
  conflicts: string[];
  unchanged_count: number;
  /** Why names are a conflict when this disk treats two names as one file. */
  name_notes?: string[];
  /** Note when the reserved OpenClaw jobs file changed remotely (never written on pull). */
  job_notes?: string[];
}

/**
 * Computes a read-only preview of what `arbory apply` would apply or flag without mutating disk or store.
 */
export function previewRemoteSnapshot(params: {
  agent: DiscoveredAgent;
  currentCollection?: CollectionResult;
  remoteBundle: BundlePayload;
  localStore: LocalSnapshotStore;
  agreedBaselineSnapshotId?: string | null;
  agreedSnapshotIds?: readonly (string | null | undefined)[];
  agreedFileShas?: Readonly<Record<string, string>>;
  hasExplicitSyncState?: boolean;
  pendingBaselineSnapshotId?: string | null;
  pendingApprovalPaths?: ReadonlySet<string>;
  noteConfirmations?: NoteConfirmations | null;
  knownNotes?: ReadonlySet<string>;
  /** Only for tests: how to find out which names the disk treats as one. */
  nameCheck?: DiskNameCheck;
}): RemoteApplyPreview {
  const check = verifyBundlePayload(params.remoteBundle);
  if (!check.valid) {
    throw new Error(`Refusing to preview invalid remote bundle: ${sanitizeRemoteErrorText(check.errors.join("; "))}`);
  }
  assertRemoteBundleAgent(params.remoteBundle, params.agent.agent_uid);
  assertRemoteBundleRuntime(params.remoteBundle, params.agent);

  const wsRoot = resolve(params.agent.workspace_path);
  assertSafeRemoteWorkspaceEntries(params.remoteBundle, wsRoot, "preview");
  const baselineBundle = resolveRemoteBaselineBundle({
    localStore: params.localStore,
    agentUid: params.agent.agent_uid,
    remoteParentSnapshotId: params.remoteBundle.manifest.parent_snapshot_id,
    agreedSnapshotIds: params.agreedSnapshotIds ?? [params.agreedBaselineSnapshotId],
    hasExplicitSyncState: params.hasExplicitSyncState,
  });
  const pendingBaselineBundle = loadBundleSafe(
    params.localStore,
    params.agent.agent_uid,
    params.pendingBaselineSnapshotId,
  );
  const pendingApprovalSet = normalizePendingApprovalSet(params.pendingApprovalPaths);

  const autoSyncFiles: RemoteApplyPreviewItem[] = [];
  const pendingApproval: RemoteApplyPreviewItem[] = [];
  const conflicts = nonWorkspaceRemoteConflicts({
    remoteBundle: params.remoteBundle, baselineBundle, agreedFileShas: params.agreedFileShas,
    currentCollection: params.currentCollection,
  });
  const jobNotes = remoteJobsNotes({
    remoteBundle: params.remoteBundle, baselineBundle, agreedFileShas: params.agreedFileShas,
    currentCollection: params.currentCollection,
  });
  let unchangedCount = 0;
  const remoteWorkspacePaths = new Set<string>();
  const agreedBaselineMap = collectAgreedWorkspaceBaseline({
    baselineBundle,
    pendingBaselineBundle,
    pendingApprovalSet,
    agreedFileShas: params.agreedFileShas,
  });
  const nameGuard = new RemoteNameGuard(
    wsRoot,
    params.remoteBundle.manifest.files
      .filter((f) => f.bundle_path.startsWith("workspace/"))
      .map((f) => normalizeBundleRelativePath(f.bundle_path.slice("workspace/".length))),
    agreedBaselineMap.keys(),
    params.agent,
    params.nameCheck,
  );

  for (const remoteEntry of params.remoteBundle.manifest.files) {
    const remoteBytes = params.remoteBundle.blobs.get(remoteEntry.bundle_path);
    if (!remoteBytes) continue;
    if (!remoteEntry.bundle_path.startsWith("workspace/")) continue;

    const relPath = normalizeBundleRelativePath(remoteEntry.bundle_path.slice("workspace/".length));
    remoteWorkspacePaths.add(relPath);
    const absDest = assertPathInsideRoot(wsRoot, relPath);
    if (nameGuard.blocks(relPath)) {
      conflicts.push(relPath);
      continue;
    }

    const existingBytes = existsSync(absDest) ? new Uint8Array(readFileSync(absDest)) : null;
    const diskSha = existingBytes ? sha256Hex(existingBytes) : null;
    if (diskSha === remoteEntry.sha256) {
      unchangedCount++;
      continue;
    }

    if (remoteFileMatchesBaseline({
      bundlePath: remoteEntry.bundle_path, remoteSha: remoteEntry.sha256, baselineBundle,
      agreedFileShas: params.agreedFileShas,
    })) continue;

    const wouldBeHeldBack =
      isHardBlockedFilePath(relPath) !== null ||
      (existingBytes !== null &&
        scanCandidateBytes({
          bundle_path: remoteEntry.bundle_path,
          runtime_path: relPath,
          slot: remoteEntry.slot,
          bytes: existingBytes,
        }).length > 0);
    if (
      wouldBeHeldBack ||
      hasRemoteBaselineConflict({
        baselineBundle,
        bundlePath: remoteEntry.bundle_path,
        relPath,
        diskSha,
        remoteSha: remoteEntry.sha256,
        agreedFileShas: params.agreedFileShas,
        pendingApprovalSet,
        pendingBaselineBundle,
      })
    ) {
      conflicts.push(relPath);
      continue;
    }

    const item: RemoteApplyPreviewItem = {
      bundle_path: remoteEntry.bundle_path,
      runtime_path: relPath,
      slot: remoteEntry.slot,
      bytes: remoteBytes.byteLength,
      executable: remoteEntry.executable,
      action: existingBytes ? "update" : "create",
    };
    const safeAuto =
      isAutoSyncSafeRemoteEdit(relPath, remoteEntry.executable) ||
      mayWriteNote({
        agent: params.agent,
        wsRoot,
        relPath,
        bundlePath: remoteEntry.bundle_path,
        slot: remoteEntry.slot,
        bytes: remoteBytes,
        remoteSha: remoteEntry.sha256,
        executable: remoteEntry.executable,
        confirmations: params.noteConfirmations,
        agreedFileShas: params.agreedFileShas,
        knownNotes: params.knownNotes,
      });
    if (safeAuto) {
      autoSyncFiles.push(item);
    } else {
      pendingApproval.push(item);
    }
  }

  for (const [relPath, baseInfo] of agreedBaselineMap.entries()) {
    if (remoteWorkspacePaths.has(relPath)) continue;
    if (isReservedRestorePath(relPath)) {
      conflicts.push(relPath);
      continue;
    }
    let resolvedRel: string;
    try {
      resolvedRel = resolveWorkspaceDestination(wsRoot, relPath, { followLeaf: false });
    } catch {
      conflicts.push(relPath);
      continue;
    }
    if (isReservedRestorePath(resolvedRel)) {
      conflicts.push(relPath);
      continue;
    }
    if (
      baseInfo.executable &&
      (!isAllowedExecutableWorkspacePath(relPath) || !isAllowedExecutableWorkspacePath(resolvedRel))
    ) {
      conflicts.push(relPath);
      continue;
    }
    const absDest = assertPathInsideRoot(wsRoot, relPath);
    if (nameGuard.skipsRemoval(relPath)) continue;
    if (nameGuard.blocks(relPath)) {
      conflicts.push(relPath);
      continue;
    }
    if (!existsSync(absDest)) continue;

    const existingBytes = new Uint8Array(readFileSync(absDest));
    const diskSha = sha256Hex(existingBytes);
    const bundlePath = normalizeBundleRelativePath(`workspace/${relPath}`);
    const wouldBeHeldBack =
      isHardBlockedFilePath(relPath) !== null ||
      scanCandidateBytes({
        bundle_path: bundlePath,
        runtime_path: relPath,
        slot: baseInfo.slot,
        bytes: existingBytes,
      }).length > 0;
    if (wouldBeHeldBack || diskSha !== baseInfo.sha256) {
      conflicts.push(relPath);
      continue;
    }

    const isExecutable = baseInfo.executable || (statSync(absDest).mode & 0o111) !== 0;
    if (
      isExecutable &&
      (!isAllowedExecutableWorkspacePath(relPath) || !isAllowedExecutableWorkspacePath(resolvedRel))
    ) {
      conflicts.push(relPath);
      continue;
    }
    const item: RemoteApplyPreviewItem = {
      bundle_path: bundlePath,
      runtime_path: relPath,
      slot: baseInfo.slot,
      bytes: existingBytes.byteLength,
      executable: isExecutable,
      action: "delete",
    };
    const safeAuto =
      isAutoSyncSafeRemoteEdit(relPath, isExecutable) ||
      mayRemoveNote({
        agent: params.agent,
        wsRoot,
        relPath,
        bundlePath,
        baseExecutable: baseInfo.executable,
        confirmations: params.noteConfirmations,
        agreedFileShas: params.agreedFileShas,
      });
    if (safeAuto) {
      autoSyncFiles.push(item);
    } else {
      pendingApproval.push(item);
    }
  }

  return {
    remote_snapshot_id: params.remoteBundle.manifest.snapshot_id,
    auto_sync_files: autoSyncFiles,
    pending_local_approval: pendingApproval,
    conflicts,
    unchanged_count: unchangedCount,
    ...(nameGuard.notes.length > 0 ? { name_notes: nameGuard.notes } : {}),
    ...(jobNotes.length > 0 ? { job_notes: jobNotes } : {}),
  };
}

export type ApplyCommandOutcome =
  | { mode: "no_remote"; agent: DiscoveredAgent }
  | { mode: "preview"; agent: DiscoveredAgent; preview: RemoteApplyPreview }
  | {
      mode: "applied";
      agent: DiscoveredAgent;
      remote_snapshot_id: string;
      result: RemoteApplyResult;
      host_status_reported?: HostAgentStatusPayload;
    };

/**
 * Fetches the latest remote snapshot for an agent and either previews pending changes
 * or applies them (including scripts / non-auto-sync files) when `yes: true`.
 */
export async function runApply(params: {
  agentSelector: string;
  stateDir?: string;
  openbotRoot?: string;
  yes?: boolean;
  arboryHome?: string;
}): Promise<ApplyCommandOutcome> {
  const home = getArboryHome(params.arboryHome);
  const registry = createRuntimeRegistryForHome({
    stateDir: params.stateDir,
    openbotRoot: params.openbotRoot,
    arboryHome: home,
  });
  const target = await registry.resolveAgent(params.agentSelector);
  if (target.runtime === "openbot") {
    throw new Error(OPENBOT_STAGE_B_APPLY_ERROR);
  }
  const cfg = loadCloudConfigFromHome(home);
  const store = new LocalSnapshotStore(join(home, "store"));
  const client = new CloudSyncClient(cfg);

  const remote = await client.fetchLatestRemoteBundle(target.agent_uid);
  if (!remote) {
    return { mode: "no_remote", agent: target };
  }
  assertRemoteBundleRuntime(remote, target);

  const agentSync = upgradeLegacyAgreedFileShas(home, target.agent_uid, store, loadSyncState(home)[target.agent_uid], remote);
  const pendingBaselineSnapshotId = agentSync?.pending_baseline_snapshot_id ?? null;
  const pendingApprovalPaths = new Set(agentSync?.pending_approval_paths ?? []);
  const agreedSnapshotIds = [
    agentSync?.last_agreed_snapshot_id,
    agentSync?.last_applied_remote_snapshot_id,
    agentSync?.last_uploaded_snapshot_id,
  ];
  const agreedFileShas = agentSync?.agreed_file_shas;

  const links = loadLinksConfig(home);
  const editPermissions = loadEditPermissions(home);
  const remoteEditsDecision = decideRemoteEdits({
    agent: target,
    hostOptedIn: Boolean(cfg.allow_remote_edits),
    link: links.links[target.agent_uid],
    permissions: editPermissions,
    pairingId: pairingIdOf(cfg.server_url, cfg.machine_token),
  });
  const knownNotesState = loadKnownNotes(home);
  const knownNotes = mergeKnownNotes(agentSync?.known_notes, knownNotesState, target.agent_uid);

  if (!params.yes) {
    const noteConfirmations = knownNotesState.readable
      ? await fetchNoteConfirmationsIfNeeded({
          client,
          agent: target,
          remote,
          editsAllowed: remoteEditsDecision.allowed,
          agreedFileShas,
          knownNotes,
        })
      : null;
    const preview = previewRemoteSnapshot({
      agent: target,
      currentCollection: await registry.getAdapter(target.runtime).collect(target),
      remoteBundle: remote,
      localStore: store,
      agreedSnapshotIds,
      agreedFileShas,
      hasExplicitSyncState: true,
      pendingBaselineSnapshotId,
      pendingApprovalPaths,
      noteConfirmations,
      knownNotes,
    });
    return { mode: "preview", agent: target, preview };
  }

  if (remoteEditsDecision.reason === "agent_off") {
    const cmd = suggestCommand(`allow-edits ${agentWord(target)}`);
    throw new Error(
      `Remote edits are disabled for ${target.display_name} (${target.runtime}:${target.runtime_agent_id}).${cmd ? ` Run \`${cmd}\` to allow them.` : " Run `arbory allow-edits <agent>` to allow them."}`,
    );
  }
  if (remoteEditsDecision.reason === "permissions_unreadable") {
    throw new Error(
      `Cannot apply remote edits because ${shownPath(getEditPermissionsPath(home))} is damaged or unreadable. Fix or remove it first; nothing was written.`,
    );
  }

  const createdMarkers = new Map<string, boolean>();
  const result = await applyRemoteSnapshotSafely({
    agent: target,
    remoteBundle: remote,
    localStore: store,
    allowRemoteEdits: true,
    approveScripts: true,
    agreedSnapshotIds,
    agreedFileShas,
    hasExplicitSyncState: true,
    pendingBaselineSnapshotId,
    pendingApprovalPaths,
    beforeNoteWrite: (relPath) => {
      try {
        const made = reserveKnownNote(home, target.agent_uid, relPath);
        createdMarkers.set(relPath, made);
        return made;
      } catch {
        // If known-notes markers cannot be updated, explicit `apply --yes` still proceeds.
        createdMarkers.set(relPath, false);
        return false;
      }
    },
    noteWriteFailed: (relPath) => {
      if (createdMarkers.get(relPath)) {
        removeKnownNote(home, target.agent_uid, relPath);
      }
    },
  });
  const nextAgreedFileShas = computeUpdatedAgreedFileShasAfterRemotePass({
    previousAgreedFileShas: agreedFileShas,
    wsRoot: resolve(target.workspace_path),
    remoteManifest: remote.manifest,
    conflicts: result.conflicts,
    pendingApproval: result.pending_local_approval,
  });
  if (result.conflicts.length === 0 && result.pending_local_approval.length === 0) {
    persistAppliedRemoteSnapshot(store, remote);
    updateAgentSyncState(home, target.agent_uid, {
      last_applied_remote_snapshot_id: remote.manifest.snapshot_id,
      last_agreed_snapshot_id: remote.manifest.snapshot_id,
      agreed_file_shas: nextAgreedFileShas,
      pending_remote_snapshot_id: null,
      pending_approval_paths: [],
      pending_baseline_snapshot_id: null,
    });
  } else if (result.applied.length > 0) {
    updateAgentSyncState(home, target.agent_uid, {
      agreed_file_shas: nextAgreedFileShas,
    });
  }

  const afterSync = loadSyncState(home)[target.agent_uid];
  const remoteEditsEnabled = remoteEditsDecision.allowed;
  const hostStatusPayload: HostAgentStatusPayload =
    result.conflicts.length > 0
      ? {
          host_id: safeHostLabel(cfg.host_id),
          host_name: safeHostLabel(hostname()),
          remote_edits_enabled: remoteEditsEnabled,
          applied_snapshot_id:
            agentSync?.last_agreed_snapshot_id ??
            agentSync?.last_applied_remote_snapshot_id ??
            agentSync?.last_uploaded_snapshot_id ??
            null,
          pending_snapshot_id: remote.manifest.snapshot_id,
          pending_paths: [],
          conflict_paths: result.conflicts,
          conflict_agreed: buildConflictAgreed(result.conflicts, afterSync?.agreed_file_shas),
          can_take_notes: canTakeNotes(target, { knownNotesReadable: knownNotesState.readable }),
          status: "conflict",
          detail: `Apply conflict in ${result.conflicts.length} file(s).`,
        }
      : {
          host_id: safeHostLabel(cfg.host_id),
          host_name: safeHostLabel(hostname()),
          remote_edits_enabled: remoteEditsEnabled,
          applied_snapshot_id: remote.manifest.snapshot_id,
          pending_snapshot_id: null,
          pending_paths: [],
          conflict_paths: [],
          conflict_agreed: [],
          can_take_notes: canTakeNotes(target, { knownNotesReadable: knownNotesState.readable }),
          status: "in_sync",
          detail: null,
        };
  await reportHostAgentStatus(cfg, target.agent_uid, hostStatusPayload);

  return {
    mode: "applied",
    agent: target,
    remote_snapshot_id: remote.manifest.snapshot_id,
    result,
    host_status_reported: hostStatusPayload,
  };
}

export interface AgentSyncState {
  last_uploaded_snapshot_id: string | null;
  last_applied_remote_snapshot_id: string | null;
  last_agreed_snapshot_id?: string | null;
  agreed_file_shas?: Record<string, string>;
  agreed_file_shas_format?: "bundle_path";
  agreed_file_shas_tracks_non_workspace?: boolean;
  pending_remote_snapshot_id?: string | null;
  pending_approval_paths?: string[];
  pending_baseline_snapshot_id?: string | null;
  /** Note paths that were once agreed on this machine; they never come back by themselves. */
  known_notes?: string[];
  /** An `added` report the server has not confirmed yet. Every later pass sends it again. */
  pending_confirmation?: PendingConfirmation | null;
  /** The last upload of this OpenBot agent held content of an export: memories, routines, settings. */
  uploaded_with_export?: boolean;
  /** When the live list of the OpenBot connection was last read for this agent. */
  memories_read_at?: string;
  /** The newest web edit of this OpenBot agent that the user was told about. */
  told_web_snapshot_id?: string;
  /** What the last uploaded copy of an OpenBot agent holds, for a later pass that keeps it. */
  last_copy?: LastUploadedCopy | null;
}

export interface LastUploadedCopy {
  snapshot_id: string;
  /** When the export of that upload was written, or null when it did not say. */
  exported_at: string | null;
  display_name: string;
  sources: AgentDiscoverySource[];
  coverage: ScanAgentCoverage;
  stats: ScanAgentStats;
}

export type PendingConfirmation = Pick<DiscoveryStateUpdatePayload, "snapshot_id" | "held_back_files" | "coverage">;

export type SyncStateMap = Record<string, AgentSyncState>;

export function getSyncStatePath(arboryHome?: string): string {
  return join(getArboryHome(arboryHome), "sync-state.json");
}

export function loadSyncState(arboryHome?: string): SyncStateMap {
  const syncStatePath = getSyncStatePath(arboryHome);
  if (!existsSync(syncStatePath)) {
    return {};
  }
  const parsed = JSON.parse(readFileSync(syncStatePath, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const out: SyncStateMap = {};
  for (const [uid, val] of Object.entries(parsed as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const entry: AgentSyncState = {
      last_uploaded_snapshot_id:
        typeof rec.last_uploaded_snapshot_id === "string" ? rec.last_uploaded_snapshot_id : null,
      last_applied_remote_snapshot_id:
        typeof rec.last_applied_remote_snapshot_id === "string" ? rec.last_applied_remote_snapshot_id : null,
    };
    if (typeof rec.last_agreed_snapshot_id === "string") {
      entry.last_agreed_snapshot_id = rec.last_agreed_snapshot_id;
    } else if (rec.last_agreed_snapshot_id === null) {
      entry.last_agreed_snapshot_id = null;
    }
    if (
      rec.agreed_file_shas &&
      typeof rec.agreed_file_shas === "object" &&
      !Array.isArray(rec.agreed_file_shas)
    ) {
      const entries = Object.entries(rec.agreed_file_shas)
        .filter(
          (kv): kv is [string, string] =>
            typeof kv[0] === "string" && kv[0].length > 0 && typeof kv[1] === "string" && kv[1].length > 0,
        )
        .map(([k, v]) => [normalizeBundleRelativePath(
          rec.agreed_file_shas_format === "bundle_path" ? k : `workspace/${k}`,
        ), v] as const);
      entry.agreed_file_shas = Object.fromEntries(entries);
      entry.agreed_file_shas_format = "bundle_path";
      entry.agreed_file_shas_tracks_non_workspace =
        rec.agreed_file_shas_format === "bundle_path" && rec.agreed_file_shas_tracks_non_workspace !== false;
    } else if (
      rec.pending_applied_shas &&
      typeof rec.pending_applied_shas === "object" &&
      !Array.isArray(rec.pending_applied_shas)
    ) {
      // Legacy pending_applied_shas already uses canonical workspace/<rel> paths.
      const entries = Object.entries(rec.pending_applied_shas)
        .filter(
          (kv): kv is [string, string] =>
            typeof kv[0] === "string" && kv[0].length > 0 && typeof kv[1] === "string" && kv[1].length > 0,
        )
        .map(([k, v]) => {
          const norm = normalizeBundleRelativePath(k);
          return [norm.startsWith("workspace/") ? norm : `workspace/${norm}`, v] as const;
        });
      entry.agreed_file_shas = Object.fromEntries(entries);
      entry.agreed_file_shas_format = "bundle_path";
      entry.agreed_file_shas_tracks_non_workspace = false;
    }
    if (typeof rec.pending_remote_snapshot_id === "string") {
      entry.pending_remote_snapshot_id = rec.pending_remote_snapshot_id;
    }
    if (Array.isArray(rec.pending_approval_paths)) {
      const paths = [...new Set(rec.pending_approval_paths.filter((p): p is string => typeof p === "string" && p.length > 0))];
      if (paths.length > 0) {
        entry.pending_approval_paths = paths;
      }
    }
    if (typeof rec.pending_baseline_snapshot_id === "string") {
      entry.pending_baseline_snapshot_id = rec.pending_baseline_snapshot_id;
    }
    if (Array.isArray(rec.known_notes)) {
      const notes = [...new Set(rec.known_notes.filter((p): p is string => typeof p === "string" && isNotePath(p)))];
      if (notes.length > 0) {
        entry.known_notes = notes;
      }
    }
    if (rec.pending_confirmation && typeof rec.pending_confirmation === "object") {
      entry.pending_confirmation = rec.pending_confirmation as PendingConfirmation;
    }
    if (typeof rec.told_web_snapshot_id === "string") {
      entry.told_web_snapshot_id = rec.told_web_snapshot_id;
    }
    if (typeof rec.uploaded_with_export === "boolean") {
      entry.uploaded_with_export = rec.uploaded_with_export;
    }
    if (typeof rec.memories_read_at === "string") {
      entry.memories_read_at = rec.memories_read_at;
    }
    const copy = rec.last_copy as LastUploadedCopy | null | undefined;
    if (copy && typeof copy.snapshot_id === "string" && copy.coverage && copy.stats && Array.isArray(copy.sources)) {
      entry.last_copy = copy;
    }
    out[uid] = entry;
  }
  return out;
}

export function saveSyncState(state: SyncStateMap, arboryHome?: string): string {
  const syncStatePath = getSyncStatePath(arboryHome);
  writePrivateJsonFile(syncStatePath, state);
  return syncStatePath;
}

function upgradeLegacyAgreedFileShas(
  arboryHome: string,
  agentUid: string,
  localStore: LocalSnapshotStore,
  state: AgentSyncState | undefined,
  remote?: BundlePayload | null,
): AgentSyncState | undefined {
  if (!state || (state.agreed_file_shas && state.agreed_file_shas_tracks_non_workspace !== false)) return state;
  const missingAppliedSnapshot = !state.agreed_file_shas && state.last_applied_remote_snapshot_id &&
    !loadBundleSafe(localStore, agentUid, state.last_applied_remote_snapshot_id);
  const fetchedAppliedBaseline = missingAppliedSnapshot && remote &&
    remote.manifest.snapshot_id === state.last_applied_remote_snapshot_id ? remote : null;
  let unknownAppliedWorkspace = false;
  if (missingAppliedSnapshot && !fetchedAppliedBaseline) {
    // A later upload can carry an applied snapshot's contents even when that
    // snapshot itself was never saved locally. Check parent IDs before loading.
    let ancestorId = state.last_uploaded_snapshot_id;
    const visited = new Set<string>();
    while (ancestorId && ancestorId !== state.last_applied_remote_snapshot_id && !visited.has(ancestorId)) {
      visited.add(ancestorId);
      ancestorId = loadBundleSafe(localStore, agentUid, ancestorId)?.manifest.parent_snapshot_id ?? null;
    }
    unknownAppliedWorkspace = ancestorId !== state.last_applied_remote_snapshot_id;
  }
  const baseline = fetchedAppliedBaseline ?? resolveRemoteBaselineBundle({
    localStore,
    agentUid,
    remoteParentSnapshotId: null,
    agreedSnapshotIds: [state.pending_remote_snapshot_id, state.last_agreed_snapshot_id, state.last_applied_remote_snapshot_id, state.last_uploaded_snapshot_id],
    hasExplicitSyncState: true,
  });
  if (!baseline) return state;
  if (fetchedAppliedBaseline && !state.pending_approval_paths?.length) {
    persistAppliedRemoteSnapshot(localStore, fetchedAppliedBaseline);
  }
  // Legacy maps tracked workspace files only. Seed other paths once, then retain
  // the complete map as the authority, including paths deliberately removed later.
  const pendingBaseline = loadBundleSafe(localStore, agentUid, state.pending_baseline_snapshot_id);
  const agreedFileShas = state.agreed_file_shas ? { ...state.agreed_file_shas } : buildAgreedFileShasForPush({
    manifest: baseline.manifest,
    previousAgreedFileShas: pendingBaseline ? buildAgreedFileShasFromManifest(pendingBaseline.manifest) : undefined,
    pendingApprovalPaths: state.pending_approval_paths,
  });
  if (unknownAppliedWorkspace) {
    // Keep the keys so an older uploaded SHA cannot hide a remote rollback or
    // deletion. No disk or remote SHA can match this unknown applied baseline.
    for (const path of Object.keys(agreedFileShas)) {
      if (path.startsWith("workspace/")) agreedFileShas[path] = "__unknown_legacy_applied__";
    }
  }
  for (const f of baseline.manifest.files) {
    if (!f.bundle_path.startsWith("workspace/") && agreedFileShas[f.bundle_path] === undefined) {
      agreedFileShas[f.bundle_path] = f.sha256;
    }
  }
  return updateAgentSyncState(arboryHome, agentUid, {
    agreed_file_shas: agreedFileShas,
    agreed_file_shas_tracks_non_workspace: true,
  });
}

function collectLocalStoreNotePaths(store: LocalSnapshotStore, agentUid: string): Set<string> {
  const notes = new Set<string>();
  for (const snap of store.listSnapshots(agentUid)) {
    for (const f of snap.files) {
      if (!f.bundle_path.startsWith("workspace/")) continue;
      const relPath = f.bundle_path.slice("workspace/".length);
      if (isNotePath(relPath)) notes.add(relPath);
    }
  }
  return notes;
}

export function updateAgentSyncState(
  arboryHome: string | undefined,
  agentUid: string,
  patch: Partial<AgentSyncState>,
  options: { takesNotes?: boolean } = {},
): AgentSyncState {
  const state = loadSyncState(arboryHome);
  const current: AgentSyncState = state[agentUid] ?? {
    last_uploaded_snapshot_id: null,
    last_applied_remote_snapshot_id: null,
  };
  const next: AgentSyncState = {
    last_uploaded_snapshot_id:
      patch.last_uploaded_snapshot_id !== undefined
        ? patch.last_uploaded_snapshot_id
        : current.last_uploaded_snapshot_id,
    last_applied_remote_snapshot_id:
      patch.last_applied_remote_snapshot_id !== undefined
        ? patch.last_applied_remote_snapshot_id
        : current.last_applied_remote_snapshot_id,
  };

  const lastAgreed =
    patch.last_agreed_snapshot_id !== undefined
      ? patch.last_agreed_snapshot_id
      : current.last_agreed_snapshot_id;
  if (typeof lastAgreed === "string" && lastAgreed.length > 0) {
    next.last_agreed_snapshot_id = lastAgreed;
  } else if (lastAgreed === null) {
    next.last_agreed_snapshot_id = null;
  }

  const agreedFileShas =
    patch.agreed_file_shas !== undefined ? patch.agreed_file_shas : current.agreed_file_shas;
  if (agreedFileShas !== undefined) {
    next.agreed_file_shas = { ...agreedFileShas };
    next.agreed_file_shas_format = "bundle_path";
    next.agreed_file_shas_tracks_non_workspace = patch.agreed_file_shas_tracks_non_workspace ??
      (patch.agreed_file_shas !== undefined ? true : current.agreed_file_shas_tracks_non_workspace);
  }

  const pendingRemote =
    patch.pending_remote_snapshot_id !== undefined
      ? patch.pending_remote_snapshot_id
      : current.pending_remote_snapshot_id;
  if (typeof pendingRemote === "string" && pendingRemote.length > 0) {
    next.pending_remote_snapshot_id = pendingRemote;
  }

  const pendingPaths =
    patch.pending_approval_paths !== undefined ? patch.pending_approval_paths : current.pending_approval_paths;
  if (Array.isArray(pendingPaths) && pendingPaths.length > 0) {
    next.pending_approval_paths = [...new Set(pendingPaths)];
  }

  const pendingBaseline =
    patch.pending_baseline_snapshot_id !== undefined
      ? patch.pending_baseline_snapshot_id
      : current.pending_baseline_snapshot_id;
  if (typeof pendingBaseline === "string" && pendingBaseline.length > 0) {
    next.pending_baseline_snapshot_id = pendingBaseline;
  }

  const knownNotesSet = new Set<string>();
  for (const p of current.known_notes ?? []) {
    if (isNotePath(p)) knownNotesSet.add(p);
  }
  for (const p of patch.known_notes ?? []) {
    if (isNotePath(p)) knownNotesSet.add(p);
  }
  // When creating the first agreed map (e.g. after losing sync-state.json), recover note paths
  // from the local snapshot store before saving so deleted notes cannot return automatically.
  if (options.takesNotes !== false && current.agreed_file_shas === undefined && patch.agreed_file_shas !== undefined) {
    const store = new LocalSnapshotStore(join(getArboryHome(arboryHome), "store"));
    for (const relPath of collectLocalStoreNotePaths(store, agentUid)) {
      knownNotesSet.add(relPath);
    }
  }
  for (const shas of [current.agreed_file_shas, next.agreed_file_shas]) {
    if (!shas) continue;
    for (const bundlePath of Object.keys(shas)) {
      if (!bundlePath.startsWith("workspace/")) continue;
      const relPath = bundlePath.slice("workspace/".length);
      if (isNotePath(relPath)) knownNotesSet.add(relPath);
    }
  }
  if (knownNotesSet.size > 0) {
    next.known_notes = [...knownNotesSet].sort();
  }

  const confirmation =
    patch.pending_confirmation !== undefined ? patch.pending_confirmation : current.pending_confirmation;
  if (confirmation) next.pending_confirmation = confirmation;

  const withExport = patch.uploaded_with_export ?? current.uploaded_with_export;
  if (withExport !== undefined) next.uploaded_with_export = withExport;

  const memoriesReadAt = patch.memories_read_at ?? current.memories_read_at;
  if (memoriesReadAt) next.memories_read_at = memoriesReadAt;

  const toldWeb = patch.told_web_snapshot_id ?? current.told_web_snapshot_id;
  if (toldWeb) next.told_web_snapshot_id = toldWeb;

  const lastCopy = patch.last_copy !== undefined ? patch.last_copy : current.last_copy;
  if (lastCopy) next.last_copy = lastCopy;

  state[agentUid] = next;
  saveSyncState(state, arboryHome);
  if (next.known_notes && next.known_notes.length > 0) {
    try {
      addKnownNotes(getArboryHome(arboryHome), agentUid, next.known_notes);
    } catch {
      // Do not fail sync-state saves or backups when known-notes/ is unreadable.
    }
  }
  return next;
}

function mergeKnownNotes(
  syncStateKnownNotes: readonly string[] | undefined,
  fileKnownNotes: KnownNotesState,
  agentUid: string,
): Set<string> {
  const out = new Set<string>();
  for (const p of syncStateKnownNotes ?? []) {
    if (isNotePath(p)) out.add(p);
  }
  if (fileKnownNotes.readable) {
    const fromFile = fileKnownNotes.agents.get(agentUid);
    if (fromFile) {
      for (const p of fromFile) out.add(p);
    }
  }
  return out;
}

function loadSnapshotManifestSafe(
  localStore: LocalSnapshotStore,
  agentUid: string,
  snapshotId: string | null | undefined,
): BundleManifest | null {
  return loadBundleSafe(localStore, agentUid, snapshotId)?.manifest ?? null;
}

function hasLocalChangesSinceAppliedRemote(params: {
  remoteManifest: BundleManifest;
  baselineManifest: BundleManifest | null;
  collection: CollectionResult;
  status: SnapshotStatus;
  pendingApprovalPaths?: ReadonlySet<string>;
  agreedFileShas?: Readonly<Record<string, string>>;
}): boolean {
  const { remoteManifest, baselineManifest, collection, status, pendingApprovalPaths, agreedFileShas } = params;
  const pendingSet = normalizePendingApprovalSet(pendingApprovalPaths);
  const candMap = new Map(collection.candidates.map((c) => [normalizeBundleRelativePath(c.bundle_path), c]));
  const remoteMap = new Map(remoteManifest.files.map((f) => [f.bundle_path, f]));
  const baselineMap = new Map((baselineManifest?.files ?? []).map((f) => [f.bundle_path, f]));

  for (const [bundlePath, cand] of candMap.entries()) {
    const relPath = normalizeBundleRelativePath(cand.runtime_path);
    const candSha = sha256Hex(cand.bytes);
    const remoteFile = remoteMap.get(bundlePath);
    if (!remoteFile) {
      const agreedSha = agreedFileShas?.[bundlePath] ?? baselineMap.get(bundlePath)?.sha256;
      const isPendingDeletionOnDisk =
        Boolean(pendingSet?.has(relPath)) && agreedSha !== undefined && candSha === agreedSha;
      if (!isPendingDeletionOnDisk) {
        return true;
      }
      continue;
    }
    if (
      candSha !== remoteFile.sha256 ||
      cand.executable !== remoteFile.executable ||
      cand.slot !== remoteFile.slot ||
      cand.trust_state !== remoteFile.trust_state
    ) {
      const baseFile = baselineMap.get(bundlePath);
      const agreedSha = agreedFileShas?.[bundlePath] ?? baseFile?.sha256;
      const isPendingApprovalOnDisk =
        Boolean(pendingSet?.has(relPath)) &&
        !isAutoSyncSafeRemoteEdit(remoteFile.runtime_path, remoteFile.executable) &&
        agreedSha !== undefined &&
        candSha === agreedSha &&
        (baseFile === undefined || cand.executable === baseFile.executable);
      if (!isPendingApprovalOnDisk) {
        return true;
      }
    }
  }

  for (const [bundlePath, remoteFile] of remoteMap.entries()) {
    if (!candMap.has(bundlePath)) {
      const relPath = normalizeBundleRelativePath(remoteFile.runtime_path);
      const isPendingNewFile =
        Boolean(pendingSet?.has(relPath)) &&
        !isAutoSyncSafeRemoteEdit(remoteFile.runtime_path, remoteFile.executable) &&
        (agreedFileShas !== undefined ? agreedFileShas[bundlePath] === undefined : !baselineMap.has(bundlePath));
      if (!isPendingNewFile) {
        return true;
      }
    }
  }

  if (status === "incomplete_secret_blocked" && remoteManifest.status !== status) {
    return true;
  }

  return false;
}

function hasCollectionChangedSinceSnapshot(
  latest: BundleManifest,
  collection: CollectionResult,
  status: SnapshotStatus,
): boolean {
  if (latest.status !== status) return true;
  if (latest.files.length !== collection.candidates.length) return true;

  const sortedLatestFiles = [...latest.files].sort((a, b) => a.bundle_path.localeCompare(b.bundle_path));
  const sortedCandidates = [...collection.candidates].sort((a, b) => a.bundle_path.localeCompare(b.bundle_path));

  for (let i = 0; i < sortedLatestFiles.length; i++) {
    const prev = sortedLatestFiles[i]!;
    const curr = sortedCandidates[i]!;
    const currBundlePath = normalizeBundleRelativePath(curr.bundle_path);
    if (
      prev.bundle_path !== currBundlePath ||
      prev.sha256 !== sha256Hex(curr.bytes) ||
      prev.executable !== curr.executable ||
      prev.slot !== curr.slot ||
      prev.trust_state !== curr.trust_state
    ) {
      return true;
    }
  }

  const sortedPrevSkipped = [...latest.skipped].sort((a, b) => `${a.path}:${a.reason}`.localeCompare(`${b.path}:${b.reason}`));
  const sortedCurrSkipped = [...collection.skipped].sort((a, b) => `${a.path}:${a.reason}`.localeCompare(`${b.path}:${b.reason}`));
  if (sortedPrevSkipped.length !== sortedCurrSkipped.length) return true;
  for (let i = 0; i < sortedPrevSkipped.length; i++) {
    if (
      sortedPrevSkipped[i]!.path !== sortedCurrSkipped[i]!.path ||
      sortedPrevSkipped[i]!.reason !== sortedCurrSkipped[i]!.reason
    ) {
      return true;
    }
  }

  return false;
}

export interface DaemonReconcileAgentResult {
  agent_uid: string;
  display_name: string;
  pushed_snapshot_id: string | null;
  uploaded_blobs: number;
  held_back_paths: string[];
  secret_findings_count: number;
  secret_findings?: SecretFinding[];
  remote_applied: string[];
  remote_pending_approval: string[];
  remote_conflicts: string[];
  remote_conflict: boolean;
  host_status_reported?: HostAgentStatusPayload;
  safe_files_count?: number;
  skipped_unaccepted?: boolean;
  decision?: DiscoveryDecision;
  coverage?: ScanAgentCoverage;
  stats?: ScanAgentStats;
  /** `Partial copy: ...` with its reasons, or null when the copy is complete. */
  partial_copy?: string | null;
  /** True when this host had uploaded a snapshot of the agent before this pass. */
  previously_added?: boolean;
  /** The last snapshot id this host knows as uploaded, after this pass. */
  last_uploaded_snapshot_id?: string | null;
  /** Why the server did not confirm the `added` state, when it did not. */
  unconfirmed?: string;
  /** A name for each held-back path that a person can find. */
  held_back_labels?: Record<string, string>;
  /** `Included: ...` with counts, for what the uploaded copy holds. */
  included?: string;
  /** Set when nothing was uploaded to keep the last copy: the line that says so. */
  kept_copy?: string;
  /** For OpenBot: the line that says a web edit is newer and is kept. Set once for each web edit. */
  newer_in_arbory?: string;
  /** Set with `remote_conflict`: why, which files differ, and the command that resolves it. */
  conflict_message?: string;
  /** Set when this upload removed something that the last copy holds: the line that names it. */
  removed_since_last_copy?: string;
  /** What the OpenBot connection changed in the memories, or why it gave none: counts, never text. */
  memory_note?: string;
  /** How the connection of this pass was when the pass ended. Set for every result of a pass that used one. */
  openbot_connection?: { state: OpenBotConnectionState; reason?: string };
}

export type DaemonSyncResult = DaemonReconcileAgentResult;

export interface SyncDryRunFileItem {
  runtime_path: string;
  bundle_path: string;
  slot: FileSlot;
  bytes: number;
  trust_state: TrustState;
}

export interface SyncDryRunHeldBackItem {
  path: string;
  /** The path as a person can find it. */
  label: string;
  reason: string;
  findings: Array<{
    line: number | null;
    rule_id: string;
    severity: "high" | "medium";
    description: string;
  }>;
}

export interface SyncDryRunScheduledJob {
  name: string;
  kind: string;
  enabled: boolean;
}

export interface SyncDryRunScheduledJobs {
  read: boolean;
  reason?: string;
  jobs: SyncDryRunScheduledJob[];
  held_back: boolean;
  excluded_by_ignore: boolean;
}

export interface SyncDryRunLeftOutItem {
  path: string;
  reason: SkipReason;
  detail: string | null;
}

export interface SyncDryRunPreview {
  dry_run: true;
  agent: {
    agent_uid: string;
    runtime: RuntimeKind;
    runtime_agent_id: string;
    display_name: string;
    workspace_path: string;
  };
  files: SyncDryRunFileItem[];
  total_files: number;
  total_bytes: number;
  held_back: SyncDryRunHeldBackItem[];
  left_out: SyncDryRunLeftOutItem[];
  excluded_by_ignore_count: number;
  excluded_by_ignore_paths: string[];
  /** Notes about the skills that are never copied. */
  not_copied: string[];
  remote_edits_enabled: boolean;
  /** OpenClaw scheduled jobs summary, or null for other runtimes. */
  scheduled_jobs: SyncDryRunScheduledJobs | null;
  /** Set when `sync` would upload nothing, to keep the last copy. */
  kept_copy?: string;
}

/**
 * Shared agent collection + secret-scan gate used by both `reconcileDaemonOnce` and
 * `previewSync` so dry-run selection and scanner results cannot drift from real sync.
 */
async function collectAndScanAgentForSync(
  adapter: RuntimeAdapter,
  agent: DiscoveredAgent,
  refresh?: OpenBotRefresh,
): Promise<RefreshedAgent & { scan: ScanCollectionOutcome }> {
  const refreshed = await collectAgent(adapter, agent, refresh);
  const scan = scanCollection(refreshed.collected, { mode: "daemon" });
  return { ...refreshed, scan };
}

/** What adds the live memories of the OpenBot connection to what was read. */
type OpenBotRefresh = (
  agent: DiscoveredAgent,
  collected: CollectionResult,
  /** Asked when this machine has no record of an upload that the server may have. */
  fetchLatest?: () => Promise<BundlePayload | null>,
) => Promise<RefreshedAgent>;

/** An agent that is in no export now and has no folder: only its last copy and the connection know it. */
const isCarriedAgent = (agent: DiscoveredAgent): boolean =>
  agent.runtime === "openbot" &&
  agent.sources?.length === 1 &&
  agent.sources[0] === "openbot_export" &&
  !agent.openbot_export_path;

async function collectAgent(
  adapter: RuntimeAdapter,
  agent: DiscoveredAgent,
  refresh?: OpenBotRefresh,
  fetchLatest?: () => Promise<BundlePayload | null>,
): Promise<RefreshedAgent> {
  const collected: CollectionResult = isCarriedAgent(agent)
    ? {
        source: { runtime: "openbot", runtime_agent_id: agent.runtime_agent_id, workspace_label: agent.runtime_agent_id },
        agent: { name: agent.runtime_agent_id, display_name: agent.display_name },
        candidates: [],
        skipped: [],
        unrestorable: [],
      }
    : await adapter.collect(agent);
  // An export record can carry the raw name that discovery already replaced.
  if (containsSecret(collected.agent.display_name)) {
    collected.agent = { ...collected.agent, display_name: agent.display_name };
  }
  return refresh ? refresh(agent, collected, fetchLatest) : { agent, collected, note: null, read: false };
}

function openBotRefresher(params: {
  session: OpenBotSession;
  arboryHome: string;
  store: LocalSnapshotStore;
  allowFolderOnly?: boolean;
}): OpenBotRefresh {
  const { session, arboryHome, store } = params;
  return (agent, collected, fetchLatest) => {
    const state = loadSyncState(arboryHome)[agent.agent_uid];
    return refreshOpenBotAgent({
      session,
      agent,
      collected,
      allowFolderOnly: params.allowFolderOnly,
      readAt: state?.memories_read_at ?? null,
      previous: async () =>
        loadBundleSafe(store, agent.agent_uid, state?.last_uploaded_snapshot_id) ?? (await fetchLatest?.()) ?? null,
    });
  };
}

/**
 * The agents that can be read through the connection alone: they were uploaded from an export, are in
 * none now and have no folder.
 */
async function carriedOpenBotAgents(
  session: OpenBotSession,
  arboryHome: string,
  store: LocalSnapshotStore,
  discovered: readonly DiscoveredAgent[],
): Promise<DiscoveredAgent[]> {
  if (session.connection?.state !== "connected") return [];
  const carried: DiscoveredAgent[] = [];
  for (const agent of exportOnlyAgentsNotFound(arboryHome, discovered)) {
    if (!uploadedWithExport(arboryHome, store, agent.agent_uid)) continue;
    if ((await session.list(agent.runtime_agent_id))?.kind !== "memories") continue;
    const lastId = loadSyncState(arboryHome)[agent.agent_uid]?.last_uploaded_snapshot_id;
    const name = loadSnapshotManifestSafe(store, agent.agent_uid, lastId)?.agent.display_name;
    carried.push(withSafeDisplayName({ ...agent, ...(name ? { display_name: name } : {}) }));
  }
  return carried;
}

/**
 * Computes a zero-network, zero-login, read-only sync preview for a single agent
 * without writing anything outside a temporary directory.
 */
export async function previewSync(params: {
  agentSelector: string;
  stateDir?: string;
  openbotRoot?: string;
  openbotExport?: string;
  allowRemoteEdits?: boolean;
  arboryHome?: string;
}): Promise<SyncDryRunPreview> {
  const home = getArboryHome(params.arboryHome);
  const cfg = loadOptionalCloudConfig(home);
  const links = (() => {
    try {
      return loadLinksConfig(home);
    } catch {
      return { version: 1 as const, links: {} };
    }
  })();

  const tmpDir = mkdtempSync(join(tmpdir(), "arbory-dry-run-"));
  try {
    const existingIdentitiesPath = join(home, "identities.json");
    const tmpIdentitiesPath = join(tmpDir, "identities.json");
    if (existsSync(existingIdentitiesPath)) {
      copyFileSync(existingIdentitiesPath, tmpIdentitiesPath);
    }

    const registry = createRuntimeRegistryForHome({
      stateDir: params.stateDir,
      openbotRoot: params.openbotRoot,
      openbotExport: params.openbotExport,
      arboryHome: home,
      identityRegistry: new AgentIdentityRegistry(tmpIdentitiesPath),
    });
    const found = await registry.resolveAgent(params.agentSelector);
    const adapter = registry.getAdapter(found.runtime);
    const previewStore = new LocalSnapshotStore(join(home, "store"));
    // A dry run asks nothing of OpenBot; what the last copy took from the connection stays in it.
    const session = await openOpenBotSession({ skip: true });
    const { collected, scan, agent: target } = await collectAndScanAgentForSync(
      adapter,
      found,
      openBotRefresher({ session, arboryHome: home, store: previewStore }),
    );

    const files: SyncDryRunFileItem[] = scan.collection.candidates.map((c) => ({
      runtime_path: c.runtime_path,
      bundle_path: c.bundle_path,
      slot: c.slot,
      bytes: c.bytes.byteLength,
      trust_state: c.trust_state,
    }));
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);

    const findingsByPath = new Map<string, SecretFinding[]>();
    for (const f of scan.findings) {
      const list = findingsByPath.get(f.path) ?? [];
      list.push(f);
      findingsByPath.set(f.path, list);
    }

    const skippedReasonByPath = new Map<string, string>();
    for (const s of scan.collection.skipped) {
      if (s.reason === "secret_blocked" && !skippedReasonByPath.has(s.path)) {
        skippedReasonByPath.set(s.path, s.detail ?? "Secret blocked");
      }
    }

    const heldBack: SyncDryRunHeldBackItem[] = scan.held_back_paths.map((heldPath) => {
      const pathFindings = findingsByPath.get(heldPath) ?? [];
      return {
        path: heldPath,
        label: describeHeldBackItem(heldPath, collected, pathFindings),
        reason: skippedReasonByPath.get(heldPath) ?? "Secret detected",
        findings:
          pathFindings.length > 0
            ? pathFindings.map((f) => ({
                line: f.line,
                rule_id: f.rule_id,
                severity: f.severity,
                description: f.description,
              }))
            : [
                {
                  line: null,
                  rule_id: "hard-blocked-path",
                  severity: "high",
                  description: skippedReasonByPath.get(heldPath) ?? "Excluded by Core safety gate",
                },
              ],
      };
    });

    const excludedByIgnorePaths = collected.skipped
      .filter((s) => s.reason === "excluded_by_ignore")
      .map((s) => s.path);

    const leftOut: SyncDryRunLeftOutItem[] = collected.skipped
      .filter(isNameSkip)
      .map((s) => ({
        path: jsonSafePath(s.path),
        reason: s.reason,
        detail: s.detail ?? null,
      }));

    // Local state only: a dry run makes no request.
    let keptCopyLine: string | undefined;
    if (
      target.runtime === "openbot" &&
      !target.sources?.includes("openbot_export") &&
      uploadedWithExport(home, previewStore, target.agent_uid)
    ) {
      keptCopyLine = `${formatKeptCopy(keptLabel(home, previewStore, target.agent_uid, target.runtime_agent_id, target.display_name))}\n${KEPT_FOLDER_ONLY_HINT}`;
    } else {
      const { keep } = await judgeAgainstLastCopy(async () => null, home, previewStore, target, scan.collection, collected);
      if (keep) {
        const label = keptLabel(home, previewStore, target.agent_uid, target.runtime_agent_id, target.display_name);
        keptCopyLine = formatKeptForExport(label, target, keep, registry.getOpenBotExport());
      }
    }
    const hostOptedIn = Boolean(params.allowRemoteEdits || cfg?.allow_remote_edits);
    const remoteEditsEnabled = decideRemoteEdits({
      agent: target,
      hostOptedIn,
      link: links.links[target.agent_uid],
      permissions: loadEditPermissions(home),
      pairingId: cfg ? pairingIdOf(cfg.server_url, cfg.machine_token) : null,
    }).allowed;

    let scheduledJobs: SyncDryRunScheduledJobs | null = null;
    if (target.runtime === "openclaw") {
      const ignored = excludedByIgnorePaths.includes(OPENCLAW_JOBS_BUNDLE_PATH);
      const notReadReason = openClawJobsNotReadReason(collected.skipped);
      const jobsHeldBack = scan.held_back_paths.includes(OPENCLAW_JOBS_BUNDLE_PATH);
      if (ignored) {
        scheduledJobs = { read: false, jobs: [], held_back: false, excluded_by_ignore: true };
      } else if (notReadReason) {
        scheduledJobs = { read: false, reason: notReadReason, jobs: [], held_back: false, excluded_by_ignore: false };
      } else if (jobsHeldBack) {
        scheduledJobs = { read: true, jobs: [], held_back: true, excluded_by_ignore: false };
      } else {
        const jobsCand = scan.collection.candidates.find((c) => isOpenClawJobsFile(c));
        const parsed = jobsCand ? readOpenClawJobs(jobsCand.bytes) : null;
        if (parsed) {
          const jobs: SyncDryRunScheduledJob[] = parsed.jobs.map((entry) => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              return { name: "", kind: "unknown", enabled: false };
            }
            const obj = entry as Record<string, unknown>;
            return {
              name: typeof obj.name === "string" ? obj.name : "",
              kind: typeof obj.kind === "string" ? obj.kind : "unknown",
              enabled: obj.enabled === true,
            };
          });
          scheduledJobs = { read: true, jobs, held_back: false, excluded_by_ignore: false };
        } else {
          scheduledJobs = { read: false, jobs: [], held_back: false, excluded_by_ignore: false };
        }
      }
    }

    return {
      dry_run: true,
      agent: {
        agent_uid: target.agent_uid,
        runtime: target.runtime,
        runtime_agent_id: target.runtime_agent_id,
        display_name: target.display_name,
        workspace_path: target.workspace_path,
      },
      files,
      total_files: files.length,
      total_bytes: totalBytes,
      held_back: heldBack,
      left_out: leftOut,
      excluded_by_ignore_count: excludedByIgnorePaths.length,
      excluded_by_ignore_paths: excludedByIgnorePaths,
      not_copied: describeNotCopied(collected),
      remote_edits_enabled: remoteEditsEnabled,
      scheduled_jobs: scheduledJobs,
      ...(keptCopyLine ? { kept_copy: keptCopyLine } : {}),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface DaemonOptions {
  stateDir?: string;
  openbotRoot?: string;
  openbotExport?: string;
  agentSelector?: string;
  intervalMs?: number;
  scanIntervalMs?: number;
  debounceMs?: number;
  once?: boolean;
  allowRemoteEdits?: boolean;
  reportDiscoveryState?: boolean;
  /** Set by `scan` and `sync`: no daemon prefix, and the caller reports held-back files itself. */
  interactive?: boolean;
  /** Upload an OpenBot agent from its folder alone, also when its last copy was made with an export. */
  allowFolderOnly?: boolean;
  /** `--no-openbot-connection`: nothing is asked of OpenBot. */
  noOpenBotConnection?: boolean;
  /** Only for tests: how to find out which names the disk treats as one. The released CLI never sets it. */
  nameCheck?: DiskNameCheck;
  arboryHome?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

interface DaemonRunState {
  pushedSnapshotIds: Set<string>;
  handledRemoteSnapshots: Map<string, string>;
  /** The kept line last printed for an agent, so that the daemon says it once per change. */
  keptLines?: Map<string, string>;
  /** The same for the message of a conflict. */
  conflictLines?: Map<string, string>;
  /** The lines about the OpenBot connection that were last printed. */
  openBotStatus?: string;
  /** How the connection was when the person was last told. */
  openBotTold?: OpenBotConnectionState | null;
  /** The last memory note printed for an agent. */
  memoryNotes?: Map<string, string>;
  /** Whether the unreadable edit-permissions warning has already been logged in the daemon. */
  permissionsUnreadableWarned?: boolean;
  /** Whether the unreadable known-notes warning has already been logged in the daemon. */
  knownNotesUnreadableWarned?: boolean;
  /** The connection that the daemon reads through, until the next scan is due. */
  openbot?: OpenBotSession;
}

/** The lines about the connection, when there is an OpenBot agent or a connection to speak of. */
function openBotLines(session: OpenBotSession, agents: readonly DiscoveredAgent[]): string[] {
  const connection = session.connection;
  if (!connection) return [];
  const quiet = connection.state === "not_set_up" || connection.state === "not_available";
  if (quiet && !agents.some((a) => a.runtime === "openbot")) return [];
  return openBotStatusLines(connection);
}

/**
 * The daemon reads the memories through one connection until the next scan is due, so that OpenBot's
 * activity list does not fill with a read every pass. A connection that does not work is tried again.
 */
async function daemonOpenBotSession(
  arboryHome: string,
  opts: DaemonOptions,
  runState: DaemonRunState,
): Promise<OpenBotSession> {
  const every = opts.scanIntervalMs ?? DEFAULT_DAEMON_SCAN_INTERVAL_MS;
  const last = runState.openbot;
  if (last?.connection?.state === "connected" && Date.now() - Date.parse(last.openedAt) < every) return last;
  last?.close();
  return (runState.openbot = await openOpenBotSessionForHome(arboryHome, {
    env: opts.env,
    homeDir: opts.homeDir,
    skip: opts.noOpenBotConnection,
  }));
}

/** The daemon says how the connection is when that changes. */
function sayOpenBotStatus(
  session: OpenBotSession,
  agents: readonly DiscoveredAgent[],
  runState: DaemonRunState,
  log: (msg: string) => void,
): void {
  const lines = openBotLines(session, agents);
  const said = lines.join("\n");
  runState.openBotTold = lines.length > 0 ? (session.connection?.state ?? null) : null;
  if (said === runState.openBotStatus) return;
  runState.openBotStatus = said;
  for (const line of lines) log(`[arbory daemon] ${line}`);
}

/** The daemon says once that a connection that it reported as working failed in this pass. */
function sayOpenBotLoss(
  session: OpenBotSession,
  agents: readonly DiscoveredAgent[],
  runState: DaemonRunState,
  log: (msg: string) => void,
): void {
  const now = session.connection;
  const line = now ? openBotLossLine(runState.openBotTold ?? null, now) : null;
  if (!now || !line) return;
  runState.openBotTold = now.state;
  // The next pass finds the connection in this state: that is not news.
  runState.openBotStatus = openBotLines(session, agents).join("\n");
  log(`[arbory daemon] ${line}`);
}

/** The line that a command prints when the connection failed after it told the person that it works. */
function lossSince(told: OpenBotConnectionState | null, res: DaemonReconcileAgentResult | undefined): string | null {
  return res?.openbot_connection ? openBotLossLine(told, res.openbot_connection) : null;
}

/** What one `scan` or `sync` asks of its own pass. The daemon never sets these. */
interface PassRequest {
  /** The connection that the command has opened already. */
  openbot?: OpenBotSession;
  /**
   * Uploads over a conflict, or an older or smaller export over the last copy. Only with an agent
   * selector, and never stored.
   */
  replaceCopy?: boolean;
  /** Called once it is known that the copy is not kept. */
  onProceed?: () => Promise<void>;
}

function hasExportAgent(agents: readonly DiscoveredAgent[]): boolean {
  return agents.some((a) => a.sources?.includes("openbot_export"));
}

/**
 * Reports an upload as `added`. The report is on disk until the server confirms it, so that an
 * interrupted or refused one is sent again. Returns why it was not confirmed, or null.
 */
async function confirmAdded(
  client: CloudSyncClient,
  arboryHome: string,
  agentUid: string,
  report: PendingConfirmation,
): Promise<string | null> {
  updateAgentSyncState(arboryHome, agentUid, { pending_confirmation: report });
  const code = await client.reportAdded(agentUid, report);
  if (!code) updateAgentSyncState(arboryHome, agentUid, { pending_confirmation: null });
  return code;
}

const holdsExportContent = (manifest: BundleManifest): boolean => copyHoldsExport(manifest.files);

/** True when this machine uploaded a copy of the agent that was made with an OpenBot export. */
function uploadedWithExport(arboryHome: string, store: LocalSnapshotStore, agentUid: string): boolean {
  const state = loadSyncState(arboryHome)[agentUid];
  const last = loadSnapshotManifestSafe(store, agentUid, state?.last_uploaded_snapshot_id);
  return Boolean(state?.uploaded_with_export || (last && holdsExportContent(last)));
}

/**
 * True when an upload would put a copy from the folder alone in place of one that was made with an
 * export. The server is asked too, so that lost local state does not hide the copy with more in it.
 */
async function wouldReplaceExportCopy(
  fetchLatest: () => Promise<BundlePayload | null>,
  arboryHome: string,
  store: LocalSnapshotStore,
  agent: DiscoveredAgent,
): Promise<boolean> {
  if (agent.runtime !== "openbot" || agent.sources?.includes("openbot_export")) return false;
  if (uploadedWithExport(arboryHome, store, agent.agent_uid)) return true;
  const remote = await fetchLatest();
  return Boolean(remote && holdsExportContent(remote.manifest));
}

/** The last uploaded snapshot: from this machine's store, or else from the server. */
async function readLastCopy(
  fetchLatest: () => Promise<BundlePayload | null>,
  arboryHome: string,
  store: LocalSnapshotStore,
  agentUid: string,
): Promise<BundlePayload | null> {
  const lastId = loadSyncState(arboryHome)[agentUid]?.last_uploaded_snapshot_id;
  return loadBundleSafe(store, agentUid, lastId) ?? (await fetchLatest());
}

/** Compares a collection that holds an export with the last uploaded copy of the agent. */
async function judgeAgainstLastCopy(
  fetchLatest: () => Promise<BundlePayload | null>,
  arboryHome: string,
  store: LocalSnapshotStore,
  agent: DiscoveredAgent,
  next: CollectionResult,
  /** `next` before the secret scan, to name what is held back. */
  collected: CollectionResult,
): Promise<CopyVerdict> {
  if (agent.runtime !== "openbot" || !agent.sources?.includes("openbot_export")) return { removed: null };
  const last = await readLastCopy(fetchLatest, arboryHome, store, agent.agent_uid);
  if (!last) return { removed: null };
  // A copy of a folder with the connection's memories holds nothing that an export could lose.
  if (!holdsExportContent(last.manifest) && copyUsesConnection(last)) return { removed: null };
  const record = loadSyncState(arboryHome)[agent.agent_uid]?.last_copy;
  const exportedAt =
    (record?.snapshot_id === last.manifest.snapshot_id ? record.exported_at : null) ??
    last.manifest.source.exported_at ??
    null;
  const nextBlobs = new Map(next.candidates.map((c) => [c.bundle_path, c.bytes]));
  const verdict = judgeExportCopy(
    { items: readCopyItems(last.manifest.files, (path) => last.blobs.get(path)), exportedAt },
    { items: readCopyItems(next.candidates, (path) => nextBlobs.get(path)), exportedAt: next.source.exported_at ?? null },
  );
  // A kept copy gets no held-back report, so the line itself has to say that items are held back.
  const heldPaths = next.skipped.filter((s) => s.reason === "secret_blocked").map((s) => s.path);
  const held = heldPaths.length;
  if (verdict.keep && held > 0) {
    const names = [...new Set(heldPaths.map((path) => describeHeldBackItem(path, collected)))];
    const more = names.length > 10 ? ` and ${names.length - 10} more` : "";
    const what =
      held === 1
        ? "1 item of this export is held back as a possible secret"
        : `${held} items of this export are held back as possible secrets`;
    verdict.keep.note = `${what}: ${names.slice(0, 10).join(", ")}${more}.`;
  }
  return verdict;
}

interface ScanPair {
  agent: DiscoveredAgent;
  stats: ScanAgentStats;
  coverage: ScanAgentCoverage;
  /** The day (`YYYY-MM-DD`) of the export that gave this OpenBot agent's data, when it is known. */
  export_date?: string | null;
}

/**
 * The day that the export was made, for an OpenBot agent whose data came from an export or from a
 * last copy that holds one. The export's own time comes first (also when it was kept in the last
 * copy). If the export of this pass gives none, the day its file was last changed. A last copy with no
 * time, and an export file that is gone, give no day: it is never guessed.
 */
function exportDateOf(agent: DiscoveredAgent, collected: CollectionResult): string | null {
  if (agent.runtime !== "openbot" || !agent.sources?.includes("openbot_export")) return null;
  const own = exportDay(collected.source.exported_at);
  if (own) return own;
  // Only the file of this pass: it is set while the export is the source, and not for a last copy.
  const file = agent.openbot_export_path;
  if (!file) return null;
  try {
    return exportDay(statSync(file).mtime.toISOString());
  } catch {
    return null;
  }
}

/** The inventory entry of the last uploaded copy, or null when this machine can read none. */
async function describeLastCopy(
  fetchLatest: () => Promise<BundlePayload | null>,
  arboryHome: string,
  store: LocalSnapshotStore,
  agent: DiscoveredAgent,
): Promise<ScanPair | null> {
  const state = loadSyncState(arboryHome)[agent.agent_uid];
  const entry = (
    copy: Pick<LastUploadedCopy, "display_name" | "sources" | "coverage" | "stats">,
    exportedAt: string | null,
  ): ScanPair => ({
    agent: { ...agent, display_name: copy.display_name, sources: copy.sources },
    coverage: copy.coverage,
    stats: copy.stats,
    export_date: copy.sources.includes("openbot_export") ? exportDay(exportedAt) : null,
  });
  if (state?.last_copy && state.last_copy.snapshot_id === state.last_uploaded_snapshot_id) {
    return entry(state.last_copy, state.last_copy.exported_at);
  }

  const last = await readLastCopy(() => fetchLatest().catch(() => null), arboryHome, store, agent.agent_uid);
  if (!last) return null;
  const collection = collectionOfBundle(last);
  const hasFolder = last.manifest.files.some(
    (f) => !f.runtime_path.startsWith("agents/") && !f.runtime_path.startsWith(OPENBOT_CONNECTION_PATH),
  );
  const sources: AgentDiscoverySource[] = [
    ...(hasFolder ? (["folder"] as const) : []),
    ...(holdsExportContent(last.manifest) ? (["openbot_export"] as const) : []),
    ...(copyUsesConnection(last) ? (["openbot_mcp"] as const) : []),
  ];
  return entry(
    {
      display_name: last.manifest.agent.display_name,
      sources,
      coverage: computeScanAgentCoverage({
        agent: { ...agent, sources },
        collection,
        heldBackPaths: last.manifest.skipped.filter((s) => s.reason === "secret_blocked").map((s) => s.path),
      }),
      stats: computeScanAgentStats(collection),
    },
    last.manifest.source.exported_at ?? null,
  );
}

/**
 * The agents whose last copy a pass would keep, by agent uid, with the inventory entry of that copy
 * (null when this machine can read none). The inventory describes the copy, not what can be read
 * now. Only agents that are accepted are looked at, so that nothing of a copy is sent for any other.
 * `withMissing` adds the export-only agents that are in no export now: the server would count an
 * agent that is left out of the list as missing.
 */
async function findKeptInventory(params: {
  client: CloudSyncClient;
  registry: RuntimeRegistry;
  arboryHome: string;
  agents: readonly DiscoveredAgent[];
  withMissing: boolean;
  allowFolderOnly?: boolean;
  replaceCopy?: boolean;
  session: OpenBotSession;
  warn?: (msg: string) => void;
}): Promise<Map<string, ScanPair | null>> {
  const { client, registry, arboryHome, agents } = params;
  const kept = new Map<string, ScanPair | null>();
  const missing = params.withMissing ? exportOnlyAgentsNotFound(arboryHome, agents) : [];
  const candidates = [...agents.filter((a) => a.runtime === "openbot"), ...missing];
  if (candidates.length === 0) return kept;

  const store = new LocalSnapshotStore(join(arboryHome, "store"));
  const decisions = await client.fetchMachineDecisions();
  const accepted = new Set(decisions.filter((d) => d.decision === "accepted").map((d) => d.agent_uid));
  for (const agent of candidates) {
    if (!accepted.has(agent.agent_uid)) continue;
    let latest: Promise<BundlePayload | null> | undefined;
    const fetchLatest = () => (latest ??= client.fetchLatestRemoteBundle(agent.agent_uid));
    const isKept = async (): Promise<boolean> => {
      const remote = await fetchLatest();
      if (remote && remote.manifest.source.runtime !== agent.runtime) return false;
      if (missing.includes(agent)) {
        if (uploadedWithExport(arboryHome, store, agent.agent_uid)) return true;
        return Boolean(remote && holdsExportContent(remote.manifest));
      }
      const refresh = openBotRefresher({ ...params, store });
      const { agent: seen, collected } = await collectAgent(
        registry.getAdapter(agent.runtime),
        agent,
        refresh,
        fetchLatest,
      );
      if (!seen.sources?.includes("openbot_export")) {
        return !params.allowFolderOnly && (await wouldReplaceExportCopy(fetchLatest, arboryHome, store, seen));
      }
      if (params.replaceCopy) return false;
      const scan = scanCollection(collected, { mode: "daemon" });
      return Boolean((await judgeAgainstLastCopy(fetchLatest, arboryHome, store, seen, scan.collection, collected)).keep);
    };
    try {
      if (await isKept()) kept.set(agent.agent_uid, await describeLastCopy(fetchLatest, arboryHome, store, agent));
    } catch (err) {
      // One agent's copy that cannot be read must not stop the scan of the others. Its own pass
      // reports the failure.
      params.warn?.(
        displayLine(`Could not read the last copy of ${agent.display_name}: ${(err as Error).message}`),
      );
    }
  }
  return kept;
}

/**
 * The inventory entries: a kept copy in place of what can be read now, and the copies of agents that
 * were not discovered (export-only ones that are in no export now).
 */
function withKeptCopies(current: readonly ScanPair[], kept: ReadonlyMap<string, ScanPair | null>): ScanPair[] {
  const found = new Set(current.map((pair) => pair.agent.agent_uid));
  return [
    ...current.map((pair) => kept.get(pair.agent.agent_uid) ?? pair),
    ...[...kept].flatMap(([uid, pair]) => (pair && !found.has(uid) ? [pair] : [])),
  ];
}

/** The agent as the last copy names it: a folder alone often has no name. */
function keptLabel(
  arboryHome: string,
  store: LocalSnapshotStore,
  agentUid: string,
  runtimeAgentId: string,
  fallbackName?: string,
): string {
  const lastId = loadSyncState(arboryHome)[agentUid]?.last_uploaded_snapshot_id;
  const saved = loadSnapshotManifestSafe(store, agentUid, lastId)?.agent.display_name;
  const name = saved && !containsSecret(saved) ? saved : fallbackName;
  const id = `openbot:${runtimeAgentId}`;
  return name ? `${name} (${id})` : id;
}

export function formatKeptCopy(label: string): string {
  const command = suggestCommand("scan --openbot-export <file>");
  return [
    `Kept: ${displayLine(label)} — the last copy is kept, and nothing was uploaded.`,
    ...(command ? ["  A new OpenBot export is needed:", `    ${command}`] : ["  A new OpenBot export is needed."]),
  ].join("\n");
}

const KEPT_FOLDER_ONLY_HINT = "  To upload the folder alone, add --allow-folder-only.";

interface MissingExportAgent {
  agent_uid: string;
  runtime_agent_id: string;
  label: string;
}

/**
 * Agents without a folder that were uploaded from an export and are in no export now. Discovery
 * cannot find them, so they are named from the identity registry and the last upload.
 */
export function missingExportOnlyAgents(
  arboryHome: string,
  store: LocalSnapshotStore,
  discovered: readonly DiscoveredAgent[],
): MissingExportAgent[] {
  return exportOnlyAgentsNotFound(arboryHome, discovered)
    .filter((a) => uploadedWithExport(arboryHome, store, a.agent_uid))
    .map((a) => ({
      agent_uid: a.agent_uid,
      runtime_agent_id: a.runtime_agent_id,
      label: keptLabel(arboryHome, store, a.agent_uid, a.runtime_agent_id),
    }));
}

/** Agents this machine once found only in an export, and does not find now. */
function exportOnlyAgentsNotFound(arboryHome: string, discovered: readonly DiscoveredAgent[]): DiscoveredAgent[] {
  const found = new Set(discovered.map((a) => a.agent_uid));
  return new AgentIdentityRegistry(join(arboryHome, "identities.json"))
    .list()
    .filter(
      (r) =>
        r.runtime === "openbot" &&
        r.canonical_workspace.split(sep).includes(".arbory-export") &&
        !found.has(r.agent_uid),
    )
    .map((r) => ({
      agent_uid: r.agent_uid,
      runtime: "openbot",
      runtime_agent_id: r.runtime_agent_id,
      display_name: r.runtime_agent_id,
      workspace_path: r.canonical_workspace,
      sources: ["openbot_export"],
      warnings: [],
    }));
}

/** The result of a pass that did nothing for an agent. */
function untouchedResult(
  agentUid: string,
  displayName: string,
  extra: Partial<DaemonReconcileAgentResult>,
): DaemonReconcileAgentResult {
  return {
    agent_uid: agentUid,
    display_name: displayName,
    pushed_snapshot_id: null,
    uploaded_blobs: 0,
    held_back_paths: [],
    secret_findings_count: 0,
    remote_applied: [],
    remote_pending_approval: [],
    remote_conflicts: [],
    remote_conflict: false,
    ...extra,
  };
}

/**
 * Executes a single daemon reconciliation pass across discovered live agents:
 * scans with `mode: "daemon"` (holding back secret files with alert warnings while syncing safe files),
 * fetches remote state before pushing to avoid clobbering pending web edits, tracks acknowledged uploads
 * and applied remote snapshots in `<arboryHome>/sync-state.json`, and pulls remote edits only when opted in.
 */
export async function reconcileDaemonOnce(
  opts: DaemonOptions,
  runState: DaemonRunState = { pushedSnapshotIds: new Set(), handledRemoteSnapshots: new Map() },
  request: PassRequest = {},
): Promise<DaemonReconcileAgentResult[]> {
  const home = getArboryHome(opts.arboryHome);
  const cfg = loadCloudConfigFromHome(home);
  const passPairingId = pairingIdOf(cfg.server_url, cfg.machine_token);
  const links = loadLinksConfig(home);
  const store = new LocalSnapshotStore(join(home, "store"));
  const client = new CloudSyncClient(cfg);
  const rawLog = opts.log ?? console.log;
  const rawWarn = opts.warn ?? console.warn;
  const log = lineSink(rawLog);
  const logBlock = blockSink(rawLog);
  const warn = lineSink(rawWarn);
  const warnBlock = blockSink(rawWarn);
  const tag = opts.interactive ? "" : "[arbory daemon] ";
  let permissionsWarnedThisPass = false;
  const readEditPermissionsForPass = (): EditPermissionsState => {
    const perms = loadEditPermissions(home);
    if (!perms.readable) {
      if (opts.interactive) {
        if (!permissionsWarnedThisPass) {
          warn(`${tag}${PERMISSIONS_UNREADABLE_WARNING}`);
          permissionsWarnedThisPass = true;
        }
      } else if (!runState.permissionsUnreadableWarned) {
        warn(`${tag}${PERMISSIONS_UNREADABLE_WARNING}`);
        runState.permissionsUnreadableWarned = true;
      }
    } else if (runState.permissionsUnreadableWarned) {
      runState.permissionsUnreadableWarned = false;
    }
    return perms;
  };
  readEditPermissionsForPass();
  let knownNotesWarnedThisPass = false;
  const readKnownNotesForPass = (): KnownNotesState => {
    const kn = loadKnownNotes(home);
    if (!kn.readable) {
      const msg = `${tag}Cannot read ${shownPath(getKnownNotesPath(home))}. Automatic note writes and removals are disabled until this file is fixed or removed.`;
      if (opts.interactive) {
        if (!knownNotesWarnedThisPass) {
          warn(msg);
          knownNotesWarnedThisPass = true;
        }
      } else if (!runState.knownNotesUnreadableWarned) {
        warn(msg);
        runState.knownNotesUnreadableWarned = true;
      }
    } else if (runState.knownNotesUnreadableWarned) {
      runState.knownNotesUnreadableWarned = false;
    }
    return kn;
  };
  readKnownNotesForPass();
  const registry = createRuntimeRegistryForHome({
    stateDir: opts.stateDir,
    openbotRoot: opts.openbotRoot,
    openbotExport: opts.openbotExport,
    arboryHome: home,
    homeDir: opts.homeDir,
    env: opts.env,
    warn,
  });

  const found = await registry.discoverAll();
  // A `scan` or `sync` comes with a new run state, so it reads anew.
  const session = request.openbot ?? (await daemonOpenBotSession(home, opts, runState));
  if (!opts.interactive && !request.openbot) sayOpenBotStatus(session, found, runState, log);
  const discovered = [...found, ...(await carriedOpenBotAgents(session, home, store, found))];
  const refresh = openBotRefresher({ session, arboryHome: home, store, allowFolderOnly: opts.allowFolderOnly });
  const targets = opts.agentSelector
    ? registry.matchSelector(discovered, opts.agentSelector)
    : discovered;

  if (opts.agentSelector && targets.length === 0) {
    if (discovered.length === 0) {
      const unsupported = detectUnsupportedRuntimeInstallations();
      throw new BlockError(
        formatNoAgentsMessage({
          stateDir: registry.getStateDir(),
          openbotRoot: registry.getOpenBotRoot(),
          unsupported,
        }),
      );
    }
    throw new BlockError(formatUnknownAgentMessage(opts.agentSelector, discovered));
  }
  if (opts.agentSelector && targets.length > 1) {
    const choices = targets
      .map((a) => `${a.runtime}:${a.runtime_agent_id} (uid=${a.agent_uid})`)
      .join(", ");
    throw new Error(`Ambiguous agent selector "${opts.agentSelector}". Specify one of: ${choices}.`);
  }
  // Unconfirmed uploads of agents that are no longer found on this machine.
  const undiscoveredPending =
    opts.agentSelector || opts.reportDiscoveryState === false
      ? []
      : Object.entries(loadSyncState(home)).filter(
          ([uid, state]) => state.pending_confirmation && !targets.some((a) => a.agent_uid === uid),
        );
  const keptLines = (runState.keptLines ??= new Map());
  const warnKept = (agentUid: string, line: string): void => {
    if (keptLines.get(agentUid) === line) return;
    keptLines.set(agentUid, line);
    warnBlock(`${tag}${line}`);
  };
  if (!opts.interactive && !opts.agentSelector) {
    for (const missing of missingExportOnlyAgents(home, store, discovered)) {
      warnKept(missing.agent_uid, formatKeptCopy(missing.label));
    }
  }
  if (targets.length === 0) {
    log(`${tag}No OpenClaw or OpenBot agents discovered.`);
    if (undiscoveredPending.length === 0) return [];
  }

  const decisions = await client.fetchMachineDecisions();
  const decisionMap = new Map<string, DiscoveryDecision>(
    decisions.map((d) => [d.agent_uid, d.decision]),
  );

  const results: DaemonReconcileAgentResult[] = [];
  for (const target of targets) {
    // Becomes the agent with the sources of the copy that is made.
    let agent = target;
    const decision = decisionMap.get(agent.agent_uid) ?? "pending";
    if (decision !== "accepted") {
      log(`${tag}Skipping ${agent.display_name} (${agent.agent_uid}): decision=${decision}.`);
      results.push(untouchedResult(agent.agent_uid, agent.display_name, { skipped_unaccepted: true, decision }));
      continue;
    }

    // Fetched once per pass: the answer holds the whole snapshot.
    let latest: Promise<BundlePayload | null> | undefined;
    const fetchLatest = () => (latest ??= client.fetchLatestRemoteBundle(agent.agent_uid));
    const copyLabel = () => keptLabel(home, store, agent.agent_uid, agent.runtime_agent_id, agent.display_name);
    const keepCopy = async (label: string, line: string): Promise<void> => {
      if (!opts.interactive) warnKept(agent.agent_uid, line);
      // The upload of the kept copy may still wait for its confirmation.
      const pending = loadSyncState(home)[agent.agent_uid]?.pending_confirmation;
      const code =
        pending && opts.reportDiscoveryState !== false
          ? await confirmAdded(client, home, agent.agent_uid, pending)
          : null;
      if (code) warn(`${tag}${formatUnconfirmedBackup(label, code)}`);
      results.push(
        untouchedResult(agent.agent_uid, agent.display_name, {
          kept_copy: line,
          decision,
          ...(code ? { unconfirmed: code } : {}),
        }),
      );
    };
    const adapter = registry.getAdapter(agent.runtime);
    const refreshed = await collectAgent(adapter, agent, refresh, fetchLatest);
    agent = refreshed.agent;
    const { collected, note: memoryNote, read: memoriesRead } = refreshed;
    const keepChecksProtected = Boolean(request.replaceCopy && opts.agentSelector);
    const remoteBeforeKeep =
      agent.runtime === "openbot" && !keepChecksProtected ? await fetchLatest() : null;
    const skipKeepForPlatform = Boolean(
      remoteBeforeKeep && remoteBeforeKeep.manifest.source.runtime !== agent.runtime,
    );
    if (
      !skipKeepForPlatform &&
      !opts.allowFolderOnly &&
      (await wouldReplaceExportCopy(fetchLatest, home, store, agent))
    ) {
      const label = copyLabel();
      await keepCopy(label, `${formatKeptCopy(label)}\n${KEPT_FOLDER_ONLY_HINT}`);
      continue;
    }
    const scan = scanCollection(collected, { mode: "daemon" });
    const verdict: CopyVerdict = skipKeepForPlatform
      ? { removed: null }
      : await judgeAgainstLastCopy(fetchLatest, home, store, agent, scan.collection, collected);
    if (verdict.keep) {
      const label = copyLabel();
      if (!keepChecksProtected) {
        await keepCopy(label, formatKeptForExport(label, agent, verdict.keep, registry.getOpenBotExport()));
        continue;
      }
      const note = verdict.keep.note ? ` ${verdict.keep.note}` : "";
      warn(`${tag}${label}: ${verdict.keep.reason}.${note} --replace-copy allows this upload.`);
    }
    keptLines.delete(agent.agent_uid);
    await request.onProceed?.();
    const heldBackLabels = Object.fromEntries(
      scan.held_back_paths.map((path) => [path, describeHeldBackItem(path, collected, scan.findings)]),
    );
    if (scan.findings.length > 0 && !opts.interactive) {
      const found = scan.findings
        .map(
          (f) =>
            `  ${displayLine(describeHeldBackItem(f.path.replace(/^(openbot\/[a-z-]+\/\d+)[.[].*$/, "$1"), collected, [f]))}: line ${f.line} [${displayLine(f.rule_id)}]`,
        )
        .join("\n");
      warnBlock(
        `${tag}ALERT: held back ${scan.held_back_paths.length} secret-bearing file(s) for ${displayLine(agent.display_name)} (${displayLine(agent.agent_uid)}):\n${found}`,
      );
    }

/**
 * Carries forward remote entries/bytes (and excludes pending-deletion paths) for files still awaiting
 * `arbory apply --yes` so unrelated local edits do not overwrite or drop pending remote state, while
 * flagging a conflict if any pending-approval path was also modified/deleted/held-back locally.
 */
function reconcilePendingApprovalBeforePush(params: {
  agent: DiscoveredAgent;
  remoteBundle: BundlePayload;
  localStore: LocalSnapshotStore;
  collection: CollectionResult;
  heldBackPaths: string[];
  pendingPaths: string[];
  agreedSnapshotIds?: readonly (string | null | undefined)[];
  agreedFileShas?: Readonly<Record<string, string>>;
  pendingBaselineSnapshotId?: string | null;
  fallbackBaselineSnapshotId?: string | null;
  /** Only for tests: how to find out which names the disk treats as one. */
  nameCheck?: DiskNameCheck;
}): {
  mergedCollection: CollectionResult;
  stillPendingPaths: string[];
  conflicts: string[];
  /** Why a file is a conflict when this disk holds it under another name that it treats as the same. */
  name_notes: string[];
} {
  const wsRoot = resolve(params.agent.workspace_path);
  const heldBackSet = new Set(params.heldBackPaths.map((p) => normalizeBundleRelativePath(p)));
  const baselineBundle =
    loadBundleSafe(params.localStore, params.agent.agent_uid, params.pendingBaselineSnapshotId) ??
    loadBundleSafe(params.localStore, params.agent.agent_uid, params.fallbackBaselineSnapshotId) ??
    resolveRemoteBaselineBundle({
      localStore: params.localStore,
      agentUid: params.agent.agent_uid,
      remoteParentSnapshotId: params.remoteBundle.manifest.parent_snapshot_id,
      agreedSnapshotIds: params.agreedSnapshotIds,
      hasExplicitSyncState: true,
    });

  const remoteByBundlePath = new Map(
    params.remoteBundle.manifest.files.map((f) => [normalizeBundleRelativePath(f.bundle_path), f]),
  );

  const stillPendingPaths: string[] = [];
  const conflicts: string[] = [];
  const nameListings: DirectoryListings = new Map();
  const nameNotes: string[] = [];
  const carryForwardByBundlePath = new Map<string, CollectedCandidateFile>();
  const excludeBundlePaths = new Set<string>();

  for (const rawRelPath of params.pendingPaths) {
    const relPath = normalizeBundleRelativePath(rawRelPath);
    const bundlePath = normalizeBundleRelativePath(`workspace/${relPath}`);
    const remoteEntry = remoteByBundlePath.get(bundlePath);
    const absDest = assertPathInsideRoot(wsRoot, relPath);
    // A file that is only there under another case is not the file that was agreed.
    const held = otherNameOnDisk(wsRoot, relPath, nameListings, params.nameCheck);
    if (held !== null) {
      conflicts.push(relPath);
      nameNotes.push(
        `"${relPath}" is waiting for your approval. This disk has it as "${held}", and the disk treats the two names as one file. ` +
          `To go on, rename "${held}" back to "${relPath}" on this computer, and then pull again (with arbory sync or arbory apply).`,
      );
      continue;
    }
    const existingBytes = existsSync(absDest) ? new Uint8Array(readFileSync(absDest)) : null;
    const diskSha = existingBytes ? sha256Hex(existingBytes) : null;

    if (!remoteEntry) {
      // Pending deletion: remote snapshot removed this file, awaiting `arbory apply --yes`
      if (diskSha === null) {
        // Already deleted locally
        continue;
      }
      const baselineEntry = baselineBundle?.manifest.files.find((f) => f.bundle_path === bundlePath);
      const agreedSha = params.agreedFileShas?.[bundlePath] ?? baselineEntry?.sha256 ?? null;
      if (heldBackSet.has(relPath) || agreedSha === null || diskSha !== agreedSha) {
        conflicts.push(relPath);
        continue;
      }
      stillPendingPaths.push(relPath);
      excludeBundlePaths.add(bundlePath);
      continue;
    }

    const remoteBytes = params.remoteBundle.blobs.get(remoteEntry.bundle_path);
    if (!remoteBytes) continue;

    if (diskSha === remoteEntry.sha256) {
      // Local file already matches remote; no longer pending approval.
      continue;
    }

    if (
      heldBackSet.has(relPath) ||
      hasRemoteBaselineConflict({
        baselineBundle,
        bundlePath: remoteEntry.bundle_path,
        relPath,
        diskSha,
        remoteSha: remoteEntry.sha256,
        agreedFileShas: params.agreedFileShas,
      })
    ) {
      conflicts.push(relPath);
      continue;
    }

    stillPendingPaths.push(relPath);
    carryForwardByBundlePath.set(bundlePath, {
      bundle_path: remoteEntry.bundle_path,
      runtime_path: remoteEntry.runtime_path,
      slot: remoteEntry.slot,
      bytes: remoteBytes,
      executable: remoteEntry.executable,
      mime_type: remoteEntry.mime_type ?? null,
      trust_state: remoteEntry.trust_state,
      skill_name: remoteEntry.skill_name ?? null,
      engram_slug: remoteEntry.engram_slug ?? null,
    });
  }

  const mergedCandidates: CollectedCandidateFile[] = [];
  const replaced = new Set<string>();
  for (const cand of params.collection.candidates) {
    const key = normalizeBundleRelativePath(cand.bundle_path);
    if (excludeBundlePaths.has(key)) {
      continue;
    }
    const override = carryForwardByBundlePath.get(key);
    if (override) {
      mergedCandidates.push(override);
      replaced.add(key);
    } else {
      mergedCandidates.push(cand);
    }
  }
  for (const [key, entry] of carryForwardByBundlePath.entries()) {
    if (!replaced.has(key)) {
      mergedCandidates.push(entry);
    }
  }

  return {
    mergedCollection: {
      ...params.collection,
      candidates: mergedCandidates,
    },
    stillPendingPaths,
    conflicts,
    name_notes: nameNotes,
  };
}

    // 1. Fetch latest remote bundle BEFORE deciding to push
    const remote = await fetchLatest();
    const runtimeMismatch = Boolean(remote && remote.manifest.source.runtime !== agent.runtime);
    const syncStateMap = loadSyncState(home);
    let agentSync: AgentSyncState =
      (runtimeMismatch
        ? syncStateMap[agent.agent_uid]
        : upgradeLegacyAgreedFileShas(
            home,
            agent.agent_uid,
            store,
            syncStateMap[agent.agent_uid],
            remote,
          )) ?? {
        last_uploaded_snapshot_id: null,
        last_applied_remote_snapshot_id: null,
      };
    // Lost local state: a copy with this machine's id is its own last upload, not a web edit. Nothing
    // is ever applied to OpenBot, so without this every later export would be a conflict. Host names
    // are not unique, so they say nothing.
    if (
      agent.runtime === "openbot" &&
      remote &&
      !runtimeMismatch &&
      !agentSync.last_uploaded_snapshot_id &&
      !agentSync.last_applied_remote_snapshot_id &&
      remote.manifest.actor.kind === "daemon" &&
      remote.manifest.source.machine_id !== undefined &&
      remote.manifest.source.machine_id === readMachineId(home)
    ) {
      agentSync = updateAgentSyncState(home, agent.agent_uid, {
        last_uploaded_snapshot_id: remote.manifest.snapshot_id,
        last_agreed_snapshot_id: remote.manifest.snapshot_id,
        agreed_file_shas: buildAgreedFileShasFromManifest(remote.manifest),
        uploaded_with_export: holdsExportContent(remote.manifest),
      }, { takesNotes: false });
    }
    const serverHeadParentId = remote?.manifest.snapshot_id ?? agentSync.last_uploaded_snapshot_id ?? null;
    const agreedSnapshotIds = [
      agentSync.last_agreed_snapshot_id,
      agentSync.last_applied_remote_snapshot_id,
      agentSync.last_uploaded_snapshot_id,
    ];

    // 2. Compare current local workspace against explicit agreed/uploaded/applied snapshots loaded by ID (never created_at sort)
    const lastUploadedManifest = loadSnapshotManifestSafe(
      store,
      agent.agent_uid,
      agentSync.last_uploaded_snapshot_id,
    );
    const lastAgreedId =
      agentSync.last_agreed_snapshot_id ??
      agentSync.last_uploaded_snapshot_id ??
      agentSync.last_applied_remote_snapshot_id ??
      null;
    const lastAgreedManifest =
      (remote && lastAgreedId === remote.manifest.snapshot_id ? remote.manifest : null) ??
      loadSnapshotManifestSafe(store, agent.agent_uid, lastAgreedId);
    const appliedRemoteBaseline =
      remote && agentSync.last_applied_remote_snapshot_id === remote.manifest.snapshot_id ? remote.manifest : null;
    const persistedPendingSet = new Set(agentSync.pending_approval_paths ?? []);

    let localChangedSinceLastUploaded: boolean;
    if (appliedRemoteBaseline && agentSync.last_uploaded_snapshot_id !== appliedRemoteBaseline.snapshot_id) {
      localChangedSinceLastUploaded = hasLocalChangesSinceAppliedRemote({
        remoteManifest: appliedRemoteBaseline,
        baselineManifest: lastAgreedManifest ?? lastUploadedManifest,
        collection: scan.collection,
        status: scan.status,
        pendingApprovalPaths: persistedPendingSet,
        agreedFileShas: agentSync.agreed_file_shas,
      });
    } else if (agentSync.last_uploaded_snapshot_id === null && !lastAgreedManifest) {
      localChangedSinceLastUploaded =
        scan.collection.candidates.length > 0 || scan.held_back_paths.length > 0;
    } else if (!lastUploadedManifest && !lastAgreedManifest) {
      localChangedSinceLastUploaded = true;
    } else {
      const compareManifest = lastUploadedManifest ?? lastAgreedManifest!;
      localChangedSinceLastUploaded =
        persistedPendingSet.size > 0
          ? hasLocalChangesSinceAppliedRemote({
              remoteManifest: compareManifest,
              baselineManifest: lastAgreedManifest,
              collection: scan.collection,
              status: scan.status,
              pendingApprovalPaths: persistedPendingSet,
              agreedFileShas: agentSync.agreed_file_shas,
            })
          : hasCollectionChangedSinceSnapshot(compareManifest, scan.collection, scan.status);
    }

    const hostOptedIn = Boolean(opts.allowRemoteEdits || cfg.allow_remote_edits);
    const agentLink = links.links[agent.agent_uid];
    const isOpenBot = agent.runtime === "openbot";
    if (isOpenBot && opts.allowRemoteEdits) {
      warn(OPENBOT_STAGE_B_APPLY_ERROR);
    }
    const remoteEditsDecision = decideRemoteEdits({
      agent,
      hostOptedIn,
      link: agentLink,
      permissions: readEditPermissionsForPass(),
      pairingId: passPairingId,
    });
    const allowRemoteForAgent = remoteEditsDecision.allowed;

    const hasNewerRemote = Boolean(
      remote &&
        remote.manifest.snapshot_id !== agentSync.last_uploaded_snapshot_id &&
        remote.manifest.snapshot_id !== agentSync.last_applied_remote_snapshot_id,
    );
    const knownNotesState = readKnownNotesForPass();
    const knownNotes = mergeKnownNotes(agentSync.known_notes, knownNotesState, agent.agent_uid);
    let noteConfirmations: NoteConfirmations | null = null;
    let noteRetry = false;
    if (!knownNotesState.readable) {
      // Fail closed: skip note API requests and automatic note actions while known-notes.json is damaged.
      noteConfirmations = null;
    } else if (hasNewerRemote && remote && !runtimeMismatch) {
      noteConfirmations = await fetchNoteConfirmationsIfNeeded({
        client,
        agent,
        remote,
        editsAllowed: allowRemoteForAgent,
        agreedFileShas: agentSync.agreed_file_shas,
        knownNotes,
        warnOnProblem: (problem) =>
          warn(`${tag}Could not check accepted notes for ${agent.agent_uid} (${problem}).`),
      });
    } else if (!hasNewerRemote && remote && allowRemoteForAgent && !runtimeMismatch && persistedPendingSet.size > 0) {
      noteConfirmations = await fetchNoteConfirmationsIfNeeded({
        client,
        agent,
        remote,
        editsAllowed: true,
        agreedFileShas: agentSync.agreed_file_shas,
        knownNotes,
        onlyPaths: persistedPendingSet,
      });
      if (noteConfirmations) {
        const retryBaseline = resolveRemoteBaselineBundle({
          localStore: store,
          agentUid: agent.agent_uid,
          remoteParentSnapshotId: remote.manifest.parent_snapshot_id,
          agreedSnapshotIds,
          hasExplicitSyncState: true,
        });
        const retryPendingBaseline = loadBundleSafe(
          store,
          agent.agent_uid,
          agentSync.pending_baseline_snapshot_id,
        );
        const retryAgreedMap = collectAgreedWorkspaceBaseline({
          baselineBundle: retryBaseline,
          pendingBaselineBundle: retryPendingBaseline,
          pendingApprovalSet: normalizePendingApprovalSet(persistedPendingSet),
          agreedFileShas: agentSync.agreed_file_shas,
        });
        noteRetry = anyPendingNotePassesGate({
          agent,
          remoteBundle: remote,
          pendingPaths: persistedPendingSet,
          confirmations: noteConfirmations,
          agreedFileShas: agentSync.agreed_file_shas,
          knownNotes,
          baseExecutableForPath: (relPath) => retryAgreedMap.get(relPath)?.executable ?? false,
        });
      }
    }
    const pullRemote = hasNewerRemote || noteRetry;

    let pushedSnapshotId: string | null = null;
    let uploadedBlobs = 0;
    let remoteApplied: string[] = [];
    let remotePending: string[] = [];
    let remoteConflicts: string[] = [];
    let remoteConflict = false;
    let revoked: AgentNotAcceptedError | undefined;
    const previouslyAdded = Boolean(agentSync.last_uploaded_snapshot_id);
    const label = `${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id})`;
    // The copy that the conflict message describes: a later one when it changed before the upload.
    let conflictHead = remote;
    const conflictWith = (head: BundlePayload, local: CollectionResult) => {
      const { actor, source } = head.manifest;
      const own = actor.kind === "daemon" && source.machine_id !== undefined && source.machine_id === readMachineId(home);
      // Runtime mismatch wins over every other cause so the copy never looks like a normal edit.
      const cause: ConflictCause =
        source.runtime !== agent.runtime
          ? "other_platform"
          : actor.kind === "web" || (own && persistedPendingSet.size > 0)
            ? "web_edit"
            : own
              ? "not_recorded"
              : "other_machine";
      return { label, agent, cause, remote: head.manifest, local, agreed: agentSync.agreed_file_shas };
    };

    const commitAndPush = async (
      parentSnapshotId: string | null,
      collectionToPush: CollectionResult,
      statusToPush: SnapshotStatus,
      pendingState?: {
        pending_approval_paths: string[];
        pending_baseline_snapshot_id: string | null;
      },
      agreedShasBase?: Readonly<Record<string, string>>,
    ): Promise<void> => {
      if (opts.reportDiscoveryState !== false) {
        await client.postDiscoveryState(agent.agent_uid, { state: "syncing" }).catch(() => {});
      }
      const bundle = buildBundle({
        agent_uid: agent.agent_uid,
        parent_snapshot_id: parentSnapshotId,
        status: statusToPush,
        actor: { kind: "daemon", host_id: safeHostLabel(cfg.host_id) },
        collection: {
          ...collectionToPush,
          source: { ...collectionToPush.source, machine_id: ensureMachineId(home) },
        },
      });
      store.commit(bundle);
      let pushed: { snapshot_id: string; uploaded_blobs: number };
      try {
        pushed = await client.pushBundle(bundle);
      } catch (err) {
        if (!(err instanceof AgentNotAcceptedError)) throw err;
        revoked = err;
        return;
      }
      pushedSnapshotId = pushed.snapshot_id;
      uploadedBlobs = pushed.uploaded_blobs;
      runState.pushedSnapshotIds.add(bundle.manifest.snapshot_id);
      const hasPending = Boolean(pendingState && pendingState.pending_approval_paths.length > 0);
      const nextAgreedFileShas = buildAgreedFileShasForPush({
        manifest: bundle.manifest,
        previousAgreedFileShas: agreedShasBase ?? loadSyncState(home)[agent.agent_uid]?.agreed_file_shas,
        pendingApprovalPaths: pendingState?.pending_approval_paths,
      });
      const patch: Partial<AgentSyncState> = {
        ...(agent.runtime === "openbot"
          ? { uploaded_with_export: Boolean(agent.sources?.includes("openbot_export")) }
          : {}),
        last_uploaded_snapshot_id: pushed.snapshot_id,
        agreed_file_shas: nextAgreedFileShas,
      };
      if (!hasPending) {
        patch.last_agreed_snapshot_id = pushed.snapshot_id;
      }
      if (pendingState) {
        if (pendingState.pending_approval_paths.length > 0) {
          patch.pending_remote_snapshot_id = pushed.snapshot_id;
          patch.pending_approval_paths = pendingState.pending_approval_paths;
          patch.pending_baseline_snapshot_id = pendingState.pending_baseline_snapshot_id;
        } else {
          patch.pending_remote_snapshot_id = null;
          patch.pending_approval_paths = [];
          patch.pending_baseline_snapshot_id = null;
        }
      }
      updateAgentSyncState(home, agent.agent_uid, patch, { takesNotes: agent.runtime === "openclaw" });
      log(
        `${tag}Synced ${agent.display_name} (${agent.agent_uid}) -> ${pushedSnapshotId} (${uploadedBlobs} new blob(s), ${collectionToPush.candidates.length} file(s))`,
      );
      logBlock(`${tag}${describeIncluded(collected, collectionToPush)}`);
      if (!opts.interactive) {
        for (const line of formatNameSkips(collected.skipped)) {
          log(`${tag}${line}`);
        }
      }
    };

    const pendingCheckOf = (head: BundlePayload) =>
      reconcilePendingApprovalBeforePush({
        agent,
        remoteBundle: head,
        localStore: store,
        collection: scan.collection,
        heldBackPaths: scan.held_back_paths,
        pendingPaths: [...persistedPendingSet],
        agreedSnapshotIds,
        agreedFileShas: agentSync.agreed_file_shas,
        pendingBaselineSnapshotId: agentSync.pending_baseline_snapshot_id,
        fallbackBaselineSnapshotId: agentSync.last_agreed_snapshot_id ?? agentSync.last_uploaded_snapshot_id,
        nameCheck: opts.nameCheck,
      });
    // Found without writing anything: applying a remote copy writes the files that do not conflict.
    const conflicts = (head: BundlePayload): boolean => {
      // A restored bundle can keep an agent_uid from another runtime; let --replace-copy push past it.
      if (head.manifest.source.runtime !== agent.runtime) return true;
      if (!pullRemote) return persistedPendingSet.size > 0 && pendingCheckOf(head).conflicts.length > 0;
      if (!allowRemoteForAgent) return localChangedSinceLastUploaded;
      const preview = previewRemoteSnapshot({
        agent,
        currentCollection: collected,
        remoteBundle: head,
        localStore: store,
        agreedSnapshotIds,
        agreedFileShas: agentSync.agreed_file_shas,
        hasExplicitSyncState: true,
        pendingBaselineSnapshotId: agentSync.pending_baseline_snapshot_id,
        pendingApprovalPaths: persistedPendingSet,
        noteConfirmations,
        knownNotes,
        nameCheck: opts.nameCheck,
      });
      return preview.conflicts.length > 0;
    };
    const replacing = request.replaceCopy && opts.agentSelector && remote && conflicts(remote) ? remote : null;

    if (replacing) {
      warn(`${tag}${formatReplacing(conflictWith(replacing, scan.collection))}`);
      try {
        // Nothing is applied: what is here becomes the newest copy, on top of the one in Arbory.
        await commitAndPush(replacing.manifest.snapshot_id, scan.collection, scan.status, {
          pending_approval_paths: [],
          pending_baseline_snapshot_id: null,
        });
      } catch (err) {
        const now = await client.fetchLatestRemoteBundle(agent.agent_uid);
        if (!now || now.manifest.snapshot_id === replacing.manifest.snapshot_id) throw err;
        conflictHead = now;
        remoteConflict = true;
      }
    } else if (runtimeMismatch && remote) {
      remoteConflict = true;
      if (!opts.interactive) {
        warn(
          `${tag}CONFLICT: remote snapshot ${sanitizeRemoteErrorText(remote.manifest.snapshot_id)} for ${agent.display_name} (${agent.agent_uid}) belongs to ${formatPlatformName(remote.manifest.source.runtime)} instead of ${formatPlatformName(agent.runtime)}; skipping apply and push until resolved.`,
        );
      }
    } else if (pullRemote && remote) {
      if (allowRemoteForAgent) {
        // If agreed state was lost, record every note path from this remote version AND every
        // snapshot in the local store first so deleted notes cannot be re-written automatically.
        let effectiveKnownNotes = knownNotes;
        if (agentSync.agreed_file_shas === undefined) {
          const lostNotePaths = collectLocalStoreNotePaths(store, agent.agent_uid);
          for (const f of remote.manifest.files) {
            if (!f.bundle_path.startsWith("workspace/")) continue;
            const relPath = f.bundle_path.slice("workspace/".length);
            if (isNotePath(relPath)) lostNotePaths.add(relPath);
          }
          if (lostNotePaths.size > 0) {
            if (knownNotesState.readable) {
              addKnownNotes(home, agent.agent_uid, lostNotePaths);
            }
            const saved = updateAgentSyncState(home, agent.agent_uid, {
              known_notes: [...lostNotePaths],
            });
            effectiveKnownNotes = mergeKnownNotes(saved.known_notes, knownNotesState, agent.agent_uid);
          }
        }
        const createdMarkers = new Map<string, boolean>();
        const applied = await applyRemoteSnapshotSafely({
          agent,
          remoteBundle: remote,
          localStore: store,
          allowRemoteEdits: true,
          approveScripts: false,
          agreedSnapshotIds,
          agreedFileShas: agentSync.agreed_file_shas,
          hasExplicitSyncState: true,
          pendingBaselineSnapshotId: agentSync.pending_baseline_snapshot_id,
          pendingApprovalPaths: persistedPendingSet,
          noteConfirmations,
          knownNotes: effectiveKnownNotes,
          beforeNoteWrite: knownNotesState.readable
            ? (relPath) => {
                const made = reserveKnownNote(home, agent.agent_uid, relPath);
                createdMarkers.set(relPath, made);
                return made;
              }
            : undefined,
          noteWriteFailed: knownNotesState.readable
            ? (relPath) => {
                if (createdMarkers.get(relPath)) {
                  removeKnownNote(home, agent.agent_uid, relPath);
                }
              }
            : undefined,
          nameCheck: opts.nameCheck,
        });
        remoteApplied = applied.applied;
        remotePending = applied.pending_local_approval;
        remoteConflicts = applied.conflicts;
        log(
          `${tag}Pulled remote snapshot ${remote.manifest.snapshot_id} for ${agent.display_name}: applied=${remoteApplied.length}, pending_apply=${remotePending.length}, conflicts=${remoteConflicts.length}`,
        );
        for (const note of applied.name_notes ?? []) log(`${tag}CONFLICT: ${note}`);
        for (const note of applied.job_notes ?? []) log(`${tag}${note}`);
        for (const keptAs of applied.note_kept_as ?? []) {
          warn(`${tag}A note changed while it was being removed; kept the modified file as ${displayLine(keptAs)}.`);
        }

        const nextAgreedFileShas = computeUpdatedAgreedFileShasAfterRemotePass({
          previousAgreedFileShas: agentSync.agreed_file_shas,
          wsRoot: resolve(agent.workspace_path),
          remoteManifest: remote.manifest,
          conflicts: remoteConflicts,
          pendingApproval: remotePending,
        });

        if (remoteConflicts.length > 0) {
          remoteConflict = true;
          if (applied.applied.length > 0 || agentSync.agreed_file_shas !== undefined) {
            updateAgentSyncState(home, agent.agent_uid, {
              agreed_file_shas: nextAgreedFileShas,
            }, { takesNotes: agent.runtime === "openclaw" });
          }
          warn(
            `${tag}CONFLICT: ${remoteConflicts.length} file(s) conflicted while applying remote snapshot ${remote.manifest.snapshot_id} for ${agent.display_name} (${agent.agent_uid}); skipping push until resolved.`,
          );
        } else {
          runState.handledRemoteSnapshots.set(agent.agent_uid, remote.manifest.snapshot_id);
          if (remotePending.length === 0) {
            persistAppliedRemoteSnapshot(store, remote);
          }
          const pendingBaselineId =
            remotePending.length > 0
              ? (applied.pre_write_snapshot_id ?? (noteRetry ? (agentSync.pending_baseline_snapshot_id ?? null) : null))
              : null;
          updateAgentSyncState(home, agent.agent_uid, {
            last_applied_remote_snapshot_id: remote.manifest.snapshot_id,
            ...(remotePending.length === 0 ? { last_agreed_snapshot_id: remote.manifest.snapshot_id } : {}),
            agreed_file_shas: nextAgreedFileShas,
            pending_remote_snapshot_id: remotePending.length > 0 ? remote.manifest.snapshot_id : null,
            pending_approval_paths: remotePending,
            pending_baseline_snapshot_id: pendingBaselineId,
          }, { takesNotes: agent.runtime === "openclaw" });

          const { scan: postScan } = await collectAndScanAgentForSync(adapter, agent, refresh);
          if (remotePending.length === 0) {
            if (hasCollectionChangedSinceSnapshot(remote.manifest, postScan.collection, postScan.status)) {
              await commitAndPush(remote.manifest.snapshot_id, postScan.collection, postScan.status, undefined, nextAgreedFileShas);
            }
          } else {
            const pendingCheck = reconcilePendingApprovalBeforePush({
              agent,
              remoteBundle: remote,
              localStore: store,
              collection: postScan.collection,
              heldBackPaths: postScan.held_back_paths,
              pendingPaths: remotePending,
              agreedSnapshotIds,
              agreedFileShas: nextAgreedFileShas,
              pendingBaselineSnapshotId: pendingBaselineId,
              fallbackBaselineSnapshotId: agentSync.last_agreed_snapshot_id ?? agentSync.last_uploaded_snapshot_id,
        nameCheck: opts.nameCheck,
            });
            if (pendingCheck.conflicts.length > 0) {
              remoteConflict = true;
              remoteConflicts = pendingCheck.conflicts;
              for (const note of pendingCheck.name_notes) log(`${tag}CONFLICT: ${note}`);
              warn(
                `${tag}CONFLICT: ${pendingCheck.conflicts.length} pending-approval file(s) modified locally for ${agent.display_name} (${agent.agent_uid}); skipping push until resolved.`,
              );
            } else if (hasCollectionChangedSinceSnapshot(remote.manifest, pendingCheck.mergedCollection, postScan.status)) {
              await commitAndPush(
                remote.manifest.snapshot_id,
                pendingCheck.mergedCollection,
                postScan.status,
                {
                  pending_approval_paths: pendingCheck.stillPendingPaths,
                  pending_baseline_snapshot_id:
                    pendingCheck.stillPendingPaths.length > 0 ? pendingBaselineId : null,
                },
                nextAgreedFileShas,
              );
            }
          }
        }
      } else {
        if (remoteEditsDecision.reason === "link_off") {
          warn(`${tag}Skipping remote edits for ${agent.agent_uid}: link remote_edits_allowed is false.`);
        } else if (remoteEditsDecision.reason === "agent_off") {
          warn(`${tag}Skipping remote edits for ${agent.agent_uid}: remote edits are disabled for this agent.`);
        }
        if (localChangedSinceLastUploaded) {
          remoteConflict = true;
          // For the daemon log. `scan` and `sync` print the conflict message instead.
          if (!opts.interactive) {
            warn(
              `${tag}CONFLICT: pending remote snapshot ${remote.manifest.snapshot_id} exists while local workspace has unuploaded changes for ${agent.display_name} (${agent.agent_uid}); skipping push to avoid overwriting remote edits.`,
            );
          }
        }
      }
    } else if (appliedRemoteBaseline && agentSync.last_uploaded_snapshot_id !== appliedRemoteBaseline.snapshot_id) {
      const persistedPending = agentSync.pending_approval_paths ?? [];
      if (persistedPending.length > 0 && remote) {
        const pendingCheck = reconcilePendingApprovalBeforePush({
          agent,
          remoteBundle: remote,
          localStore: store,
          collection: scan.collection,
          heldBackPaths: scan.held_back_paths,
          pendingPaths: persistedPending,
          agreedSnapshotIds,
          agreedFileShas: agentSync.agreed_file_shas,
          pendingBaselineSnapshotId: agentSync.pending_baseline_snapshot_id,
          fallbackBaselineSnapshotId: agentSync.last_agreed_snapshot_id ?? agentSync.last_uploaded_snapshot_id,
        nameCheck: opts.nameCheck,
        });
        remotePending = pendingCheck.stillPendingPaths;
        if (pendingCheck.conflicts.length > 0) {
          remoteConflict = true;
          remoteConflicts = pendingCheck.conflicts;
          for (const note of pendingCheck.name_notes) log(`${tag}CONFLICT: ${note}`);
          warn(
            `${tag}CONFLICT: ${pendingCheck.conflicts.length} pending-approval file(s) conflicted locally for ${agent.display_name} (${agent.agent_uid}); skipping push until resolved.`,
          );
        } else {
          if (pendingCheck.stillPendingPaths.length === 0) {
            persistAppliedRemoteSnapshot(store, remote);
            updateAgentSyncState(home, agent.agent_uid, {
              last_agreed_snapshot_id: remote.manifest.snapshot_id,
              agreed_file_shas: buildAgreedFileShasFromManifest(remote.manifest),
              pending_remote_snapshot_id: null,
              pending_approval_paths: [],
              pending_baseline_snapshot_id: null,
            }, { takesNotes: agent.runtime === "openclaw" });
          }
          if (hasCollectionChangedSinceSnapshot(appliedRemoteBaseline, pendingCheck.mergedCollection, scan.status)) {
            const pendingState = {
              pending_approval_paths: pendingCheck.stillPendingPaths,
              pending_baseline_snapshot_id:
                pendingCheck.stillPendingPaths.length > 0 ? (agentSync.pending_baseline_snapshot_id ?? null) : null,
            };
            await commitAndPush(serverHeadParentId, pendingCheck.mergedCollection, scan.status, pendingState);
          }
        }
      } else if (localChangedSinceLastUploaded) {
        await commitAndPush(serverHeadParentId, scan.collection, scan.status);
      }
    } else {
      const persistedPending = agentSync.pending_approval_paths ?? [];
      let effectiveCollection = scan.collection;
      let pendingStateForPush:
        | { pending_approval_paths: string[]; pending_baseline_snapshot_id: string | null }
        | undefined;

      if (remote && persistedPending.length > 0) {
        const pendingCheck = reconcilePendingApprovalBeforePush({
          agent,
          remoteBundle: remote,
          localStore: store,
          collection: scan.collection,
          heldBackPaths: scan.held_back_paths,
          pendingPaths: persistedPending,
          agreedSnapshotIds,
          agreedFileShas: agentSync.agreed_file_shas,
          pendingBaselineSnapshotId: agentSync.pending_baseline_snapshot_id,
          fallbackBaselineSnapshotId: agentSync.last_agreed_snapshot_id ?? agentSync.last_uploaded_snapshot_id,
        nameCheck: opts.nameCheck,
        });
        remotePending = pendingCheck.stillPendingPaths;
        if (pendingCheck.conflicts.length > 0) {
          remoteConflict = true;
          remoteConflicts = pendingCheck.conflicts;
          for (const note of pendingCheck.name_notes) log(`${tag}CONFLICT: ${note}`);
          warn(
            `${tag}CONFLICT: ${pendingCheck.conflicts.length} pending-approval file(s) conflicted locally for ${agent.display_name} (${agent.agent_uid}); skipping push until resolved.`,
          );
        } else {
          effectiveCollection = pendingCheck.mergedCollection;
          pendingStateForPush = {
            pending_approval_paths: pendingCheck.stillPendingPaths,
            pending_baseline_snapshot_id:
              pendingCheck.stillPendingPaths.length > 0 ? (agentSync.pending_baseline_snapshot_id ?? null) : null,
          };
          if (pendingCheck.stillPendingPaths.length === 0) {
            updateAgentSyncState(home, agent.agent_uid, {
              last_agreed_snapshot_id: remote.manifest.snapshot_id,
              agreed_file_shas: buildAgreedFileShasFromManifest(remote.manifest),
              pending_remote_snapshot_id: null,
              pending_approval_paths: [],
              pending_baseline_snapshot_id: null,
            }, { takesNotes: agent.runtime === "openclaw" });
          }
        }
      }

      if (!remoteConflict) {
        const baselineForPush =
          (remote && remote.manifest.snapshot_id === agentSync.last_uploaded_snapshot_id ? remote.manifest : null) ??
          lastUploadedManifest ??
          lastAgreedManifest;
        const changedSinceAgreed =
          !baselineForPush || hasCollectionChangedSinceSnapshot(baselineForPush, effectiveCollection, scan.status);
        if (changedSinceAgreed) {
          await commitAndPush(serverHeadParentId, effectiveCollection, scan.status, pendingStateForPush);
        }
      }
    }

    if (revoked) {
      warn(`${tag}Stopped uploading ${agent.display_name}: it is no longer accepted in the web app.`);
      results.push({
        agent_uid: agent.agent_uid,
        display_name: agent.display_name,
        pushed_snapshot_id: null,
        uploaded_blobs: 0,
        held_back_paths: [],
        secret_findings_count: 0,
        remote_applied: remoteApplied,
        remote_pending_approval: remotePending,
        remote_conflicts: [],
        remote_conflict: false,
        skipped_unaccepted: true,
        decision: revoked.decision,
      });
      continue;
    }

    let conflictMessage: string | undefined;
    if (remoteConflict && conflictHead) {
      // Files that were applied before the conflict no longer differ.
      const local = remoteApplied.length > 0 ? (await collectAndScanAgentForSync(adapter, agent, refresh)).scan : scan;
      const exported = agent.sources?.includes("openbot_export") ? registry.getOpenBotExport() : undefined;
      conflictMessage = formatConflict(conflictWith(conflictHead, local.collection), {
        stateDir: opts.stateDir,
        openbotRoot: opts.openbotRoot,
        openbotExport: exported,
        allowFolderOnly: opts.allowFolderOnly,
        noOpenBotConnection: opts.noOpenBotConnection,
        allowRemoteEdits: opts.allowRemoteEdits && !cfg.allow_remote_edits,
      });
      const lines = (runState.conflictLines ??= new Map());
      if (!opts.interactive && lines.get(agent.agent_uid) !== conflictMessage) warnBlock(`${tag}${conflictMessage}`);
      lines.set(agent.agent_uid, conflictMessage);
    } else {
      runState.conflictLines?.delete(agent.agent_uid);
    }

    // Nothing is applied to OpenBot, so a web edit without a local change simply stays in Arbory.
    let newerInArbory: string | undefined;
    const webEdit = isOpenBot && hasNewerRemote && !runtimeMismatch && remote?.manifest.actor.kind === "web" ? remote : null;
    if (webEdit && !localChangedSinceLastUploaded && agentSync.told_web_snapshot_id !== webEdit.manifest.snapshot_id) {
      newerInArbory = formatNewerInArbory(label);
      log(`${tag}${newerInArbory}`);
      updateAgentSyncState(home, agent.agent_uid, { told_web_snapshot_id: webEdit.manifest.snapshot_id });
    }

    let hostStatusReported: HostAgentStatusPayload | undefined;
    if (remote || pushedSnapshotId) {
      const latestSyncState = loadSyncState(home)[agent.agent_uid];
      const latestAppliedOrPushedId =
        pushedSnapshotId ??
        latestSyncState?.last_applied_remote_snapshot_id ??
        latestSyncState?.last_uploaded_snapshot_id ??
        null;

      let status: HostAgentSyncStatus;
      let appliedSnapshotId: string | null;
      let pendingSnapshotId: string | null;
      let pendingPaths: string[];
      let conflictPaths: string[];
      let detail: string | null;

      if (remoteConflict || remoteConflicts.length > 0) {
        status = "conflict";
        appliedSnapshotId =
          latestSyncState?.last_agreed_snapshot_id ??
          latestSyncState?.last_applied_remote_snapshot_id ??
          latestSyncState?.last_uploaded_snapshot_id ??
          null;
        pendingSnapshotId = conflictHead?.manifest.snapshot_id ?? latestSyncState?.pending_remote_snapshot_id ?? null;
        pendingPaths = [...remotePending];
        conflictPaths = [...remoteConflicts];
        detail =
          conflictHead && conflictHead.manifest.source.runtime !== agent.runtime
            ? "This identity belongs to an agent on another platform."
            : remoteConflicts.length > 0
              ? `Conflict in ${remoteConflicts.length} file(s).`
              : "A newer remote snapshot conflicts with local changes that are not uploaded.";
      } else if (remotePending.length > 0) {
        status = "pending_approval";
        appliedSnapshotId =
          latestSyncState?.last_agreed_snapshot_id ??
          latestSyncState?.last_applied_remote_snapshot_id ??
          latestSyncState?.last_uploaded_snapshot_id ??
          null;
        pendingSnapshotId =
          pushedSnapshotId ?? latestSyncState?.pending_remote_snapshot_id ?? remote?.manifest.snapshot_id ?? null;
        pendingPaths = [...remotePending];
        conflictPaths = [];
        detail = `${remotePending.length} file(s) wait for local approval.`;
      } else if (hasNewerRemote && remote && !allowRemoteForAgent && !pushedSnapshotId) {
        status = "remote_edits_disabled";
        appliedSnapshotId =
          agentSync.last_applied_remote_snapshot_id ?? agentSync.last_uploaded_snapshot_id ?? null;
        pendingSnapshotId = remote.manifest.snapshot_id;
        pendingPaths = [];
        conflictPaths = [];
        detail =
          remoteEditsDecision.reason === "host_off"
            ? "A newer remote snapshot exists, but remote edits are disabled on this host."
            : remoteEditsDecision.reason === "link_off"
              ? "A newer remote snapshot exists, but remote edits are disabled for this agent link."
              : remoteEditsDecision.reason === "agent_off"
                ? "A newer remote snapshot exists, but remote edits are disabled for this agent."
                : remoteEditsDecision.reason === "permissions_unreadable"
                  ? "A newer remote snapshot exists, but edit permissions could not be read, so remote edits are disabled."
                  : "A newer remote snapshot exists, but remote edits are disabled for this agent.";
      } else {
        status = "in_sync";
        appliedSnapshotId = pushedSnapshotId ?? remote?.manifest.snapshot_id ?? latestAppliedOrPushedId;
        pendingSnapshotId = null;
        pendingPaths = [];
        conflictPaths = [];
        detail = null;
      }

      const payload: HostAgentStatusPayload = {
        host_id: safeHostLabel(cfg.host_id),
        host_name: safeHostLabel(hostname()),
        remote_edits_enabled: allowRemoteForAgent,
        applied_snapshot_id: appliedSnapshotId,
        pending_snapshot_id: pendingSnapshotId,
        pending_paths: pendingPaths,
        conflict_paths: conflictPaths,
        conflict_agreed: buildConflictAgreed(conflictPaths, latestSyncState?.agreed_file_shas),
        can_take_notes: canTakeNotes(agent, { knownNotesReadable: knownNotesState.readable }),
        status,
        detail,
      };
      await reportHostAgentStatus(cfg, agent.agent_uid, payload, warn);
      hostStatusReported = payload;
    }

    const finalCoverage = computeScanAgentCoverage({
      agent,
      collection: collected,
      heldBackPaths: scan.held_back_paths,
    });
    const finalStats = computeScanAgentStats(scan.collection);

    const lastUploadedSnapshotId =
      pushedSnapshotId ?? loadSyncState(home)[agent.agent_uid]?.last_uploaded_snapshot_id ?? null;
    // Also after an unchanged pass: the collection then is what the last upload holds.
    if (agent.runtime === "openbot" && lastUploadedSnapshotId && !remoteConflict && remoteConflicts.length === 0) {
      const known = loadSyncState(home)[agent.agent_uid]?.last_copy;
      updateAgentSyncState(home, agent.agent_uid, {
        last_copy: {
          snapshot_id: lastUploadedSnapshotId,
          // The export time of the upload itself: a later export with the same content keeps it.
          exported_at: pushedSnapshotId
            ? (collected.source.exported_at ?? null)
            : known?.snapshot_id === lastUploadedSnapshotId
              ? known.exported_at
              : (loadSnapshotManifestSafe(store, agent.agent_uid, lastUploadedSnapshotId)?.source.exported_at ?? null),
          display_name: agent.display_name,
          sources: agent.sources ?? ["folder"],
          coverage: finalCoverage,
          stats: finalStats,
        },
      });
    }
    const removed = pushedSnapshotId ? verdict.removed : null;
    if (removed && !opts.interactive) {
      warn(`${tag}${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id}): ${removed}`);
    }
    let unconfirmed: string | undefined;
    if (opts.reportDiscoveryState !== false) {
      // `sync` confirms an unchanged agent too; the daemon reports only what it uploaded.
      const unchangedForSync =
        opts.interactive && lastUploadedSnapshotId && !remoteConflict && remoteConflicts.length === 0;
      const label = `${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id})`;
      const pending = loadSyncState(home)[agent.agent_uid]?.pending_confirmation;
      let code: string | null = null;
      if (scan.collection.candidates.length === 0 && scan.held_back_paths.length > 0 && !pushedSnapshotId) {
        await client
          .postDiscoveryState(agent.agent_uid, {
            state: "blocked",
            reason_code: "secret_found",
            held_back_files: scan.held_back_paths.length,
            coverage: finalCoverage,
          })
          .catch(() => {});
        // Not sent again now: it would replace the blocked state.
        if (pending) unconfirmed = "not sent";
      } else if (pushedSnapshotId || unchangedForSync) {
        code = await confirmAdded(client, home, agent.agent_uid, {
          ...(scan.held_back_paths.length > 0 ? { held_back_files: scan.held_back_paths.length } : {}),
          ...(lastUploadedSnapshotId ? { snapshot_id: lastUploadedSnapshotId } : {}),
          coverage: finalCoverage,
        });
      } else if (pending) {
        code = await confirmAdded(client, home, agent.agent_uid, pending);
      }
      if (code) {
        unconfirmed = code;
        warn(`${tag}${formatUnconfirmedBackup(label, code)}`);
      }
    }

    results.push({
      agent_uid: agent.agent_uid,
      display_name: agent.display_name,
      pushed_snapshot_id: pushedSnapshotId,
      uploaded_blobs: uploadedBlobs,
      held_back_paths: scan.held_back_paths,
      held_back_labels: heldBackLabels,
      included: describeIncluded(collected, scan.collection),
      secret_findings_count: scan.findings.length,
      secret_findings: scan.findings,
      remote_applied: remoteApplied,
      remote_pending_approval: remotePending,
      remote_conflicts: remoteConflicts,
      remote_conflict: remoteConflict,
      ...(conflictMessage ? { conflict_message: conflictMessage } : {}),
      ...(newerInArbory ? { newer_in_arbory: newerInArbory } : {}),
      safe_files_count: scan.collection.candidates.length,
      decision: "accepted",
      coverage: finalCoverage,
      stats: finalStats,
      partial_copy: describePartialCopy({
        agent,
        collection: collected,
        coverage: finalCoverage,
        heldBackPaths: scan.held_back_paths,
        exportConfigured: Boolean(registry.getOpenBotExport()) || hasExportAgent(discovered),
      }),
      previously_added: previouslyAdded,
      last_uploaded_snapshot_id: lastUploadedSnapshotId,
      ...(removed ? { removed_since_last_copy: removed } : {}),
      ...(unconfirmed ? { unconfirmed } : {}),
      ...(hostStatusReported ? { host_status_reported: hostStatusReported } : {}),
      ...(memoryNote ? { memory_note: memoryNote } : {}),
    });
    if (memoriesRead) {
      updateAgentSyncState(home, agent.agent_uid, {
        memories_read_at: session.readAt(agent.runtime_agent_id) ?? session.openedAt,
      });
    }
    const notes = (runState.memoryNotes ??= new Map());
    if (memoryNote && !opts.interactive && notes.get(agent.agent_uid) !== memoryNote) {
      log(`${tag}${agent.display_name}: ${memoryNote}`);
    }
    notes.set(agent.agent_uid, memoryNote ?? "");
  }

  for (const [uid, state] of undiscoveredPending) {
    if (decisionMap.get(uid) !== "accepted") continue;
    const code = await confirmAdded(client, home, uid, state.pending_confirmation!);
    if (!code) continue;
    warn(`${tag}${formatUnconfirmedBackup(uid, code)}`);
    results.push(untouchedResult(uid, uid, { unconfirmed: code }));
  }

  const connection = session.connection;
  if (connection) {
    const now = { state: connection.state, ...(connection.reason ? { reason: connection.reason } : {}) };
    for (const result of results) result.openbot_connection = now;
    if (!opts.interactive && !request.openbot) sayOpenBotLoss(session, found, runState, log);
  }
  return results;
}

export interface DaemonHandle {
  close: () => void;
  /** With `once`: agents whose backup the server did not confirm. */
  unconfirmed_uids?: string[];
}

function collectWatchableDirs(rootDir: string): string[] {
  const dirs: string[] = [];
  if (!existsSync(rootDir)) return dirs;
  dirs.push(rootDir);
  try {
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === ".git" || entry.name === "node_modules") continue;
      dirs.push(join(rootDir, entry.name));
    }
  } catch {
    // Ignore unreadable subdirectories
  }
  return dirs;
}

const DEFAULT_SCAN_POLL_INTERVAL_MS = 5_000;
const DEFAULT_DAEMON_SCAN_INTERVAL_MS = 10 * 60 * 1000;

async function sleepInterruptible(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  return new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(true);
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Sends the scan inventory, with the kept copies in place of what can be read now. Without a local
 * record (lost, or written by an earlier version) no copy is looked for first: when the server's
 * answer then shows an accepted agent, the copies are checked and a corrected inventory is sent.
 */
async function postInventory(params: {
  client: CloudSyncClient;
  arboryHome: string;
  serverUrl: string;
  findKept: () => Promise<Map<string, ScanPair | null>>;
  build: (kept: Map<string, ScanPair | null>) => MachineScanRequest;
}): Promise<{ kept: Map<string, ScanPair | null>; payload: MachineScanRequest; response: MachineScanResponse }> {
  const recorded = mayHaveUploaded(params.arboryHome, params.serverUrl);
  let kept = recorded ? await params.findKept() : new Map<string, ScanPair | null>();
  let payload = params.build(kept);
  let response = await params.client.postMachineScan(payload);
  if (!recorded && response.discoveries.some((d) => d.decision === "accepted")) {
    kept = await params.findKept();
    if (kept.size > 0) {
      payload = params.build(kept);
      response = await params.client.postMachineScan(payload);
    }
  }
  rememberScan(params.arboryHome, params.serverUrl);
  return { kept, payload, response };
}

async function sendMachineScanForRegistry(params: {
  cfg: CloudSyncConfig;
  client: CloudSyncClient;
  registry: RuntimeRegistry;
  agents: DiscoveredAgent[];
  homeDir?: string;
  env?: Record<string, string | undefined>;
  arboryHome: string;
  warn?: (msg: string) => void;
  /** Set by the daemon: describe kept copies instead of what can be read now. */
  kept?: { withMissing: boolean; allowFolderOnly?: boolean };
  session: OpenBotSession;
}): Promise<MachineScanResponse> {
  const warn = params.warn ? lineSink(params.warn) : undefined;
  const current: ScanPair[] = [];
  const refresh = openBotRefresher({
    session: params.session,
    arboryHome: params.arboryHome,
    store: new LocalSnapshotStore(join(params.arboryHome, "store")),
    allowFolderOnly: params.kept?.allowFolderOnly,
  });
  for (const found of params.agents) {
    for (const note of found.warnings.filter((w) => w.startsWith(SECRET_NAME_NOTICE))) warn?.(note);
    const { agent, collected } = await collectAgent(params.registry.getAdapter(found.runtime), found, refresh);
    current.push({
      agent,
      stats: computeScanAgentStats(collected),
      coverage: computeScanAgentCoverage({ agent, collection: collected }),
      export_date: exportDateOf(agent, collected),
    });
  }
  const { kept: keptOptions } = params;
  const { response } = await postInventory({
    client: params.client,
    arboryHome: params.arboryHome,
    serverUrl: params.cfg.server_url,
    findKept: async () => (keptOptions ? findKeptInventory({ ...params, warn, ...keptOptions }) : new Map()),
    build: (kept) =>
      buildMachineScanPayload({
        agents: withKeptCopies(current, kept),
        // Built after the reads above, so the state is the one after them.
        openbotConnection: scanConnectionState(params.session.connection),
        hostName: params.cfg.host_id || hostname(),
        homeDir: params.homeDir,
        env: params.env,
        warn,
      }),
  });
  const webUrl = response.web_url?.trim();
  if (webUrl) rememberWebUrl(params.arboryHome, params.cfg.server_url, webUrl);
  return response;
}

export interface ScanCommandParams {
  stateDir?: string;
  openbotRoot?: string;
  openbotExport?: string;
  allowFolderOnly?: boolean;
  noOpenBotConnection?: boolean;
  /** Only for tests: how long OpenBot connection answers are kept before checking again. */
  openBotMaxAgeMs?: number;
  /** Replaces full copies with this export in this scan only. Needs a scan that waits. */
  replaceCopy?: boolean;
  noWait?: boolean;
  waitMinutes?: number;
  pollIntervalMs?: number;
  arboryHome?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface ScanCommandResult {
  scan_id?: string;
  web_url?: string;
  discovered_count: number;
  synced_uids: string[];
  blocked_uids: string[];
  /** Accepted, but not uploaded because of a sync conflict. Also in `blocked_uids`. */
  conflict_uids: string[];
  /** Uploaded, but the server did not confirm the backup. */
  unconfirmed_uids: string[];
  declined_uids: string[];
  pending_uids: string[];
  /** Accepted, but not uploaded: the last copy holds more than what this scan could read. */
  kept_uids: string[];
  timed_out: boolean;
  aborted: boolean;
}

/**
 * Discovers supported agents, sends the metadata-only scan inventory to Cloud,
 * and polls decisions every 5s to run secret scan + first sync for newly accepted agents.
 */
export async function runScan(params: ScanCommandParams = {}): Promise<ScanCommandResult> {
  const waitMinutes = params.waitMinutes ?? 30;
  if (!Number.isFinite(waitMinutes) || waitMinutes <= 0) {
    throw new Error(`Invalid --wait value: ${waitMinutes}. Expected a positive number of minutes.`);
  }
  const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_SCAN_POLL_INTERVAL_MS;
  if (params.replaceCopy && params.noWait) {
    throw new Error("--replace-copy needs a scan that waits for the upload: remove --no-wait.");
  }
  const home = getArboryHome(params.arboryHome);
  const cfg = loadCloudConfigFromHome(home);
  const client = new CloudSyncClient(cfg);
  const rawLog = params.log ?? console.log;
  const rawWarn = sayMissingExportOnce(params.warn ?? console.warn);
  const log = lineSink(rawLog);
  const logBlock = blockSink(rawLog);
  const warn = lineSink(rawWarn);
  const registry = createRuntimeRegistryForHome({
    stateDir: params.stateDir,
    openbotRoot: params.openbotRoot,
    openbotExport: params.openbotExport,
    arboryHome: home,
    homeDir: params.homeDir,
    env: params.env,
    warn,
  });

  const onDisk = await registry.discoverAll();
  const session = await openOpenBotSessionForHome(home, {
    env: params.env,
    homeDir: params.homeDir,
    skip: params.noOpenBotConnection,
    maxAgeMs: params.openBotMaxAgeMs,
  });
  try {
  const copies = new LocalSnapshotStore(join(home, "store"));
  const agents = [...onDisk, ...(await carriedOpenBotAgents(session, home, copies, onDisk))];
  const refresh = openBotRefresher({
    session,
    arboryHome: home,
    store: copies,
    allowFolderOnly: params.allowFolderOnly,
  });
  const agentStatsPairs: Array<{
    agent: DiscoveredAgent;
    collection: CollectionResult;
    stats: ScanAgentStats;
    coverage: ScanAgentCoverage;
    memoryNote: string | null;
    export_date: string | null;
  }> = [];
  for (const found of agents) {
    const { agent, collected, note } = await collectAgent(registry.getAdapter(found.runtime), found, refresh);
    agentStatsPairs.push({
      export_date: exportDateOf(agent, collected),
      memoryNote: note,
      agent,
      collection: collected,
      stats: computeScanAgentStats(collected),
      coverage: computeScanAgentCoverage({ agent, collection: collected }),
    });
  }
  const {
    kept,
    payload,
    response: scanRes,
  } = await postInventory({
    client,
    arboryHome: home,
    serverUrl: cfg.server_url,
    findKept: () =>
      findKeptInventory({
        client,
        registry,
        arboryHome: home,
        agents,
        withMissing: true,
        allowFolderOnly: params.allowFolderOnly,
        replaceCopy: params.replaceCopy,
        session,
        warn,
      }),
    build: (copies) =>
      buildMachineScanPayload({
        agents: withKeptCopies(agentStatsPairs, copies),
        // Built after the reads of every agent, so the state is the one after them.
        openbotConnection: scanConnectionState(session.connection),
        hostName: cfg.host_id || hostname(),
        homeDir: params.homeDir,
        env: params.env,
        warn,
      }),
  });
  if (params.openbotExport?.trim()) {
    const existingCfg = loadArboryConfig(home) ?? {};
    saveArboryConfig(
      {
        ...existingCfg,
        openbot_export_path: resolve(params.openbotExport.trim()),
        updated_at: new Date().toISOString(),
      },
      home,
    );
  }

  if (scanRes.web_url?.trim()) rememberWebUrl(home, cfg.server_url, scanRes.web_url.trim());
  // The API server's address is not the web app's. Without one, no address is printed.
  const webUrl = scanRes.web_url?.trim().replace(/\/+$/, "") || knownWebUrl(home, cfg.server_url);

  const decisionByUid = new Map<string, DiscoveryDecision>();
  for (const agent of agents) {
    const entry = scanRes.discoveries.find((d) => d.agent_uid === agent.agent_uid);
    decisionByUid.set(agent.agent_uid, entry?.decision ?? "pending");
  }

  // Agents that exist only in their last copy: export-only ones that are in no export now. The
  // server can know one that this machine's lost state does not.
  const store = new LocalSnapshotStore(join(home, "store"));
  const onlyInCopy = new Map(missingExportOnlyAgents(home, store, agents).map((a) => [a.agent_uid, a.label]));
  for (const [uid, pair] of kept) {
    if (!pair || onlyInCopy.has(uid) || agents.some((a) => a.agent_uid === uid)) continue;
    onlyInCopy.set(uid, `${pair.agent.display_name} (openbot:${pair.agent.runtime_agent_id})`);
  }

  const others =
    onlyInCopy.size > 0
      ? `, and ${onlyInCopy.size} that ${onlyInCopy.size === 1 ? "exists" : "exist"} only in the last copy`
      : "";
  const found = `Found ${agents.length} agent${agents.length === 1 ? "" : "s"}${others}.`;
  const waiting = [...decisionByUid.values()].filter((d) => d === "pending").length;
  if (waiting === 0) {
    const where = webUrl ? `at ${webUrl}/` : "in the Arbory web app";
    log(`${found} Nothing waits for a decision. You can change decisions ${where}.`);
  } else {
    const some = waiting < agents.length ? ` ${waiting} of them wait for a decision.` : "";
    const where = webUrl ? `${webUrl}/` : "the Arbory web app";
    log(`${found}${some} Open ${where} to accept or decline them. Nothing is uploaded until you accept it in the web app.`);
  }
  const statusLines = openBotLines(session, agents);
  for (const line of statusLines) log(line);
  // What the person was told about the connection. A failure after this is said once.
  let told: OpenBotConnectionState | null = statusLines.length > 0 ? (session.connection?.state ?? null) : null;
  const exportConfigured = Boolean(registry.getOpenBotExport()) || hasExportAgent(agents);
  const syncState = loadSyncState(home);
  const wasAdded = (uid: string): boolean =>
    Boolean(syncState[uid]?.last_uploaded_snapshot_id) ||
    scanRes.discoveries.some((d) => d.agent_uid === uid && d.sync_state === "added");
  const shownJobsNotRead = new Map<string, string>();
  for (const pair of agentStatsPairs) {
    const described = kept.get(pair.agent.agent_uid);
    if (kept.has(pair.agent.agent_uid)) {
      log(`  ${formatKeptCoverageSummary(described ?? { agent: pair.agent })}`);
    } else {
      const partialCopy = describePartialCopy({ ...pair, exportConfigured });
      const uid = pair.agent.agent_uid;
      const state = decisionByUid.get(uid) === "declined" ? "declined" : wasAdded(uid) ? "added" : undefined;
      log(`  ${formatAgentCoverageSummary({ ...pair, partialCopy, state })}`);
      const jobsNotRead = openClawJobsNotReadLine(pair.collection);
      if (jobsNotRead && state !== "declined") {
        log(`  ${jobsNotRead}`);
        shownJobsNotRead.set(uid, jobsNotRead);
      }
    }
    for (const w of pair.agent.warnings) {
      log(`  Note: ${w}`);
    }
    if (pair.memoryNote) log(`  ${pair.memoryNote}`);
  }

  for (const label of onlyInCopy.values()) logBlock(formatKeptCopy(label));

  const terminalSyncByUid = new Map<string, "added" | "blocked" | "unconfirmed" | "kept">();
  const reportedDeclined = new Set<string>();
  const conflicted = new Set<string>();

  if (params.noWait || agents.length === 0) {
    return {
      scan_id: payload.scan_id,
      web_url: webUrl,
      discovered_count: agents.length,
      synced_uids: [],
      blocked_uids: [],
      conflict_uids: [],
      unconfirmed_uids: [],
      declined_uids: agents.filter((a) => decisionByUid.get(a.agent_uid) === "declined").map((a) => a.agent_uid),
      pending_uids: agents.filter((a) => decisionByUid.get(a.agent_uid) === "pending").map((a) => a.agent_uid),
      kept_uids: [...onlyInCopy.keys()],
      timed_out: false,
      aborted: false,
    };
  }

  const reportDeclined = (agent: DiscoveredAgent): void => {
    if (reportedDeclined.has(agent.agent_uid)) return;
    reportedDeclined.add(agent.agent_uid);
    log(`Declined: ${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id}).`);
  };

  const processDecisions = async (isInitial: boolean): Promise<void> => {
    for (const { agent } of agentStatsPairs) {
      if (params.signal?.aborted) return;
      const decision = decisionByUid.get(agent.agent_uid) ?? "pending";

      if (decision === "declined") {
        reportDeclined(agent);
        continue;
      }

      if (decision !== "accepted" || terminalSyncByUid.has(agent.agent_uid)) {
        continue;
      }

      if (!isInitial) {
        log(`Accepted: ${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id}).`);
      }
      try {
        await session.ready();
        const results = await reconcileDaemonOnce(
          {
            stateDir: params.stateDir,
            openbotRoot: params.openbotRoot,
            openbotExport: params.openbotExport,
            allowFolderOnly: params.allowFolderOnly,
            noOpenBotConnection: params.noOpenBotConnection,
            agentSelector: agent.agent_uid,
            allowRemoteEdits: false,
            reportDiscoveryState: false,
            arboryHome: home,
            homeDir: params.homeDir,
            env: params.env,
            interactive: true,
            log: () => {},
            warn: rawWarn,
          },
          undefined,
          {
            openbot: session,
            replaceCopy: params.replaceCopy,
            onProceed: async () => {
              log(`Syncing ${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id})...`);
              await client.postDiscoveryState(agent.agent_uid, { state: "syncing" }).catch(() => {});
            },
          },
        );
        const res = results[0];
        const lost = lossSince(told, res);
        if (lost && res?.openbot_connection) {
          told = res.openbot_connection.state;
          log(lost);
        }
        if (!res || res.skipped_unaccepted) {
          if (res?.decision) {
            decisionByUid.set(agent.agent_uid, res.decision);
            if (res.decision === "declined") reportDeclined(agent);
          }
          continue;
        }
        if (res.kept_copy) {
          terminalSyncByUid.set(agent.agent_uid, "kept");
          logBlock(res.kept_copy);
          continue;
        }
        const label = `${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id})`;
        if (res.remote_conflict) {
          await client
            .postDiscoveryState(agent.agent_uid, { state: "blocked", reason_code: "other" })
            .catch(() => {});
          terminalSyncByUid.set(agent.agent_uid, "blocked");
          conflicted.add(agent.agent_uid);
          logBlock(res.conflict_message ?? `Not uploaded: ${displayLine(label)} — it conflicts with the copy in Arbory.`);
          continue;
        }
        const addedBefore =
          res.previously_added ||
          scanRes.discoveries.some((d) => d.agent_uid === agent.agent_uid && d.sync_state === "added");
        const verb = !addedBefore ? "Added" : res.pushed_snapshot_id ? "Updated" : "Unchanged";
        const shownNote = shownJobsNotRead.get(agent.agent_uid);
        const included =
          res.included && shownNote
            ? res.included
                .split("\n")
                .filter((line) => line !== shownNote)
                .join("\n")
            : res.included;
        const heldBackReport = (outcome?: "blocked" | "unconfirmed") =>
          res.held_back_paths.length > 0
            ? formatHeldBackReport({
                agent,
                paths: res.held_back_paths,
                labels: res.held_back_labels,
                findings: res.secret_findings ?? [],
                verb,
                outcome,
                partialCopy: res.partial_copy,
                included,
                newerInArbory: res.newer_in_arbory,
              })
            : null;
        const report = heldBackReport((res.safe_files_count ?? 0) === 0 ? "blocked" : undefined);
        if ((res.safe_files_count ?? 0) === 0 && report) {
          await client
            .postDiscoveryState(agent.agent_uid, {
              state: "blocked",
              reason_code: "secret_found",
              held_back_files: res.held_back_paths.length,
              ...(res.coverage ? { coverage: res.coverage } : {}),
            })
            .catch(() => {});
          terminalSyncByUid.set(agent.agent_uid, "blocked");
          logBlock(report.details);
          log(
            `Blocked: ${label} — ${res.held_back_paths.length} item(s) held back due to detected secrets. (${res.held_back_paths.map((p) => res.held_back_labels?.[p] ?? p).join(", ")})`,
          );
          if (res.newer_in_arbory) log(res.newer_in_arbory);
        } else {
          const code = await confirmAdded(client, home, agent.agent_uid, {
            ...(res.held_back_paths.length > 0 ? { held_back_files: res.held_back_paths.length } : {}),
            ...(res.last_uploaded_snapshot_id ? { snapshot_id: res.last_uploaded_snapshot_id } : {}),
            ...(res.coverage ? { coverage: res.coverage } : {}),
          });
          terminalSyncByUid.set(agent.agent_uid, code ? "unconfirmed" : "added");
          if (report) logBlock((code ? heldBackReport("unconfirmed")! : report).details);
          const partial = res.partial_copy ? ` ${res.partial_copy}` : "";
          if (code) {
            log(`${formatUnconfirmedBackup(label, code)}${partial}`);
            if (res.newer_in_arbory && !report) log(res.newer_in_arbory);
          }
          // A newer version in Arbory is the result: `Unchanged` beside it would contradict it.
          else if (report) logBlock(report.finalLine);
          else log(res.newer_in_arbory ? `${res.newer_in_arbory}${partial}` : `${verb}: ${label}.${partial}`);
          if (included && (code || !report)) logBlock(included);
        }
        if (res.removed_since_last_copy) log(res.removed_since_last_copy);
        if (res.memory_note) log(res.memory_note);
      } catch (err) {
        if (err instanceof AgentNotAcceptedError) {
          decisionByUid.set(agent.agent_uid, err.decision);
          if (err.decision === "declined") reportDeclined(agent);
          continue;
        }
        const reasonCode = classifySyncErrorReason(err);
        const msg = err instanceof Error ? err.message : String(err);
        await client
          .postDiscoveryState(agent.agent_uid, { state: "blocked", reason_code: reasonCode })
          .catch(() => {});
        terminalSyncByUid.set(agent.agent_uid, "blocked");
        log(`Blocked: ${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id}) — ${msg}`);
      }
    }
  };

  const isAllDone = (): boolean =>
    agents.every((a) => {
      const dec = decisionByUid.get(a.agent_uid) ?? "pending";
      return dec === "declined" || (dec === "accepted" && terminalSyncByUid.has(a.agent_uid));
    });

  await processDecisions(true);

  const deadline = Date.now() + waitMinutes * 60_000;
  let timedOut = false;
  let aborted = Boolean(params.signal?.aborted);

  while (!isAllDone() && !aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      break;
    }
    const ok = await sleepInterruptible(Math.min(pollIntervalMs, remaining), params.signal);
    if (!ok) {
      aborted = true;
      break;
    }
    const decisions = await client.fetchMachineDecisions();
    for (const agent of agents) {
      const match = decisions.find((d) => d.agent_uid === agent.agent_uid);
      if (match && match.decision !== decisionByUid.get(agent.agent_uid)) {
        decisionByUid.set(agent.agent_uid, match.decision);
      }
    }
    await processDecisions(false);
  }

  if (aborted) {
    log("Stopped waiting for decisions (interrupted).");
  } else if (timedOut) {
    const rescan = suggestCommand("scan");
    log(
      `Timed out after ${waitMinutes} minute${waitMinutes === 1 ? "" : "s"} waiting for approval in the web app. ${rescan ? `Run \`${rescan}\`` : "Scan"} again to continue.`,
    );
  }

  return {
    scan_id: payload.scan_id,
    web_url: webUrl,
    discovered_count: agents.length,
    synced_uids: [...terminalSyncByUid.entries()].filter(([, s]) => s === "added").map(([u]) => u),
    blocked_uids: [...terminalSyncByUid.entries()].filter(([, s]) => s === "blocked").map(([u]) => u),
    conflict_uids: [...conflicted],
    unconfirmed_uids: [...terminalSyncByUid.entries()].filter(([, s]) => s === "unconfirmed").map(([u]) => u),
    declined_uids: [...reportedDeclined],
    pending_uids: agents
      .filter((a) => (decisionByUid.get(a.agent_uid) ?? "pending") === "pending")
      .map((a) => a.agent_uid),
    kept_uids: [
      ...onlyInCopy.keys(),
      ...[...terminalSyncByUid.entries()].filter(([, s]) => s === "kept").map(([u]) => u),
    ],
    timed_out: timedOut,
    aborted,
  };
  } finally {
    session.close();
  }
}

export interface SyncAgentWithGateParams {
  agentSelector: string;
  stateDir?: string;
  openbotRoot?: string;
  openbotExport?: string;
  allowRemoteEdits?: boolean;
  allowFolderOnly?: boolean;
  noOpenBotConnection?: boolean;
  /** Only for tests: how long OpenBot connection answers are kept before checking again. */
  openBotMaxAgeMs?: number;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  /** Replaces the agent's last copy with this export, this time only. */
  replaceCopy?: boolean;
  noWait?: boolean;
  waitMinutes?: number;
  pollIntervalMs?: number;
  arboryHome?: string;
  signal?: AbortSignal;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export type SyncWithGateOutcome =
  | { status: "synced"; agent: DiscoveredAgent; result: DaemonReconcileAgentResult }
  | { status: "waiting"; agent: DiscoveredAgent; web_url?: string }
  | { status: "timed_out"; agent: DiscoveredAgent; web_url?: string }
  | { status: "aborted"; agent: DiscoveredAgent; web_url?: string };

/**
 * Runs `arbory sync <agent>` obeying the scan/accept/decline contract:
 * - Declined -> throws AgentNotAcceptedError (exit 1)
 * - Pending / unknown -> sends one-agent scan, prints waiting message, polls (unless --no-wait)
 * - Accepted -> runs sync (which also enforces fresh decision check + X-Arbory-Agent-Uid)
 */
export async function syncAgentWithApprovalGate(
  params: SyncAgentWithGateParams,
): Promise<SyncWithGateOutcome> {
  const waitMinutes = params.waitMinutes ?? 30;
  if (!Number.isFinite(waitMinutes) || waitMinutes <= 0) {
    throw new Error(`Invalid --wait value: ${waitMinutes}. Expected a positive number of minutes.`);
  }
  const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_SCAN_POLL_INTERVAL_MS;
  const home = getArboryHome(params.arboryHome);
  const cfg = loadCloudConfigFromHome(home);
  const client = new CloudSyncClient(cfg);
  const rawLog = params.log ?? console.log;
  const rawWarn = sayMissingExportOnce(params.warn ?? console.warn);
  const log = lineSink(rawLog);
  const warn = lineSink(rawWarn);
  const registry = createRuntimeRegistryForHome({
    stateDir: params.stateDir,
    openbotRoot: params.openbotRoot,
    openbotExport: params.openbotExport,
    arboryHome: home,
    homeDir: params.homeDir,
    env: params.env,
    warn,
  });

  let openbot: OpenBotSession | undefined;
  const openSession = async () =>
    (openbot ??= await openOpenBotSessionForHome(home, {
      env: params.env,
      homeDir: params.homeDir,
      skip: params.noOpenBotConnection,
      maxAgeMs: params.openBotMaxAgeMs,
    }));
  try {
  const target = await registry.resolveAgent(params.agentSelector).catch(async (err: unknown) => {
    const selector = params.agentSelector.replace(/^openbot:/, "");
    const matches = (a: { agent_uid: string; runtime_agent_id: string }) =>
      a.agent_uid === selector || a.runtime_agent_id === selector;
    const store = new LocalSnapshotStore(join(home, "store"));
    const found = await registry.discoverAll();
    // An agent that is in no export now can still be read through the connection.
    const carried = (await carriedOpenBotAgents(await openSession(), home, store, found)).find(matches);
    if (carried) return carried;
    const missing = missingExportOnlyAgents(home, store, found).find(matches);
    throw missing ? new BlockError(formatKeptCopy(missing.label)) : err;
  });
  let told: OpenBotConnectionState | null = null;
  if (target.runtime === "openbot") {
    const session = await openSession();
    const lines = openBotLines(session, [target]);
    for (const line of lines) log(line);
    if (lines.length > 0) told = session.connection?.state ?? null;
  }
  if (target.runtime === "openbot" && params.allowRemoteEdits) {
    warn(OPENBOT_STAGE_B_APPLY_ERROR);
  }

  const initialDecisions = await client.fetchMachineDecisions();
  let decision: DiscoveryDecision =
    initialDecisions.find((d) => d.agent_uid === target.agent_uid)?.decision ?? "pending";

  if (decision === "declined") {
    throw new AgentNotAcceptedError(
      target.agent_uid,
      "declined",
      formatDeclinedAgentMessage(target.display_name, knownWebUrl(home, cfg.server_url)),
    );
  }

  if (decision !== "accepted") {
    const scanRes = await sendMachineScanForRegistry({
      cfg,
      client,
      registry,
      agents: [target],
      homeDir: params.homeDir,
      env: params.env,
      arboryHome: home,
      warn,
      session: await openSession(),
    });
    const webUrl = knownWebUrl(home, cfg.server_url);
    decision =
      scanRes.discoveries.find((d) => d.agent_uid === target.agent_uid)?.decision ?? "pending";

    if (decision === "declined") {
      throw new AgentNotAcceptedError(
        target.agent_uid,
        "declined",
        formatDeclinedAgentMessage(target.display_name, knownWebUrl(home, cfg.server_url)),
      );
    }

    if (decision !== "accepted") {
      const where = webUrl ? `the web app at ${webUrl}/` : "the Arbory web app";
      log(`${target.display_name} is waiting for approval in ${where}. Nothing was uploaded.`);
      if (params.noWait) {
        return { status: "waiting", agent: target, web_url: webUrl };
      }

      const deadline = Date.now() + waitMinutes * 60_000;
      while (decision !== "accepted") {
        if (params.signal?.aborted) {
          log("Stopped waiting for approval (interrupted).");
          return { status: "aborted", agent: target, web_url: webUrl };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          log(
            `Timed out after ${waitMinutes} minute${waitMinutes === 1 ? "" : "s"} waiting for approval in the web app. Nothing was uploaded.`,
          );
          return { status: "timed_out", agent: target, web_url: webUrl };
        }
        const ok = await sleepInterruptible(Math.min(pollIntervalMs, remaining), params.signal);
        if (!ok) {
          log("Stopped waiting for approval (interrupted).");
          return { status: "aborted", agent: target, web_url: webUrl };
        }
        const polled = await client.fetchMachineDecisions();
        decision = polled.find((d) => d.agent_uid === target.agent_uid)?.decision ?? "pending";
        if (decision === "declined") {
          throw new AgentNotAcceptedError(
            target.agent_uid,
            "declined",
            formatDeclinedAgentMessage(target.display_name, knownWebUrl(home, cfg.server_url)),
          );
        }
      }
    }
  }

  const session = target.runtime === "openbot" ? await openSession() : openbot;
  if (session) await session.ready();
  const results = await reconcileDaemonOnce({
    stateDir: params.stateDir,
    openbotRoot: params.openbotRoot,
    openbotExport: params.openbotExport,
    agentSelector: target.agent_uid,
    allowRemoteEdits: params.allowRemoteEdits,
    allowFolderOnly: params.allowFolderOnly,
    noOpenBotConnection: params.noOpenBotConnection,
    arboryHome: home,
    homeDir: params.homeDir,
    env: params.env,
    interactive: true,
    log: () => {},
    warn: rawWarn,
  }, undefined, { replaceCopy: params.replaceCopy, ...(session ? { openbot: session } : {}) });
  const res = results[0];
  if (!res) {
    throw new Error(`Agent not found: ${params.agentSelector}`);
  }
  // The status above was said before the memories were read. A failure of that read is said here.
  const lost = lossSince(told, res);
  if (lost) log(lost);
  if (res.skipped_unaccepted) {
    if (res.decision === "declined") {
      throw new AgentNotAcceptedError(
        target.agent_uid,
        "declined",
        formatDeclinedAgentMessage(target.display_name, knownWebUrl(home, cfg.server_url)),
      );
    }
    throw new AgentNotAcceptedError(target.agent_uid, res.decision ?? "pending", AGENT_NOT_ACCEPTED_MESSAGE);
  }
  return { status: "synced", agent: target, result: res };
  } finally {
    openbot?.close();
  }
}

/**
 * Starts the foreground sync daemon with debounced `fs.watch` (with polling fallback),
 * periodic reconciliation timer, scan on start + every 10 minutes, decision polling,
 * and safe host-opt-in remote pull (OpenClaw only).
 * With `once: true`, sends one scan and executes one deterministic reconciliation pass.
 */
export async function startDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  const rawWarn = sayMissingExportOnce(options.warn ?? console.warn);
  const opts: DaemonOptions = { ...options, warn: rawWarn };
  const intervalMs = opts.intervalMs ?? 30_000;
  const scanIntervalMs = opts.scanIntervalMs ?? DEFAULT_DAEMON_SCAN_INTERVAL_MS;
  const debounceMs = opts.debounceMs ?? 500;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`Invalid --interval-ms value: ${intervalMs}`);
  }
  if (!Number.isFinite(scanIntervalMs) || scanIntervalMs <= 0) {
    throw new Error(`Invalid --scan-interval-ms value: ${scanIntervalMs}`);
  }
  if (!Number.isFinite(debounceMs) || debounceMs <= 0) {
    throw new Error(`Invalid --debounce-ms value: ${debounceMs}`);
  }

  const home = getArboryHome(opts.arboryHome);
  // Fail fast if host is not paired or cloud.json is invalid before registering watchers/timers
  const cfg = loadCloudConfigFromHome(home);
  const client = new CloudSyncClient(cfg);

  const runState: DaemonRunState = {
    pushedSnapshotIds: new Set(),
    handledRemoteSnapshots: new Map(),
    keptLines: new Map(),
  };

  let lastScanAt = 0;
  const maybeSendScan = async (): Promise<void> => {
    if (lastScanAt !== 0 && Date.now() - lastScanAt < scanIntervalMs) {
      return;
    }
    const scanRegistry = createRuntimeRegistryForHome({
      stateDir: opts.stateDir,
      openbotRoot: opts.openbotRoot,
      openbotExport: opts.openbotExport,
      arboryHome: home,
      homeDir: opts.homeDir,
      env: opts.env,
      warn: opts.warn,
    });
    const found = await scanRegistry.discoverAll();
    const session = await daemonOpenBotSession(home, opts, runState);
    const store = new LocalSnapshotStore(join(home, "store"));
    const discovered = [...found, ...(await carriedOpenBotAgents(session, home, store, found))];
    const agents = opts.agentSelector
      ? scanRegistry.matchSelector(discovered, opts.agentSelector)
      : discovered;
    await sendMachineScanForRegistry({
      session,
      cfg,
      client,
      registry: scanRegistry,
      agents,
      homeDir: opts.homeDir,
      env: opts.env,
      arboryHome: home,
      warn: opts.warn ?? console.warn,
      kept: { withMissing: !opts.agentSelector, allowFolderOnly: opts.allowFolderOnly },
    });
    lastScanAt = Date.now();
  };

  if (opts.once) {
    try {
      await maybeSendScan();
      const results = await reconcileDaemonOnce(opts, runState);
      return { close: () => {}, unconfirmed_uids: results.filter((r) => r.unconfirmed).map((r) => r.agent_uid) };
    } finally {
      runState.openbot?.close();
    }
  }

  const log = lineSink(opts.log ?? console.log);
  const warn = lineSink(rawWarn);
  const error = lineSink(opts.error ?? console.error);

  const watchers: FSWatcher[] = [];
  const polledFiles: string[] = [];
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let syncInProgress = false;
  let rerunRequested = false;
  let closed = false;

  const triggerReconcile = async (reason: string): Promise<void> => {
    if (closed) return;
    if (syncInProgress) {
      rerunRequested = true;
      return;
    }
    syncInProgress = true;
    try {
      await maybeSendScan();
      await reconcileDaemonOnce(opts, runState);
    } catch (err) {
      error(`[arbory daemon] Reconciliation error (${reason}): ${(err as Error).message}`);
    } finally {
      syncInProgress = false;
      if (rerunRequested && !closed) {
        rerunRequested = false;
        void triggerReconcile("queued-change");
      }
    }
  };

  const scheduleDebounced = (filename?: string): void => {
    if (closed) return;
    if (filename && filename.includes(".arbory-tmp-")) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void triggerReconcile("fs-watch");
    }, debounceMs);
  };

  // Discover agent roots to watch
  const registry = createRuntimeRegistryForHome({
    stateDir: opts.stateDir,
    openbotRoot: opts.openbotRoot,
    openbotExport: opts.openbotExport,
    arboryHome: home,
    homeDir: opts.homeDir,
    env: opts.env,
    warn,
  });
  const discovered = await registry.discoverAll();
  const targets = opts.agentSelector
    ? registry.matchSelector(discovered, opts.agentSelector)
    : discovered;

  const watchRoots = new Set<string>();
  const openbotWatchDirs = new Set<{ dir: string; prefix: string }>();
  const openbotWatchFiles = new Set<string>();

  const exportZipToWatch = registry.getOpenBotExport();
  if (exportZipToWatch && existsSync(exportZipToWatch)) {
    openbotWatchFiles.add(exportZipToWatch);
  }

  for (const a of targets) {
    if (a.runtime === "openbot") {
      if (a.sources && !a.sources.includes("folder")) {
        continue;
      }
      const obWatch = getOpenBotAllowlistedWatchRoots(a.workspace_path);
      for (const fp of obWatch.filePaths) {
        openbotWatchFiles.add(fp);
      }
      for (const dp of obWatch.dirPaths) {
        const prefix = dp.slice(resolve(a.workspace_path).length + 1).replace(/\\/g, "/");
        openbotWatchDirs.add({ dir: dp, prefix });
      }
      continue;
    }
    if (existsSync(a.workspace_path)) watchRoots.add(a.workspace_path);
    if (a.agent_dir && existsSync(join(a.agent_dir, "workshop-skills"))) {
      watchRoots.add(join(a.agent_dir, "workshop-skills"));
    }
  }

  for (const dir of watchRoots) {
    try {
      const w = watch(dir, { recursive: true }, (_event, filename) => {
        scheduleDebounced(filename?.toString());
      });
      w.on("error", (err) => {
        warn(`[arbory daemon] Watcher warning for ${shownPath(dir)}: ${err.message} (polling fallback remains active)`);
      });
      watchers.push(w);
    } catch {
      // Fallback for platforms/filesystems without recursive fs.watch support
      let attachedNonRecursive = false;
      for (const sub of collectWatchableDirs(dir)) {
        try {
          const w = watch(sub, (_event, filename) => {
            scheduleDebounced(filename?.toString());
          });
          w.on("error", () => {});
          watchers.push(w);
          attachedNonRecursive = true;
        } catch {
          // Ignore individual subdirectory watch failure
        }
      }
      if (!attachedNonRecursive) {
        const pollMs = Math.min(intervalMs, 5000);
        watchFile(dir, { interval: pollMs }, () => scheduleDebounced());
        polledFiles.push(dir);
        warn(`[arbory daemon] Using polling fallback (${pollMs}ms) for ${shownPath(dir)}`);
      }
    }
  }

  for (const filePath of openbotWatchFiles) {
    try {
      const w = watch(filePath, (_event, filename) => {
        scheduleDebounced(filename?.toString());
      });
      w.on("error", () => {});
      watchers.push(w);
    } catch {
      const pollMs = Math.min(intervalMs, 5000);
      watchFile(filePath, { interval: pollMs }, () => scheduleDebounced());
      polledFiles.push(filePath);
    }
  }

  for (const { dir, prefix } of openbotWatchDirs) {
    const handleOpenBotDirEvent = (filename?: string | Buffer | null) => {
      if (filename) {
        const rel = `${prefix}/${filename.toString()}`.replace(/\\/g, "/");
        if (!isAllowlistedOpenBotWatchRelPath(rel)) return;
      }
      scheduleDebounced(filename?.toString());
    };
    try {
      const w = watch(dir, { recursive: true }, (_event, filename) => {
        handleOpenBotDirEvent(filename);
      });
      w.on("error", (err) => {
        warn(`[arbory daemon] Watcher warning for ${shownPath(dir)}: ${err.message} (polling fallback remains active)`);
      });
      watchers.push(w);
    } catch {
      let attachedNonRecursive = false;
      for (const sub of collectWatchableDirs(dir)) {
        const subRelPrefix = sub.slice(dir.length).replace(/^[/\\]+/, "").replace(/\\/g, "/");
        const fullPrefix = subRelPrefix ? `${prefix}/${subRelPrefix}` : prefix;
        if (!isAllowlistedOpenBotWatchRelPath(`${fullPrefix}/SKILL.md`)) continue;
        try {
          const w = watch(sub, (_event, filename) => {
            if (filename) {
              const rel = `${fullPrefix}/${filename.toString()}`.replace(/\\/g, "/");
              if (!isAllowlistedOpenBotWatchRelPath(rel)) return;
            }
            scheduleDebounced(filename?.toString());
          });
          w.on("error", () => {});
          watchers.push(w);
          attachedNonRecursive = true;
        } catch {
          // Ignore individual subdirectory watch failure
        }
      }
      if (!attachedNonRecursive) {
        const pollMs = Math.min(intervalMs, 5000);
        watchFile(dir, { interval: pollMs }, () => scheduleDebounced());
        polledFiles.push(dir);
        warn(`[arbory daemon] Using polling fallback (${pollMs}ms) for ${shownPath(dir)}`);
      }
    }
  }

  const totalWatchCount = watchRoots.size + openbotWatchFiles.size + openbotWatchDirs.size;
  log(`[arbory daemon] Watching ${totalWatchCount} directory tree(s) (debounce=${debounceMs}ms, interval=${intervalMs}ms).`);
  await triggerReconcile("startup");

  intervalTimer = setInterval(() => {
    void triggerReconcile("interval");
  }, intervalMs);

  return {
    close: () => {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // Ignore close errors
        }
      }
      for (const f of polledFiles) {
        try {
          unwatchFile(f);
        } catch {
          // Ignore unwatch errors
        }
      }
      runState.openbot?.close();
    },
  };
}
