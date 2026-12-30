import { listBuzzMove } from "@arbory/adapter-buzz";
import { listOpenBotMove } from "@arbory/adapter-openbot";
import { listOpenClawMove } from "@arbory/adapter-openclaw";
import {
  BundleReader,
  compareCopies,
  formatJobSchedule,
  GROUP_ORDER,
  KIND_ORDER,
  withoutUntrustedFiles,
  type BundleReadOptions,
  type BundleSource,
  type CopyChange,
  type CopyChangeAction,
  type CopyComparison,
  type MoveCounts,
  type MoveGroup,
  type MoveItem,
  type MoveItemKind,
  type MoveJobLoss,
  type MoveJobsState,
  type MoveJobsStatus,
  type MoveList,
  type MoveReason,
  type RuntimeKind,
} from "@arbory/core";

export {
  compareCopies,
  formatJobSchedule,
  type CopyChange,
  type CopyChangeAction,
  type CopyComparison,
  type MoveCounts,
  type MoveGroup,
  type MoveItem,
  type MoveItemKind,
  type MoveJobLoss,
  type MoveJobsState,
  type MoveJobsStatus,
  type MoveList,
  type MoveReason,
};

export interface MakeMoveListOptions extends BundleReadOptions {
  /** Reference time used to decide whether one-time jobs have already passed (defaults to now). */
  now?: Date;
  /** Override OpenBot memory limit (upstream default is 256). */
  memoryLimit?: number;
}

const OPENBOT_RECORD_BUNDLE_PATH = "openbot/agent.json";

async function readOpenBotRecordExtras(
  source: BundleSource,
  options?: BundleReadOptions,
): Promise<{ archivedCount: number; hasLimits: boolean }> {
  const safe = withoutUntrustedFiles(source.manifest);
  const recordEntry = safe.manifest.files.find((f) => f.bundle_path === OPENBOT_RECORD_BUNDLE_PATH);
  if (!recordEntry) return { archivedCount: 0, hasLimits: false };

  const reader = new BundleReader(source, options);
  let bytes: Uint8Array;
  try {
    bytes = await reader.read(recordEntry);
  } finally {
    await reader.close();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return { archivedCount: 0, hasLimits: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { archivedCount: 0, hasLimits: false };
  }
  const obj = parsed as Record<string, unknown>;
  const archivedCount = Array.isArray(obj.archivedMemories) ? obj.archivedMemories.length : 0;
  const prefs = obj.preferences;
  const hasLimits = Boolean(
    prefs && typeof prefs === "object" && !Array.isArray(prefs) && Object.keys(prefs).length > 0,
  );
  return { archivedCount, hasLimits };
}

function insertSorted(items: MoveItem[], extra: MoveItem): MoveItem[] {
  const next = [...items, extra];
  next.sort((a, b) => {
    const g = GROUP_ORDER[a.group] - GROUP_ORDER[b.group];
    if (g !== 0) return g;
    return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  });
  return next;
}

/**
 * Computes what comes along, changes, and stays behind when moving an agent copy to `target`.
 * Runs the target runtime's own planner without writing any file or archive.
 */
export async function makeMoveList(
  source: BundleSource,
  target: RuntimeKind,
  options?: MakeMoveListOptions,
): Promise<MoveList> {
  let list: MoveList;
  if (target === "openbot") {
    list = await listOpenBotMove(source, options);
  } else if (target === "buzz") {
    list = await listBuzzMove(source, options);
  } else if (target === "openclaw") {
    list = await listOpenClawMove(source, options);
  } else {
    throw new Error(`Unsupported migration target runtime: ${target}`);
  }

  if (source.manifest.source.runtime === "openbot" && target !== "openbot") {
    const extras = await readOpenBotRecordExtras(source, options);
    let items = list.items;
    let archivedMemories = list.counts.archived_memories;

    if (extras.archivedCount > 0) {
      archivedMemories = extras.archivedCount;
      items = insertSorted(items, {
        kind: "memory",
        name: "Archived memories",
        group: "stays_behind",
        reasons: ["no_place"],
        notes: [
          `${extras.archivedCount} archived ${extras.archivedCount === 1 ? "memory is" : "memories are"} stored only in the OpenBot agent record.`,
        ],
        bundle_paths: [],
      });
    }
    if (extras.hasLimits) {
      items = insertSorted(items, {
        kind: "setting",
        name: "Access limits",
        group: "stays_behind",
        reasons: ["no_place"],
        notes: ["Access limits are stored only in the OpenBot agent record."],
        bundle_paths: [],
      });
    }

    if (items !== list.items || archivedMemories !== list.counts.archived_memories) {
      list = {
        ...list,
        counts: { ...list.counts, archived_memories: archivedMemories },
        items,
      };
    }
  }

  return list;
}
