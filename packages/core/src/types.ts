import type { DiskNameCheck } from "./name-collisions.js";
import type { AgentIdentityRegistry } from "./uid.js";

export const BUNDLE_FORMAT = "arbory-bundle" as const;
export const BUNDLE_VERSION = "0.1" as const;
export const BUNDLE_MANIFEST_FILENAME = "arbory.yaml" as const;

export type RuntimeKind = "openclaw" | "openbot" | "buzz" | "generic";

export type AgentDiscoverySource = "folder" | "openbot_export" | "openbot_mcp";

export type FileSlot =
  | "identity"
  | "instructions"
  | "persona"
  | "user_model"
  | "memory_curated"
  | "memory_daily"
  | "memory_engram"
  | "skill"
  | "skill_learned"
  | "avatar"
  | "runtime_asset";

export type TrustState = "trusted" | "quarantined" | "unknown";

export type SnapshotStatus = "complete" | "incomplete_secret_blocked";

export type SkipReason =
  | "excluded_by_adapter"
  | "excluded_by_ignore"
  | "secret_blocked"
  | "outside_allowlist"
  | "symlink_escape"
  | "size_limit"
  | "external_shared_reference";

export interface RoutineMetadata {
  name: string;
  instruction: string;
  active?: boolean;
  timezone?: string | null;
  schedule?: unknown;
}

export interface AgentMetadata {
  name: string;
  display_name: string;
  title?: string | null;
  description?: string | null;
  emoji?: string | null;
  theme?: string | null;
  avatar_path?: string | null;
  identity_config_override?: boolean;
  model?: string | null;
  provider?: string | null;
  runtime_hint?: string | null;
  skill_allowlist?: string[];
  declared_plugins?: string[];
  declared_mcp_servers?: string[];
  channel_types?: string[];
  routines_metadata?: RoutineMetadata[];
  buzz_npub?: string | null;
  buzz_relay_url?: string | null;
}

export interface BundleFileEntry {
  bundle_path: string;
  runtime_path: string;
  slot: FileSlot;
  sha256: string;
  bytes: number;
  executable: boolean;
  mime_type?: string | null;
  trust_state: TrustState;
  skill_name?: string | null;
  engram_slug?: string | null;
}

/** `SkippedEntry.detail` of a nested repository, which is left out as a whole. */
export const NESTED_REPOSITORY_DETAIL = "Directory contains .git (nested repository)";
/** `SkippedEntry.detail` of a link whose content is collected from its own place in the workspace. */
export const SYMLINK_MIRROR_DETAIL = "Symlink not followed (its content is collected from its own place)";
/** Suffix on skips for non-directory entries whose raw name is not valid UTF-8. */
export const NOT_UTF8_NAME_NOTE = " (its name is not valid UTF-8 text)";
/** `SkippedEntry.detail` of a symlink whose raw name is not valid UTF-8. */
export const NOT_UTF8_LINK_DETAIL = `Symlink not followed${NOT_UTF8_NAME_NOTE}`;
/** `SkippedEntry.detail` of a symlink that leads through a path that is not valid UTF-8. */
export const LINK_THROUGH_NOT_UTF8_DETAIL =
  "Symlink not followed (it leads through a name that is not valid UTF-8 text)";
/** `SkippedEntry.detail` of a Buzz memory whose slug is not valid. */
export const MEMORY_SLUG_DETAIL =
  "Its name is not a valid Buzz memory name. Rename it to back it up";
/** `SkippedEntry.detail` of a file whose name contains a backslash. */
export const BACKSLASH_NAME_DETAIL =
  "Its name has a backslash, which is a folder separator on Windows. Rename it to back it up";
/** `SkippedEntry.detail` of a folder whose name contains a backslash. */
export const BACKSLASH_FOLDER_DETAIL =
  "The folder's name has a backslash, which is a folder separator on Windows. Rename it to back up what is in it";
/** `SkippedEntry.detail` of a path that starts like a Windows drive prefix. */
export const DRIVE_NAME_DETAIL = "Its name starts like a Windows drive. Rename it to back it up";
/** `SkippedEntry.detail` of a file whose name is not valid UTF-8. */
export const NOT_UTF8_NAME_DETAIL = "Its name is not valid UTF-8 text. Rename it to back it up";
/** `SkippedEntry.detail` of a folder whose name is not valid UTF-8. */
export const NOT_UTF8_FOLDER_DETAIL =
  "The folder's name is not valid UTF-8 text. Rename it to back up what is in it";

export interface SkippedEntry {
  path: string;
  reason: SkipReason;
  detail?: string | null;
}

/** A file left out for its size. */
export interface OversizeFile {
  path: string;
  bytes: number;
  limit: number;
}

export interface UnrestorableEntry {
  category: string;
  summary: string;
}

export interface SnapshotActor {
  kind: "cli" | "daemon" | "web" | "migration";
  host_id?: string | null;
  user_id?: string | null;
}

export interface BundleSourceInfo {
  runtime: RuntimeKind;
  runtime_version?: string | null;
  runtime_agent_id?: string | null;
  workspace_label?: string | null;
  host_name?: string | null;
  /** When the export that this copy was made with was written, as the export says. */
  exported_at?: string | null;
  /** Random id of the machine that uploaded this copy. Readers that do not know it ignore it. */
  machine_id?: string | null;
}

export interface BundleManifest {
  format: typeof BUNDLE_FORMAT;
  version: typeof BUNDLE_VERSION;
  snapshot_id: string;
  parent_snapshot_id: string | null;
  agent_uid: string;
  created_at: string;
  status: SnapshotStatus;
  message?: string | null;
  actor: SnapshotActor;
  source: BundleSourceInfo;
  agent: AgentMetadata;
  files: BundleFileEntry[];
  skipped: SkippedEntry[];
  unrestorable: UnrestorableEntry[];
}

export interface BundlePayload {
  manifest: BundleManifest;
  /** Map of bundle_path -> raw bytes (verified against manifest.files[].sha256). */
  blobs: Map<string, Uint8Array>;
}

export interface DiscoveredAgent {
  agent_uid: string;
  runtime: RuntimeKind;
  runtime_agent_id: string;
  display_name: string;
  workspace_path: string;
  agent_dir?: string | null;
  config_path?: string | null;
  identity_config_override?: boolean;
  sources?: AgentDiscoverySource[];
  openbot_export_path?: string;
  warnings: string[];
}

export interface CollectedCandidateFile {
  bundle_path: string;
  runtime_path: string;
  source_abs_path?: string;
  slot: FileSlot;
  bytes: Uint8Array;
  executable: boolean;
  mime_type?: string | null;
  trust_state: TrustState;
  skill_name?: string | null;
  engram_slug?: string | null;
}

export interface CollectionResult {
  source: BundleSourceInfo;
  agent: AgentMetadata;
  candidates: CollectedCandidateFile[];
  skipped: SkippedEntry[];
  unrestorable: UnrestorableEntry[];
  /** Sizes of the files skipped with `size_limit`, for local output only: no bundle stores them. */
  oversize_files?: OversizeFile[];
  /** Folder names of OpenBot's own skills that were not copied, for local output only. */
  own_skills_left_out?: string[];
  /** Folder names of the skills that are switched off in OpenBot and not copied, for local output only. */
  disabled_skills?: string[];
}

export interface VerificationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  checked_files: number;
  quarantined_files: string[];
}

export interface FileDiffEntry {
  bundle_path: string;
  runtime_path: string;
  slot: FileSlot;
  kind: "added" | "removed" | "modified";
  old_sha256?: string;
  new_sha256?: string;
  old_bytes?: number;
  new_bytes?: number;
  unified_diff?: string;
  left_out?: { path: string; reason: SkipReason; detail?: string | null };
}

export interface SnapshotDiff {
  from_snapshot_id: string | null;
  to_snapshot_id: string;
  added: number;
  removed: number;
  modified: number;
  entries: FileDiffEntry[];
}

export interface MigrationMappingItem {
  slot: string;
  source_path: string;
  target_path: string | null;
  fidelity: "exact" | "adapted" | "lossy" | "omitted";
  note: string;
}

export interface MigrationCompatibilityReport {
  source_runtime: RuntimeKind;
  target_runtime: RuntimeKind;
  agent_uid: string;
  agent_name: string;
  generated_at: string;
  mappings: MigrationMappingItem[];
  warnings: string[];
  unrestorable: UnrestorableEntry[];
  next_steps: string[];
}

export interface RestoreOptions {
  target_dir: string;
  force?: boolean;
  allow_quarantined?: boolean;
  existing_agent_id?: string;
  identity_registry?: AgentIdentityRegistry;
  /** Only for tests: how to find out which names the disk treats as one. The released CLI never sets it. */
  name_check?: DiskNameCheck;
}

export interface RestoreResult {
  target_dir: string;
  restored_files: string[];
  warnings: string[];
  not_restored: UnrestorableEntry[];
  skipped_in_bundle: SkippedEntry[];
  next_steps: string[];
}

export interface RuntimeAdapter {
  readonly runtime: RuntimeKind;
  discover(options?: Record<string, unknown>): Promise<DiscoveredAgent[]>;
  collect(agent: DiscoveredAgent, options?: Record<string, unknown>): Promise<CollectionResult>;
  restore(bundle: BundlePayload, options: RestoreOptions): Promise<RestoreResult>;
}
