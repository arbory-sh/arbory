import {
  assertPathInsideRoot,
  buildMoveList,
  BundleReader,
  createMigrationReport,
  foldPath,
  isOpenClawJobsFile,
  isUnsafeRelativePath,
  listDirEntries,
  nonUtf8Detail,
  normalizeBundleRelativePath,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  NumberedNames,
  readOpenClawJobs,
  realPathText,
  resolveJobsStatus,
  runPlanner,
  runPlannerSync,
  settingItems,
  sha256Hex,
  streamZip,
  unusualNameDetail,
  verifyBundleManifest,
  verifyBundlePayload,
  withoutUntrustedFiles,
  type BundleFileEntry,
  type BundleManifest,
  type BundlePayload,
  type BundleReadOptions,
  type BundleSource,
  type CollectedCandidateFile,
  type CollectionResult,
  type FilePlanner,
  type MigrationCompatibilityReport,
  type MigrationMappingItem,
  type MoveCounts,
  type MoveFileFact,
  type MoveItem,
  type MoveJobsStatus,
  type MoveLeftOutFact,
  type MoveList,
  type MoveReason,
  type RoutineMetadata,
  type SkippedEntry,
  type UnrestorableEntry,
  type ZipStreamEntry,
} from "@arbory/core";
import { isHardBlockedFilePath, isVerifiedBinaryRasterImage } from "@arbory/scanner";
import { Inflate, zipSync, type ZipOptions } from "fflate";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";

import {
  OPENBOT_IMPORT_FORMAT,
  OPENBOT_IMPORT_MANIFEST,
  OPENBOT_IMPORT_VERSION,
  OPENBOT_MAX_ZIP_ENTRIES,
  OPENBOT_MAX_ZIP_ENTRY_BYTES,
  OPENBOT_MAX_ZIP_RATIO,
  OPENBOT_MAX_ZIP_TOTAL_BYTES,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  buildCanonicalOpenBotAgentRecord,
  inspectZipCentralDirectory,
  isOpenBotUnsafeArchivePath,
  isZipEntryExecutable,
  mapTransferRoutinesToMetadata,
  readOpenBotZipSelectively,
  serializeCanonicalOpenBotAgentRecord,
  type RawTransferAgent,
  type RawTransferManifest,
  type RawTransferMemory,
  type ZipCentralDirEntry,
} from "./transfer.js";
import {
  getOpenBotExclusionReason,
  listDisabledOpenBotSkills,
  OPENBOT_OWN_SKILL_MARKER,
  withoutOpenBotOwnSkills,
} from "./exclusions.js";
import { describeRestoredLimits, limitFieldTexts, restoreAgentLimits } from "./limits.js";
import {
  applyRenderedEdits,
  buildExportMemoriesMarkdown,
  renderIdentityMarkdown,
  renderInstructionsMarkdown,
  RENDERED_PATHS,
  type RenderedKind,
} from "./rendered.js";
import {
  arrangeArchiveFilesPlanner,
  completeTransferRecord,
  type PlannedArchiveFile,
} from "./transfer-import-rules.js";
import {
  OPENBOT_CONNECTION_PATH,
  OPENBOT_CONNECTION_SOURCE,
  parseOpenBotRecord,
  recordMemories,
} from "./connection-copy.js";
import { hasOpenBotMask, type MemorySet } from "./memory-merge.js";
import { collectOpenBotMemoryFiles } from "./live.js";
import { convertJobs, formatJobName, switchOffRoutines, type JobConversionOutcome } from "./jobs.js";
import type { RawTransferRoutine } from "./transfer.js";
import { sliceUtf16Safe, splitMemoryText } from "./split-text.js";

export {
  OPENBOT_IMPORT_FORMAT,
  OPENBOT_IMPORT_MANIFEST,
  OPENBOT_IMPORT_VERSION,
  OPENBOT_MAX_ZIP_ENTRIES,
  OPENBOT_MAX_ZIP_ENTRY_BYTES,
  OPENBOT_MAX_ZIP_RATIO,
  OPENBOT_MAX_ZIP_TOTAL_BYTES,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  buildCanonicalOpenBotAgentRecord,
  isOpenBotUnsafeArchivePath,
  readOpenBotZipSelectively,
};

// Bounds matching OpenBot's upstream contracts (openbot-hub/openbot@432160f6)
export const OPENBOT_MAX_KEY = 64;
export const OPENBOT_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
export const OPENBOT_MAX_AGENT_NAME = 80;
export const OPENBOT_MAX_AGENT_TITLE = 120;
export const OPENBOT_MAX_AGENT_DESCRIPTION = 2_000;
export const OPENBOT_MAX_AGENTS_MD = 32_000;
export const OPENBOT_MAX_MEMORY_TEXT = 500;
export const OPENBOT_AGENT_MEMORY_LIMITS = [64, 128, 256, 512] as const;
export const OPENBOT_MAX_MEMORIES = 256;
export const OPENBOT_MAX_ROUTINE_NAME = 80;
export const OPENBOT_MAX_ROUTINE_INSTRUCTION = 100_000;
export const OPENBOT_MAX_ROUTINES = 64;
export const OPENBOT_MAX_AGENT_SKILLS = 32;
export const OPENBOT_MAX_MORE_SKILLS = 224;
export const OPENBOT_MAX_TOTAL_SKILLS = OPENBOT_MAX_AGENT_SKILLS + OPENBOT_MAX_MORE_SKILLS;
export const OPENBOT_MAX_SKILL_NAME = 80;
export const OPENBOT_MAX_SKILL_DESCRIPTION = 1_024;
export const OPENBOT_MAX_AVATAR_BYTES = 512 * 1024;

// Limits of OpenBot v0.95.0 (commit 13c95167f19780a485063d68ea361b48b1b5c4c5):
// - Transfer files: INSTANCE_TRANSFER_LIMITS.files (500,000) in
//   https://github.com/openbot-hub/openbot/blob/13c95167f19780a485063d68ea361b48b1b5c4c5/packages/contracts/src/ipc-instance-transfer.ts
// - Import files: AGENT_IMPORT_LIMITS.files (200,000) in
//   https://github.com/openbot-hub/openbot/blob/13c95167f19780a485063d68ea361b48b1b5c4c5/packages/contracts/src/ipc-agent-import.ts
// - Manifest: MANIFEST_MAX_BYTES (64 MiB) in
//   https://github.com/openbot-hub/openbot/blob/13c95167f19780a485063d68ea361b48b1b5c4c5/src/main/agent-archive.ts
// - Skill: MAX_BYTES (10 MiB, 200 files) in
//   https://github.com/openbot-hub/openbot/blob/13c95167f19780a485063d68ea361b48b1b5c4c5/src/main/skill-package.ts
// - Total unpacked bytes: Arbory's own 4 GiB - 1 guard (non-ZIP64 ceiling, below OpenBot's 64 GiB).
// ZIP64 is refused, which stops at 65,534 entries before either file-count limit applies.
export const OPENBOT_VALIDATOR_LIMITS = {
  transferMaxFiles: 500_000,
  importMaxFiles: 200_000,
  maxTotalBytes: 0xffffffff,
  manifestMaxBytes: 64 * 1024 * 1024,
  skillMaxBytes: 10 * 1024 * 1024,
  skillMaxFiles: 200,
} as const;

const UNIX_ZIP_OS = 3;
const UNIX_EXECUTABLE_ATTRS = 0o100755 << 16;

export interface OpenBotImportRoutine {
  name: string;
  instruction: string;
  active: boolean;
  timezone: string | null;
  schedule: unknown;
}

export interface OpenBotImportAgent {
  key: string;
  name: string;
  title: string;
  description: string;
  avatar: string | null;
  skills: string[];
  files: string | null;
  routines: OpenBotImportRoutine[];
  memories: string[];
}

export interface OpenBotImportManifestFile {
  format: typeof OPENBOT_IMPORT_FORMAT;
  version: typeof OPENBOT_IMPORT_VERSION;
  source: {
    app: string;
    exportedAt: string;
  };
  agents: OpenBotImportAgent[];
  channels: unknown[];
}

export interface OpenBotImportOptions {
  /** Override OpenBot memory limit (upstream default is 256; allowed presets: 64, 128, 256, 512). */
  memoryLimit?: number;
  /** Reference time used to decide whether one-time jobs have already passed (defaults to now). */
  now?: Date;
}

export function isValidOpenBotKey(key: string): boolean {
  return key.length > 0 && key.length <= OPENBOT_MAX_KEY && OPENBOT_KEY_PATTERN.test(key);
}

/**
 * Normalizes an arbitrary name/slug into an upstream-compliant OpenBot agent/skill key:
 * lowercase `[a-z0-9-]`, no underscores, no leading/trailing hyphens, max 64 chars.
 */
export function toOpenBotKey(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, OPENBOT_MAX_KEY)
    .replace(/^-+|-+$/g, "");
  return cleaned || "agent";
}

/**
 * Normalizes an arbitrary skill name into an upstream-compliant OpenBot skill slug.
 * When the raw name contains no ASCII alphanumeric characters (e.g. "日本" vs "中文"),
 * derives a deterministic `skill-<8hex>` SHA-256 slug instead of collapsing to `"agent"`.
 */
export function toOpenBotSkillSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, OPENBOT_MAX_KEY)
    .replace(/^-+|-+$/g, "");
  if (cleaned) return cleaned;
  const hash = createHash("sha256").update(raw || "skill").digest("hex").slice(0, 8);
  return `skill-${hash}`;
}

function allocateUniqueSkillSlug(
  baseSlug: string,
  usedSlugs: Set<string>,
): { slug: string; disambiguated: boolean } {
  if (!usedSlugs.has(baseSlug)) {
    usedSlugs.add(baseSlug);
    return { slug: baseSlug, disambiguated: false };
  }
  let counter = 2;
  while (true) {
    const suffix = `-${counter}`;
    const maxPrefixLen = OPENBOT_MAX_KEY - suffix.length;
    const prefix = baseSlug.slice(0, maxPrefixLen).replace(/-+$/g, "");
    const candidate = prefix ? `${prefix}${suffix}` : `skill${suffix}`;
    if (!usedSlugs.has(candidate) && isValidOpenBotKey(candidate)) {
      usedSlugs.add(candidate);
      return { slug: candidate, disambiguated: true };
    }
    counter++;
  }
}

function disambiguateFilePath(
  targetPath: string,
  usedPaths: Set<string>,
  numbered: NumberedNames,
): { path: string; disambiguated: boolean } {
  if (!usedPaths.has(targetPath)) {
    usedPaths.add(targetPath);
    return { path: targetPath, disambiguated: false };
  }
  const ext = extname(targetPath);
  const stem = ext ? targetPath.slice(0, -ext.length) : targetPath;
  const n = numbered.firstFree(
    () => `${stem}\0${ext}`,
    (k) => !usedPaths.has(`${stem}-${k}${ext}`),
  );
  const candidate = `${stem}-${n}${ext}`;
  usedPaths.add(candidate);
  return { path: candidate, disambiguated: true };
}

function collectTransferUnrestorableEntries(
  rawManifest: RawTransferManifest,
  cdPaths: readonly string[],
): UnrestorableEntry[] {
  const unrestorable: UnrestorableEntry[] = [
    {
      category: "provider_credentials",
      summary: "OpenBot signed-in provider tokens and API keys are never exported into Arbory bundles.",
    },
    {
      category: "raw_chat_history",
      summary: "OpenBot instance transfers exclude raw chat transcripts; distilled memories were preserved.",
    },
  ];

  if (Array.isArray(rawManifest.channels) && rawManifest.channels.length > 0) {
    unrestorable.push({
      category: "openbot_channels",
      summary: `${rawManifest.channels.length} OpenBot channel configuration(s) in channels[] are host-bound and not exported into Arbory agent bundles.`,
    });
  }
  if (Array.isArray(rawManifest.sharedSkills) && rawManifest.sharedSkills.length > 0) {
    unrestorable.push({
      category: "openbot_shared_skills",
      summary: `${rawManifest.sharedSkills.length} shared skill library entry/entries (sharedSkills[]) live outside per-agent state and were not exported.`,
    });
  }
  const hasSharedFiles = cdPaths.some((k) => k.startsWith("shared/") && !k.endsWith("/"));
  const hasSharedObj =
    rawManifest.shared != null &&
    (typeof rawManifest.shared !== "object" || Object.keys(rawManifest.shared as Record<string, unknown>).length > 0);
  if (hasSharedFiles || hasSharedObj) {
    unrestorable.push({
      category: "openbot_shared_files",
      summary: "OpenBot shared/ workspace resources are instance-wide and were not exported into per-agent bundles.",
    });
  }

  const settings = rawManifest.settings;
  if (settings) {
    const unmappedSettings: Array<[keyof NonNullable<RawTransferManifest["settings"]>, string, string]> = [
      ["customProviders", "openbot_custom_providers", "custom provider definition(s) in settings.customProviders"],
      ["customAgents", "openbot_custom_agents", "custom agent preset(s) in settings.customAgents"],
      ["workflows", "openbot_workflows", "workflow(s) in settings.workflows"],
      ["routineFlows", "openbot_routine_flows", "routine flow(s) in settings.routineFlows"],
      ["sidebarSections", "openbot_sidebar_sections", "UI sidebar section(s) in settings.sidebarSections"],
    ];
    for (const [field, category, label] of unmappedSettings) {
      const val = settings[field];
      if (Array.isArray(val) && val.length > 0) {
        unrestorable.push({
          category,
          summary: `${val.length} ${label} are instance-level OpenBot settings and were not exported.`,
        });
      }
    }
  }

  return unrestorable;
}

/** Writes down what OpenBot's `openbot-agent-import` reader says by leaving `active` out: the routine is on. */
function withExplicitActive(agent: RawTransferAgent): RawTransferAgent {
  if (!Array.isArray(agent.routines)) return agent;
  return {
    ...agent,
    routines: agent.routines.map((r) => ({ ...r, active: typeof r.active === "boolean" ? r.active : true })),
  };
}

/**
 * Exports one or all agents from an OpenBot `openbot-transfer.json` OR `openbot-import.json` ZIP archive
 * into normalized Arbory CollectionResult(s), ready for secret scanning and bundle creation.
 */
export function exportFromOpenBotZip(
  zipBytes: Uint8Array,
  options?: { agentKey?: string },
): CollectionResult[] {
  const parsed = readOpenBotZipSelectively(zipBytes, {
    agentKey: options?.agentKey,
    allowImportFormat: true,
    allowAvatar: true,
    allowNonWorkspaceFilesPrefix: true,
  });

  const { formatKind, manifest: rawManifest, files, cdModes, cdPaths, deniedByAgent } = parsed;
  const selected = formatKind === "import" ? parsed.selectedAgents.map(withExplicitActive) : parsed.selectedAgents;

  const mcpNames =
    rawManifest.settings?.mcpServers
      ?.map((s) => s.name ?? s.id ?? "")
      .filter(Boolean)
      .sort() ?? [];

  const unrestorable = collectTransferUnrestorableEntries(rawManifest, cdPaths);
  const encoder = new TextEncoder();

  return selected.map((agent): CollectionResult => {
    const candidates: CollectedCandidateFile[] = [];
    const skipped: SkippedEntry[] = [...(deniedByAgent.get(agent.key) ?? [])];

    // 0. Lossless canonical OpenBot export record (excluding history, preferences, avatar binary)
    candidates.push({
      bundle_path: "openbot/agent.json",
      runtime_path: `agents/${agent.key}/agent.json`,
      slot: "runtime_asset",
      bytes: serializeCanonicalOpenBotAgentRecord(agent),
      executable: false,
      mime_type: "application/json",
      trust_state: "trusted",
    });

    // 1. Identity & instructions from OpenBot profile
    candidates.push({
      bundle_path: "openbot/IDENTITY.md",
      runtime_path: `agents/${agent.key}/identity.md`,
      slot: "identity",
      bytes: encoder.encode(renderIdentityMarkdown(agent)),
      executable: false,
      mime_type: "text/markdown",
      trust_state: "trusted",
    });

    const instructionsMd = renderInstructionsMarkdown(agent);
    if (instructionsMd) {
      candidates.push({
        bundle_path: "openbot/INSTRUCTIONS.md",
        runtime_path: `agents/${agent.key}/instructions.md`,
        slot: "instructions",
        bytes: encoder.encode(instructionsMd),
        executable: false,
        mime_type: "text/markdown",
        trust_state: "trusted",
      });
    }

    // 2. Memories (handles both transfer `{ text, inclusion }` and import `string[]`)
    let hasMemoryMdFromExport = false;
    const memMd = buildExportMemoriesMarkdown(agent);
    if (memMd) {
      hasMemoryMdFromExport = true;
      candidates.push({
        bundle_path: "openbot/MEMORY.md",
        runtime_path: `agents/${agent.key}/memories.md`,
        slot: "memory_curated",
        bytes: encoder.encode(memMd),
        executable: false,
        mime_type: "text/markdown",
        trust_state: "trusted",
      });
    }

    // 3. Avatar
    let avatarBundlePath: string | null = null;
    const avatarBytes = agent.avatar ? files.get(agent.avatar) : undefined;
    if (agent.avatar && avatarBytes) {
      const ext = extname(agent.avatar) || ".png";
      avatarBundlePath = normalizeBundleRelativePath(`openbot/avatar${ext}`);
      candidates.push({
        bundle_path: avatarBundlePath,
        runtime_path: agent.avatar,
        slot: "avatar",
        bytes: avatarBytes,
        executable: false,
        mime_type: `image/${ext.slice(1) || "png"}`,
        trust_state: "trusted",
      });
    }

    // 4. Skills referenced in `agent.skills` (directories inside the ZIP under agents/<key>/skills/...)
    for (const skillPrefixRaw of agent.skills ?? []) {
      const skillPrefix = skillPrefixRaw.replace(/\/+$/, "");
      const skillName = basename(skillPrefix);
      for (const [entryPath, bytes] of files.entries()) {
        if (entryPath !== skillPrefix && !entryPath.startsWith(`${skillPrefix}/`)) continue;
        const blocked = isHardBlockedFilePath(entryPath);
        if (blocked) {
          skipped.push({ path: entryPath, reason: "excluded_by_adapter", detail: blocked });
          continue;
        }
        const relInside = entryPath.slice(skillPrefix.length).replace(/^\/+/, "") || basename(entryPath);
        const modeInfo = cdModes.get(entryPath);
        candidates.push({
          bundle_path: normalizeBundleRelativePath(`openbot/skills/${skillName}/${relInside}`),
          runtime_path: entryPath,
          slot: "skill",
          bytes,
          executable: relInside.endsWith(".sh") || isZipEntryExecutable(modeInfo),
          mime_type: relInside.endsWith(".md") ? "text/markdown" : "text/plain",
          trust_state: "trusted",
          skill_name: skillName,
        });
      }
    }

    // 5. Agent workspace files under `agent.files`
    if (agent.files) {
      const filesPrefix = agent.files.replace(/\/+$/, "");
      for (const [entryPath, bytes] of files.entries()) {
        if (!entryPath.startsWith(`${filesPrefix}/`)) continue;
        const blocked = isHardBlockedFilePath(entryPath);
        if (blocked) {
          skipped.push({ path: entryPath, reason: "excluded_by_adapter", detail: blocked });
          continue;
        }
        const relInside = entryPath.slice(filesPrefix.length + 1);
        const modeInfo = cdModes.get(entryPath);
        const executable = isZipEntryExecutable(modeInfo);
        if (relInside === "AGENTS.md" || relInside === "CLAUDE.md") {
          candidates.push({
            bundle_path: normalizeBundleRelativePath(`openbot/${relInside}`),
            runtime_path: entryPath,
            slot: "instructions",
            bytes,
            executable: false,
            mime_type: "text/markdown",
            trust_state: "trusted",
          });
        } else if (relInside === "MEMORY.md") {
          candidates.push({
            bundle_path: normalizeBundleRelativePath(
              hasMemoryMdFromExport ? "openbot/workspace-MEMORY.md" : "openbot/MEMORY.md",
            ),
            runtime_path: entryPath,
            slot: "memory_curated",
            bytes,
            executable: false,
            mime_type: "text/markdown",
            trust_state: "trusted",
          });
        } else if (relInside.startsWith("memory/") && relInside.toLowerCase().endsWith(".md")) {
          candidates.push({
            bundle_path: normalizeBundleRelativePath(`openbot/${relInside}`),
            runtime_path: entryPath,
            slot: "memory_daily",
            bytes,
            executable: false,
            mime_type: "text/markdown",
            trust_state: "trusted",
          });
        } else {
          candidates.push({
            bundle_path: normalizeBundleRelativePath(`openbot/files/${relInside}`),
            runtime_path: entryPath,
            slot: "runtime_asset",
            bytes,
            executable,
            mime_type: relInside.endsWith(".md") ? "text/markdown" : "application/octet-stream",
            trust_state: "trusted",
          });
        }
      }
    }

    // 6. Routines metadata (recurring, one-time, and webhook routines)
    const routinesMeta = mapTransferRoutinesToMetadata(agent);

    return {
      source: {
        runtime: "openbot",
        runtime_version: rawManifest.source?.appVersion ?? (formatKind === "transfer" ? "transfer-v1" : "import-v1"),
        runtime_agent_id: agent.key,
        workspace_label: agent.key,
      },
      agent: {
        name: agent.key,
        display_name: agent.name,
        title: agent.title ?? null,
        description: agent.description ?? null,
        avatar_path: avatarBundlePath,
        model: agent.model ?? null,
        provider: agent.provider ?? null,
        declared_mcp_servers: mcpNames,
        routines_metadata: routinesMeta,
      },
      candidates,
      skipped,
      unrestorable: [...unrestorable],
    };
  });
}

/**
 * Exports an OpenBot local agent workspace directory (`<workspace>/.agents/skills/`, `.claude/skills/`, Markdown files including under `memory/`).
 */
export function exportFromOpenBotWorkspace(workspaceDir: string, agentName?: string): CollectionResult {
  const root = resolve(workspaceDir);
  if (!existsSync(root)) {
    throw new Error(`OpenBot workspace not found: ${root}`);
  }
  const canonicalRoot = realpathSync(root);
  const key = toOpenBotKey(agentName ?? basename(root));
  const candidates: CollectedCandidateFile[] = [];
  const skipped: SkippedEntry[] = [];
  const seenSkillBundlePaths = new Set<string>();

  for (const skillRoot of [".agents/skills", ".claude/skills"]) {
    let safeRoot: string;
    try {
      safeRoot = assertPathInsideRoot(canonicalRoot, skillRoot);
    } catch {
      skipped.push({
        path: skillRoot,
        reason: "symlink_escape",
        detail: "Symlink resolves outside workspace",
      });
      continue;
    }
    if (!existsSync(safeRoot) || !statSync(safeRoot).isDirectory()) continue;
    const segments = skillRoot.split("/");
    if (segments.some((_, i) => hasGitEntry(join(canonicalRoot, ...segments.slice(0, i + 1))))) {
      skipped.push({
        path: skillRoot,
        reason: "excluded_by_adapter",
        detail: "Directory contains .git (nested repository)",
      });
      continue;
    }

    walkDirSafe(canonicalRoot, safeRoot, skillRoot, skipped, (abs, runtimePath, rel) => {
      const lst = lstatSync(abs);
      let block: { blocked: string; detail: string } | null;
      try {
        block = checkWorkspaceFileBlock(canonicalRoot, abs, runtimePath, lst.isSymbolicLink());
      } catch {
        skipped.push({
          path: runtimePath,
          reason: "symlink_escape",
          detail: "Symlink resolves outside workspace",
        });
        return;
      }
      if (block) {
        skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: block.detail });
        return;
      }
      const bundlePath = normalizeBundleRelativePath(`openbot/skills/${rel}`);
      if (seenSkillBundlePaths.has(bundlePath)) {
        skipped.push({
          path: runtimePath,
          reason: "excluded_by_adapter",
          detail: `Duplicate skill file already captured from .agents/skills`,
        });
        return;
      }
      seenSkillBundlePaths.add(bundlePath);
      const skillName = rel.split("/")[0] ?? "skill";
      // This walk follows links, and a link named like the marker does not make a folder OpenBot's.
      if (basename(abs) === OPENBOT_OWN_SKILL_MARKER && lstatSync(abs).isSymbolicLink()) {
        skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: "A link named like OpenBot's marker" });
        return;
      }
      const safeFile = assertPathInsideRoot(canonicalRoot, abs);
      candidates.push({
        bundle_path: bundlePath,
        runtime_path: runtimePath,
        source_abs_path: safeFile,
        slot: "skill",
        bytes: new Uint8Array(readFileSync(safeFile)),
        executable: rel.endsWith(".sh"),
        mime_type: rel.endsWith(".md") ? "text/markdown" : "text/plain",
        trust_state: "trusted",
        skill_name: skillName,
      });
    });
  }

  for (const docName of ["AGENTS.md", "CLAUDE.md", "MEMORY.md"]) {
    const abs = join(canonicalRoot, docName);
    let lst;
    try {
      lst = lstatSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    let safeAbs: string;
    try {
      safeAbs = assertPathInsideRoot(canonicalRoot, docName);
    } catch {
      skipped.push({
        path: docName,
        reason: "symlink_escape",
        detail: "Symlink resolves outside workspace",
      });
      continue;
    }
    if (!lst.isFile() && !(lst.isSymbolicLink() && existsSync(safeAbs) && statSync(safeAbs).isFile())) {
      continue;
    }
    let block: { blocked: string; detail: string } | null;
    try {
      block = checkWorkspaceFileBlock(canonicalRoot, safeAbs, docName, lst.isSymbolicLink());
    } catch {
      skipped.push({
        path: docName,
        reason: "symlink_escape",
        detail: "Symlink resolves outside workspace",
      });
      continue;
    }
    if (block) {
      skipped.push({
        path: docName,
        reason: "excluded_by_adapter",
        detail: block.detail,
      });
      continue;
    }
    candidates.push({
      bundle_path: normalizeBundleRelativePath(`openbot/${docName}`),
      runtime_path: docName,
      source_abs_path: safeAbs,
      slot: docName === "MEMORY.md" ? "memory_curated" : "instructions",
      bytes: new Uint8Array(readFileSync(safeAbs)),
      executable: false,
      mime_type: "text/markdown",
      trust_state: "trusted",
    });
  }

  const memory = collectOpenBotMemoryFiles(canonicalRoot);
  candidates.push(...memory.candidates);
  skipped.push(...memory.skipped);

  const split = withoutOpenBotOwnSkills(candidates);
  const disabled = listDisabledOpenBotSkills(canonicalRoot);

  return {
    source: {
      runtime: "openbot",
      runtime_agent_id: key,
      workspace_label: basename(root),
    },
    agent: {
      name: key,
      display_name: agentName ?? basename(root),
    },
    candidates: split.rest,
    ...(split.names.length > 0 ? { own_skills_left_out: split.names } : {}),
    ...(disabled.length > 0 ? { disabled_skills: disabled } : {}),
    skipped,
    ...(memory.oversize.length > 0 ? { oversize_files: memory.oversize } : {}),
    unrestorable: [
      {
        category: "openbot_server_state",
        summary: "Local workspace export captures instructions, memories, and skills; use OpenBot Server Settings > Transfer for full routines/channels.",
      },
    ],
  };
}

/** Hard-blocked paths first (their wording names the rule), then the shared OpenBot policy. */
function workspaceBlockReason(runtimePath: string): string | null {
  const normalized = runtimePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return (
    isHardBlockedFilePath(normalized) ??
    getOpenBotExclusionReason(normalized, /^\.(?:agents|claude)\/skills\//i.test(normalized) ? "skills" : "workspace")
  );
}

function hasGitEntry(dirPath: string): boolean {
  return readdirSync(dirPath).some((name) => name.toLowerCase() === ".git");
}

function checkWorkspaceFileBlock(
  canonicalRoot: string,
  absPath: string,
  runtimePath: string,
  isSymlink: boolean,
): { blocked: string; detail: string } | null {
  const directBlocked = workspaceBlockReason(runtimePath);
  if (directBlocked) {
    return { blocked: directBlocked, detail: directBlocked };
  }
  const root = realPathText(canonicalRoot);
  const realPath = realPathText(absPath);
  if (realPath !== root && !realPath.startsWith(root + sep)) {
    throw new Error(`Symlink resolves outside workspace: ${runtimePath}`);
  }
  const realRel = relative(root, realPath).replace(/\\/g, "/");
  const realBlocked = workspaceBlockReason(realRel);
  if (!realBlocked) return null;
  const normalizedRuntime = runtimePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return {
    blocked: realBlocked,
    detail:
      isSymlink || realRel !== normalizedRuntime
        ? `Symlink target resolves to hard-blocked path (${realBlocked})`
        : realBlocked,
  };
}

function walkDirSafe(
  canonicalRoot: string,
  safeRoot: string,
  runtimePrefix: string,
  skipped: SkippedEntry[],
  onFile: (absPath: string, runtimePath: string, relFromSkillRoot: string) => void,
): void {
  const nativeRoot = realPathText(canonicalRoot);
  const visitedDirs = new Set<string>([realPathText(safeRoot)]);

  function recurse(dir: string): void {
    for (const { name, validName, dirent: d } of listDirEntries(dir)) {
      const abs = join(dir, name);
      const rel = relative(safeRoot, abs).split(sep).join("/");
      const runtimePath = `${runtimePrefix}/${rel}`;

      if (!validName) {
        const hardBlock = isHardBlockedFilePath(runtimePath);
        if (d.isSymbolicLink()) {
          skipped.push({
            path: runtimePath,
            reason: hardBlock ? "excluded_by_adapter" : "symlink_escape",
            detail: hardBlock ? nonUtf8Detail(hardBlock, d) : NOT_UTF8_LINK_DETAIL,
          });
        } else if (d.isDirectory()) {
          skipped.push({
            path: runtimePath,
            reason: "excluded_by_adapter",
            detail: hardBlock ?? NOT_UTF8_FOLDER_DETAIL,
          });
        } else if (d.isFile()) {
          skipped.push({
            path: runtimePath,
            reason: "excluded_by_adapter",
            detail: hardBlock ? nonUtf8Detail(hardBlock, d) : NOT_UTF8_NAME_DETAIL,
          });
        }
        continue;
      }

      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) {
        try {
          const real = realPathText(abs);
          if (real !== nativeRoot && !real.startsWith(nativeRoot + sep)) {
            skipped.push({
              path: runtimePath,
              reason: "symlink_escape",
              detail: "Symlink resolves outside workspace",
            });
            continue;
          }
          assertPathInsideRoot(canonicalRoot, abs);
        } catch {
          skipped.push({
            path: runtimePath,
            reason: "symlink_escape",
            detail: "Symlink resolves outside workspace",
          });
          continue;
        }
      }

      const st = lst.isSymbolicLink() ? statSync(abs) : lst;
      if (st.isDirectory()) {
        if (name.toLowerCase() !== ".git" && hasGitEntry(abs)) {
          skipped.push({
            path: runtimePath,
            reason: "excluded_by_adapter",
            detail: "Directory contains .git (nested repository)",
          });
          continue;
        }
        const badName = unusualNameDetail(name, validName, true);
        if (badName) {
          const hardBlock = isHardBlockedFilePath(runtimePath);
          skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: hardBlock ?? badName });
          continue;
        }
        const realDir = realPathText(abs);
        if (!visitedDirs.has(realDir)) {
          visitedDirs.add(realDir);
          recurse(abs);
        }
      } else if (st.isFile()) {
        const badName = unusualNameDetail(name, validName, false);
        if (badName) {
          const hardBlock = isHardBlockedFilePath(runtimePath);
          skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: hardBlock ?? badName });
          continue;
        }
        onFile(abs, runtimePath, rel);
      }
    }
  }

  recurse(safeRoot);
}

/** One agent of the lossless archive: the canonical record, with its fields passed through as they are. */
export interface OpenBotTransferArchiveAgent {
  key: string;
  name: string;
  title?: string;
  description: string;
  avatar?: string | null;
  skills?: string[];
  moreSkills?: string[];
  files?: string | null;
  routines: OpenBotImportRoutine[];
  memories: Array<string | RawTransferMemory>;
  [field: string]: unknown;
}

/** Lossless archive written when the bundle holds the canonical `openbot/agent.json` record. */
export interface OpenBotTransferArchiveManifest {
  format: typeof OPENBOT_TRANSFER_FORMAT;
  version: typeof OPENBOT_TRANSFER_VERSION;
  source: { appVersion: string; exportedAt: string };
  agents: OpenBotTransferArchiveAgent[];
  settings: null;
  shared: null;
  signedIn: string[];
}

export interface OpenBotImportResult {
  zipBytes: Uint8Array;
  manifest: OpenBotTransferArchiveManifest;
  report: MigrationCompatibilityReport;
  limitNotices: string[];
  list: MoveList;
}

function stripLeadingYamlFrontmatter(markdown: string): string {
  const trimmed = markdown.trimStart();
  const match = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/.exec(trimmed);
  if (!match) return markdown.trim();
  return trimmed.slice(match[0].length).trim();
}

function stripYamlScalarQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      // Fall through to simple quote stripping
    }
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  return trimmed;
}

export function formatYamlScalar(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, " ").trim();
  return JSON.stringify(singleLine);
}

function parseSkillMdFrontmatter(text: string): {
  hasFrontmatter: boolean;
  frontmatterLines: string[];
  body: string;
  name: string;
  description: string;
} {
  const trimmedStart = text.trimStart();
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(trimmedStart);
  if (!match) {
    return {
      hasFrontmatter: false,
      frontmatterLines: [],
      body: text,
      name: "",
      description: "",
    };
  }

  const rawFm = match[1] ?? "";
  const frontmatterLines = rawFm.split(/\r?\n/);
  const body = trimmedStart.slice(match[0].length);
  const fields: Record<string, string> = {};

  for (let i = 0; i < frontmatterLines.length; i++) {
    const line = frontmatterLines[i] ?? "";
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const fieldName = kv[1]!.toLowerCase();
    const rawValue = (kv[2] ?? "").trim();

    if (rawValue === "|" || rawValue === ">" || rawValue === "|-" || rawValue === ">-" || rawValue === "") {
      const collected: string[] = [];
      let j = i + 1;
      while (j < frontmatterLines.length) {
        const nextLine = frontmatterLines[j] ?? "";
        if (nextLine.trim() === "") {
          j++;
          continue;
        }
        if (/^\s+/.test(nextLine)) {
          collected.push(nextLine.trim());
          j++;
        } else {
          break;
        }
      }
      if (collected.length > 0) {
        fields[fieldName] = collected.join(" ").trim();
        i = j - 1;
      }
    } else {
      fields[fieldName] = stripYamlScalarQuotes(rawValue);
    }
  }

  return {
    hasFrontmatter: true,
    frontmatterLines,
    body,
    name: fields["name"] ?? "",
    description: fields["description"] ?? "",
  };
}

function extractSkillSummaryFromBody(body: string): string {
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === "---" || line.startsWith("```")) continue;
    const cleaned = line
      .replace(/^#+\s*/, "")
      .replace(/^[-*]\s+/, "")
      .trim();
    if (cleaned) return cleaned;
  }
  return "";
}

function ensureValidSkillMd(
  bytes: Uint8Array,
  fallbackSlug: string,
): { bytes: Uint8Array | null; synthesized: boolean; warning?: string; shortened?: boolean } {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();
  const raw = decoder.decode(bytes);
  const parsed = parseSkillMdFrontmatter(raw);

  const validName = parsed.name.trim().length > 0 && parsed.name.trim().length <= OPENBOT_MAX_SKILL_NAME;
  const validDescription =
    parsed.description.trim().length > 0 && parsed.description.trim().length <= OPENBOT_MAX_SKILL_DESCRIPTION;

  if (parsed.hasFrontmatter && validName && validDescription) {
    return { bytes: null, synthesized: false };
  }

  const rawName = parsed.name.trim();
  const rawDesc = parsed.description.trim();
  const nameCut = rawName.length > OPENBOT_MAX_SKILL_NAME;
  const descCut = rawDesc.length > OPENBOT_MAX_SKILL_DESCRIPTION;

  const finalName = sliceUtf16Safe(rawName || fallbackSlug || "skill", OPENBOT_MAX_SKILL_NAME);
  const summarySource =
    rawDesc ||
    extractSkillSummaryFromBody(parsed.body) ||
    `Imported skill ${finalName}`;
  const finalDescription = sliceUtf16Safe(summarySource, OPENBOT_MAX_SKILL_DESCRIPTION);

  // Preserve any other existing top-level YAML frontmatter entries while rewriting name/description
  const preservedLines: string[] = [];
  if (parsed.hasFrontmatter) {
    let skipIndented = false;
    for (const line of parsed.frontmatterLines) {
      const kv = /^([A-Za-z0-9_-]+)\s*:/.exec(line);
      if (kv) {
        const keyLower = kv[1]!.toLowerCase();
        if (keyLower === "name" || keyLower === "description") {
          skipIndented = true;
          continue;
        }
        skipIndented = false;
        preservedLines.push(line);
      } else if (skipIndented && (/^\s+/.test(line) || line.trim() === "")) {
        continue;
      } else {
        skipIndented = false;
        preservedLines.push(line);
      }
    }
  }

  const fmBlock = [
    "---",
    `name: ${formatYamlScalar(finalName)}`,
    `description: ${formatYamlScalar(finalDescription)}`,
    ...preservedLines,
    "---",
  ].join("\n");

  const bodyTrimmed = parsed.body.replace(/^\r?\n+/, "");
  const nextBody = descCut
    ? bodyTrimmed
      ? `${rawDesc}\n\n${bodyTrimmed}`
      : rawDesc
    : bodyTrimmed;
  const rebuilt = nextBody ? `${fmBlock}\n${nextBody}` : `${fmBlock}\n`;

  const reasons: string[] = [];
  if (!parsed.hasFrontmatter) reasons.push("missing frontmatter");
  else {
    if (!rawName) reasons.push("missing name");
    else if (nameCut) reasons.push(`name > ${OPENBOT_MAX_SKILL_NAME} chars (full original name: "${rawName}")`);
    if (!rawDesc) reasons.push("missing description");
    else if (descCut) {
      reasons.push(
        `description > ${OPENBOT_MAX_SKILL_DESCRIPTION} chars (full original description kept as the first paragraph of the body)`,
      );
    }
  }

  return {
    bytes: encoder.encode(rebuilt),
    synthesized: true,
    warning: `Skill "${fallbackSlug}" SKILL.md normalized (${reasons.join(", ")}) for OpenBot compatibility.`,
    ...(nameCut || descCut ? { shortened: true } : {}),
  };
}

const SKILL_CONTAINER_PREFIX_RE =
  /^(?:(?:workspace|openbot|openclaw|buzz)\/(?:\.agents\/skills|\.claude\/skills|agents\/[^/]+\/skills|skills)\/|(?:agents\/[^/]+\/skills|(?:\.agents|\.claude)\/skills|learned-skills|skills)\/|(?:workspace|openbot|openclaw|buzz)\/)/;

function resolveSkillRelativeLocation(
  bundlePath: string,
  explicitSkillName?: string | null,
): { rawSkillName: string; baseSlug: string; relInside: string; sourceSkillDir: string } {
  const parts = bundlePath.split("/").filter(Boolean);
  const prefixMatch = SKILL_CONTAINER_PREFIX_RE.exec(bundlePath);
  const containerPrefix = prefixMatch ? prefixMatch[0] : "";
  const remainder = bundlePath.slice(containerPrefix.length);
  const remParts = remainder.split("/").filter(Boolean);

  const fileName = parts[parts.length - 1] ?? bundlePath;
  const inferredDirName =
    parts.length >= 2 && fileName.toLowerCase() === "skill.md"
      ? parts[parts.length - 2]
      : undefined;
  const fallbackDirName = containerPrefix && remParts.length >= 2 ? remParts[0] : undefined;
  const rawSkillName =
    explicitSkillName?.trim() ||
    inferredDirName ||
    fallbackDirName ||
    basename(bundlePath, extname(bundlePath));
  const baseSlug = toOpenBotSkillSlug(rawSkillName);

  if (remParts.length <= 1) {
    return {
      rawSkillName,
      baseSlug,
      relInside: remParts[0] ?? basename(bundlePath),
      sourceSkillDir: containerPrefix ? containerPrefix.replace(/\/+$/, "") : parts.slice(0, -1).join("/"),
    };
  }

  // Match only against path segments after stripping the container prefix once so skills literally
  // named "skills" or "workspace" are never over-stripped.
  const dirSegments = remParts.slice(0, -1);
  const matchedIdx = dirSegments.findIndex(
    (p) =>
      p.toLowerCase() === baseSlug ||
      p === explicitSkillName ||
      p === rawSkillName ||
      toOpenBotSkillSlug(p) === baseSlug ||
      toOpenBotKey(p) === baseSlug,
  );

  if (matchedIdx >= 0) {
    return {
      rawSkillName,
      baseSlug,
      relInside: remParts.slice(matchedIdx + 1).join("/"),
      sourceSkillDir: `${containerPrefix}${remParts.slice(0, matchedIdx + 1).join("/")}`,
    };
  }

  if (containerPrefix) {
    return {
      rawSkillName,
      baseSlug,
      relInside: remParts.slice(1).join("/"),
      sourceSkillDir: `${containerPrefix}${remParts[0]!}`,
    };
  }

  return {
    rawSkillName,
    baseSlug,
    relInside: basename(bundlePath),
    sourceSkillDir: parts.slice(0, -1).join("/"),
  };
}

function stripOpenBotFilesPrefix(relPath: string): string {
  const stripped = relPath
    .replace(/^agents\/[^/]+\/(?:files|workspace)\//, "")
    .replace(/^openbot\/files\//, "");
  return stripped || basename(relPath);
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const val of values) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function isFiniteIntInRange(val: unknown, min: number, max: number): boolean {
  return typeof val === "number" && Number.isInteger(val) && val >= min && val <= max;
}

function isPositiveFiniteNumber(val: unknown): boolean {
  return typeof val === "number" && Number.isFinite(val) && val > 0;
}

function hasValidTimeOrHourMinute(obj: Record<string, unknown>): boolean {
  if (typeof obj.time === "string" && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(obj.time.trim())) {
    return true;
  }
  return isFiniteIntInRange(obj.hour, 0, 23) && isFiniteIntInRange(obj.minute, 0, 59);
}

function hasValidWeeklyDays(obj: Record<string, unknown>): boolean {
  const days = obj.daysOfWeek ?? obj.weekdays ?? obj.days;
  return Array.isArray(days) && days.length > 0;
}

function hasValidInterval(obj: Record<string, unknown>): boolean {
  if (
    isFiniteIntInRange(obj.amount, 1, 100_000) &&
    (obj.unit === "minutes" || obj.unit === "hours" || obj.unit === "days") &&
    typeof obj.anchorAt === "string" &&
    !Number.isNaN(Date.parse(obj.anchorAt))
  ) {
    return true;
  }
  return (
    isPositiveFiniteNumber(obj.everyMinutes) ||
    isPositiveFiniteNumber(obj.minutes) ||
    isPositiveFiniteNumber(obj.intervalMinutes) ||
    isPositiveFiniteNumber(obj.every) ||
    isPositiveFiniteNumber(obj.intervalMs) ||
    isPositiveFiniteNumber(obj.seconds) ||
    isPositiveFiniteNumber(obj.hours) ||
    isPositiveFiniteNumber(obj.value)
  );
}

function normalizeRoutineSchedule(raw: unknown): { schedule: Record<string, unknown> | null; note?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { schedule: null, note: "missing or non-object schedule" };
  }
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === "string" ? obj.kind.trim() : "";

  if (kind === "cron") {
    const expr = firstNonEmptyString(obj.expression, obj.expr);
    if (!expr) {
      return { schedule: null, note: 'cron schedule missing "expr" or "expression"' };
    }
    return { schedule: { kind: "custom", expression: expr } };
  }

  if (kind === "custom") {
    const expr = firstNonEmptyString(obj.expression, obj.expr);
    if (!expr) {
      return { schedule: null, note: 'custom schedule missing "expression"' };
    }
    return { schedule: { kind: "custom", expression: expr } };
  }

  if (kind === "once") {
    const ts = firstNonEmptyString(obj.at, obj.runAt, obj.scheduledAt, obj.scheduledFor, obj.date);
    if (!ts || Number.isNaN(Date.parse(ts))) {
      return { schedule: null, note: "once schedule requires a valid timestamp" };
    }
    if (typeof obj.at === "string" || typeof obj.runAt === "string") {
      return { schedule: { ...obj, kind: "once" } };
    }
    return { schedule: { ...obj, kind: "once", at: ts } };
  }

  if (kind === "daily") {
    if (!hasValidTimeOrHourMinute(obj)) {
      return { schedule: null, note: "daily schedule requires valid time or hour/minute" };
    }
    return { schedule: { ...obj, kind: "daily" } };
  }

  if (kind === "weekly") {
    if (!hasValidWeeklyDays(obj) || !hasValidTimeOrHourMinute(obj)) {
      return { schedule: null, note: "weekly schedule requires days and time or hour/minute" };
    }
    return { schedule: { ...obj, kind: "weekly" } };
  }

  if (kind === "interval") {
    if (!hasValidInterval(obj)) {
      return { schedule: null, note: "interval schedule requires a positive interval" };
    }
    return { schedule: { ...obj, kind: "interval" } };
  }

  return { schedule: null, note: `unsupported schedule kind "${kind || "unknown"}"` };
}

function isValidOpenBotRoutineSchedule(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === "string" ? obj.kind : "";

  switch (kind) {
    case "custom":
      return typeof obj.expression === "string" && obj.expression.trim().length > 0;
    case "once": {
      const ts = firstNonEmptyString(obj.at, obj.runAt, obj.scheduledAt, obj.scheduledFor, obj.date);
      return Boolean(ts && !Number.isNaN(Date.parse(ts)));
    }
    case "daily":
      return hasValidTimeOrHourMinute(obj);
    case "weekly":
      return hasValidWeeklyDays(obj) && hasValidTimeOrHourMinute(obj);
    case "interval":
      return hasValidInterval(obj);
    default:
      return false;
  }
}

function isValidOpenBotAvatar(bytes: Uint8Array): { valid: boolean; reason?: string } {
  if (bytes.length > OPENBOT_MAX_AVATAR_BYTES) {
    return { valid: false, reason: `exceeds ${OPENBOT_MAX_AVATAR_BYTES} byte (512 KiB) limit` };
  }
  if (!isVerifiedBinaryRasterImage(bytes)) {
    return { valid: false, reason: "invalid image signature (requires PNG, JPEG, WebP, or GIF)" };
  }
  return { valid: true };
}

function resolveMemoryLimit(memoryLimit?: number): number {
  if (typeof memoryLimit === "number" && Number.isFinite(memoryLimit) && memoryLimit > 0) {
    return Math.floor(memoryLimit);
  }
  return OPENBOT_MAX_MEMORIES;
}

function toZipEntryValue(bytes: Uint8Array, executable: boolean): Uint8Array | [Uint8Array, ZipOptions] {
  return executable ? [bytes, { os: UNIX_ZIP_OS, attrs: UNIX_EXECUTABLE_ATTRS }] : bytes;
}

function readCanonicalAgentRecordBytes(bytes: Uint8Array | undefined): RawTransferAgent | null {
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<RawTransferAgent>;
    return parsed && typeof parsed.key === "string" && typeof parsed.name === "string"
      ? (parsed as RawTransferAgent)
      : null;
  } catch {
    return null;
  }
}

/** Says how many memories of the copy are only known with a part that OpenBot masked. */
function hiddenMemoryWarnings({ memories, archived }: MemorySet): string[] {
  const n =
    memories.filter((m) => m.hidden_by_openbot).length + archived.filter((text) => hasOpenBotMask(text)).length;
  if (n === 0) return [];
  return [
    n === 1
      ? '1 memory was read with a part hidden by OpenBot; it is restored as it was read, with "[redacted]" in that place.'
      : `${n} memories were read with a part hidden by OpenBot; they are restored as they were read, with "[redacted]" in those places.`,
  ];
}

/** Takes what only Arbory uses out of a record whose memories were read from the connection. */
function withoutConnectionMarks(record: RawTransferAgent, warnings: string[]): RawTransferAgent {
  if (record.arboryMemorySource !== OPENBOT_CONNECTION_SOURCE) return record;
  warnings.push(...hiddenMemoryWarnings(recordMemories(record as Record<string, unknown>)));
  const { arboryMemorySource: _source, ...rest } = record;
  return {
    ...rest,
    name: record.name,
    key: record.key,
    memories: (record.memories ?? []).map((memory) => {
      if (typeof memory === "string") return memory;
      const { hidden_by_openbot: _hidden, ...kept } = memory as RawTransferMemory & { hidden_by_openbot?: boolean };
      return kept;
    }),
  };
}

/** The memories of a copy of a folder whose memories were read from the connection, or null. */
function connectionMemoriesFromBytes(bytes: Uint8Array | undefined): MemorySet | null {
  const record = parseOpenBotRecord(bytes);
  if (record?.arboryMemorySource !== OPENBOT_CONNECTION_SOURCE || typeof record.name === "string") return null;
  return recordMemories(record);
}

/** Runtime paths of the Markdown that Arbory generates from the agent record. */
const RENDERED_RUNTIME_PATH_RE = /^agents\/[^/]+\/(?:identity|instructions|memories)\.md$/;

function renderedKind(entry: BundleFileEntry): RenderedKind | null {
  if (!RENDERED_RUNTIME_PATH_RE.test(entry.runtime_path)) return null;
  const kinds = Object.keys(RENDERED_PATHS) as RenderedKind[];
  return kinds.find((kind) => RENDERED_PATHS[kind] === entry.bundle_path) ?? null;
}

/** Says which parts of the export the secret scanner held back when this copy was made. */
function heldBackWarnings(manifest: BundleManifest, name: string): string[] {
  const held = manifest.skipped.filter((s) => s.reason === "secret_blocked").map((s) => s.path);
  const gone = "was held back as a possible secret and is not in this copy";
  const count = (pattern: RegExp, one: string, many: string) => {
    const n = held.filter((path) => pattern.test(path)).length;
    if (n === 0) return [];
    return [n === 1 ? `1 ${one} ${gone}.` : `${n} ${many} were held back as possible secrets and are not in this copy.`];
  };
  return [
    ...(held.includes("openbot/name")
      ? [`The agent name ${gone}. It is restored as "${name}"; rename the agent in OpenBot after the import.`]
      : []),
    ...["title", "description"].flatMap((field) =>
      held.includes(`openbot/${field}`) ? [`The agent ${field} ${gone}.`] : [],
    ),
    ...held.flatMap((path) => {
      const setting = /^openbot\/fields\/(.+)$/.exec(path)?.[1];
      if (!setting) return [];
      return [setting === "[redacted-key]" ? `An agent setting ${gone}.` : `The agent setting "${setting}" ${gone}.`];
    }),
    ...count(/^openbot\/(?:archived-)?memories\/\d+$/, "memory", "memories"),
    ...count(/^openbot\/(?:one-time-|webhook-)?routines\/\d+$/, "routine", "routines"),
  ];
}

/** Top-level factory so the returned closure never captures raw or rewritten SKILL.md buffers. */
function makeEnsureValidSkillMdTransform(fallbackSlug: string): (raw: Uint8Array) => Uint8Array {
  return (raw) => ensureValidSkillMd(raw, fallbackSlug).bytes ?? raw;
}

interface PlannedOpenBotEntry {
  name: string;
  executable: boolean;
  entry?: BundleFileEntry;
  bytes?: Uint8Array;
  transform?: (raw: Uint8Array) => Uint8Array;
}

function toPlannedOpenBotEntry(file: PlannedArchiveFile): PlannedOpenBotEntry {
  if (file.bytes) {
    return { name: file.target!, executable: file.executable, bytes: file.bytes };
  }
  return {
    name: file.target!,
    executable: file.executable,
    entry: file.entry,
    ...(file.transform ? { transform: file.transform } : {}),
  };
}

const AGENTS_MD_OPENING =
  "The text of each imported instruction file is below. The original files are in `imported/`.";
const AGENTS_MD_OPENING_POINTER_ONLY =
  "The original files from this import are in `imported/`.";
const AGENTS_MD_PART_SEP = "\n\n---\n\n";
const AGENTS_MD_SKIPPED_PREFIX =
  "These files are too long to be here. Read them in full before you start: ";
const AGENTS_MD_SKIPPED_FOLDER_LINE =
  "More than 20 files are too long to be here. Read the files in `imported/` in full before you start.";
const AGENTS_MD_MAX_LISTED_SKIPPED = 20;
const AGENTS_MD_HINT = "The full instructions are in AGENTS.md in the agent's folder.";

interface AgentsMdPart {
  slot: BundleFileEntry["slot"] | null;
  sourceLabel: string;
  rawLength: number;
  rendered: string;
  fileTarget: string | null;
  fileDisambiguated: boolean;
  savedFromUnsafe: boolean;
  mappingIndex: number | null;
  ensureFileTarget?: () => string;
}

function splitOpenBotSkills(allSkills: readonly string[]): {
  skills: string[];
  moreSkills?: string[];
} {
  const skills = allSkills.slice(0, OPENBOT_MAX_AGENT_SKILLS);
  const extra = allSkills.slice(OPENBOT_MAX_AGENT_SKILLS);
  return extra.length > 0 ? { skills, moreSkills: extra } : { skills };
}

function formatMoreSkillsWarning(moreSkills: readonly string[]): string {
  const names = moreSkills.map((p) => basename(p)).join(", ");
  return `${moreSkills.length} ${moreSkills.length === 1 ? "skill is" : "skills are"} in moreSkills: ${names}. An older OpenBot imports only the first ${OPENBOT_MAX_AGENT_SKILLS} skills.`;
}

function collectSkillCapLimitNotices(
  warnings: readonly string[],
  startIndex: number,
  limitNotices: string[],
): void {
  const needle = `at most ${OPENBOT_MAX_TOTAL_SKILLS} skills`;
  for (let i = startIndex; i < warnings.length; i++) {
    const w = warnings[i]!;
    if (w.includes(needle)) {
      limitNotices.push(w);
    }
  }
}

function buildAgentsMdContent(
  parts: readonly AgentsMdPart[],
  workspaceDir: string,
  overflowPath: string | null,
): { content: string; included: AgentsMdPart[]; skipped: AgentsMdPart[] } | null {
  if (parts.length === 0 && overflowPath === null) return null;

  const relPath = (target: string): string =>
    target.startsWith(`${workspaceDir}/`) ? target.slice(workspaceDir.length + 1) : target;

  const overflowLine = overflowPath
    ? `Memories over OpenBot's limit are in \`${relPath(overflowPath)}\`. OpenBot does not send that file by itself.`
    : null;

  const skippedLineLen = (skippedCount: number, pathsLen: number, forceFolder: boolean): number => {
    if (skippedCount === 0) return 0;
    if (forceFolder || skippedCount > AGENTS_MD_MAX_LISTED_SKIPPED) {
      return AGENTS_MD_SKIPPED_FOLDER_LINE.length;
    }
    return AGENTS_MD_SKIPPED_PREFIX.length + pathsLen + 1;
  };

  const headerLen = (
    includedCount: number,
    skippedCount: number,
    pathsLen: number,
    forceFolder: boolean,
  ): number => {
    let len = (includedCount > 0 ? AGENTS_MD_OPENING : AGENTS_MD_OPENING_POINTER_ONLY).length;
    if (overflowLine) len += 2 + overflowLine.length;
    const skipLen = skippedLineLen(skippedCount, pathsLen, forceFolder);
    if (skipLen > 0) len += 2 + skipLen;
    return len;
  };

  if (parts.length > 0) {
    let allBodyLen = 0;
    for (let i = 0; i < parts.length; i++) {
      allBodyLen += (i === 0 ? 0 : AGENTS_MD_PART_SEP.length) + parts[i]!.rendered.length;
    }
    if (headerLen(parts.length, 0, 0, false) + 2 + allBodyLen <= OPENBOT_MAX_AGENTS_MD) {
      const header = overflowLine ? `${AGENTS_MD_OPENING}\n\n${overflowLine}` : AGENTS_MD_OPENING;
      const body = parts.map((p) => p.rendered).join(AGENTS_MD_PART_SEP);
      return { content: `${header}\n\n${body}`, included: [...parts], skipped: [] };
    }
  }

  const included: AgentsMdPart[] = [];
  let includedBodyLen = 0;
  const skipped: AgentsMdPart[] = [];
  let skippedPathsLen = 0;
  let forceFolder = false;

  const addSkipped = (part: AgentsMdPart) => {
    if (!part.fileTarget && part.ensureFileTarget) {
      part.fileTarget = part.ensureFileTarget();
    }
    const labelLen = part.fileTarget ? relPath(part.fileTarget).length + 2 : 0;
    skippedPathsLen += (skipped.length === 0 ? 0 : 2) + labelLen;
    skipped.push(part);
    if (skipped.length <= AGENTS_MD_MAX_LISTED_SKIPPED) {
      const maxPtr =
        OPENBOT_MAX_AGENTS_MD -
        AGENTS_MD_OPENING_POINTER_ONLY.length -
        (overflowLine ? 2 + overflowLine.length : 0) -
        2;
      if (skippedLineLen(skipped.length, skippedPathsLen, false) > maxPtr) {
        forceFolder = true;
      }
    }
  };

  for (const part of parts) {
    const nextBodyLen =
      included.length === 0
        ? part.rendered.length
        : includedBodyLen + AGENTS_MD_PART_SEP.length + part.rendered.length;
    if (
      headerLen(included.length + 1, skipped.length, skippedPathsLen, forceFolder) + 2 + nextBodyLen <=
      OPENBOT_MAX_AGENTS_MD
    ) {
      included.push(part);
      includedBodyLen = nextBodyLen;
    } else {
      addSkipped(part);
    }
  }

  while (
    included.length > 0 &&
    headerLen(included.length, skipped.length, skippedPathsLen, forceFolder) + 2 + includedBodyLen >
      OPENBOT_MAX_AGENTS_MD
  ) {
    const last = included.pop()!;
    includedBodyLen =
      included.length === 0
        ? 0
        : includedBodyLen - AGENTS_MD_PART_SEP.length - last.rendered.length;
    addSkipped(last);
  }

  const headerLines = [included.length > 0 ? AGENTS_MD_OPENING : AGENTS_MD_OPENING_POINTER_ONLY];
  if (overflowLine) headerLines.push(overflowLine);
  if (skipped.length > 0) {
    if (forceFolder || skipped.length > AGENTS_MD_MAX_LISTED_SKIPPED) {
      headerLines.push(AGENTS_MD_SKIPPED_FOLDER_LINE);
    } else {
      const list = skipped.map((p) => `\`${relPath(p.fileTarget!)}\``).join(", ");
      headerLines.push(`${AGENTS_MD_SKIPPED_PREFIX}${list}.`);
    }
  }
  const header = headerLines.join("\n\n");
  const content =
    included.length > 0
      ? `${header}\n\n${included.map((p) => p.rendered).join(AGENTS_MD_PART_SEP)}`
      : header;

  return { content, included, skipped };
}

interface PlannedOpenBotZip {
  manifest: OpenBotTransferArchiveManifest;
  report: MigrationCompatibilityReport;
  entries: PlannedOpenBotEntry[];
  limitNotices: string[];
  list: MoveList;
}

export interface OpenBotZipStream {
  manifest: OpenBotTransferArchiveManifest;
  report: MigrationCompatibilityReport;
  limitNotices: string[];
  list: MoveList;
  /** The archive, in order. It can be read once. Throws when a file cannot be read or does not match its digest. */
  chunks: AsyncGenerator<Uint8Array, void, void>;
}

const JOB_LOSS_TEXT: Readonly<Record<string, string>> = {
  full_name: "full name (shortened to 80 characters)",
  delivery: "delivery target",
  own_model: "own model",
  private_notes: "private notes",
  tool_limits: "tool limits",
};

function skillFolderFromTarget(targetPath: string | null): string | undefined {
  if (!targetPath) return undefined;
  const keptIdx = targetPath.indexOf("/arbory-skills/");
  if (keptIdx >= 0) {
    const start = keptIdx + "/arbory-skills/".length;
    const end = targetPath.indexOf("/", start);
    if (end > start) return targetPath.slice(0, end);
    return undefined;
  }
  const skillsIdx = targetPath.indexOf("/skills/");
  if (skillsIdx >= 0) {
    const start = skillsIdx + "/skills/".length;
    const end = targetPath.indexOf("/", start);
    if (end > start) return targetPath.slice(0, end);
  }
  return undefined;
}

function openBotJobItemsFromOutcomes(
  outcomes: readonly JobConversionOutcome[],
  crossRuntime: boolean,
): MoveItem[] {
  const items: MoveItem[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "stays") {
      items.push({
        kind: "job",
        name: outcome.name,
        group: "stays_behind",
        reasons: ["job_not_supported"],
        notes: [`Stays behind: ${outcome.reason}.`],
        bundle_paths: [],
        job: {
          was_on: outcome.was_on,
          schedule: null,
          timezone: null,
          loses: [],
        },
      });
      continue;
    }
    const reasons: MoveReason[] = [];
    const notes: string[] = [];
    if (crossRuntime) {
      reasons.push("switched_off");
      notes.push("Comes along switched off.");
    } else if (outcome.was_on === null) {
      reasons.push("switched_off");
      notes.push("On or off state is unknown, so it is restored off.");
    }
    if (outcome.loses.includes("full_name")) {
      reasons.push("shortened");
    }
    if (outcome.loses.length > 0) {
      reasons.push("job_loses_settings");
      const lostText = outcome.loses.map((l) => JOB_LOSS_TEXT[l] ?? l).join(", ");
      const toolSuffix = outcome.loses.includes("tool_limits")
        ? " In OpenBot it can use all tools of the agent."
        : "";
      notes.push(`Comes along without: ${lostText}.${toolSuffix}`);
    }
    if (notes.length === 0) {
      notes.push("Comes along from the copy.");
    }
    items.push({
      kind: "job",
      name: outcome.name,
      group: reasons.length > 0 ? "changes" : "comes_along",
      reasons: [...new Set(reasons)],
      notes,
      bundle_paths: [],
      job: {
        was_on: outcome.was_on,
        schedule: outcome.schedule,
        timezone: outcome.timezone,
        loses: [...outcome.loses],
      },
    });
  }
  return items;
}

function openBotJobItemsFromRecord(
  originalRecord: RawTransferAgent,
  finalAgent: OpenBotTransferArchiveAgent,
  crossRuntime: boolean,
): MoveItem[] {
  const items: MoveItem[] = [];
  const collect = (field: "routines" | "oneTimeRoutines" | "webhookRoutines") => {
    const rawList = Array.isArray(originalRecord[field]) ? originalRecord[field]! : [];
    const finalList = Array.isArray(finalAgent[field]) ? (finalAgent[field] as Array<Record<string, unknown>>) : [];
    for (let i = 0; i < finalList.length; i++) {
      const f = finalList[i]!;
      const r = rawList[i] && typeof rawList[i] === "object" ? (rawList[i] as Record<string, unknown>) : undefined;
      const name = typeof f.name === "string" && f.name.trim() ? f.name.trim() : "(no name)";
      const wasOn = typeof r?.active === "boolean" ? r.active : null;
      const reasons: MoveReason[] = [];
      const notes: string[] = [];
      if (crossRuntime) {
        reasons.push("switched_off");
        notes.push("Comes along switched off.");
      } else if (wasOn === null) {
        reasons.push("switched_off");
        notes.push("On or off state is unknown, so it is restored off.");
      } else {
        notes.push("Restored from the OpenBot agent record.");
      }
      items.push({
        kind: "job",
        name,
        group: reasons.length > 0 ? "changes" : "comes_along",
        reasons,
        notes,
        bundle_paths: [],
        job: {
          was_on: wasOn,
          schedule: f.schedule ?? null,
          timezone: typeof f.timezone === "string" ? f.timezone : null,
          loses: [],
        },
      });
    }
  };
  collect("routines");
  collect("oneTimeRoutines");
  collect("webhookRoutines");
  return items;
}

function buildOpenBotCounts(
  packedEntries: readonly PlannedOpenBotEntry[],
  finalAgent: OpenBotTransferArchiveAgent,
  memoriesToFile: number,
  jobsStayBehind: number,
): MoveCounts {
  const routines = [
    ...(Array.isArray(finalAgent.routines) ? finalAgent.routines : []),
    ...(Array.isArray(finalAgent.oneTimeRoutines) ? finalAgent.oneTimeRoutines : []),
    ...(Array.isArray(finalAgent.webhookRoutines) ? finalAgent.webhookRoutines : []),
  ] as Array<Record<string, unknown>>;
  return {
    files: packedEntries.length,
    skills: Array.isArray(finalAgent.skills) ? finalAgent.skills.length : 0,
    more_skills: Array.isArray(finalAgent.moreSkills) ? finalAgent.moreSkills.length : 0,
    memories: Array.isArray(finalAgent.memories) ? finalAgent.memories.length : 0,
    memories_to_file: memoriesToFile,
    archived_memories: Array.isArray(finalAgent.archivedMemories) ? finalAgent.archivedMemories.length : 0,
    jobs: routines.length,
    jobs_on: routines.filter((r) => r.active === true).length,
    jobs_stay_behind: jobsStayBehind,
  };
}

interface MoveListContext {
  inputManifest: BundleManifest;
  leftOutEntries: readonly MoveLeftOutFact[];
  droppedAgentDetails: boolean;
  jobsStatus: MoveJobsStatus;
  extraFileFacts: readonly MoveFileFact[];
}

function resolveOpenClawReportUnrestorable(
  bundleManifest: BundleManifest,
  jobsStatus: MoveJobsStatus,
  jobsMoved: number,
  jobsStayed: number,
): UnrestorableEntry[] {
  if (bundleManifest.source.runtime !== "openclaw") {
    return bundleManifest.unrestorable;
  }
  const hasStoredEntry = bundleManifest.unrestorable.some((u) => u.category === "automations_and_cron");
  if (!hasStoredEntry && jobsStatus.status === "not_in_copy") {
    return bundleManifest.unrestorable;
  }
  const filtered = bundleManifest.unrestorable.filter((u) => u.category !== "automations_and_cron");
  let summary: string;
  if (jobsStatus.status === "read") {
    summary = `${jobsMoved} scheduled ${jobsMoved === 1 ? "job" : "jobs"} came along switched off; ${jobsStayed} stayed behind.`;
  } else if (jobsStatus.status === "left_out") {
    summary = "Scheduled jobs were left out of this copy (.arboryignore). This does not mean that there are none.";
  } else if (jobsStatus.status === "not_read") {
    summary = `Arbory could not read the scheduled jobs (${jobsStatus.reason ?? "unknown reason"}). This does not mean that there are none.`;
  } else {
    summary = "This copy was made before Arbory read scheduled jobs. This does not mean that there are none.";
  }
  return [...filtered, { category: "automations_and_cron", summary }];
}

/**
 * Restores an OpenBot agent from its canonical record into an `openbot-instance-transfer` archive.
 * `openbot-agent-import` v1 stores memories as plain strings, so it cannot hold inclusion,
 * archived memories or the separate routine kinds. Edits of the generated Markdown go into the
 * record; files keep their original archive paths; files read from the agent folder go into the
 * agent's workspace, and its skills into the archive's skills.
 */
function* planOpenBotTransferZip(
  bundleManifest: BundleManifest,
  originalRecord: RawTransferAgent,
  warnings: string[],
  leftOut: readonly MigrationMappingItem[],
  moveCtx: MoveListContext,
): FilePlanner<PlannedOpenBotZip> {
  const renderedEntries = bundleManifest.files.filter((entry) => renderedKind(entry) !== null);
  if (renderedEntries.length > 0) {
    yield { expect: renderedEntries };
  }
  const rendered: Partial<Record<RenderedKind, string>> = {};
  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (const entry of renderedEntries) {
    const kind = renderedKind(entry)!;
    const bytes = yield { read: entry };
    if (bytes) rendered[kind] = decoder.decode(bytes);
  }
  const edits = applyRenderedEdits(
    originalRecord,
    rendered,
    {
      // Only the export reader records the export's MCP server names, so it marks an export-built bundle.
      profileFilesExpected: Array.isArray(bundleManifest.agent.declared_mcp_servers),
      memoryFilePresent: bundleManifest.files.some((f) => f.bundle_path === RENDERED_PATHS.memory),
    },
  );
  warnings.push(...edits.warnings, ...heldBackWarnings(bundleManifest, edits.record.name));
  const record = withoutConnectionMarks(edits.record, warnings);

  const key = isValidOpenBotKey(record.key) ? record.key : toOpenBotKey(record.key);
  const sourcePrefix = `agents/${record.key}/`;
  const rekey = (path: string): string =>
    path.startsWith(sourcePrefix) ? `agents/${key}/${path.slice(sourcePrefix.length)}` : path;
  const declaredFiles = record.files ? rekey(record.files.replace(/\/+$/, "")) : null;
  const workspaceDir = declaredFiles ?? `agents/${key}/workspace`;
  const avatarSource = record.avatar ? record.avatar.replace(/^\/+/, "") : null;

  const mappings: MigrationMappingItem[] = [...leftOut];
  const fileFactMappings: Array<{
    entry: BundleFileEntry;
    mapping: MigrationMappingItem;
    file?: PlannedArchiveFile;
    editOutcome?: string;
    isRecord?: boolean;
    unsafeReason?: string | null;
  }> = [];
  const placed: Array<{ entry: BundleFileEntry; file: PlannedArchiveFile }> = [];
  let avatarFile: PlannedArchiveFile | null = null;

  // Files from the agent folder are newer than the export copy, so they are placed first.
  const isArchivePath = (entry: BundleFileEntry) => entry.runtime_path.startsWith("agents/");
  const ordered = [...bundleManifest.files].sort((a, b) => Number(isArchivePath(a)) - Number(isArchivePath(b)));

  for (const entry of ordered) {
    const map = (target: string | null, fidelity: MigrationMappingItem["fidelity"], note: string): MigrationMappingItem => {
      const m: MigrationMappingItem = { slot: entry.slot, source_path: entry.runtime_path, target_path: target, fidelity, note };
      mappings.push(m);
      return m;
    };
    const recordPath = `${OPENBOT_TRANSFER_MANIFEST}#agents[${key}]`;

    if (entry.bundle_path === "openbot/agent.json") {
      const m = map(recordPath, "exact", "Restored profile, memories, archived memories and routines from the agent record");
      fileFactMappings.push({ entry, mapping: m, isRecord: true });
      continue;
    }
    const kind = renderedKind(entry);
    if (kind) {
      const outcome = edits.outcomes[kind];
      let m: MigrationMappingItem;
      if (outcome === "applied") m = map(recordPath, "adapted", "The edited text was restored into the agent record");
      else if (outcome === "partly") m = map(recordPath, "lossy", "Only part of the edit fits the agent record");
      else if (outcome === "rejected") m = map(null, "omitted", "The edit was not applied; the original was kept");
      else m = map(recordPath, "adapted", "Rendering of the agent record; restored from the record");
      fileFactMappings.push({ entry, mapping: m, editOutcome: outcome });
      continue;
    }

    const isAvatar = avatarSource !== null && entry.runtime_path === avatarSource;
    const target =
      isArchivePath(entry) || isAvatar
        ? rekey(entry.runtime_path)
        : `${workspaceDir}/${entry.runtime_path}`;
    const unsafeReason = isUnsafeRelativePath(target) ? "unsafe path" : isOpenBotUnsafeArchivePath(target);
    const file: PlannedArchiveFile = {
      source: entry.runtime_path,
      target: unsafeReason ? null : target,
      entry,
      size: entry.bytes,
      sha256: entry.sha256,
      executable: entry.executable,
    };
    if (unsafeReason) {
      file.note = unsafeReason;
      warnings.push(`Omitted "${entry.runtime_path}" from the OpenBot archive (${unsafeReason}).`);
    }
    if (isAvatar) avatarFile = file;
    placed.push({ entry, file });
  }

  const warningsBeforeArrange = warnings.length;
  const limitNotices: string[] = [];
  const rawMoreSkills = Array.isArray(record.moreSkills)
    ? record.moreSkills.filter((s): s is string => typeof s === "string")
    : [];
  const allSkills = yield* arrangeArchiveFilesPlanner({
    files: placed.map((p) => p.file),
    agentKey: key,
    workspaceDir,
    listedSkills: [...(record.skills ?? []), ...rawMoreSkills].map(rekey),
    warnings,
    limitNotices,
  });
  collectSkillCapLimitNotices(warnings, warningsBeforeArrange, limitNotices);

  const plannedEntries: PlannedOpenBotEntry[] = [];
  for (const { entry, file } of placed) {
    if (file.target) {
      plannedEntries.push(toPlannedOpenBotEntry(file));
    }
    const restored = file.sameAs ?? file;
    const m: MigrationMappingItem = {
      slot: entry.slot,
      source_path: entry.runtime_path,
      target_path: restored.target,
      fidelity: !restored.target ? "omitted" : restored.note ? "adapted" : "exact",
      note: restored.note ?? "Restored file",
    };
    mappings.push(m);
    fileFactMappings.push({ entry, mapping: m, file });
  }

  const hasWorkspaceFiles = plannedEntries.some((e) => e.name.startsWith(`${workspaceDir}/`));
  const agent = completeTransferRecord(record, key, warnings) as unknown as OpenBotTransferArchiveAgent;
  const splitSkills = splitOpenBotSkills(allSkills);
  agent.skills = splitSkills.skills;
  if (splitSkills.moreSkills) {
    agent.moreSkills = splitSkills.moreSkills;
    const notice = formatMoreSkillsWarning(splitSkills.moreSkills);
    warnings.push(notice);
    if (!limitNotices.includes(notice)) limitNotices.push(notice);
  } else {
    delete agent.moreSkills;
  }
  agent.files = declaredFiles ?? (hasWorkspaceFiles ? workspaceDir : null);
  agent.avatar = avatarFile?.target ?? null;

  const packed = buildTransferArchivePlan(bundleManifest, agent, record.preferences, plannedEntries, warnings);
  const finalLimits = restoreAgentLimits(record.preferences, bundleManifest.source.runtime === "openbot");
  const extraNextSteps: string[] = [];
  const finalMovedAgent = packed.manifest.agents[0]!;
  const switchedOffCount =
    bundleManifest.source.runtime !== "openbot"
      ? (Array.isArray(finalMovedAgent.routines) ? finalMovedAgent.routines.length : 0) +
        (Array.isArray(finalMovedAgent.oneTimeRoutines) ? finalMovedAgent.oneTimeRoutines.length : 0) +
        (Array.isArray(finalMovedAgent.webhookRoutines) ? finalMovedAgent.webhookRoutines.length : 0)
      : 0;
  if (switchedOffCount > 0) {
    warnings.push(
      switchedOffCount === 1
        ? "1 job came along switched off."
        : `All ${switchedOffCount} jobs are switched off.`,
    );
    extraNextSteps.push(
      "First stop the jobs in the old agent, then switch on in OpenBot only the jobs that you want.",
    );
  }

  const fileFacts: MoveFileFact[] = [...moveCtx.extraFileFacts];
  for (const item of fileFactMappings) {
    const { entry, mapping, file, editOutcome, isRecord } = item;
    if (isRecord) {
      fileFacts.push({
        bundle_path: entry.bundle_path,
        mapping,
        kind: "file",
        reasons: [],
      });
      continue;
    }
    if (editOutcome !== undefined) {
      const reasons: MoveReason[] = [];
      if (editOutcome === "rejected") reasons.push("no_place");
      else if (editOutcome === "partly") reasons.push("too_long");
      fileFacts.push({
        bundle_path: entry.bundle_path,
        mapping,
        reasons,
      });
      continue;
    }
    const reasons: MoveReason[] = [];
    const notes: string[] = [];
    if (file) {
      if (file.sameAs) reasons.push("duplicate");
      if (!file.target && !file.sameAs) {
        if (file.note === "unsafe path") reasons.push("unsafe_name");
        else reasons.push("no_place");
      }
      if (file.nameShortened) reasons.push("shortened");
      if (file.descShortened) reasons.push("too_long");
      if (file.renamed) reasons.push("renamed");
      if (file.keptBecause) notes.push(file.keptBecause);
    }
    const skillFolder =
      (entry.slot === "skill" || entry.slot === "skill_learned")
        ? skillFolderFromTarget(mapping.target_path)
        : undefined;
    fileFacts.push({
      bundle_path: entry.bundle_path,
      mapping,
      reasons,
      ...(notes.length > 0 ? { notes } : {}),
      ...(file?.keptBecause ? { kept_because: file.keptBecause } : {}),
      ...(skillFolder ? { skill_folder: skillFolder } : {}),
    });
  }

  const recordHasModel =
    typeof record.provider === "string" &&
    record.provider.trim().length > 0 &&
    typeof record.model === "string" &&
    record.model.trim().length > 0;
  const list = buildMoveList(moveCtx.inputManifest, {
    target_runtime: "openbot",
    safe_manifest: bundleManifest,
    left_out: moveCtx.leftOutEntries,
    dropped_agent_details: moveCtx.droppedAgentDetails,
    jobs_status: moveCtx.jobsStatus,
    files: fileFacts,
    jobs: openBotJobItemsFromRecord(originalRecord, finalMovedAgent, bundleManifest.source.runtime !== "openbot"),
    settings: settingItems(bundleManifest.agent, {
      target: "openbot_record",
      source_runtime: bundleManifest.source.runtime,
      record_has_model: recordHasModel,
      filled_limits: limitFieldTexts(finalLimits.filled),
      include_access_limits: true,
      dropped_agent_details: moveCtx.droppedAgentDetails,
    }),
    counts: buildOpenBotCounts(packed.entries, finalMovedAgent, 0, 0),
  });

  return {
    ...packed,
    report: buildOpenBotImportReport(bundleManifest, mappings, warnings, extraNextSteps, {
      jobsStatus: moveCtx.jobsStatus,
      jobsMoved: switchedOffCount,
      jobsStayed: 0,
    }),
    limitNotices,
    list,
  };
}

/** Sets the agent's limits and appends the transfer manifest entry. */
function buildTransferArchivePlan(
  bundleManifest: BundleManifest,
  agent: OpenBotTransferArchiveAgent,
  storedLimits: unknown,
  entries: PlannedOpenBotEntry[],
  warnings: string[],
): { entries: PlannedOpenBotEntry[]; manifest: OpenBotTransferArchiveManifest } {
  // Jobs from another platform must never arrive switched on.
  const finalAgent = bundleManifest.source.runtime === "openbot" ? agent : switchOffRoutines(agent);
  // Only OpenBot can hide an agent, so a copy from another platform stays visible.
  const limits = restoreAgentLimits(storedLimits, bundleManifest.source.runtime === "openbot");
  finalAgent.preferences = limits.preferences;
  warnings.push(...describeRestoredLimits(finalAgent.name, limits, finalAgent.provider));

  const sourceVersion = bundleManifest.source.runtime_version;
  const manifest: OpenBotTransferArchiveManifest = {
    format: OPENBOT_TRANSFER_FORMAT,
    version: OPENBOT_TRANSFER_VERSION,
    source: {
      appVersion: sourceVersion && /^\d+\./.test(sourceVersion) ? sourceVersion : "0.94.0",
      exportedAt: new Date().toISOString(),
    },
    agents: [finalAgent],
    settings: null,
    shared: null,
    signedIn: [],
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n");
  const allEntries: PlannedOpenBotEntry[] = [
    ...entries,
    { name: OPENBOT_TRANSFER_MANIFEST, executable: false, bytes: manifestBytes },
  ];
  warnings.push(...describeArchiveNameClashes(allEntries.map((e) => e.name)));

  return { entries: allEntries, manifest };
}

/**
 * An archive holds every name as it is, so nothing is lost in the file itself. A computer that
 * ignores case or Unicode form (the default on macOS and Windows) can hold two of these names as one
 * file when OpenBot's import writes them out. The archive is not changed: only the person is told.
 */
export function describeArchiveNameClashes(names: readonly string[]): string[] {
  const unique = [...new Set(names)];
  const folded = unique.map(foldPath);
  const groups = new Map<string, string[]>();
  for (let i = 0; i < unique.length; i++) {
    const key = folded[i]!;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(unique[i]!);
  }
  const messages = [...groups.values()]
    .filter((g) => g.length > 1)
    .map(
      (g) =>
        `The archive holds ${g.map((n) => `"${n}"`).join(" and ")}. A computer that does not tell upper and lower case or Unicode forms apart (macOS and Windows by default) holds them as one file, so OpenBot's import there can keep only one of them. Rename one in the source agent before you import on such a computer.`,
    );
  // A file against a folder: `workspace/foo` and `workspace/Foo/a.md`. One name cannot be both.
  // Once a folder key is visited, every file in its group is reported together.
  const reportedFolders = new Set<string>();
  for (let i = 0; i < unique.length; i++) {
    const name = unique[i]!;
    const key = folded[i]!;
    for (let cut = key.indexOf("/"); cut >= 0; cut = key.indexOf("/", cut + 1)) {
      if (cut === 0) continue;
      const folderKey = key.slice(0, cut);
      if (reportedFolders.has(folderKey)) continue;
      const files = groups.get(folderKey);
      if (!files) continue;
      reportedFolders.add(folderKey);
      for (const file of files) {
        const sameCase = name.startsWith(`${file}/`);
        messages.push(
          `The archive holds "${file}" as a file and "${name}" in a folder of the same name` +
            (sameCase ? "" : " (they differ only in upper and lower case or in Unicode form)") +
            `. ${sameCase ? "No computer can hold both, so OpenBot's import can keep only one of them" : "A computer that does not tell these apart (macOS and Windows by default) cannot hold both, so OpenBot's import there can keep only one of them"}. Rename one in the source agent before you import.`,
        );
      }
    }
  }
  return messages.slice(0, 10);
}

function buildOpenBotImportReport(
  bundleManifest: BundleManifest,
  mappings: MigrationMappingItem[],
  warnings: string[],
  extraNextSteps: readonly string[] = [],
  jobsInfo?: { jobsStatus: MoveJobsStatus; jobsMoved: number; jobsStayed: number },
): MigrationCompatibilityReport {
  const baseUnrestorable = jobsInfo
    ? resolveOpenClawReportUnrestorable(
        bundleManifest,
        jobsInfo.jobsStatus,
        jobsInfo.jobsMoved,
        jobsInfo.jobsStayed,
      )
    : bundleManifest.unrestorable;
  return createMigrationReport({
    source_runtime: bundleManifest.source.runtime,
    target_runtime: "openbot",
    agent_uid: bundleManifest.agent_uid,
    agent_name: bundleManifest.agent.display_name,
    mappings,
    warnings,
    unrestorable: [
      ...baseUnrestorable,
      {
        category: "openbot_model_and_mcp_bindings",
        summary:
          "Model provider sign-ins and MCP server secrets are never exported; select the agent's model and reconnect MCP servers inside OpenBot after import.",
      },
    ],
    next_steps: [
      'In OpenBot, open Server settings > Transfer, choose "Import into this server" and select the generated .zip file.',
      "Review the imported agent preview, assign your preferred provider/model, and reconnect any MCP servers.",
      ...extraNextSteps,
    ],
  });
}

function routineMetadataToOpenClawJob(r: RoutineMetadata): Record<string, unknown> {
  const rawSched =
    r.schedule && typeof r.schedule === "object" && !Array.isArray(r.schedule)
      ? (r.schedule as Record<string, unknown>)
      : null;
  const kind = typeof rawSched?.kind === "string" ? rawSched.kind.trim() : "";
  let schedule: unknown = undefined;
  if (rawSched && (kind === "cron" || kind === "custom")) {
    const expr =
      typeof rawSched.expr === "string" && rawSched.expr.trim().length > 0
        ? rawSched.expr
        : typeof rawSched.expression === "string"
          ? rawSched.expression
          : "";
    schedule = { kind: "cron", expr, tz: r.timezone ?? null };
  } else if (rawSched && kind === "once") {
    const at = typeof rawSched.at === "string" ? rawSched.at : "";
    schedule = { kind: "at", at, ...(r.timezone !== undefined ? { tz: r.timezone } : {}) };
  } else if (rawSched) {
    schedule = rawSched;
  }
  return {
    name: r.name,
    kind: "prompt",
    instruction: r.instruction,
    enabled: Boolean(r.active),
    schedule,
    delivery: null,
    own_model: false,
    tool_limits: false,
    private_notes: false,
    condition: false,
    active_hours: false,
  };
}

function* planOpenBotZip(
  inputManifest: BundleManifest,
  options?: OpenBotImportOptions,
): FilePlanner<PlannedOpenBotZip> {
  // An export leaves them out and OpenBot's import refuses an agent that brings one.
  // Run on the full file list first so a quarantined `.openbot-managed.json` marker still excludes its skill.
  const { own, rest } = withoutOpenBotOwnSkills(inputManifest.files);
  const ownNonQuarantined = new Set<BundleFileEntry>();
  let anyOwnQuarantined = false;
  for (const entry of own) {
    if (entry.trust_state === "quarantined") anyOwnQuarantined = true;
    else ownNonQuarantined.add(entry);
  }
  const forSanitize =
    ownNonQuarantined.size === 0
      ? inputManifest
      : {
          ...inputManifest,
          files: anyOwnQuarantined
            ? inputManifest.files.filter((entry) => !ownNonQuarantined.has(entry))
            : rest,
        };
  const safe = withoutUntrustedFiles(forSanitize);
  const jobsEntry = safe.manifest.files.find(isOpenClawJobsFile);
  // Take the reserved jobs file out before either route runs so it never lands in a workspace.
  const bundleManifest: BundleManifest = jobsEntry
    ? { ...safe.manifest, files: safe.manifest.files.filter((f) => !isOpenClawJobsFile(f)) }
    : safe.manifest;
  const leftOut: MigrationMappingItem[] = [...safe.mappings];
  const extraFileFacts: MoveFileFact[] = [];
  for (const entry of own) {
    if (entry.trust_state === "quarantined") continue;
    const ownMapping: MigrationMappingItem = {
      slot: entry.slot,
      source_path: entry.runtime_path,
      target_path: null,
      fidelity: "omitted",
      note: "A skill of OpenBot itself; OpenBot installs it for every agent",
    };
    leftOut.push(ownMapping);
    extraFileFacts.push({
      bundle_path: entry.bundle_path,
      mapping: ownMapping,
      kind: "file",
      reasons: ["no_place"],
    });
  }

  const agentJsonEntry = bundleManifest.files.find((f) => f.bundle_path === "openbot/agent.json");
  let agentJsonBytes: Uint8Array | undefined;
  if (agentJsonEntry) {
    agentJsonBytes = yield { read: agentJsonEntry };
  }
  const canonical = readCanonicalAgentRecordBytes(agentJsonBytes);
  const fromConnection = canonical ? null : connectionMemoriesFromBytes(agentJsonBytes);
  const unreadableRecord = !canonical && !fromConnection && Boolean(agentJsonEntry);
  agentJsonBytes = undefined;

  if (canonical) {
    const transferWarnings = [...safe.warnings];
    const jobsStatus = resolveJobsStatus({
      input: inputManifest,
      jobsEntry: inputManifest.files.find(isOpenClawJobsFile),
      parsedOk: true,
      safeManifest: bundleManifest,
      droppedAgentDetails: safe.droppedAgentDetails,
    });
    if (jobsEntry) {
      const jobsMapping: MigrationMappingItem = {
        slot: jobsEntry.slot,
        source_path: jobsEntry.runtime_path,
        target_path: null,
        fidelity: "omitted",
        note:
          bundleManifest.source.runtime === "openclaw"
            ? "Not used because the copy holds an OpenBot agent record"
            : "Reserved OpenClaw scheduled jobs file; ignored for copies from another platform",
      };
      leftOut.push(jobsMapping);
      if (bundleManifest.source.runtime !== "openclaw") {
        extraFileFacts.push({
          bundle_path: jobsEntry.bundle_path,
          mapping: jobsMapping,
          kind: "file",
          reasons: ["no_place"],
        });
      }
      if (bundleManifest.source.runtime === "openclaw") {
        transferWarnings.push(
          "This copy holds both an OpenBot agent record and an OpenClaw scheduled jobs file; the separate jobs file was not added.",
        );
      }
    }
    const moveCtx: MoveListContext = {
      inputManifest,
      leftOutEntries: safe.leftOutEntries,
      droppedAgentDetails: safe.droppedAgentDetails,
      jobsStatus:
        bundleManifest.source.runtime === "openclaw" && jobsEntry
          ? { status: "left_out", reason: "Not used because the copy holds an OpenBot agent record." }
          : jobsStatus,
      extraFileFacts,
    };
    return yield* planOpenBotTransferZip(bundleManifest, canonical, transferWarnings, leftOut, moveCtx);
  }

  let parsedJobs: { jobs: unknown[] } | null = null;
  let unreadableJobs = false;
  if (jobsEntry) {
    if (bundleManifest.source.runtime === "openclaw") {
      const jobsBytes = yield { read: jobsEntry };
      parsedJobs = jobsBytes ? readOpenClawJobs(jobsBytes) : null;
      if (!parsedJobs) unreadableJobs = true;
    } else {
      const jobsMapping: MigrationMappingItem = {
        slot: jobsEntry.slot,
        source_path: jobsEntry.runtime_path,
        target_path: null,
        fidelity: "omitted",
        note: "Reserved OpenClaw scheduled jobs file; ignored for copies from another platform",
      };
      leftOut.push(jobsMapping);
      extraFileFacts.push({
        bundle_path: jobsEntry.bundle_path,
        mapping: jobsMapping,
        kind: "file",
        reasons: ["no_place"],
      });
    }
  }
  const jobsStatus = resolveJobsStatus({
    input: inputManifest,
    jobsEntry: inputManifest.files.find(isOpenClawJobsFile),
    parsedOk: parsedJobs !== null,
    safeManifest: bundleManifest,
    droppedAgentDetails: safe.droppedAgentDetails,
  });

  const key = toOpenBotKey(bundleManifest.agent.name || bundleManifest.agent.display_name);
  const memoryLimit = resolveMemoryLimit(options?.memoryLimit);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();

  const stagedFiles: PlannedArchiveFile[] = [];
  const mappings: MigrationMappingItem[] = [...leftOut];
  const fileFactList: Array<{
    entry: BundleFileEntry;
    mappingIndex: number;
    file?: PlannedArchiveFile;
    reasons: MoveReason[];
    kind?: MoveFileFact["kind"];
    notes?: string[];
    isSkill?: boolean;
  }> = [];
  const memoryStats = new Map<string, { total: number; split: number; to_file: number }>();
  const warnings: string[] = [...safe.warnings];
  const limitNotices: string[] = [];
  const addLimitNotice = (message: string) => {
    warnings.push(message);
    if (!limitNotices.includes(message)) limitNotices.push(message);
  };
  if (unreadableRecord) {
    warnings.push(
      "The agent record in this copy cannot be read. Archived memories, which memories are essential, and the end dates and run settings of routines are not restored.",
    );
    if (agentJsonEntry) {
      extraFileFacts.push({
        bundle_path: agentJsonEntry.bundle_path,
        mapping: {
          slot: agentJsonEntry.slot,
          source_path: agentJsonEntry.runtime_path,
          target_path: null,
          fidelity: "omitted",
          note: "The agent record in this copy cannot be read",
        },
        kind: "file",
        reasons: ["no_place"],
      });
    }
  }
  if (fromConnection && agentJsonEntry) {
    extraFileFacts.push({
      bundle_path: agentJsonEntry.bundle_path,
      mapping: {
        slot: agentJsonEntry.slot,
        source_path: agentJsonEntry.runtime_path,
        target_path: `openbot-transfer.json#agents[${toOpenBotKey(bundleManifest.agent.name || bundleManifest.agent.display_name)}].memories`,
        fidelity: "exact",
        note: "Memories read from the OpenBot connection",
      },
      kind: "memory",
      reasons: [],
    });
  }
  const mappedBundlePaths = new Set<string>();
  const usedFilesPaths = new Set<string>();
  const usedFilesNumbers = new NumberedNames();
  const usedSkillSlugs = new Set<string>();
  // Where OpenBot's `openbot-agent-import` puts such files, so that none becomes a live instruction file.
  const workspaceDir = `agents/${key}/workspace`;
  const filesDir = `${workspaceDir}/imported`;
  const agentsMdPath = `${workspaceDir}/AGENTS.md`;

  const stageEntry = (target: string, entry: BundleFileEntry, executable: boolean): PlannedArchiveFile => {
    const file: PlannedArchiveFile = {
      source: target,
      target,
      entry,
      size: entry.bytes,
      sha256: entry.sha256,
      executable,
    };
    stagedFiles.push(file);
    return file;
  };
  const stageRewritten = (
    target: string,
    entry: BundleFileEntry,
    rewrittenBytes: Uint8Array,
    transform: (raw: Uint8Array) => Uint8Array,
    executable: boolean,
  ): PlannedArchiveFile => {
    const file: PlannedArchiveFile = {
      source: target,
      target,
      entry,
      transform,
      size: rewrittenBytes.byteLength,
      sha256: sha256Hex(rewrittenBytes),
      executable,
    };
    stagedFiles.push(file);
    return file;
  };
  const stageGenerated = (target: string, bytes: Uint8Array, executable: boolean): PlannedArchiveFile => {
    const file: PlannedArchiveFile = {
      source: target,
      target,
      bytes,
      size: bytes.byteLength,
      sha256: sha256Hex(bytes),
      executable,
    };
    stagedFiles.push(file);
    return file;
  };

  // 1. Collect instructions, persona, and user_model text for workspace/AGENTS.md (originals kept under imported/)
  const descEntries = bundleManifest.files.filter(
    (entry) => entry.slot === "persona" || entry.slot === "instructions" || entry.slot === "user_model",
  );
  if (descEntries.length > 0) {
    yield { expect: descEntries };
  }
  const instructionParts: AgentsMdPart[] = [];
  const personaParts: AgentsMdPart[] = [];
  const userModelParts: AgentsMdPart[] = [];
  for (const entry of descEntries) {
    const bytes = yield { read: entry };
    if (!bytes) continue;
    mappedBundlePaths.add(entry.bundle_path);

    const rawText = decoder.decode(bytes);
    const text = stripLeadingYamlFrontmatter(rawText);

    const safeRel = isUnsafeRelativePath(entry.runtime_path)
      ? normalizeBundleRelativePath(entry.bundle_path)
      : normalizeBundleRelativePath(entry.runtime_path);
    const cleanRel = stripOpenBotFilesPrefix(safeRel);
    const preferredTarget = normalizeBundleRelativePath(`${filesDir}/${basename(cleanRel)}`);
    const fallbackTarget = normalizeBundleRelativePath(`${filesDir}/${cleanRel}`);
    const candidateTarget =
      usedFilesPaths.has(preferredTarget) && fallbackTarget !== preferredTarget
        ? fallbackTarget
        : preferredTarget;
    const unsafeReason = isOpenBotUnsafeArchivePath(candidateTarget);

    let fileTarget: string | null = null;
    let fileDisambiguated = false;
    let savedFromUnsafe = false;
    let stagedDescFile: PlannedArchiveFile | undefined;
    if (unsafeReason) {
      if (text) {
        const allocated = disambiguateFilePath(
          normalizeBundleRelativePath(`${filesDir}/instruction-text.md`),
          usedFilesPaths,
          usedFilesNumbers,
        );
        fileTarget = allocated.path;
        fileDisambiguated = allocated.disambiguated;
        savedFromUnsafe = true;
        stagedDescFile = stageGenerated(fileTarget, bytes, false);
        warnings.push(
          `Source path "${entry.runtime_path}" is unsafe for OpenBot (${unsafeReason}); saved its full text as "${fileTarget}".`,
        );
      } else {
        warnings.push(
          `Omitted "${entry.runtime_path}" from the OpenBot workspace (${unsafeReason}; rejected by OpenBot importer).`,
        );
      }
    } else {
      const allocated = disambiguateFilePath(candidateTarget, usedFilesPaths, usedFilesNumbers);
      fileTarget = allocated.path;
      fileDisambiguated = allocated.disambiguated;
      if (fileDisambiguated) {
        warnings.push(
          `File "${entry.runtime_path}" collided at "${candidateTarget}" and was disambiguated to "${fileTarget}".`,
        );
      }
      stagedDescFile = stageEntry(fileTarget, entry, false);
    }

    if (!text) {
      const idx = mappings.length;
      mappings.push({
        slot: entry.slot,
        source_path: entry.runtime_path,
        target_path: fileTarget,
        fidelity: fileTarget ? "adapted" : "omitted",
        note: fileTarget
          ? fileDisambiguated
            ? `Preserved empty Markdown file in the workspace (disambiguated to "${fileTarget}")`
            : "Preserved empty Markdown file in the workspace"
          : `Omitted unsafe OpenBot archive path (${unsafeReason})`,
      });
      fileFactList.push({
        entry,
        mappingIndex: idx,
        file: stagedDescFile,
        reasons: fileTarget ? ["empty"] : ["unsafe_name"],
      });
      continue;
    }

    const heading = basename(entry.runtime_path);
    const rendered = `## ${heading}\n\n${text}`;
    const mappingIndex = mappings.length;
    mappings.push({
      slot: entry.slot,
      source_path: entry.runtime_path,
      target_path: agentsMdPath,
      fidelity: "adapted",
      note: "Merged into workspace/AGENTS.md",
    });
    const descReasons: MoveReason[] = [];
    if (savedFromUnsafe) descReasons.push("unsafe_name");
    else if (fileDisambiguated) descReasons.push("renamed");
    fileFactList.push({
      entry,
      mappingIndex,
      file: stagedDescFile,
      reasons: descReasons,
    });
    const part: AgentsMdPart = {
      slot: entry.slot,
      sourceLabel: entry.runtime_path,
      rawLength: text.length,
      rendered,
      fileTarget,
      fileDisambiguated,
      savedFromUnsafe,
      mappingIndex,
    };
    if (entry.slot === "instructions") instructionParts.push(part);
    else if (entry.slot === "persona") personaParts.push(part);
    else userModelParts.push(part);
  }

  // 2. Distill curated memories + Buzz engrams into OpenBot `memories[]` strings (splitting long items)
  const memories: string[] = [];
  const overflowMemories: string[] = [];
  const overflowByFile: Array<{ path: string; count: number }> = [];
  const overflowMappingIndices: Array<{ index: number; count: number }> = [];
  let memoriesOverflowing = false;
  const stripOpenBotMemoryTags = bundleManifest.source.runtime === "openbot";
  const memEntriesToRead = bundleManifest.files.filter(
    (entry) =>
      !fromConnection &&
      !(fromConnection && entry.runtime_path.startsWith(OPENBOT_CONNECTION_PATH)) &&
      (entry.slot === "memory_curated" || entry.slot === "memory_engram"),
  );
  if (memEntriesToRead.length > 0) {
    yield { expect: memEntriesToRead };
  }
  for (const entry of bundleManifest.files) {
    // The record of the connection holds these memories already.
    if (fromConnection && entry.runtime_path.startsWith(OPENBOT_CONNECTION_PATH)) {
      mappedBundlePaths.add(entry.bundle_path);
      const idx = mappings.length;
      mappings.push({
        slot: entry.slot,
        source_path: entry.runtime_path,
        target_path: `openbot-transfer.json#agents[${key}].memories`,
        fidelity: "exact",
        note: "Restored the memories that were read from the OpenBot connection",
      });
      fileFactList.push({ entry, mappingIndex: idx, reasons: [] });
      continue;
    }
    if (entry.slot === "memory_curated" || entry.slot === "memory_engram") {
      mappedBundlePaths.add(entry.bundle_path);
      let extractedCount = 0;
      let splitCount = 0;
      let overflowCount = 0;
      if (!fromConnection) {
        const bytes = yield { read: entry };
        if (!bytes) continue;
        const text = decoder.decode(bytes);
        // With the live list, a memory file of the folder is only a file.
        for (const item of extractMemoryItems(text, { stripOpenBotTagPrefix: stripOpenBotMemoryTags })) {
          extractedCount++;
          if (memoriesOverflowing) {
            overflowMemories.push(item);
            overflowCount++;
            continue;
          }
          const parts = splitMemoryText(item, OPENBOT_MAX_MEMORY_TEXT);
          if (memories.length + parts.length > memoryLimit) {
            memoriesOverflowing = true;
            overflowMemories.push(item);
            overflowCount++;
            continue;
          }
          if (parts.length > 1) splitCount++;
          for (const part of parts) {
            memories.push(part);
          }
        }
        memoryStats.set(entry.bundle_path, {
          total: extractedCount,
          split: splitCount,
          to_file: overflowCount,
        });
      }
      if (overflowCount > 0) {
        overflowByFile.push({ path: entry.runtime_path, count: overflowCount });
        overflowMappingIndices.push({ index: mappings.length, count: overflowCount });
      }
      const memMappingIdx = mappings.length;
      mappings.push({
        slot: entry.slot,
        source_path: entry.runtime_path,
        target_path: `openbot-transfer.json#agents[${key}].memories`,
        fidelity: overflowCount > 0 ? "lossy" : "adapted",
        note:
          overflowCount > 0
            ? `${overflowCount} ${overflowCount === 1 ? "memory" : "memories"} did not fit in OpenBot's limit (${memoryLimit}) and moved to workspace/imported/memory/memories-over-the-limit.md`
            : splitCount > 0
              ? `Distilled into OpenBot memories[] (${splitCount} long ${splitCount === 1 ? "memory was" : "memories were"} split into parts; no text is lost)`
              : fromConnection
                ? "Kept as a file of the workspace"
                : `Distilled into ${extractedCount} OpenBot memory entries`,
      });
      const memReasons: MoveReason[] = [];
      if (splitCount > 0) memReasons.push("split");
      if (overflowCount > 0) memReasons.push("over_limit");
      if (fromConnection) memReasons.push("as_files");
      let stagedMemFile: PlannedArchiveFile | undefined;
      const safeRel = isUnsafeRelativePath(entry.runtime_path)
        ? normalizeBundleRelativePath(entry.bundle_path)
        : normalizeBundleRelativePath(entry.runtime_path);
      const cleanRel = stripOpenBotFilesPrefix(safeRel);
      const memSubPath = cleanRel.startsWith("memory/") ? cleanRel : `memory/${cleanRel}`;
      const preferredMemPath = normalizeBundleRelativePath(`${filesDir}/${memSubPath}`);
      if (!isOpenBotUnsafeArchivePath(cleanRel) && !isOpenBotUnsafeArchivePath(preferredMemPath)) {
        const allocated = disambiguateFilePath(preferredMemPath, usedFilesPaths, usedFilesNumbers);
        if (allocated.disambiguated) {
          warnings.push(
            `Memory file "${entry.runtime_path}" collided at "${preferredMemPath}" and was disambiguated to "${allocated.path}".`,
          );
        }
        stagedMemFile = stageEntry(allocated.path, entry, false);
      }
      fileFactList.push({
        entry,
        mappingIndex: memMappingIdx,
        file: stagedMemFile,
        reasons: memReasons,
      });
    } else if (entry.slot === "memory_daily") {
      mappedBundlePaths.add(entry.bundle_path);
      const safeRel = isUnsafeRelativePath(entry.runtime_path)
        ? normalizeBundleRelativePath(entry.bundle_path)
        : normalizeBundleRelativePath(entry.runtime_path);
      const cleanRel = stripOpenBotFilesPrefix(safeRel);
      const memSubPath = cleanRel.startsWith("memory/") ? cleanRel : `memory/${cleanRel}`;
      const preferredMemPath = normalizeBundleRelativePath(`${filesDir}/${memSubPath}`);
      const unsafeReason = isOpenBotUnsafeArchivePath(cleanRel) ?? isOpenBotUnsafeArchivePath(preferredMemPath);
      if (unsafeReason) {
        warnings.push(`Omitted "${entry.runtime_path}" from the OpenBot workspace (${unsafeReason}).`);
        const idx = mappings.length;
        mappings.push({
          slot: entry.slot,
          source_path: entry.runtime_path,
          target_path: null,
          fidelity: "omitted",
          note: `Omitted unsafe OpenBot archive path (${unsafeReason})`,
        });
        fileFactList.push({ entry, mappingIndex: idx, reasons: ["unsafe_name"] });
      } else {
        const allocated = disambiguateFilePath(preferredMemPath, usedFilesPaths, usedFilesNumbers);
        if (allocated.disambiguated) {
          warnings.push(
            `Daily memory file "${entry.runtime_path}" collided at "${preferredMemPath}" and was disambiguated to "${allocated.path}".`,
          );
        }
        const stagedDailyFile = stageEntry(allocated.path, entry, false);
        const idx = mappings.length;
        mappings.push({
          slot: entry.slot,
          source_path: entry.runtime_path,
          target_path: allocated.path,
          fidelity: "adapted",
          note: allocated.disambiguated
            ? `Preserved daily memory log in OpenBot agent workspace (disambiguated from "${preferredMemPath}" to "${allocated.path}")`
            : "Preserved daily memory log in OpenBot agent workspace",
        });
        const reasons: MoveReason[] = ["as_files"];
        if (allocated.disambiguated) reasons.push("renamed");
        fileFactList.push({ entry, mappingIndex: idx, file: stagedDailyFile, reasons });
      }
    }
  }

  // 3. Skills (grouped by source skill identity, normalized slug with collision disambiguation,
  //    SKILL.md frontmatter synthesized, 32-skill cap, executable bits preserved)
  interface PendingSkillFile {
    entry: BundleFileEntry;
    relInside: string;
  }
  interface PendingSkillGroup {
    slot: BundleFileEntry["slot"];
    rawSkillName: string;
    baseSlug: string;
    items: PendingSkillFile[];
  }
  const skillsBySource = new Map<string, PendingSkillGroup>();

  for (const entry of bundleManifest.files) {
    if (entry.slot !== "skill" && entry.slot !== "skill_learned") continue;
    mappedBundlePaths.add(entry.bundle_path);

    const { rawSkillName, baseSlug, relInside, sourceSkillDir } = resolveSkillRelativeLocation(
      entry.bundle_path,
      entry.skill_name,
    );

    const provisionalTargetPath = normalizeBundleRelativePath(`agents/${key}/skills/${baseSlug}/${relInside}`);
    const unsafeReason = isOpenBotUnsafeArchivePath(relInside) ?? isOpenBotUnsafeArchivePath(provisionalTargetPath);
    if (unsafeReason) {
      warnings.push(
        `Omitted skill file "${entry.runtime_path}" from OpenBot archive (${unsafeReason}; rejected by OpenBot importer).`,
      );
      const idx = mappings.length;
      mappings.push({
        slot: entry.slot,
        source_path: entry.runtime_path,
        target_path: null,
        fidelity: "omitted",
        note: `Omitted unsafe skill file (${unsafeReason})`,
      });
      fileFactList.push({ entry, mappingIndex: idx, reasons: ["unsafe_name"], kind: "file" });
      continue;
    }

    const sourceSkillKey = `${entry.slot}:${sourceSkillDir}:${rawSkillName}`;
    let group = skillsBySource.get(sourceSkillKey);
    if (!group) {
      group = { slot: entry.slot, rawSkillName, baseSlug, items: [] };
      skillsBySource.set(sourceSkillKey, group);
    }
    group.items.push({ entry, relInside });
  }

  // Process primary workspace skills (`slot: "skill"`) before `skill_learned` so workspace skills
  // retain the canonical slug and colliding learned skills get disambiguated (`-2`, `-3`, ...).
  const orderedSkillGroups = [...skillsBySource.values()].sort((a, b) => {
    if (a.slot === b.slot) return 0;
    return a.slot === "skill" ? -1 : 1;
  });

  const skillMdEntriesToRead: BundleFileEntry[] = [];
  for (const group of orderedSkillGroups) {
    for (const item of group.items) {
      if (item.relInside === "SKILL.md") skillMdEntriesToRead.push(item.entry);
    }
  }
  if (skillMdEntriesToRead.length > 0) {
    yield { expect: skillMdEntriesToRead };
  }

  const skillRoots: string[] = [];

  for (const group of orderedSkillGroups) {
    const { slug: finalSlug, disambiguated } = allocateUniqueSkillSlug(group.baseSlug, usedSkillSlugs);
    const skillDir = `agents/${key}/skills/${finalSlug}`;
    skillRoots.push(skillDir);
    if (disambiguated) {
      warnings.push(
        `Skill "${group.rawSkillName}" collided with existing slug "${group.baseSlug}" and was disambiguated to "${finalSlug}" (${skillDir}).`,
      );
    }

    let hasSkillMd = false;
    const usedSkillFiles = new Set<string>();
    const usedSkillFileNumbers = new NumberedNames();

    for (const item of group.items) {
      const preferredTargetPath = normalizeBundleRelativePath(`${skillDir}/${item.relInside}`);
      const allocatedTarget = disambiguateFilePath(preferredTargetPath, usedSkillFiles, usedSkillFileNumbers);
      const targetPath = allocatedTarget.path;
      const itemDisambiguated = disambiguated || allocatedTarget.disambiguated;
      if (allocatedTarget.disambiguated) {
        warnings.push(
          `Skill file "${item.entry.runtime_path}" collided at "${preferredTargetPath}" and was disambiguated to "${targetPath}".`,
        );
      }

      if (item.relInside === "SKILL.md") {
        hasSkillMd = true;
        const bytes = yield { read: item.entry };
        if (!bytes) continue;
        const checked = ensureValidSkillMd(bytes, finalSlug);
        if (checked.warning) {
          if (checked.shortened) addLimitNotice(checked.warning);
          else warnings.push(checked.warning);
        }
        const stagedSkillFile = checked.bytes
          ? stageRewritten(targetPath, item.entry, checked.bytes, makeEnsureValidSkillMdTransform(finalSlug), false)
          : stageEntry(targetPath, item.entry, false);
        const idx = mappings.length;
        mappings.push({
          slot: item.entry.slot,
          source_path: item.entry.runtime_path,
          target_path: targetPath,
          fidelity: itemDisambiguated || checked.synthesized ? "adapted" : "exact",
          note: itemDisambiguated
            ? `Packaged as OpenBot skill "${finalSlug}" (disambiguated from "${group.baseSlug}" to avoid collision)`
            : checked.synthesized
              ? "Packaged as OpenBot skill with synthesized SKILL.md frontmatter"
              : item.entry.slot === "skill_learned"
                ? "Agent-learned workshop skill packaged as portable OpenBot skill"
                : "Packaged as OpenBot skill",
        });
        const skillReasons: MoveReason[] = [];
        if (itemDisambiguated) skillReasons.push("renamed");
        if (checked.shortened) skillReasons.push("shortened");
        fileFactList.push({
          entry: item.entry,
          mappingIndex: idx,
          file: stagedSkillFile,
          reasons: skillReasons,
          isSkill: true,
        });
      } else {
        const executable = item.entry.executable || item.relInside.endsWith(".sh");
        const stagedSkillFile = stageEntry(targetPath, item.entry, executable);
        const idx = mappings.length;
        mappings.push({
          slot: item.entry.slot,
          source_path: item.entry.runtime_path,
          target_path: targetPath,
          fidelity: itemDisambiguated ? "adapted" : "exact",
          note: itemDisambiguated
            ? `Packaged as OpenBot skill "${finalSlug}" (disambiguated from "${group.baseSlug}" to avoid collision)`
            : item.entry.slot === "skill_learned"
              ? "Agent-learned workshop skill packaged as portable OpenBot skill"
              : "Packaged as OpenBot skill",
        });
        const skillReasons: MoveReason[] = [];
        if (itemDisambiguated) skillReasons.push("renamed");
        fileFactList.push({
          entry: item.entry,
          mappingIndex: idx,
          file: stagedSkillFile,
          reasons: skillReasons,
          isSkill: true,
        });
      }
    }

    if (!hasSkillMd) {
      const synthPath = normalizeBundleRelativePath(`${skillDir}/SKILL.md`);
      stageGenerated(
        synthPath,
        encoder.encode(
          `---\nname: ${formatYamlScalar(finalSlug.slice(0, OPENBOT_MAX_SKILL_NAME))}\ndescription: ${formatYamlScalar(`Imported skill ${finalSlug}`)}\n---\n`,
        ),
        false,
      );
      warnings.push(
        `Skill "${finalSlug}" was missing SKILL.md; synthesized minimal SKILL.md frontmatter for OpenBot compatibility.`,
      );
    }
  }

  // 4. Avatar (validated against PNG/JPEG/WebP/GIF magic bytes & <= 512 KiB)
  let avatarTarget: string | null = null;
  for (const entry of bundleManifest.files) {
    if (entry.slot !== "avatar") continue;
    mappedBundlePaths.add(entry.bundle_path);

    if (avatarTarget !== null) {
      const idx = mappings.length;
      mappings.push({
        slot: "avatar",
        source_path: entry.runtime_path,
        target_path: null,
        fidelity: "omitted",
        note: "Additional avatar omitted; OpenBot supports one avatar per agent",
      });
      fileFactList.push({ entry, mappingIndex: idx, reasons: ["duplicate"] });
      continue;
    }

    let avatarCheck: { valid: boolean; reason?: string };
    if (entry.bytes > OPENBOT_MAX_AVATAR_BYTES) {
      avatarCheck = { valid: false, reason: `exceeds ${OPENBOT_MAX_AVATAR_BYTES} byte (512 KiB) limit` };
    } else {
      const bytes = yield { read: entry };
      if (!bytes) continue;
      avatarCheck = isValidOpenBotAvatar(bytes);
    }
    if (!avatarCheck.valid) {
      warnings.push(
        `Skipped avatar "${entry.runtime_path}" (${avatarCheck.reason}); OpenBot requires valid PNG/JPEG/WebP/GIF <= 512 KiB.`,
      );
      const idx = mappings.length;
      mappings.push({
        slot: "avatar",
        source_path: entry.runtime_path,
        target_path: null,
        fidelity: "omitted",
        note: `Skipped invalid or oversized OpenBot avatar (${avatarCheck.reason})`,
      });
      fileFactList.push({
        entry,
        mappingIndex: idx,
        reasons: [entry.bytes > OPENBOT_MAX_AVATAR_BYTES ? "too_long" : "no_place"],
      });
      continue;
    }

    const ext = extname(entry.bundle_path) || ".png";
    avatarTarget = normalizeBundleRelativePath(`agents/${key}/avatar${ext}`);
    const stagedAvatar = stageEntry(avatarTarget, entry, false);
    const idx = mappings.length;
    mappings.push({
      slot: "avatar",
      source_path: entry.runtime_path,
      target_path: avatarTarget,
      fidelity: "exact",
      note: "Preserved agent avatar",
    });
    fileFactList.push({ entry, mappingIndex: idx, file: stagedAvatar, reasons: [] });
  }

  // 5. Preserve remaining safe entries (runtime_asset, identity, or unmapped slots) without double-nesting
  for (const entry of bundleManifest.files) {
    if (mappedBundlePaths.has(entry.bundle_path)) continue;
    if (entry.bundle_path === "openbot/agent.json") continue; // unreadable record: not a workspace file
    mappedBundlePaths.add(entry.bundle_path);

    const safeRel = isUnsafeRelativePath(entry.runtime_path)
      ? normalizeBundleRelativePath(entry.bundle_path)
      : normalizeBundleRelativePath(entry.runtime_path);
    const cleanRel = stripOpenBotFilesPrefix(safeRel);
    const candidateTarget = normalizeBundleRelativePath(`${filesDir}/${cleanRel}`);
    const fallbackClean = stripOpenBotFilesPrefix(normalizeBundleRelativePath(entry.bundle_path));
    const fallbackTarget = normalizeBundleRelativePath(`${filesDir}/${fallbackClean}`);
    const usedFallback = usedFilesPaths.has(candidateTarget) && fallbackTarget !== candidateTarget;
    const initialTarget = usedFallback ? fallbackTarget : candidateTarget;

    const unsafeReason = isOpenBotUnsafeArchivePath(cleanRel) ?? isOpenBotUnsafeArchivePath(initialTarget);
    if (unsafeReason) {
      warnings.push(
        `Omitted "${entry.runtime_path}" from the OpenBot workspace (${unsafeReason}; rejected by OpenBot importer).`,
      );
      const idx = mappings.length;
      mappings.push({
        slot: entry.slot,
        source_path: entry.runtime_path,
        target_path: null,
        fidelity: "omitted",
        note: `Omitted unsafe OpenBot archive path (${unsafeReason})`,
      });
      fileFactList.push({ entry, mappingIndex: idx, reasons: ["unsafe_name"] });
      continue;
    }

    const allocated = disambiguateFilePath(initialTarget, usedFilesPaths, usedFilesNumbers);
    if (usedFallback || allocated.disambiguated) {
      warnings.push(
        `File "${entry.runtime_path}" collided at "${candidateTarget}" and was disambiguated to "${allocated.path}".`,
      );
    }

    const stagedOther = stageEntry(allocated.path, entry, entry.executable);
    const idx = mappings.length;
    mappings.push({
      slot: entry.slot,
      source_path: entry.runtime_path,
      target_path: allocated.path,
      fidelity: "adapted",
      note:
        usedFallback || allocated.disambiguated
          ? `Preserved ${entry.slot === "runtime_asset" ? "runtime asset" : `${entry.slot} file`} under OpenBot agent workspace (disambiguated from "${candidateTarget}" to "${allocated.path}")`
          : entry.slot === "runtime_asset"
            ? "Preserved runtime asset under OpenBot agent workspace"
            : `Preserved ${entry.slot} file under OpenBot agent workspace`,
    });
    const reasons: MoveReason[] = ["as_files"];
    if (usedFallback || allocated.disambiguated) reasons.push("renamed");
    fileFactList.push({ entry, mappingIndex: idx, file: stagedOther, reasons });
  }

  // 5b. Allocate overflow memories file after all source files are allocated, then build workspace/AGENTS.md and description
  let overflowPath: string | null = null;
  if (overflowMemories.length > 0) {
    const allocated = disambiguateFilePath(
      normalizeBundleRelativePath(`${filesDir}/memory/memories-over-the-limit.md`),
      usedFilesPaths,
      usedFilesNumbers,
    );
    overflowPath = allocated.path;
    const overflowMd = `# Memories over OpenBot's limit\n\n${overflowMemories.map((m) => `- ${m}`).join("\n")}\n`;
    stageGenerated(overflowPath, encoder.encode(overflowMd), false);
    const overflowRel = overflowPath.slice(`${workspaceDir}/`.length);
    const byFile = overflowByFile.map((f) => `${f.path} (${f.count})`).join(", ");
    addLimitNotice(
      `${overflowMemories.length} ${overflowMemories.length === 1 ? "memory does" : "memories do"} not fit in OpenBot's limit (${memoryLimit}). They are in ${overflowRel}, from: ${byFile}. OpenBot does not send that file by itself.`,
    );
    for (const item of overflowMappingIndices) {
      mappings[item.index] = {
        ...mappings[item.index]!,
        note: `${item.count} ${item.count === 1 ? "memory" : "memories"} did not fit in OpenBot's limit (${memoryLimit}) and moved to ${overflowRel}`,
      };
    }
  }

  const orderedParts: AgentsMdPart[] = [...instructionParts, ...personaParts, ...userModelParts];
  const baseDesc = stripLeadingYamlFrontmatter(bundleManifest.agent.description ?? "");
  const fallbackBase = `Imported agent ${bundleManifest.agent.display_name}`;
  const hasOtherAgentsContent = orderedParts.length > 0 || overflowPath !== null;
  let movedDescriptionToAgentsMd = false;
  if (baseDesc) {
    const fitsDesc = hasOtherAgentsContent
      ? baseDesc.length + 2 + AGENTS_MD_HINT.length <= OPENBOT_MAX_AGENT_DESCRIPTION
      : baseDesc.length <= OPENBOT_MAX_AGENT_DESCRIPTION;
    if (!fitsDesc) {
      movedDescriptionToAgentsMd = true;
      orderedParts.push({
        slot: null,
        sourceLabel: "Description",
        rawLength: baseDesc.length,
        rendered: `## Description\n\n${baseDesc}`,
        fileTarget: null,
        fileDisambiguated: false,
        savedFromUnsafe: false,
        mappingIndex: null,
        ensureFileTarget: () => {
          const allocated = disambiguateFilePath(
            normalizeBundleRelativePath(`${filesDir}/description.md`),
            usedFilesPaths,
            usedFilesNumbers,
          );
          stageGenerated(allocated.path, encoder.encode(baseDesc), false);
          return allocated.path;
        },
      });
    }
  }

  const agentsMd = buildAgentsMdContent(orderedParts, workspaceDir, overflowPath);
  const skippedDescMappings = new Set<number>();
  if (agentsMd) {
    stageGenerated(agentsMdPath, encoder.encode(agentsMd.content), false);
    for (const part of agentsMd.included) {
      if (part.mappingIndex === null) continue;
      mappings[part.mappingIndex] = {
        ...mappings[part.mappingIndex]!,
        target_path: agentsMdPath,
        fidelity: "adapted",
        note: part.savedFromUnsafe
          ? `Merged into workspace/AGENTS.md (source path was unsafe; full text saved as "${part.fileTarget}")`
          : part.fileTarget
            ? part.fileDisambiguated
              ? `Merged into workspace/AGENTS.md (original file preserved as "${part.fileTarget}")`
              : "Merged into workspace/AGENTS.md (original file preserved under imported/)"
            : "Merged into workspace/AGENTS.md",
      };
    }
    for (const part of agentsMd.skipped) {
      const rel = part.fileTarget!.startsWith(`${workspaceDir}/`)
        ? part.fileTarget!.slice(workspaceDir.length + 1)
        : part.fileTarget!;
      addLimitNotice(
        `File "${part.sourceLabel}" (${part.rawLength} characters) does not fit in AGENTS.md (limit ${OPENBOT_MAX_AGENTS_MD}). It is in ${rel}. OpenBot does not send it by itself.`,
      );
      if (part.mappingIndex === null) continue;
      skippedDescMappings.add(part.mappingIndex);
      mappings[part.mappingIndex] = {
        ...mappings[part.mappingIndex]!,
        target_path: part.fileTarget,
        fidelity: "lossy",
        note: `Too long for workspace/AGENTS.md (limit ${OPENBOT_MAX_AGENTS_MD} characters); kept in ${rel}. OpenBot does not send it by itself.`,
      };
    }
  }

  let description: string;
  if (agentsMd) {
    if (baseDesc && !movedDescriptionToAgentsMd) {
      description = `${baseDesc}\n\n${AGENTS_MD_HINT}`;
    } else {
      const suffix = `.\n\n${AGENTS_MD_HINT}`;
      const room = OPENBOT_MAX_AGENT_DESCRIPTION - suffix.length;
      description = `${sliceUtf16Safe(fallbackBase, room)}${suffix}`;
    }
  } else {
    description = baseDesc || sliceUtf16Safe(fallbackBase, OPENBOT_MAX_AGENT_DESCRIPTION);
  }

  // 6. Routines
  const rawRoutines = bundleManifest.agent.routines_metadata ?? [];
  let routines: RawTransferRoutine[] = [];
  let oneTimeRoutines: RawTransferRoutine[] = [];
  const extraNextSteps: string[] = [];
  let jobItems: MoveItem[] = [];
  let jobsStayBehindCount = 0;

  if (bundleManifest.source.runtime === "openbot") {
    let droppedExtraRoutines = 0;
    const outcomes: JobConversionOutcome[] = [];

    for (const r of rawRoutines) {
      const rawName = (r.name ?? "").trim() || "(no name)";
      const trimmedName = (r.name ?? "").trim();
      const trimmedInstruction = (r.instruction ?? "").trim();
      const wasOn = typeof r.active === "boolean" ? r.active : null;
      if (!trimmedName || !trimmedInstruction) {
        warnings.push(`Skipped routine "${r.name || "(unnamed)"}" because its name or instruction is empty.`);
        outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason: "its name or instruction is empty" });
        jobsStayBehindCount++;
        continue;
      }

      const schedResult = normalizeRoutineSchedule(r.schedule);
      if (!schedResult.schedule) {
        warnings.push(`Skipped routine "${trimmedName}" (${schedResult.note ?? "invalid schedule"}).`);
        outcomes.push({ status: "stays", name: trimmedName, was_on: wasOn, reason: schedResult.note ?? "invalid schedule" });
        jobsStayBehindCount++;
        continue;
      }

      if (routines.length >= OPENBOT_MAX_ROUTINES) {
        droppedExtraRoutines++;
        outcomes.push({
          status: "stays",
          name: trimmedName,
          was_on: wasOn,
          reason: `OpenBot takes at most ${OPENBOT_MAX_ROUTINES} jobs per agent`,
        });
        jobsStayBehindCount++;
        continue;
      }

      const loses: Array<"full_name"> = [];
      let finalName = trimmedName;
      if (finalName.length > OPENBOT_MAX_ROUTINE_NAME) {
        finalName = finalName.slice(0, OPENBOT_MAX_ROUTINE_NAME);
        loses.push("full_name");
        warnings.push(
          `Routine "${trimmedName.slice(0, 32)}..." name exceeded OpenBot limit (${OPENBOT_MAX_ROUTINE_NAME} chars) and was truncated (lossy).`,
        );
      }

      let finalInstruction = trimmedInstruction;
      if (finalInstruction.length > OPENBOT_MAX_ROUTINE_INSTRUCTION) {
        finalInstruction = finalInstruction.slice(0, OPENBOT_MAX_ROUTINE_INSTRUCTION);
        warnings.push(
          `Routine "${finalName}" instruction exceeded OpenBot limit (${OPENBOT_MAX_ROUTINE_INSTRUCTION} chars) and was truncated (lossy).`,
        );
      }

      routines.push({
        name: finalName,
        instruction: finalInstruction,
        // Kept as it is: `completeTransferRecord` switches a routine without one off, and says so.
        active: r.active as boolean,
        timezone: r.timezone ?? null,
        schedule: schedResult.schedule,
      });
      outcomes.push({
        status: "moved",
        name: finalName,
        original_name: trimmedName,
        schedule: schedResult.schedule,
        timezone: r.timezone ?? "",
        was_on: wasOn,
        loses,
      });
    }

    if (droppedExtraRoutines > 0) {
      warnings.push(
        `Agent exceeded OpenBot routine limit (${OPENBOT_MAX_ROUTINES}); omitted ${droppedExtraRoutines} extra routine(s).`,
      );
    }
    jobItems = openBotJobItemsFromOutcomes(outcomes, false);
  } else {
    const metadataJobs = rawRoutines.map(routineMetadataToOpenClawJob);
    const fileJobs = parsedJobs?.jobs ?? [];
    const converted = convertJobs([...metadataJobs, ...fileJobs], options?.now ?? new Date());
    routines = converted.routines;
    oneTimeRoutines = converted.oneTimeRoutines;
    jobsStayBehindCount = converted.staysBehind.length;
    jobItems = openBotJobItemsFromOutcomes(converted.outcomes, true);

    for (const item of converted.staysBehind) {
      warnings.push(`Job ${formatJobName(item.name)} stays behind: ${item.reason}.`);
    }
    warnings.push(...converted.notes);

    const movedCount = routines.length + oneTimeRoutines.length;
    if (movedCount > 0) {
      warnings.push(
        movedCount === 1
          ? "1 job came along switched off."
          : `All ${movedCount} jobs are switched off.`,
      );
      extraNextSteps.push(
        "First stop the jobs in the old agent, then switch on in OpenBot only the jobs that you want.",
      );
    }

    if (jobsEntry && bundleManifest.source.runtime === "openclaw") {
      if (unreadableJobs) {
        const msg = "Arbory could not read the scheduled jobs in this copy, so no job came along.";
        warnings.push(msg);
        mappings.push({
          slot: jobsEntry.slot,
          source_path: jobsEntry.runtime_path,
          target_path: null,
          fidelity: "omitted",
          note: msg,
        });
      } else if (parsedJobs) {
        if (parsedJobs.jobs.length === 0) {
          mappings.push({
            slot: jobsEntry.slot,
            source_path: jobsEntry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "No scheduled job was in the file.",
          });
        } else if (movedCount === 0) {
          mappings.push({
            slot: jobsEntry.slot,
            source_path: jobsEntry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "No scheduled job came along.",
          });
        } else if (converted.staysBehind.length === 0) {
          mappings.push({
            slot: jobsEntry.slot,
            source_path: jobsEntry.runtime_path,
            target_path: `openbot-transfer.json#agents[${key}].routines`,
            fidelity: "adapted",
            note: "All scheduled jobs came along switched off.",
          });
        } else {
          mappings.push({
            slot: jobsEntry.slot,
            source_path: jobsEntry.runtime_path,
            target_path: `openbot-transfer.json#agents[${key}].routines`,
            fidelity: "lossy",
            note: "Some scheduled jobs stayed behind; the ones that came along are switched off.",
          });
        }
      }
    }
  }

  // The same rules as for a restore from a record: unique skill names that OpenBot accepts.
  const warningsBeforeArrange = warnings.length;
  const allSkills = yield* arrangeArchiveFilesPlanner({
    files: stagedFiles,
    agentKey: key,
    workspaceDir,
    listedSkills: skillRoots,
    warnings,
    limitNotices,
  });
  collectSkillCapLimitNotices(warnings, warningsBeforeArrange, limitNotices);
  const { skills, moreSkills } = splitOpenBotSkills(allSkills);
  if (moreSkills) {
    addLimitNotice(formatMoreSkillsWarning(moreSkills));
  }
  const moved = new Map(stagedFiles.map((file) => [file.source, (file.sameAs ?? file).target]));
  const plannedEntries: PlannedOpenBotEntry[] = stagedFiles.flatMap((file) =>
    file.target ? [toPlannedOpenBotEntry(file)] : [],
  );

  const packedSkillSet = new Set(allSkills.map((r) => `${r.replace(/\/+$/, "")}/`));
  const execSkills = new Set<string>();
  const skillsPrefix = `agents/${key}/skills/`;
  for (const entry of plannedEntries) {
    if (!entry.executable || !entry.name.startsWith(skillsPrefix)) continue;
    const rest = entry.name.slice(skillsPrefix.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) continue;
    const skillSlug = rest.slice(0, slash);
    if (packedSkillSet.has(`${skillsPrefix}${skillSlug}/`)) {
      execSkills.add(skillSlug);
    }
  }
  if (execSkills.size > 0) {
    warnings.push(
      `OpenBot can remove the executable mark from scripts when it imports a skill. Affected skills: ${[...execSkills].join(", ")}. Run "chmod +x" on the script after import, or start it with its interpreter.`,
    );
  }

  const rawDisplayName = bundleManifest.agent.display_name.trim();
  const finalName = sliceUtf16Safe(rawDisplayName, OPENBOT_MAX_AGENT_NAME) || key;
  if (rawDisplayName.length > OPENBOT_MAX_AGENT_NAME) {
    addLimitNotice(
      `Agent name "${rawDisplayName}" (${rawDisplayName.length} characters) is longer than OpenBot's limit (${OPENBOT_MAX_AGENT_NAME}). Shortened to "${finalName}".`,
    );
  }
  const rawTitle = bundleManifest.agent.title ?? bundleManifest.agent.theme ?? "";
  const finalTitle = sliceUtf16Safe(rawTitle, OPENBOT_MAX_AGENT_TITLE);
  if (rawTitle.length > OPENBOT_MAX_AGENT_TITLE) {
    addLimitNotice(
      `Agent title "${rawTitle}" (${rawTitle.length} characters) is longer than OpenBot's limit (${OPENBOT_MAX_AGENT_TITLE}). Shortened to "${finalTitle}".`,
    );
  }

  const record: RawTransferAgent = {
    key,
    name: finalName,
    title: finalTitle,
    description,
    avatar: avatarTarget,
    skills,
    ...(moreSkills ? { moreSkills } : {}),
    files: plannedEntries.some((e) => e.name.startsWith(`${workspaceDir}/`)) ? workspaceDir : null,
    routines: routines.map((routine) => ({ ...routine })),
    ...(oneTimeRoutines.length > 0
      ? { oneTimeRoutines: oneTimeRoutines.map((routine) => ({ ...routine })) }
      : {}),
    memories: fromConnection
      ? fromConnection.memories.map(({ hidden_by_openbot: _hidden, ...memory }) => memory)
      : memories,
    ...(fromConnection && fromConnection.archived.length > 0 ? { archivedMemories: fromConnection.archived } : {}),
  };
  if (fromConnection) warnings.push(...hiddenMemoryWarnings(fromConnection));
  const agent = completeTransferRecord(record, key, warnings) as unknown as OpenBotTransferArchiveAgent;
  const archive = buildTransferArchivePlan(bundleManifest, agent, undefined, plannedEntries, warnings);
  const placed = mappings.map((m) => {
    const target = m.target_path ? moved.get(m.target_path) : undefined;
    return target === undefined ? m : { ...m, target_path: target };
  });

  const fileFacts: MoveFileFact[] = [...extraFileFacts];
  for (const item of fileFactList) {
    const mapping = placed[item.mappingIndex]!;
    const reasons: MoveReason[] = [...item.reasons];
    if (skippedDescMappings.has(item.mappingIndex) && !reasons.includes("too_long")) {
      reasons.push("too_long");
    }
    const f = item.file;
    const notes: string[] = item.notes ? [...item.notes] : [];
    if (f) {
      if (f.sameAs && !reasons.includes("duplicate")) reasons.push("duplicate");
      if (!f.target && !f.sameAs && mapping.target_path === null && !reasons.includes("no_place")) {
        reasons.push(f.note === "unsafe path" ? "unsafe_name" : "no_place");
      }
      if (f.nameShortened && !reasons.includes("shortened")) reasons.push("shortened");
      if (f.descShortened && !reasons.includes("too_long")) reasons.push("too_long");
      if (f.renamed && !reasons.includes("renamed")) reasons.push("renamed");
      if (f.keptBecause && !notes.includes(f.keptBecause)) notes.push(f.keptBecause);
    }
    const skillFolder = item.isSkill ? skillFolderFromTarget(mapping.target_path) : undefined;
    fileFacts.push({
      bundle_path: item.entry.bundle_path,
      mapping,
      ...(item.kind ? { kind: item.kind } : {}),
      reasons,
      ...(notes.length > 0 ? { notes } : {}),
      ...(f?.keptBecause ? { kept_because: f.keptBecause } : {}),
      ...(skillFolder ? { skill_folder: skillFolder } : {}),
    });
  }

  const finalAgent = archive.manifest.agents[0]!;
  const filledLimits = restoreAgentLimits(undefined, bundleManifest.source.runtime === "openbot").filled;
  const jobsMovedCount = routines.length + oneTimeRoutines.length;
  const list = buildMoveList(inputManifest, {
    target_runtime: "openbot",
    safe_manifest: bundleManifest,
    left_out: safe.leftOutEntries,
    dropped_agent_details: safe.droppedAgentDetails,
    jobs_status: jobsStatus,
    files: fileFacts,
    jobs: jobItems,
    settings: settingItems(bundleManifest.agent, {
      target: "openbot_convert",
      source_runtime: bundleManifest.source.runtime,
      name_shortened: rawDisplayName.length > OPENBOT_MAX_AGENT_NAME,
      title_shortened: rawTitle.length > OPENBOT_MAX_AGENT_TITLE,
      description_moved: movedDescriptionToAgentsMd,
      filled_limits: limitFieldTexts(filledLimits),
      include_access_limits: true,
      dropped_agent_details: safe.droppedAgentDetails,
    }),
    memories: memoryStats,
    counts: buildOpenBotCounts(archive.entries, finalAgent, overflowMemories.length, jobsStayBehindCount),
  });

  return {
    ...archive,
    report: buildOpenBotImportReport(bundleManifest, placed, warnings, extraNextSteps, {
      jobsStatus,
      jobsMoved: jobsMovedCount,
      jobsStayed: jobsStayBehindCount,
    }),
    limitNotices,
    list,
  };
}

/**
 * Converts ANY verified arbory-bundle v0.1 (from OpenClaw, Buzz, or OpenBot) into an
 * `openbot-instance-transfer` archive: OpenBot's Transfer import is the one that applies the limits
 * of an agent, which `openbot-agent-import` cannot hold.
 */
export function importBundleToOpenBotZip(
  input: BundlePayload,
  options?: OpenBotImportOptions,
): OpenBotImportResult {
  const check = verifyBundlePayload(input);
  if (!check.valid) {
    throw new Error(`Refusing to import invalid bundle: ${check.errors.join("; ")}`);
  }
  const plan = runPlannerSync(planOpenBotZip(input.manifest, options), input);
  const packed: Record<string, Uint8Array | [Uint8Array, ZipOptions]> = {};
  for (const item of plan.entries) {
    let bytes: Uint8Array | undefined;
    if (item.bytes) {
      bytes = item.bytes;
    } else if (item.entry) {
      const raw = input.blobs.get(item.entry.bundle_path);
      if (raw) bytes = item.transform ? item.transform(raw) : raw;
    }
    if (!bytes) {
      throw new Error(`Missing blob for declared file: ${item.entry?.bundle_path ?? item.name}`);
    }
    packed[item.name] = toZipEntryValue(bytes, item.executable);
  }
  return {
    zipBytes: zipSync(packed, { level: 6 }),
    manifest: plan.manifest,
    report: plan.report,
    limitNotices: plan.limitNotices,
    list: plan.list,
  };
}

/**
 * Runs the OpenBot planner and returns the move list without producing an archive.
 */
export async function listOpenBotMove(
  source: BundleSource,
  options?: OpenBotImportOptions & BundleReadOptions,
): Promise<MoveList> {
  const check = verifyBundleManifest(source.manifest);
  if (!check.valid) {
    throw new Error(`Refusing to import invalid bundle: ${check.errors.join("; ")}`);
  }
  const reader = new BundleReader(source, options);
  try {
    const plan = await runPlanner(planOpenBotZip(source.manifest, options), reader);
    return plan.list;
  } finally {
    await reader.close();
  }
}

/**
 * Streaming version of `importBundleToOpenBotZip`. Reads files on demand through `BundleReader`,
 * checks byte length and SHA-256 on every read, and yields ZIP chunks holding at most one entry
 * (plus bounded read-ahead) in memory at a time.
 */
export async function streamOpenBotZip(
  source: BundleSource,
  options?: OpenBotImportOptions & BundleReadOptions,
): Promise<OpenBotZipStream> {
  const check = verifyBundleManifest(source.manifest);
  if (!check.valid) {
    throw new Error(`Refusing to import invalid bundle: ${check.errors.join("; ")}`);
  }

  const reader = new BundleReader(source, options);
  let plan: PlannedOpenBotZip;
  try {
    plan = await runPlanner(planOpenBotZip(source.manifest, options), reader);
  } catch (err) {
    await reader.close();
    throw err;
  }

  const entriesToRead = plan.entries.flatMap((e) => (e.bytes ? [] : e.entry ? [e.entry] : []));
  async function* entryStream(): AsyncGenerator<ZipStreamEntry, void, void> {
    try {
      if (entriesToRead.length > 0) {
        reader.expect(entriesToRead);
      }
      for (const item of plan.entries) {
        const bytes = item.bytes
          ? item.bytes
          : await (async () => {
              const raw = await reader.read(item.entry!);
              return item.transform ? item.transform(raw) : raw;
            })();
        yield {
          name: item.name,
          executable: item.executable,
          data: bytes,
        };
      }
    } finally {
      await reader.close();
    }
  }

  const mtime = new Date();
  return {
    manifest: plan.manifest,
    report: plan.report,
    limitNotices: plan.limitNotices,
    list: plan.list,
    chunks: streamZip(entryStream(), { mtime, signal: options?.signal }),
  };
}

function* extractMemoryItems(
  markdown: string,
  options?: { stripOpenBotTagPrefix?: boolean },
): Generator<string, void, void> {
  let pos = 0;
  while (pos <= markdown.length) {
    const nl = markdown.indexOf("\n", pos);
    const end = nl === -1 ? markdown.length : nl;
    let lineEnd = end;
    if (lineEnd > pos && markdown.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    const line = markdown.slice(pos, lineEnd).trim();
    if (line && !line.startsWith("#")) {
      const bullet = /^[-*]\s+(.+)$/.exec(line);
      let cleaned = (bullet ? bullet[1]! : line).trim();
      if (options?.stripOpenBotTagPrefix) {
        cleaned = cleaned.replace(/^\[(?:essential|searchable)\]\s+/, "").trim();
      }
      if (cleaned.length >= 1) yield cleaned;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
}

const INFLATE_CHUNK_BYTES = 16 * 1024;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const EMPTY_BYTES = new Uint8Array(0);

class ZipEntryLimitError extends Error {
  constructor(name: string, maxBytes: number) {
    super(`Archive entry exceeds size limit (${maxBytes} bytes): ${name}`);
  }
}

interface ZipEntryReader {
  has(name: string): boolean;
  read(name: string, maxBytes: number): Uint8Array | null;
  verifyRemaining(allEntries: Iterable<ZipCentralDirEntry>): void;
}

function readZipEntry(
  zipBytes: Uint8Array,
  view: DataView,
  entry: ZipCentralDirEntry,
  maxBytes: number,
): Uint8Array {
  const keep = maxBytes >= 0;
  if (keep && entry.uncompressedSize > maxBytes) {
    throw new ZipEntryLimitError(entry.name, maxBytes);
  }
  const lh = entry.localHeaderOffset;
  if (lh + 30 > zipBytes.length) {
    throw new Error(`Invalid ZIP archive: local header out of bounds: ${entry.name}`);
  }
  if (view.getUint32(lh, true) !== 0x04034b50) {
    throw new Error(`Invalid ZIP archive: corrupt local header: ${entry.name}`);
  }
  if (view.getUint16(lh + 8, true) !== entry.method) {
    throw new Error(`Invalid ZIP archive: compression method mismatch: ${entry.name}`);
  }
  const nameLen = view.getUint16(lh + 26, true);
  const extraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > zipBytes.length) {
    throw new Error(`Invalid ZIP archive: entry data out of bounds: ${entry.name}`);
  }

  if (entry.method === ZIP_METHOD_STORE) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(
        `Invalid ZIP archive: entry expanded to ${entry.compressedSize} bytes, declared ${entry.uncompressedSize}: ${entry.name}`,
      );
    }
    return keep ? zipBytes.subarray(dataStart, dataEnd) : EMPTY_BYTES;
  }
  if (entry.method !== ZIP_METHOD_DEFLATE) {
    throw new Error(`Unsupported ZIP compression method (${entry.method}): ${entry.name}`);
  }

  let actualBytes = 0;
  const parts: Uint8Array[] = [];
  const inflate = new Inflate((chunk) => {
    actualBytes += chunk.length;
    if (actualBytes > entry.uncompressedSize) {
      throw new Error(
        `Invalid ZIP archive: entry expanded past declared size (${entry.uncompressedSize} bytes): ${entry.name}`,
      );
    }
    if (keep && chunk.length > 0) {
      if (actualBytes > maxBytes) {
        throw new ZipEntryLimitError(entry.name, maxBytes);
      }
      parts.push(chunk.slice());
    }
  });

  if (dataStart === dataEnd) {
    inflate.push(zipBytes.subarray(dataStart, dataEnd), true);
  } else {
    for (let pos = dataStart; pos < dataEnd; pos += INFLATE_CHUNK_BYTES) {
      const end = Math.min(pos + INFLATE_CHUNK_BYTES, dataEnd);
      inflate.push(zipBytes.subarray(pos, end), end === dataEnd);
    }
  }

  if (actualBytes !== entry.uncompressedSize) {
    throw new Error(
      `Invalid ZIP archive: entry expanded to ${actualBytes} bytes, declared ${entry.uncompressedSize}: ${entry.name}`,
    );
  }
  if (!keep || parts.length === 0) return EMPTY_BYTES;
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(actualBytes);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function measureSkillRoots(
  entries: ReadonlyMap<string, ZipCentralDirEntry>,
  roots: Iterable<string>,
): Map<string, { files: number; bytes: number }> {
  const totals = new Map<string, { files: number; bytes: number }>();
  for (const root of roots) {
    if (!totals.has(root)) totals.set(root, { files: 0, bytes: 0 });
  }
  if (totals.size === 0) return totals;
  for (const [name, entry] of entries) {
    if (name.endsWith("/")) continue;
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
      const acc = totals.get(name.slice(0, i));
      if (acc) {
        acc.files++;
        acc.bytes += entry.uncompressedSize;
      }
    }
  }
  return totals;
}

function isSkillOverLimit(size: { files: number; bytes: number } | undefined): boolean {
  return (
    size !== undefined &&
    (size.files > OPENBOT_VALIDATOR_LIMITS.skillMaxFiles || size.bytes > OPENBOT_VALIDATOR_LIMITS.skillMaxBytes)
  );
}

function skillTooLargeError(agentKey: string, skill: string): string {
  return `Agent ${agentKey} skill "${skill}" is larger than OpenBot accepts (${OPENBOT_VALIDATOR_LIMITS.skillMaxFiles} files, 10 MiB)`;
}

function openZipEntryReader(zipBytes: Uint8Array, entries: Map<string, ZipCentralDirEntry>): ZipEntryReader {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const verified = new Set<ZipCentralDirEntry>();
  return {
    has(name: string): boolean {
      return entries.has(name);
    },
    read(name: string, maxBytes: number): Uint8Array | null {
      const entry = entries.get(name);
      if (!entry) return null;
      verified.add(entry);
      return readZipEntry(zipBytes, view, entry, maxBytes);
    },
    verifyRemaining(allEntries: Iterable<ZipCentralDirEntry>): void {
      for (const entry of allEntries) {
        if (!verified.has(entry)) {
          readZipEntry(zipBytes, view, entry, -1);
        }
      }
    },
  };
}

/** Structural checks for the `openbot-instance-transfer` archive written from an agent record. */
function validateTransferEntries(
  reader: ZipEntryReader,
  entries: ReadonlyMap<string, ZipCentralDirEntry>,
): string[] {
  const manifestBytes = reader.read(OPENBOT_TRANSFER_MANIFEST, OPENBOT_VALIDATOR_LIMITS.manifestMaxBytes);
  let parsed: Partial<OpenBotTransferArchiveManifest>;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes ?? EMPTY_BYTES),
    ) as Partial<OpenBotTransferArchiveManifest>;
  } catch {
    return [`${OPENBOT_TRANSFER_MANIFEST} is not valid UTF-8 JSON`];
  }
  const errors: string[] = [];
  if (parsed.format !== OPENBOT_TRANSFER_FORMAT || parsed.version !== OPENBOT_TRANSFER_VERSION) {
    errors.push(`Invalid transfer format: ${String(parsed.format)}@${String(parsed.version)}`);
  }
  if (!Array.isArray(parsed.agents) || parsed.agents.length === 0) {
    return [...errors, "Manifest must contain at least one agent"];
  }
  const skillRoots: string[] = [];
  for (const agent of parsed.agents) {
    const prefix = `agents/${agent.key}/`;
    const more = Array.isArray(agent.moreSkills) ? agent.moreSkills : [];
    for (const skill of [...(agent.skills ?? []), ...more]) {
      if (typeof skill === "string" && skill.startsWith(prefix)) {
        skillRoots.push(skill.replace(/\/+$/, ""));
      }
    }
  }
  const skillTotals = measureSkillRoots(entries, skillRoots);
  for (const agent of parsed.agents) {
    if (!agent.key || !isValidOpenBotKey(agent.key)) errors.push(`Invalid agent key: ${String(agent.key)}`);
    if (!agent.name) errors.push(`Agent ${agent.key} has no name`);
    const prefix = `agents/${agent.key}/`;
    const skills = agent.skills ?? [];
    if (skills.length > OPENBOT_MAX_AGENT_SKILLS) {
      errors.push(`Agent ${agent.key} exceeds ${OPENBOT_MAX_AGENT_SKILLS} skills limit`);
    }
    let moreSkills: string[] = [];
    if (agent.moreSkills !== undefined) {
      if (!Array.isArray(agent.moreSkills)) {
        errors.push(`Agent ${agent.key} has invalid moreSkills field`);
      } else {
        moreSkills = agent.moreSkills;
        if (moreSkills.length > OPENBOT_MAX_MORE_SKILLS) {
          errors.push(`Agent ${agent.key} exceeds ${OPENBOT_MAX_MORE_SKILLS} moreSkills limit`);
        }
      }
    }
    for (const skill of [...skills, ...moreSkills]) {
      const skillRoot = typeof skill === "string" ? skill.replace(/\/+$/, "") : "";
      if (typeof skill !== "string" || !skill.startsWith(prefix) || !reader.has(`${skillRoot}/SKILL.md`)) {
        errors.push(`Agent ${agent.key} skill "${String(skill)}" is missing SKILL.md`);
      } else if (isSkillOverLimit(skillTotals.get(skillRoot))) {
        errors.push(skillTooLargeError(agent.key, skill));
      }
    }
    if (agent.avatar && !reader.has(agent.avatar)) errors.push(`Agent ${agent.key} avatar missing from archive`);
  }
  return errors;
}

/**
 * Validates an OpenBot `openbot-agent-import` v1 (or `openbot-instance-transfer` v1) ZIP against
 * OpenBot's structural, limit, schedule, skill-frontmatter, avatar, and path-safety rules.
 * Archive entry/size limits follow OpenBot v0.95.0 (`OPENBOT_VALIDATOR_LIMITS`); payloads that are
 * not read are streamed in 16 KiB chunks and discarded so large assets are never held in memory.
 */
export function validateOpenBotImportZip(
  zipBytes: Uint8Array,
  options?: OpenBotImportOptions,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const memoryLimit = resolveMemoryLimit(options?.memoryLimit);
  try {
    const physicalEntries: ZipCentralDirEntry[] = [];
    const cdEntries = inspectZipCentralDirectory(
      zipBytes,
      {
        maxEntries: Infinity,
        maxEntryBytes: Infinity,
        maxTotalBytes: OPENBOT_VALIDATOR_LIMITS.maxTotalBytes,
        maxRatio: OPENBOT_MAX_ZIP_RATIO,
      },
      (entry) => physicalEntries.push(entry),
    );
    const entries = (() => {
      if (cdEntries.has(OPENBOT_TRANSFER_MANIFEST) || cdEntries.has(OPENBOT_IMPORT_MANIFEST)) {
        return cdEntries;
      }
      const nonEmptyKeys = [...cdEntries.keys()].filter((k) => k.replace(/\/+$/, "").length > 0);
      const topSegments = [...new Set(nonEmptyKeys.map((k) => k.split("/")[0]!))].filter((seg) => seg !== "__MACOSX");
      if (topSegments.length === 1) {
        const prefix = `${topSegments[0]!}/`;
        if (cdEntries.has(`${prefix}${OPENBOT_IMPORT_MANIFEST}`)) {
          const unwrapped = new Map<string, ZipCentralDirEntry>();
          for (const [k, v] of cdEntries) {
            if (k.startsWith(prefix)) unwrapped.set(k.slice(prefix.length), v);
          }
          return unwrapped;
        }
      }
      return cdEntries;
    })();

    const hasImport = entries.has(OPENBOT_IMPORT_MANIFEST);
    const hasTransfer = !hasImport && entries.has(OPENBOT_TRANSFER_MANIFEST);
    if (hasImport || hasTransfer) {
      const maxFiles = hasTransfer
        ? OPENBOT_VALIDATOR_LIMITS.transferMaxFiles
        : OPENBOT_VALIDATOR_LIMITS.importMaxFiles;
      if (physicalEntries.length > maxFiles) {
        throw new Error(`Archive exceeds maximum entry limit (${maxFiles}).`);
      }
    }

    for (const entryPath of entries.keys()) {
      const trimmed = entryPath.replace(/\/+$/, "");
      if (!trimmed) continue;
      const unsafeReason = isOpenBotUnsafeArchivePath(trimmed);
      if (unsafeReason) {
        errors.push(`Unsafe archive entry rejected by OpenBot (${unsafeReason}): ${entryPath}`);
      }
    }

    const reader = openZipEntryReader(zipBytes, entries);
    if (!hasImport && hasTransfer) {
      errors.push(...validateTransferEntries(reader, entries));
      reader.verifyRemaining(physicalEntries);
      return { valid: errors.length === 0, errors };
    }

    const rawManifestBytes = reader.read(OPENBOT_IMPORT_MANIFEST, OPENBOT_VALIDATOR_LIMITS.manifestMaxBytes);
    if (!rawManifestBytes) {
      reader.verifyRemaining(physicalEntries);
      return { valid: false, errors: [...errors, `Missing ${OPENBOT_IMPORT_MANIFEST}`] };
    }

    const decoder = new TextDecoder("utf-8", { fatal: true });
    let parsed: Partial<OpenBotImportManifestFile>;
    try {
      parsed = JSON.parse(decoder.decode(rawManifestBytes)) as Partial<OpenBotImportManifestFile>;
    } catch {
      return { valid: false, errors: [...errors, `${OPENBOT_IMPORT_MANIFEST} is not valid UTF-8 JSON`] };
    }

    if (parsed.format !== OPENBOT_IMPORT_FORMAT) {
      errors.push(`Invalid format: expected "${OPENBOT_IMPORT_FORMAT}", got "${String(parsed.format)}"`);
    }
    if (parsed.version !== OPENBOT_IMPORT_VERSION) {
      errors.push(`Invalid version: expected ${OPENBOT_IMPORT_VERSION}, got ${String(parsed.version)}`);
    }
    if (!Array.isArray(parsed.agents) || parsed.agents.length === 0) {
      errors.push("Manifest must contain at least one agent");
    } else {
      const skillRoots: string[] = [];
      for (const agent of parsed.agents) {
        const prefix = `agents/${agent.key}/`;
        for (const skill of agent.skills ?? []) {
          if (skill.startsWith(prefix) && isOpenBotUnsafeArchivePath(skill) === null) {
            skillRoots.push(skill.replace(/\/+$/, ""));
          }
        }
      }
      const skillTotals = measureSkillRoots(entries, skillRoots);
      const seenKeys = new Set<string>();
      for (const agent of parsed.agents) {
        if (!agent.key || !isValidOpenBotKey(agent.key)) {
          errors.push(`Invalid agent key: ${String(agent.key)}`);
        }
        if (seenKeys.has(agent.key)) {
          errors.push(`Duplicate agent key: ${agent.key}`);
        }
        seenKeys.add(agent.key);

        const prefix = `agents/${agent.key}/`;
        if (!agent.name || agent.name.length > OPENBOT_MAX_AGENT_NAME) {
          errors.push(`Agent ${agent.key} has invalid name length`);
        }
        if (typeof agent.title === "string" && agent.title.length > OPENBOT_MAX_AGENT_TITLE) {
          errors.push(`Agent ${agent.key} title exceeds ${OPENBOT_MAX_AGENT_TITLE} char limit`);
        }
        if (typeof agent.description === "string" && agent.description.length > OPENBOT_MAX_AGENT_DESCRIPTION) {
          errors.push(`Agent ${agent.key} description exceeds ${OPENBOT_MAX_AGENT_DESCRIPTION} char limit`);
        }
        if (Array.isArray(agent.memories)) {
          if (agent.memories.length > memoryLimit) {
            errors.push(`Agent ${agent.key} exceeds ${memoryLimit} memory entries limit`);
          }
          for (let i = 0; i < agent.memories.length; i++) {
            const mem = agent.memories[i];
            if (typeof mem !== "string" || mem.length === 0 || mem.length > OPENBOT_MAX_MEMORY_TEXT) {
              errors.push(`Agent ${agent.key} memory[${i}] exceeds ${OPENBOT_MAX_MEMORY_TEXT} char limit`);
            }
          }
        }
        if (agent.avatar) {
          if (!agent.avatar.startsWith(prefix) || isOpenBotUnsafeArchivePath(agent.avatar) !== null) {
            errors.push(`Agent ${agent.key} has invalid avatar path: ${agent.avatar}`);
          } else if (!reader.has(agent.avatar)) {
            errors.push(`Agent ${agent.key} avatar missing from archive: ${agent.avatar}`);
          } else {
            let avatarBytes: Uint8Array | null = null;
            try {
              avatarBytes = reader.read(agent.avatar, OPENBOT_MAX_AVATAR_BYTES);
            } catch (err) {
              if (err instanceof ZipEntryLimitError) {
                errors.push(
                  `Agent ${agent.key} avatar invalid (exceeds ${OPENBOT_MAX_AVATAR_BYTES} byte (512 KiB) limit): ${agent.avatar}`,
                );
              } else {
                throw err;
              }
            }
            if (avatarBytes !== null) {
              const avatarCheck = isValidOpenBotAvatar(avatarBytes);
              if (!avatarCheck.valid) {
                errors.push(`Agent ${agent.key} avatar invalid (${avatarCheck.reason}): ${agent.avatar}`);
              }
            }
          }
        }
        if (agent.files && (!agent.files.startsWith(prefix) || isOpenBotUnsafeArchivePath(agent.files) !== null)) {
          errors.push(`Agent ${agent.key} has invalid files path: ${agent.files}`);
        }
        const skills = agent.skills ?? [];
        if (skills.length > OPENBOT_MAX_AGENT_SKILLS) {
          errors.push(`Agent ${agent.key} exceeds ${OPENBOT_MAX_AGENT_SKILLS} skills limit`);
        }
        for (const skill of skills) {
          if (!skill.startsWith(prefix) || isOpenBotUnsafeArchivePath(skill) !== null) {
            errors.push(`Agent ${agent.key} has invalid skill path: ${skill}`);
            continue;
          }
          const skillRoot = skill.replace(/\/+$/, "");
          const skillMdPath = `${skillRoot}/SKILL.md`;
          if (!reader.has(skillMdPath)) {
            errors.push(`Agent ${agent.key} skill "${skill}" is missing SKILL.md`);
            continue;
          }
          if (isSkillOverLimit(skillTotals.get(skillRoot))) {
            errors.push(skillTooLargeError(agent.key, skill));
            continue;
          }
          const skillMdBytes = reader.read(skillMdPath, OPENBOT_VALIDATOR_LIMITS.skillMaxBytes)!;
          try {
            const parsedSkill = parseSkillMdFrontmatter(decoder.decode(skillMdBytes));
            if (
              !parsedSkill.hasFrontmatter ||
              !parsedSkill.name.trim() ||
              parsedSkill.name.trim().length > OPENBOT_MAX_SKILL_NAME ||
              !parsedSkill.description.trim() ||
              parsedSkill.description.trim().length > OPENBOT_MAX_SKILL_DESCRIPTION
            ) {
              errors.push(`Agent ${agent.key} skill "${skill}" SKILL.md needs a valid name and description`);
            }
          } catch {
            errors.push(`Agent ${agent.key} skill "${skill}" SKILL.md is not valid UTF-8`);
          }
        }
        const routines = agent.routines ?? [];
        const oneTimeRoutines = (agent as { oneTimeRoutines?: OpenBotImportRoutine[] }).oneTimeRoutines ?? [];
        if (routines.length + oneTimeRoutines.length > OPENBOT_MAX_ROUTINES) {
          errors.push(`Agent ${agent.key} exceeds ${OPENBOT_MAX_ROUTINES} routines limit`);
        }
        for (const [field, list] of [
          ["routine", routines],
          ["oneTimeRoutine", oneTimeRoutines],
        ] as const) {
          for (let i = 0; i < list.length; i++) {
            const routine = list[i];
            if (
              !routine ||
              typeof routine.name !== "string" ||
              routine.name.trim().length === 0 ||
              routine.name.length > OPENBOT_MAX_ROUTINE_NAME
            ) {
              errors.push(`Agent ${agent.key} ${field}[${i}] has invalid name`);
            }
            if (
              !routine ||
              typeof routine.instruction !== "string" ||
              routine.instruction.trim().length === 0 ||
              routine.instruction.length > OPENBOT_MAX_ROUTINE_INSTRUCTION
            ) {
              errors.push(`Agent ${agent.key} ${field}[${i}] has invalid instruction`);
            }
            if (!routine || !isValidOpenBotRoutineSchedule(routine.schedule)) {
              errors.push(`Agent ${agent.key} ${field}[${i}] has invalid schedule`);
            }
          }
        }
      }
    }

    reader.verifyRemaining(physicalEntries);
    return { valid: errors.length === 0, errors };
  } catch (err) {
    return { valid: false, errors: [(err as Error).message] };
  }
}

export { OPENBOT_OWN_SKILL_MARKER, withoutOpenBotOwnSkills } from "./exclusions.js";
export { convertJobs, switchOffRoutines, type ConvertedJobsResult, type StaysBehindJob } from "./jobs.js";
export {
  connectOpenBot,
  OPENBOT_CONNECTION_NAME,
  openBotMessage,
  readOpenBotConnectionKey,
  resolveOpenBotMcpDir,
  type ConnectOpenBotOptions,
  type OpenBotConnection,
  type OpenBotConnectionState,
  type OpenBotMemoryList,
  type OpenBotRequest,
  type PeerCheck,
  type PeerQuery,
  type PeerVerdict,
} from "./connection.js";
export {
  applyOpenBotConnection,
  copyHoldsExport,
  copyUsesConnection,
  OPENBOT_CONNECTION_PATH,
  type ConnectionCopy,
  type ConnectionCopyInput,
} from "./connection-copy.js";
export { mergeOpenBotMemories, type MemoryMergeReport } from "./memory-merge.js";

export {
  DefaultOpenBotNameSource,
  formatDefaultOpenBotDisplayName,
  formatUnmatchedOpenBotExportNote,
  getOpenBotAllowlistedWatchRoots,
  isAllowlistedOpenBotWatchRelPath,
  isOpenBotStageAHardDeniedPath,
  OPENBOT_MAX_FILE_BYTES,
  OPENBOT_STAGE_B_APPLY_ERROR,
  OPENBOT_STAGE_B_RESTORE_ERROR,
  OpenBotAdapter,
  openBotExportWorkspacePaths,
  openBotFolderIgnores,
  resolveOpenBotRoot,
  type OpenBotAdapterOptions,
  type OpenBotNameSource,
} from "./live.js";
