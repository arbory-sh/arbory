/**
 * Puts the live memories of the OpenBot connection into the copy of one agent.
 *
 * Names, routines, archived memories and settings come from the export, instructions and skills from
 * the folder. When no export is given any more, what the last copy took from it is carried over, so
 * that the person can delete the export file and still get new memories.
 */
import {
  stringifyCanonicalJson,
  type AgentDiscoverySource,
  type BundlePayload,
  type CollectedCandidateFile,
  type CollectionResult,
  type SkippedEntry,
} from "@arbory/core";
import { mergeOpenBotMemories, type MemoryMergeReport, type MemorySet, type StoredMemory } from "./memory-merge.js";
import { buildExportMemoriesMarkdown } from "./rendered.js";
import type { RawTransferAgent } from "./transfer.js";

/** The value of `arboryMemorySource` in a record whose memories were read from the connection. */
export const OPENBOT_CONNECTION_SOURCE = "connection";

/** Where the files that come from the connection alone are said to be from. */
export const OPENBOT_CONNECTION_PATH = "openbot-connection/";

const RECORD = "openbot/agent.json";
const RENDERED = "openbot/MEMORY.md";

export type AgentRecord = Record<string, unknown>;

export function parseOpenBotRecord(bytes: Uint8Array | undefined): AgentRecord | null {
  if (!bytes) return null;
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as AgentRecord) : null;
  } catch {
    return null;
  }
}

/** The active and archived memories of a record, in either form that OpenBot writes. */
export function recordMemories(record: AgentRecord): MemorySet {
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const textOf = (entry: unknown): string => {
    const raw = typeof entry === "string" ? entry : (entry as { text?: unknown } | null)?.text;
    return typeof raw === "string" ? raw.trim() : "";
  };
  const memories = list(record.memories).flatMap((entry): StoredMemory[] => {
    const text = textOf(entry);
    if (!text) return [];
    const { inclusion, hidden_by_openbot: hidden } = (typeof entry === "object" ? entry : {}) as StoredMemory;
    return [{ text, ...(inclusion ? { inclusion } : {}), ...(hidden ? { hidden_by_openbot: true as const } : {}) }];
  });
  return { memories, archived: list(record.archivedMemories).map(textOf).filter(Boolean) };
}

/** Whether a copy was made with an export: its files under `agents/` are the export's. */
export function copyHoldsExport(files: ReadonlyArray<{ runtime_path: string }>): boolean {
  return files.some((f) => f.runtime_path.startsWith("agents/"));
}

export function copyUsesConnection(copy: BundlePayload | null): boolean {
  return parseOpenBotRecord(copy?.blobs.get(RECORD))?.arboryMemorySource === OPENBOT_CONNECTION_SOURCE;
}

export interface ConnectionCopyInput {
  agent: { runtime_agent_id: string; sources?: AgentDiscoverySource[] };
  /** What the adapter read from the folder and the export. */
  collected: CollectionResult;
  /** The last uploaded copy of the agent, when there is one. */
  previous: BundlePayload | null;
  /** When the live list was last read into an uploaded copy, or null. */
  readAt: string | null;
  /** The active memory texts, or null when the connection gave none for this agent. */
  live: readonly string[] | null;
  /** False leaves what the last copy took from an export out. */
  carryExport?: boolean;
  /** Whether `.arboryignore` of the folder names a file of an export. */
  isIgnored?: (path: string) => boolean;
}

export interface ConnectionCopy {
  collection: CollectionResult;
  sources: AgentDiscoverySource[];
  report: MemoryMergeReport;
}

function candidate(
  bundle_path: string,
  runtime_path: string,
  slot: CollectedCandidateFile["slot"],
  text: string,
  mime_type: string,
): CollectedCandidateFile {
  return {
    bundle_path,
    runtime_path,
    slot,
    bytes: new TextEncoder().encode(text),
    executable: false,
    mime_type,
    trust_state: "trusted",
  };
}

/** The files and facts of the last copy that came from an export, which this pass does not have. */
function carriedFromLastCopy(
  collected: CollectionResult,
  previous: BundlePayload,
  isIgnored: (path: string) => boolean,
): CollectionResult {
  const here = new Set(collected.candidates.map((c) => c.bundle_path));
  const carried = previous.manifest.files.flatMap((file): CollectedCandidateFile[] => {
    const bytes = previous.blobs.get(file.bundle_path);
    const written = file.bundle_path === RECORD || /^agents\/[^/]+\/memories\.md$/.test(file.runtime_path);
    if (!bytes || written || here.has(file.bundle_path) || !file.runtime_path.startsWith("agents/")) return [];
    if (isIgnored(file.runtime_path)) return [];
    return [
      {
        bundle_path: file.bundle_path,
        runtime_path: file.runtime_path,
        slot: file.slot,
        bytes,
        executable: file.executable,
        mime_type: file.mime_type,
        trust_state: file.trust_state,
        ...(file.skill_name ? { skill_name: file.skill_name } : {}),
      },
    ];
  });
  // What was left out of the export stays said. Memories are read again, so theirs is not.
  const key = (entry: SkippedEntry) => `${entry.reason}:${entry.path}`;
  const known = new Set(collected.skipped.map(key));
  const leftOut = previous.manifest.skipped.filter(
    (s) =>
      (s.path.startsWith("agents/") || s.reason === "secret_blocked") &&
      !/^openbot\/(?:archived-)?memories\//.test(s.path) &&
      !known.has(key(s)),
  );
  const exportedAt = previous.manifest.source.exported_at;
  const version = previous.manifest.source.runtime_version;
  return {
    ...collected,
    source: {
      ...collected.source,
      ...(version ? { runtime_version: version } : {}),
      ...(exportedAt ? { exported_at: exportedAt } : {}),
    },
    agent: { ...previous.manifest.agent, name: collected.agent.name },
    candidates: [...collected.candidates, ...carried],
    skipped: [...collected.skipped, ...leftOut],
    unrestorable: previous.manifest.unrestorable,
  };
}

/** `openbot/MEMORY.md` for the merged memories, unless the folder has a memory file of its own. */
function withRenderedMemories(
  candidates: CollectedCandidateFile[],
  record: AgentRecord,
  renderedPath: string,
): CollectedCandidateFile[] {
  const at = candidates.find((c) => c.bundle_path === RENDERED);
  const isRendering = at !== undefined && /^(?:agents\/[^/]+|openbot-connection)\/memories\.md$/.test(at.runtime_path);
  if (at && !isRendering && !/^agents\/[^/]+\/workspace\//.test(at.runtime_path)) return candidates;
  const markdown = buildExportMemoriesMarkdown(record as unknown as RawTransferAgent);
  if (!markdown) return isRendering ? candidates.filter((c) => c !== at) : candidates;
  const rendered = candidate(RENDERED, renderedPath, "memory_curated", markdown, "text/markdown");
  if (!at) return [...candidates, rendered];
  if (isRendering) return candidates.map((c) => (c === at ? rendered : c));
  // The memory file of the export's workspace keeps its content under its other name.
  return [...candidates.map((c) => (c === at ? { ...c, bundle_path: "openbot/workspace-MEMORY.md" } : c)), rendered];
}

/** Returns null when the connection has nothing to do with this agent: then nothing changes. */
export function applyOpenBotConnection(input: ConnectionCopyInput): ConnectionCopy | null {
  const { agent, previous, live, carryExport = true, isIgnored = () => false } = input;
  const before = copyUsesConnection(previous);
  if (live === null && !before) return null;

  const exportRecordFile = input.collected.candidates.find((c) => c.bundle_path === RECORD);
  const exportRecord = parseOpenBotRecord(exportRecordFile?.bytes);
  const stored = parseOpenBotRecord(previous?.blobs.get(RECORD));
  const carry = !exportRecord && carryExport && previous !== null && copyHoldsExport(previous.manifest.files);
  // Without the carried export, a stored record gives only its memories.
  const collected = carry ? carriedFromLastCopy(input.collected, previous!, isIgnored) : input.collected;

  const storedReadAt = before ? (input.readAt ?? previous?.manifest.created_at ?? null) : null;
  const merged = mergeOpenBotMemories({
    exported: exportRecord
      ? { ...recordMemories(exportRecord), exportedAt: input.collected.source.exported_at ?? null }
      : null,
    live,
    previous: stored
      ? {
          ...recordMemories(stored),
          exportedAt: previous!.manifest.source.exported_at ?? null,
          readAt: storedReadAt,
        }
      : null,
  });

  const base: AgentRecord = exportRecord ?? (carry ? { ...stored } : { key: agent.runtime_agent_id });
  const record: AgentRecord = {
    ...base,
    memories: merged.memories,
    ...(merged.archived.length > 0 || "archivedMemories" in base ? { archivedMemories: merged.archived } : {}),
    arboryMemorySource: OPENBOT_CONNECTION_SOURCE,
  };
  // A record without a name is not from an export: a restore takes only its memories.
  const fromExport = typeof record.name === "string";
  const root = fromExport ? `agents/${String(record.key)}/` : OPENBOT_CONNECTION_PATH;
  const recordFile = candidate(RECORD, `${root}agent.json`, "runtime_asset", stringifyCanonicalJson(record), "application/json");
  const others = collected.candidates.filter((c) => c.bundle_path !== RECORD);
  const sources = new Set<AgentDiscoverySource>(agent.sources ?? ["folder"]);
  if (fromExport) sources.add("openbot_export");
  sources.add("openbot_mcp");

  return {
    collection: {
      ...collected,
      candidates: withRenderedMemories([recordFile, ...others], record, `${root}memories.md`),
      ...(fromExport
        ? {}
        : {
            unrestorable: [
              {
                category: "openbot_stage_a",
                summary:
                  "Instructions and skills come from the agent folder and active memories from the OpenBot connection. The name, routines, archived memories and settings need an OpenBot export.",
              },
            ],
          }),
    },
    sources: [...sources],
    report: merged.report,
  };
}
