import { BundleReader, type BundleReadOptions, type BundleSource } from "./bundle-source.js";
import {
  KIND_ORDER,
  moveItemKindForSlot,
  resolveJobsStatus,
  type MoveItemKind,
  type MoveJobsStatus,
} from "./move-list.js";
import { isOpenClawJobsFile, readOpenClawJobs } from "./openclaw-jobs.js";
import { isFolderNameSkip, isNameSkip } from "./path-safety.js";
import {
  NOT_UTF8_NAME_NOTE,
  type BundleFileEntry,
  type BundleManifest,
  type RoutineMetadata,
  type SkippedEntry,
} from "./types.js";
import { withoutUntrustedFiles } from "./untrusted.js";

const OPENBOT_RECORD_BUNDLE_PATH = "openbot/agent.json";

export type CopyChangeAction = "add" | "update" | "delete" | "remove" | "review" | "check_by_hand";

export interface CopyChange {
  kind: MoveItemKind;
  /** Raw untrusted text; escape before you show it. */
  name: string;
  action: CopyChangeAction;
  bundle_path?: string;
  reasons: string[];
  fields?: string[];
}

export interface CopyComparison {
  from_snapshot_id: string;
  to_snapshot_id: string;
  from_created_at: string;
  to_created_at: string;
  complete: boolean;
  changes: CopyChange[];
  /** Files of `after` that must not be copied and were never in the new agent. */
  untrusted_left_out: string[];
  jobs: {
    before: MoveJobsStatus;
    after: MoveJobsStatus;
    compared: boolean;
    total: number | null;
    off: number | null;
    still_on: string[];
  };
}

const JOB_FIELD_NAMES = [
  "instruction",
  "schedule",
  "kind",
  "delivery",
  "own_model",
  "tool_limits",
  "private_notes",
  "condition",
  "active_hours",
] as const;

type JobFieldName = (typeof JOB_FIELD_NAMES)[number];

interface NormalizedJob {
  name: string;
  enabled: boolean | null;
  fields: Record<JobFieldName, unknown>;
}

const ACTION_ORDER: Readonly<Record<CopyChangeAction, number>> = {
  remove: 0,
  check_by_hand: 1,
  delete: 2,
  update: 3,
  review: 4,
  add: 5,
};

function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function normalizeJobObject(raw: unknown): NormalizedJob | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : null;
  return {
    name: name || "(no name)",
    enabled,
    fields: {
      instruction: obj.instruction ?? null,
      schedule: obj.schedule ?? null,
      kind: obj.kind ?? null,
      delivery: obj.delivery ?? null,
      own_model: obj.own_model ?? null,
      tool_limits: obj.tool_limits ?? null,
      private_notes: obj.private_notes ?? null,
      condition: obj.condition ?? null,
      active_hours: obj.active_hours ?? null,
    },
  };
}

function normalizeRoutine(r: RoutineMetadata): NormalizedJob {
  const schedule =
    r.schedule && typeof r.schedule === "object" && !Array.isArray(r.schedule)
      ? { ...(r.schedule as Record<string, unknown>), ...(r.timezone !== undefined ? { timezone: r.timezone } : {}) }
      : r.timezone !== undefined
        ? { value: r.schedule ?? null, timezone: r.timezone }
        : (r.schedule ?? null);
  return {
    name: (r.name ?? "").trim() || "(no name)",
    enabled: typeof r.active === "boolean" ? r.active : null,
    fields: {
      instruction: r.instruction ?? null,
      schedule,
      kind: "prompt",
      delivery: null,
      own_model: null,
      tool_limits: null,
      private_notes: null,
      condition: null,
      active_hours: null,
    },
  };
}

export interface SkippedIndex {
  exact: Map<string, SkippedEntry>;
  /** Entries that may cover child paths (`parent/...`). Excludes files left out for their name. */
  folder: Map<string, SkippedEntry>;
}

export function buildSkippedIndex(skipped: readonly SkippedEntry[]): SkippedIndex {
  const exact = new Map<string, SkippedEntry>();
  const folder = new Map<string, SkippedEntry>();
  for (const skip of skipped) {
    const p = skip.path.replace(/\/+$/, "");
    if (!p) continue;
    if (!exact.has(p)) exact.set(p, skip);
    // A file left out for its name covers only itself: a real folder can show the same decoded name.
    // A non-UTF-8 file or link skip also covers only itself: an earlier backup cannot hold children
    // of a non-UTF-8 name because that name stopped the backup, so a match is a different folder.
    const isNonUtf8NonDir = typeof skip.detail === "string" && skip.detail.endsWith(NOT_UTF8_NAME_NOTE);
    if ((!isNameSkip(skip) || isFolderNameSkip(skip)) && !isNonUtf8NonDir && !folder.has(p)) {
      folder.set(p, skip);
    }
  }
  for (const skip of skipped) {
    if ((!isNameSkip(skip) && skip.reason !== "excluded_by_ignore") || !skip.path.includes("\\")) continue;
    const rawNoSlash = skip.path.replace(/\/+$/, "");
    const trailingBackslash = rawNoSlash.endsWith("\\");
    const alt = rawNoSlash.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!alt) continue;
    if (!exact.has(alt)) exact.set(alt, skip);
    // Only a folder skip (not ending in `\`) may cover child paths through its `\` -> `/` alias. An
    // ignored entry does not say if it is a folder, so it covers only itself.
    if (isFolderNameSkip(skip) && !trailingBackslash && !folder.has(alt)) folder.set(alt, skip);
  }
  return { exact, folder };
}

function lookupCoveringSkip(path: string, index: SkippedIndex): SkippedEntry | null {
  const hit = index.exact.get(path);
  if (hit) return hit;
  let slash = path.lastIndexOf("/");
  while (slash > 0) {
    const parent = index.folder.get(path.slice(0, slash));
    if (parent) return parent;
    slash = path.lastIndexOf("/", slash - 1);
  }
  return null;
}

export function findCoveringSkip(
  entry: Pick<BundleFileEntry, "runtime_path" | "bundle_path">,
  index: SkippedIndex,
): SkippedEntry | null {
  return lookupCoveringSkip(entry.runtime_path, index) ?? lookupCoveringSkip(entry.bundle_path, index);
}

function stripRoutineActive(record: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  for (const field of ["routines", "oneTimeRoutines", "webhookRoutines"] as const) {
    const list = copy[field];
    if (!Array.isArray(list)) continue;
    copy[field] = list.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const { active: _active, ...rest } = item as Record<string, unknown>;
      return rest;
    });
  }
  return copy;
}

function isOnlyRoutineActiveChanged(beforeBytes: Uint8Array, afterBytes: Uint8Array): boolean {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const a = JSON.parse(decoder.decode(beforeBytes)) as unknown;
    const b = JSON.parse(decoder.decode(afterBytes)) as unknown;
    if (!a || typeof a !== "object" || Array.isArray(a)) return false;
    if (!b || typeof b !== "object" || Array.isArray(b)) return false;
    const aStripped = stripRoutineActive(a as Record<string, unknown>);
    const bStripped = stripRoutineActive(b as Record<string, unknown>);
    return canonicalJson(aStripped) === canonicalJson(bStripped);
  } catch {
    return false;
  }
}

async function readJobsForCopy(
  manifest: BundleManifest,
  safeManifest: BundleManifest,
  droppedAgentDetails: boolean,
  reader: BundleReader,
): Promise<{ status: MoveJobsStatus; jobs: NormalizedJob[] | null }> {
  if (manifest.source.runtime !== "openclaw") {
    const status = resolveJobsStatus({
      input: manifest,
      jobsEntry: undefined,
      parsedOk: false,
      safeManifest,
      droppedAgentDetails,
    });
    if (status.status !== "read") {
      return { status, jobs: null };
    }
    const routines = safeManifest.agent.routines_metadata ?? [];
    return {
      status,
      jobs: routines.map(normalizeRoutine),
    };
  }

  const jobsEntry = manifest.files.find(isOpenClawJobsFile);
  if (!jobsEntry) {
    return {
      status: resolveJobsStatus({ input: manifest, jobsEntry: undefined, parsedOk: false }),
      jobs: null,
    };
  }
  // Also when the filter left it out because it has the same content as an untrusted file.
  if (jobsEntry.trust_state === "quarantined" || !safeManifest.files.some(isOpenClawJobsFile)) {
    return {
      status: { status: "not_read", reason: "The scheduled jobs file is marked as untrusted." },
      jobs: null,
    };
  }
  const bytes = await reader.read(jobsEntry);
  const parsed = readOpenClawJobs(bytes);
  if (!parsed) {
    return {
      status: { status: "not_read", reason: "The scheduled jobs file could not be read." },
      jobs: null,
    };
  }
  const jobs: NormalizedJob[] = [];
  for (const raw of parsed.jobs) {
    const normalized = normalizeJobObject(raw);
    if (normalized) jobs.push(normalized);
  }
  return {
    status: { status: "read", reason: null },
    jobs,
  };
}

function compareJobs(
  beforeJobs: readonly NormalizedJob[],
  afterJobs: readonly NormalizedJob[],
): CopyChange[] {
  const beforeByName = new Map<string, NormalizedJob[]>();
  const afterByName = new Map<string, NormalizedJob[]>();
  for (const job of beforeJobs) {
    const list = beforeByName.get(job.name);
    if (list) list.push(job);
    else beforeByName.set(job.name, [job]);
  }
  for (const job of afterJobs) {
    const list = afterByName.get(job.name);
    if (list) list.push(job);
    else afterByName.set(job.name, [job]);
  }

  const names = [...new Set([...beforeByName.keys(), ...afterByName.keys()])].sort();
  const changes: CopyChange[] = [];

  for (const name of names) {
    const bList = beforeByName.get(name) ?? [];
    const aList = afterByName.get(name) ?? [];

    // First pair jobs whose non-enabled fields match identically (multiset match).
    const aBySig = new Map<string, number[]>();
    for (let i = 0; i < aList.length; i++) {
      const sig = canonicalJson(aList[i]!.fields);
      const bucket = aBySig.get(sig);
      if (bucket) bucket.push(i);
      else aBySig.set(sig, [i]);
    }
    const matchedB = new Set<number>();
    const matchedA = new Set<number>();
    for (let i = 0; i < bList.length; i++) {
      const sig = canonicalJson(bList[i]!.fields);
      const bucket = aBySig.get(sig);
      if (bucket && bucket.length > 0) {
        matchedB.add(i);
        matchedA.add(bucket.shift()!);
      }
    }

    const remB = bList.filter((_, i) => !matchedB.has(i));
    const remA = aList.filter((_, i) => !matchedA.has(i));
    const paired = Math.min(remB.length, remA.length);
    for (let i = 0; i < paired; i++) {
      const bf = remB[i]!.fields;
      const af = remA[i]!.fields;
      const diffFields: string[] = [];
      for (const f of JOB_FIELD_NAMES) {
        if (canonicalJson(bf[f]) !== canonicalJson(af[f])) {
          diffFields.push(f);
        }
      }
      if (diffFields.length > 0) {
        changes.push({
          kind: "job",
          name,
          action: "update",
          reasons: [],
          fields: diffFields,
        });
      }
    }
    for (let i = paired; i < remB.length; i++) {
      changes.push({ kind: "job", name, action: "delete", reasons: [] });
    }
    for (let i = paired; i < remA.length; i++) {
      changes.push({ kind: "job", name, action: "add", reasons: [] });
    }
  }

  return changes;
}

/**
 * Compares two copies of the same agent to report what a person must update in a migrated copy.
 * Matches files by `bundle_path`, never by `runtime_path`, and never reads file contents except
 * OpenClaw jobs files and (when changed) OpenBot `openbot/agent.json` records.
 */
export async function compareCopies(
  before: BundleSource,
  after: BundleSource,
  options?: BundleReadOptions,
): Promise<CopyComparison> {
  if (before.manifest.agent_uid !== after.manifest.agent_uid) {
    throw new Error(
      `Cannot compare copies of different agents (${before.manifest.agent_uid} vs ${after.manifest.agent_uid}).`,
    );
  }

  const beforeReader = new BundleReader(before, options);
  const afterReader = new BundleReader(after, options);

  try {
    const beforeSafe = withoutUntrustedFiles(before.manifest);
    const afterSafe = withoutUntrustedFiles(after.manifest);

    const had = new Map<string, BundleFileEntry>();
    for (const entry of beforeSafe.manifest.files) {
      if (!isOpenClawJobsFile(entry)) had.set(entry.bundle_path, entry);
    }

    const ok = new Map<string, BundleFileEntry>();
    for (const entry of afterSafe.manifest.files) {
      if (!isOpenClawJobsFile(entry)) ok.set(entry.bundle_path, entry);
    }

    const afterRaw = new Map<string, BundleFileEntry>();
    const afterQuarantinedShas = new Set<string>();
    for (const entry of after.manifest.files) {
      if (!isOpenClawJobsFile(entry)) afterRaw.set(entry.bundle_path, entry);
      if (entry.trust_state === "quarantined" && entry.bytes > 0 && entry.sha256) {
        afterQuarantinedShas.add(entry.sha256);
      }
    }

    const afterLeftOut = new Map<string, { entry: BundleFileEntry; reason: "untrusted" | "tied_to_untrusted" }>();
    for (const item of afterSafe.leftOutEntries) {
      afterLeftOut.set(item.entry.bundle_path, item);
    }

    const changes: CopyChange[] = [];
    const untrustedLeftOutSet = new Set<string>();

    // Check OpenBot record diff when both exist, are safe, and digest changed.
    let ignoreOpenBotRecordDiff = false;
    if (
      before.manifest.source.runtime === "openbot" &&
      after.manifest.source.runtime === "openbot"
    ) {
      const prevRec = had.get(OPENBOT_RECORD_BUNDLE_PATH);
      const nextRec = ok.get(OPENBOT_RECORD_BUNDLE_PATH);
      if (prevRec && nextRec && prevRec.sha256 !== nextRec.sha256) {
        const [prevBytes, nextBytes] = await Promise.all([
          beforeReader.read(prevRec),
          afterReader.read(nextRec),
        ]);
        ignoreOpenBotRecordDiff = isOnlyRoutineActiveChanged(prevBytes, nextBytes);
      }
    }

    const afterSkippedIndex = buildSkippedIndex(after.manifest.skipped);

    const allPaths = new Set<string>([...had.keys(), ...ok.keys(), ...afterLeftOut.keys()]);
    for (const bp of allPaths) {
      const prev = had.get(bp);
      const nextOk = ok.get(bp);
      const leftOut = afterLeftOut.get(bp);

      if (leftOut && isOpenClawJobsFile(leftOut.entry)) {
        // Jobs file is reported via `jobs.after`; still record untrusted path if not previously had.
        untrustedLeftOutSet.add(leftOut.entry.runtime_path);
        continue;
      }

      if (prev && leftOut) {
        // Was trusted before, now untrusted or tied to an untrusted file.
        changes.push({
          kind: moveItemKindForSlot(prev.slot),
          name: leftOut.entry.runtime_path,
          action: "remove",
          bundle_path: bp,
          reasons: [leftOut.reason],
        });
        continue;
      }

      if (!prev && leftOut) {
        untrustedLeftOutSet.add(leftOut.entry.runtime_path);
        continue;
      }

      if (prev && !afterRaw.has(bp)) {
        const skip = findCoveringSkip(prev, afterSkippedIndex);
        if (skip) {
          changes.push({
            kind: moveItemKindForSlot(prev.slot),
            name: prev.runtime_path,
            action: "check_by_hand",
            bundle_path: bp,
            reasons: [skip.reason],
          });
        } else {
          changes.push({
            kind: moveItemKindForSlot(prev.slot),
            name: prev.runtime_path,
            action: "delete",
            bundle_path: bp,
            reasons: [],
          });
        }
        continue;
      }

      if (!prev && nextOk) {
        if (nextOk.bytes > 0 && afterQuarantinedShas.has(nextOk.sha256)) {
          untrustedLeftOutSet.add(nextOk.runtime_path);
          continue;
        }
        changes.push({
          kind: moveItemKindForSlot(nextOk.slot),
          name: nextOk.runtime_path,
          action: "add",
          bundle_path: bp,
          reasons: nextOk.trust_state === "unknown" ? ["unknown_source"] : [],
        });
        continue;
      }

      if (prev && nextOk) {
        if (prev.sha256 !== nextOk.sha256) {
          if (bp === OPENBOT_RECORD_BUNDLE_PATH && ignoreOpenBotRecordDiff) continue;
          if (nextOk.bytes > 0 && afterQuarantinedShas.has(nextOk.sha256)) {
            untrustedLeftOutSet.add(nextOk.runtime_path);
            changes.push({
              kind: moveItemKindForSlot(prev.slot),
              name: nextOk.runtime_path,
              action: "remove",
              bundle_path: bp,
              reasons: ["tied_to_untrusted"],
            });
            continue;
          }
          changes.push({
            kind: moveItemKindForSlot(nextOk.slot),
            name: nextOk.runtime_path,
            action: "update",
            bundle_path: bp,
            reasons: nextOk.trust_state === "unknown" ? ["unknown_source"] : [],
          });
        } else if (nextOk.bytes > 0 && afterQuarantinedShas.has(nextOk.sha256)) {
          changes.push({
            kind: moveItemKindForSlot(nextOk.slot),
            name: nextOk.runtime_path,
            action: "review",
            bundle_path: bp,
            reasons: ["same_text_as_untrusted"],
          });
        } else if (prev.trust_state === "trusted" && nextOk.trust_state === "unknown") {
          changes.push({
            kind: moveItemKindForSlot(nextOk.slot),
            name: nextOk.runtime_path,
            action: "review",
            bundle_path: bp,
            reasons: ["unknown_source"],
          });
        }
      }
    }

    if (afterSafe.droppedAgentDetails && !beforeSafe.droppedAgentDetails) {
      changes.push({
        kind: "name",
        name: "Agent name and details",
        action: "remove",
        reasons: ["tied_to_untrusted"],
      });
    }

    // Jobs comparison
    const [beforeJobsInfo, afterJobsInfo] = await Promise.all([
      readJobsForCopy(before.manifest, beforeSafe.manifest, beforeSafe.droppedAgentDetails, beforeReader),
      readJobsForCopy(after.manifest, afterSafe.manifest, afterSafe.droppedAgentDetails, afterReader),
    ]);

    const compared = beforeJobsInfo.jobs !== null && afterJobsInfo.jobs !== null;
    if (compared) {
      changes.push(...compareJobs(beforeJobsInfo.jobs!, afterJobsInfo.jobs!));
    }

    const total = afterJobsInfo.jobs !== null ? afterJobsInfo.jobs.length : null;
    const off =
      afterJobsInfo.jobs !== null
        ? afterJobsInfo.jobs.filter((j) => j.enabled === false).length
        : null;
    const still_on =
      afterJobsInfo.jobs !== null
        ? afterJobsInfo.jobs.filter((j) => j.enabled === true).map((j) => j.name)
        : [];

    changes.sort((a, b) => {
      const act = ACTION_ORDER[a.action] - ACTION_ORDER[b.action];
      if (act !== 0) return act;
      const k = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
      if (k !== 0) return k;
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      const ap = a.bundle_path ?? "";
      const bp = b.bundle_path ?? "";
      return ap < bp ? -1 : ap > bp ? 1 : 0;
    });

    const untrusted_left_out = [...untrustedLeftOutSet].sort();

    return {
      from_snapshot_id: before.manifest.snapshot_id,
      to_snapshot_id: after.manifest.snapshot_id,
      from_created_at: before.manifest.created_at,
      to_created_at: after.manifest.created_at,
      complete: before.manifest.status === "complete" && after.manifest.status === "complete",
      changes,
      untrusted_left_out,
      jobs: {
        before: beforeJobsInfo.status,
        after: afterJobsInfo.status,
        compared,
        total,
        off,
        still_on,
      },
    };
  } finally {
    await Promise.allSettled([beforeReader.close(), afterReader.close()]);
  }
}
