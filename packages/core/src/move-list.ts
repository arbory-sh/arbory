import {
  isOpenClawJobsFile,
  OPENCLAW_JOBS_BUNDLE_PATH,
  openClawJobsNotReadReason,
} from "./openclaw-jobs.js";
import type {
  BundleFileEntry,
  BundleManifest,
  FileSlot,
  MigrationMappingItem,
  RuntimeKind,
  SkipReason,
} from "./types.js";
import type { UntrustedLeftOutReason } from "./untrusted.js";

export type MoveGroup = "comes_along" | "changes" | "stays_behind";

export type MoveItemKind =
  | "name"
  | "avatar"
  | "instructions"
  | "memory"
  | "day_note"
  | "skill"
  | "file"
  | "job"
  | "setting"
  | "connection"
  | "not_copied";

export type MoveReason =
  | "untrusted"
  | "tied_to_untrusted"
  | "unknown_source"
  | "too_long"
  | "split"
  | "over_limit"
  | "shortened"
  | "renamed"
  | "unsafe_name"
  | "no_place"
  | "not_in_copy"
  | "jobs_not_read"
  | "job_not_supported"
  | "job_loses_settings"
  | "switched_off"
  | "as_files"
  | "set_again"
  | "duplicate"
  | "empty"
  | "never_copied"
  | "unplaced";

export type MoveJobLoss = "full_name" | "delivery" | "own_model" | "private_notes" | "tool_limits";

export interface MoveItem {
  kind: MoveItemKind;
  /** Raw untrusted text; escape before you show it. */
  name: string;
  group: MoveGroup;
  reasons: MoveReason[];
  /** Plain English sentences; may hold untrusted text, escape before you show it. */
  notes: string[];
  /** The files of the copy that this item stands for (a skill has several). */
  bundle_paths: string[];
  target_path?: string | null;
  files?: number;
  memories?: { total: number; split: number; to_file: number };
  job?: { was_on: boolean | null; schedule: unknown; timezone: string | null; loses: string[] };
}

export interface MoveCounts {
  files: number;
  skills: number;
  more_skills: number;
  memories: number;
  memories_to_file: number;
  archived_memories: number;
  jobs: number;
  jobs_on: number;
  jobs_stay_behind: number;
}

export type MoveJobsState = "read" | "not_read" | "left_out" | "not_in_copy" | "not_applicable";

export interface MoveJobsStatus {
  status: MoveJobsState;
  reason: string | null;
}

export interface MoveList {
  source_runtime: RuntimeKind;
  target_runtime: RuntimeKind;
  snapshot_id: string;
  copied_at: string;
  agent_uid: string;
  /** From the safe manifest; raw untrusted text, escape before you show it. */
  agent_name: string;
  complete: boolean;
  refused: string | null;
  jobs: MoveJobsStatus;
  counts: MoveCounts;
  items: MoveItem[];
}

/** Internal mapping carrying bundle_path so planners never match files by runtime_path. */
export interface BundleMappingItem extends MigrationMappingItem {
  bundle_path: string;
}

export interface MoveFileFact {
  bundle_path: string;
  mapping: MigrationMappingItem;
  kind?: MoveItemKind;
  /** Raw untrusted text; escape before you show it. */
  name?: string;
  reasons?: MoveReason[];
  notes?: string[];
  /** Set when a skill folder is kept only as plain files. */
  kept_because?: string;
  /** Final target folder of a skill, used to group its files into one item. */
  skill_folder?: string;
}

export interface MoveLeftOutFact {
  entry: BundleFileEntry;
  reason: UntrustedLeftOutReason;
  note?: string;
}

export interface MoveFacts {
  target_runtime: RuntimeKind;
  /** Safe manifest returned by `withoutUntrustedFiles`. */
  safe_manifest: BundleManifest;
  left_out: readonly MoveLeftOutFact[];
  dropped_agent_details: boolean;
  refused?: string | null;
  jobs_status: MoveJobsStatus;
  files: readonly MoveFileFact[];
  jobs: readonly MoveItem[];
  settings: readonly MoveItem[];
  memories?: ReadonlyMap<string, { total: number; split: number; to_file: number }>;
  counts: MoveCounts;
  extra_items?: readonly MoveItem[];
}

export const GROUP_ORDER: Readonly<Record<MoveGroup, number>> = {
  comes_along: 0,
  changes: 1,
  stays_behind: 2,
};

export const KIND_ORDER: Readonly<Record<MoveItemKind, number>> = {
  name: 0,
  avatar: 1,
  instructions: 2,
  memory: 3,
  day_note: 4,
  skill: 5,
  file: 6,
  job: 7,
  setting: 8,
  connection: 9,
  not_copied: 10,
};

export function moveItemKindForSlot(slot: FileSlot): MoveItemKind {
  switch (slot) {
    case "avatar":
      return "avatar";
    case "instructions":
    case "persona":
    case "user_model":
    case "identity":
      return "instructions";
    case "memory_curated":
    case "memory_engram":
      return "memory";
    case "memory_daily":
      return "day_note";
    case "skill":
    case "skill_learned":
      return "skill";
    case "runtime_asset":
      return "file";
  }
}

export function skipReasonPlainWords(reason: SkipReason): string {
  switch (reason) {
    case "excluded_by_ignore":
      return "Excluded by .arboryignore";
    case "excluded_by_adapter":
      return "Left out by Arbory";
    case "secret_blocked":
      return "Held back by the secret scan";
    case "outside_allowlist":
      return "Outside the allowed files";
    case "symlink_escape":
      return "Symlink pointing outside the workspace";
    case "size_limit":
      return "Over the file size limit";
    case "external_shared_reference":
      return "Shared host skill (not copied into the agent)";
  }
}

export function unrestorableCategoryPlainWords(category: string): string {
  switch (category) {
    case "credentials_and_auth":
      return "Passwords and sign-ins";
    case "sessions_and_transcripts":
      return "Chats and session history";
    case "automations_and_cron":
      return "Scheduled jobs";
    case "shared_skill_library":
      return "Shared skill library";
    case "openbot_model_and_mcp_bindings":
      return "Model sign-ins and MCP server secrets";
    case "nostr_keypair_binding":
      return "Nostr private keys";
    default: {
      const words = category.replaceAll("_", " ").trim();
      return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Other runtime data";
    }
  }
}

function addUnique<T>(list: T[], value: T): void {
  if (!list.includes(value)) list.push(value);
}

function skillDisplayName(skillFolder: string): string {
  const trimmed = skillFolder.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * Resolves the jobs status for a copy from its manifest and (for OpenClaw) whether the
 * reserved jobs file was present and parsed.
 */
export function resolveJobsStatus(params: {
  input: BundleManifest;
  jobsEntry: BundleFileEntry | undefined;
  parsedOk: boolean;
  parseError?: string | null;
  safeManifest?: BundleManifest;
  droppedAgentDetails?: boolean;
}): MoveJobsStatus {
  const { input, jobsEntry, parsedOk, parseError, safeManifest, droppedAgentDetails } = params;
  if (input.source.runtime === "openbot") {
    if (droppedAgentDetails) {
      return {
        status: "not_read",
        reason: "The scheduled jobs were not used because they can come from an untrusted file.",
      };
    }
    const checkManifest = safeManifest ?? input;
    if (Array.isArray(checkManifest.agent.routines_metadata)) {
      return { status: "read", reason: null };
    }
    return {
      status: "not_in_copy",
      reason: "An OpenBot folder does not hold the scheduled jobs.",
    };
  }
  if (input.source.runtime !== "openclaw") {
    return { status: "not_applicable", reason: null };
  }
  if (jobsEntry) {
    if (jobsEntry.trust_state === "quarantined") {
      return { status: "not_read", reason: "The scheduled jobs file is marked as untrusted." };
    }
    if (parsedOk) return { status: "read", reason: null };
    return { status: "not_read", reason: parseError ?? "Arbory could not read the scheduled jobs file." };
  }
  const skippedJobs = input.skipped.find((s) => s.path === OPENCLAW_JOBS_BUNDLE_PATH);
  if (skippedJobs) {
    if (skippedJobs.reason === "excluded_by_ignore") {
      return { status: "left_out", reason: "Left out by .arboryignore." };
    }
    return {
      status: "not_read",
      reason:
        openClawJobsNotReadReason(input.skipped) ??
        skippedJobs.detail ??
        "Arbory could not read the scheduled jobs.",
    };
  }
  return {
    status: "not_in_copy",
    reason: "This copy was made before Arbory read scheduled jobs.",
  };
}

export function emptyMoveCounts(): MoveCounts {
  return {
    files: 0,
    skills: 0,
    more_skills: 0,
    memories: 0,
    memories_to_file: 0,
    archived_memories: 0,
    jobs: 0,
    jobs_on: 0,
    jobs_stay_behind: 0,
  };
}

/**
 * Assembles one deterministic MoveList from the planner's facts and the input manifest.
 * Every input file (except the reserved OpenClaw jobs file) lands in `bundle_paths` of
 * exactly one item. Never reads agent details from the input manifest.
 */
function skipNote(reason: SkipReason, detail?: string | null): string {
  const base = skipReasonPlainWords(reason);
  const trimmed = typeof detail === "string" ? detail.trim() : "";
  if (!trimmed) return base;
  const norm = (s: string) => s.toLowerCase().replace(/\.+$/, "").trim();
  if (norm(base).includes(norm(trimmed))) return base;
  return `${base}: ${trimmed}`;
}

export function buildMoveList(input: BundleManifest, facts: MoveFacts): MoveList {
  const inputByPath = new Map<string, BundleFileEntry>();
  for (const entry of input.files) {
    inputByPath.set(entry.bundle_path, entry);
  }

  const leftOutByPath = new Map<string, MoveLeftOutFact>();
  for (const item of facts.left_out) {
    if (!leftOutByPath.has(item.entry.bundle_path)) {
      leftOutByPath.set(item.entry.bundle_path, item);
    }
  }

  const factByPath = new Map<string, MoveFileFact>();
  for (const fact of facts.files) {
    if (!factByPath.has(fact.bundle_path)) {
      factByPath.set(fact.bundle_path, fact);
    }
  }

  // Track whether the OpenClaw jobs file itself was marked untrusted (OpenClaw sources only).
  const isOpenClawSource = input.source.runtime === "openclaw";
  const jobsEntry = isOpenClawSource ? input.files.find(isOpenClawJobsFile) : undefined;
  const jobsStatus: MoveJobsStatus =
    isOpenClawSource && jobsEntry?.trust_state === "quarantined"
      ? { status: "not_read", reason: "The scheduled jobs file is marked as untrusted." }
      : facts.jobs_status;

  const collected: Array<{ index: number; item: MoveItem }> = [];
  let nextIndex = 0;
  const push = (item: MoveItem) => {
    collected.push({ index: nextIndex++, item });
  };

  if (facts.dropped_agent_details) {
    push({
      kind: "name",
      name: "Agent name and details",
      group: "stays_behind",
      reasons: ["tied_to_untrusted"],
      notes: [
        "The agent name, model and other details were not used because they can come from an untrusted file. Set them after the import.",
      ],
      bundle_paths: [],
    });
  }

  // Group skill files that come along by their final target folder.
  const skillGroups = new Map<string, { item: MoveItem; index: number }>();

  for (const entry of input.files) {
    if (isOpenClawSource && isOpenClawJobsFile(entry)) continue;

    const leftOut = leftOutByPath.get(entry.bundle_path);
    if (leftOut) {
      const note =
        leftOut.note ??
        (leftOut.reason === "untrusted"
          ? "Marked as untrusted; its text is not in this copy."
          : "Tied to an untrusted file; its text is not in this copy.");
      push({
        kind: entry.slot === "avatar" ? "avatar" : moveItemKindForSlot(entry.slot) === "skill" ? "file" : moveItemKindForSlot(entry.slot),
        name: entry.runtime_path,
        group: "stays_behind",
        reasons: [leftOut.reason],
        notes: [note],
        bundle_paths: [entry.bundle_path],
        target_path: null,
      });
      continue;
    }

    const fact = factByPath.get(entry.bundle_path);
    if (!fact) {
      push({
        kind: moveItemKindForSlot(entry.slot),
        name: entry.runtime_path,
        group: "stays_behind",
        reasons: ["unplaced"],
        notes: ["Arbory did not place this file in the new agent."],
        bundle_paths: [entry.bundle_path],
        target_path: null,
      });
      continue;
    }

    const targetPath = fact.mapping.target_path;
    const reasons: MoveReason[] = [...(fact.reasons ?? [])];
    const notes: string[] = [...(fact.notes ?? [])];

    if (targetPath !== null && entry.trust_state === "unknown") {
      addUnique(reasons, "unknown_source");
      addUnique(
        notes,
        "OpenClaw does not know where the text of this file came from, so read it before you use the agent.",
      );
    }

    if (fact.kept_because) {
      addUnique(reasons, "as_files");
      addUnique(notes, fact.kept_because);
    }

    const memStats = facts.memories?.get(entry.bundle_path);
    if (memStats && targetPath !== null) {
      if (memStats.split > 0) addUnique(reasons, "split");
      if (memStats.to_file > 0) addUnique(reasons, "over_limit");
    }

    if (notes.length === 0 && fact.mapping.note) {
      notes.push(fact.mapping.note);
    }

    const isSkillFile =
      (entry.slot === "skill" || entry.slot === "skill_learned") &&
      fact.kind !== "file";

    // Skill files that stay behind are emitted individually as `file` items so each is named.
    if (isSkillFile && targetPath === null) {
      push({
        kind: "file",
        name: fact.name ?? entry.runtime_path,
        group: "stays_behind",
        reasons,
        notes,
        bundle_paths: [entry.bundle_path],
        target_path: null,
      });
      continue;
    }

    if (isSkillFile && targetPath !== null && fact.skill_folder) {
      const folder = fact.skill_folder.replace(/\/+$/, "");
      const existing = skillGroups.get(folder);
      if (existing) {
        existing.item.bundle_paths.push(entry.bundle_path);
        existing.item.files = (existing.item.files ?? 0) + 1;
        for (const r of reasons) addUnique(existing.item.reasons, r);
        for (const n of notes) {
          if (existing.item.notes.length < 10) addUnique(existing.item.notes, n);
        }
        if (existing.item.reasons.length > 0) existing.item.group = "changes";
      } else {
        const groupItem: MoveItem = {
          kind: "skill",
          name: fact.name ?? skillDisplayName(folder),
          group: reasons.length > 0 ? "changes" : "comes_along",
          reasons: [...new Set(reasons)],
          notes: [...new Set(notes)].slice(0, 10),
          bundle_paths: [entry.bundle_path],
          target_path: folder,
          files: 1,
        };
        const idx = nextIndex++;
        skillGroups.set(folder, { item: groupItem, index: idx });
        collected.push({ index: idx, item: groupItem });
      }
      continue;
    }

    const group: MoveGroup =
      targetPath === null ? "stays_behind" : reasons.length > 0 ? "changes" : "comes_along";

    const item: MoveItem = {
      kind: fact.kind ?? moveItemKindForSlot(entry.slot),
      name: fact.name ?? entry.runtime_path,
      group,
      reasons: [...new Set(reasons)],
      notes: [...new Set(notes)],
      bundle_paths: [entry.bundle_path],
      target_path: targetPath,
      ...(memStats ? { memories: { ...memStats } } : {}),
    };
    push(item);
  }

  // Jobs items from planner.
  for (const job of facts.jobs) {
    push({
      ...job,
      reasons: [...job.reasons],
      notes: [...job.notes],
      bundle_paths: [...job.bundle_paths],
    });
  }

  // Never let "not read" / "left out" / "not in copy" look like 0 jobs.
  if (
    jobsStatus.status === "not_read" ||
    jobsStatus.status === "left_out" ||
    jobsStatus.status === "not_in_copy"
  ) {
    const reasons: MoveReason[] = [
      jobsStatus.status === "not_in_copy" ? "not_in_copy" : "jobs_not_read",
    ];
    if (jobsEntry?.trust_state === "quarantined") {
      addUnique(reasons, "untrusted");
    }
    const reasonText = jobsStatus.reason ? `${jobsStatus.reason} ` : "";
    push({
      kind: "job",
      name: "Scheduled jobs",
      group: "stays_behind",
      reasons,
      notes: [`${reasonText}This does not mean that there are none.`],
      bundle_paths: [],
    });
  }

  // Settings and connections (already computed from safe_manifest).
  for (const setting of facts.settings) {
    push({
      ...setting,
      reasons: [...setting.reasons],
      notes: [...setting.notes],
      bundle_paths: [...setting.bundle_paths],
    });
  }

  if (facts.extra_items) {
    for (const extra of facts.extra_items) {
      push({
        ...extra,
        reasons: [...extra.reasons],
        notes: [...extra.notes],
        bundle_paths: [...extra.bundle_paths],
      });
    }
  }

  // Input manifest skipped entries (except the reserved jobs file for OpenClaw sources).
  for (const skip of input.skipped) {
    if (isOpenClawSource && skip.path === OPENCLAW_JOBS_BUNDLE_PATH) continue;
    const note = skipNote(skip.reason, skip.detail);
    push({
      kind: skip.reason === "external_shared_reference" ? "skill" : "file",
      name: skip.path,
      group: "stays_behind",
      reasons: ["not_in_copy"],
      notes: [note],
      bundle_paths: [],
    });
  }

  // Input manifest unrestorable entries (except OpenClaw automations_and_cron, which has job items).
  for (const u of input.unrestorable) {
    if (input.source.runtime === "openclaw" && u.category === "automations_and_cron") continue;
    push({
      kind: "not_copied",
      name: unrestorableCategoryPlainWords(u.category),
      group: "stays_behind",
      reasons: ["never_copied"],
      notes: [u.summary],
      bundle_paths: [],
    });
  }

  collected.sort((a, b) => {
    const g = GROUP_ORDER[a.item.group] - GROUP_ORDER[b.item.group];
    if (g !== 0) return g;
    const k = KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind];
    if (k !== 0) return k;
    return a.index - b.index;
  });

  return {
    source_runtime: input.source.runtime,
    target_runtime: facts.target_runtime,
    snapshot_id: input.snapshot_id,
    copied_at: input.created_at,
    agent_uid: input.agent_uid,
    agent_name: facts.safe_manifest.agent.display_name,
    complete: input.status === "complete",
    refused: facts.refused ?? null,
    jobs: jobsStatus,
    counts: { ...facts.counts },
    items: collected.map((c) => c.item),
  };
}
