/**
 * Decides whether an upload made with an OpenBot export may replace the last uploaded copy of an
 * agent. A smaller or older export must never do that silently. Also the messages for a copy in
 * Arbory that is kept because it conflicts with this machine or was edited in the web app.
 */
import {
  normalizeBundleRelativePath,
  sha256Hex,
  shellWord,
  stringifyCanonicalJson,
  type BundleManifest,
  type CollectionResult,
  type DiscoveredAgent,
} from "@arbory/core";
import { withoutOpenBotOwnSkills } from "@arbory/adapter-openbot";
import { resolve } from "node:path";
import { isSecretPath, suggestCommand } from "./cli-command.js";
import { displayLine } from "./display.js";
import { describeHeldBackItem, printableName } from "./scan-protocol.js";

/** The parts of a copy that a newer upload can remove. */
export interface CopyItems {
  memories: Array<{ key: string; archived: boolean }>;
  routines: Array<{ key: string; kind: string; name: string }>;
  skills: string[];
}

interface CopyFile {
  bundle_path: string;
  runtime_path: string;
  slot: string;
  skill_name?: string | null;
}

const ROUTINE_FIELDS = [
  ["routines", "routine"],
  ["oneTimeRoutines", "one-time routine"],
  ["webhookRoutines", "webhook routine"],
] as const;

/** What makes a routine the same routine. Switching it on or off is not a change. */
const ROUTINE_CONTENT = [
  "name", "instruction", "schedule", "timezone", "at", "runAt", "scheduledAt", "scheduledFor", "eventType", "filters",
] as const;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function readCopyItems(files: readonly CopyFile[], readBytes: (bundlePath: string) => Uint8Array | undefined): CopyItems {
  const items: CopyItems = { memories: [], routines: [], skills: [] };
  const skills = new Set<string>();
  // A copy of an earlier version holds OpenBot's own skills. Leaving them out now removes nothing of the agent.
  for (const file of withoutOpenBotOwnSkills(files).rest) {
    if (file.slot !== "skill" && file.slot !== "skill_learned") continue;
    skills.add(file.skill_name || file.bundle_path.replace(/^openbot\/skills\//, "").split("/")[0]!);
  }
  items.skills = [...skills].sort();

  const bytes = readBytes("openbot/agent.json");
  if (!bytes) return items;
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
  } catch {
    return items;
  }
  for (const [field, archived] of [["memories", false], ["archivedMemories", true]] as const) {
    for (const memory of list(record[field])) {
      const raw = typeof memory === "string" ? memory : (memory as { text?: unknown } | null)?.text;
      const text = typeof raw === "string" ? raw.trim() : "";
      if (text) items.memories.push({ key: text, archived });
    }
  }
  for (const [field, kind] of ROUTINE_FIELDS) {
    for (const routine of list(record[field])) {
      if (!routine || typeof routine !== "object") continue;
      const values = routine as Record<string, unknown>;
      const content = Object.fromEntries(
        ROUTINE_CONTENT.flatMap((key) => (values[key] === undefined ? [] : [[key, values[key]]])),
      );
      items.routines.push({
        key: stringifyCanonicalJson(content),
        kind,
        name: typeof values.name === "string" ? values.name.trim() : "",
      });
    }
  }
  return items;
}

/** The entries of `from` that `other` does not have, counting repeats. */
function missingFrom<T>(from: readonly T[], other: readonly T[], keyOf: (item: T) => string): T[] {
  const left = new Map<string, number>();
  for (const item of other) left.set(keyOf(item), (left.get(keyOf(item)) ?? 0) + 1);
  return from.filter((item) => {
    const count = left.get(keyOf(item)) ?? 0;
    if (count > 0) left.set(keyOf(item), count - 1);
    return count === 0;
  });
}

function difference(from: CopyItems, other: CopyItems): CopyItems {
  return {
    memories: missingFrom(from.memories, other.memories, (m) => m.key),
    routines: missingFrom(from.routines, other.routines, (r) => r.key),
    skills: missingFrom(from.skills, other.skills, (name) => name),
  };
}

/** Memories as counts, never as text; routines and skills by name, after the secret check. */
function describeItems(items: CopyItems): string[] {
  const counted = (n: number, one: string, many: string) => (n > 0 ? [`${n} ${n === 1 ? one : many}`] : []);
  const archived = items.memories.filter((m) => m.archived).length;
  const named = [
    ...items.routines.map((r) => (r.name ? `${r.kind} "${printableName(r.name)}"` : `1 ${r.kind}`)),
    ...items.skills.map((name) => `skill "${printableName(name)}"`),
  ];
  return [
    ...counted(items.memories.length - archived, "memory", "memories"),
    ...counted(archived, "archived memory", "archived memories"),
    ...named,
  ];
}

export type KeepRule = "older" | "unknown_time" | "all_gone";

export interface CopyVerdict {
  /** Set when the last copy is kept unless the user asks to replace it. `note` is its own sentence. */
  keep?: { rule: KeepRule; reason: string; note?: string };
  /** `Removed since the last copy: ...`, or null when nothing is removed. */
  removed: string | null;
}

export interface ComparedCopy {
  items: CopyItems;
  exportedAt: string | null;
}

/** Two export times as `2026-12-01 10:00 UTC`, with seconds when the minutes are the same. */
function formatExportTimes(first: string, second: string): [string, string] {
  const at = (value: string, length: number) => `${new Date(value).toISOString().slice(0, length).replace("T", " ")} UTC`;
  const length = at(first, 16) === at(second, 16) ? 19 : 16;
  return [at(first, length), at(second, length)];
}

export function judgeExportCopy(last: ComparedCopy, next: ComparedCopy): CopyVerdict {
  const gone = describeItems(difference(last.items, next.items));
  const added = describeItems(difference(next.items, last.items));
  const removed =
    gone.length === 0
      ? null
      : [
          `Removed since the last copy: ${gone.join(", ")}.`,
          ...(added.length > 0 ? [`Added since then: ${added.join(", ")}.`] : []),
          "The earlier version is still in Arbory.",
        ].join(" ");
  const keep = (rule: KeepRule, reason: string): CopyVerdict => ({ keep: { rule, reason }, removed });
  const time = (value: string | null) => (value === null ? Number.NaN : Date.parse(value));
  const lastAt = time(last.exportedAt);
  const nextAt = time(next.exportedAt);

  if (nextAt < lastAt) {
    const [made, lastMade] = formatExportTimes(next.exportedAt!, last.exportedAt!);
    return keep(
      "older",
      `this export is older than the one of the last copy (this export made: ${made}, last copy's export made: ${lastMade})`,
    );
  }
  if (Number.isNaN(lastAt) || Number.isNaN(nextAt)) {
    if (gone.length === 0) return { removed };
    const unknown = Number.isNaN(nextAt)
      ? "this export has no export time, so it cannot be compared with the last copy"
      : "the last copy has no export time, so this export cannot be compared with it";
    return keep("unknown_time", `${unknown}, and it would remove ${gone.join(", ")}`);
  }
  const emptied = (["memories", "routines"] as const).filter(
    (kind) => last.items[kind].length > 0 && next.items[kind].length === 0,
  );
  if (emptied.length === 0) return { removed };
  const had = emptied.map((kind) => (emptied.length === 1 ? `${last.items[kind].length}` : `${last.items[kind].length} ${kind}`));
  return keep("all_gone", `this export has ${emptied.map((kind) => `no ${kind}`).join(" and ")}, and the last copy has ${had.join(" and ")}`);
}

/**
 * The word that names an agent in a command: its id as the lists show it. When the lists cannot show
 * the id as it is, the command would not find the agent by it, so the uid takes its place.
 */
export function agentWord(agent: Pick<DiscoveredAgent, "runtime" | "runtime_agent_id" | "agent_uid">): string {
  const id = agent.runtime_agent_id;
  return shellWord(printableName(id) === id ? `${agent.runtime}:${id}` : agent.agent_uid);
}

/**
 * The message for a copy that was kept because of the export that was given. `exportPath` is that
 * export. When it looks like a secret, words take the place of the command.
 */
export function formatKeptForExport(
  label: string,
  agent: Pick<DiscoveredAgent, "runtime_agent_id" | "agent_uid">,
  keep: NonNullable<CopyVerdict["keep"]>,
  exportPath?: string,
): string {
  const id = agentWord({ ...agent, runtime: "openbot" });
  const full = exportPath ? resolve(exportPath) : undefined;
  const hidden = full !== undefined && isSecretPath(full);
  const args = `--openbot-export ${full ? shellWord(full) : "<file>"} --replace-copy`;
  const command = hidden ? null : suggestCommand(`sync ${id} ${args}`);
  const [before, when] = {
    older: ["Export again from OpenBot.", "To upload this export anyway"],
    unknown_time: [undefined, "To upload this export anyway"],
    all_gone: ["This is more often a mistake than a wish.", "If you removed them on purpose"],
  }[keep.rule];
  // Long reasons go over more than one line.
  const reason = keep.reason
    .replace(" (this export made: ", "\n(this export made: ")
    .replace(", and it would remove ", ",\nand it would remove ");
  const lines = [
    ...`Reason: ${reason}.`.split("\n").map((line) => displayLine(line)),
    ...(keep.note ? [displayLine(keep.note)] : []),
    ...(before ? [before] : []),
    command ? `${when}, run:` : `${when}:`,
    ...(hidden
      ? [
          `  Sync ${displayLine(id)} again, give the export's path with --openbot-export, and add --replace-copy.`,
          "  The path of this export is not shown, because it looks like a secret.",
        ]
      : [`  ${command ? displayLine(command) : `sync ${displayLine(id)} with ${displayLine(args)}`}`]),
  ];
  return [`Kept: ${displayLine(label)} — the last copy is kept, and nothing was uploaded.`, ...lines.map((line) => `  ${line}`)].join("\n");
}

const PLATFORM_NAMES: Record<string, string> = {
  openclaw: "OpenClaw",
  openbot: "OpenBot",
  buzz: "Buzz",
};

const MAX_PLATFORM_NAME_CHARS = 64;

/** Shows a known runtime as people write it; anything else is escaped and capped. */
export function formatPlatformName(runtime: string): string {
  if (Object.hasOwn(PLATFORM_NAMES, runtime)) return PLATFORM_NAMES[runtime]!;
  const safe = displayLine(JSON.stringify(runtime));
  return safe.length > MAX_PLATFORM_NAME_CHARS ? `${safe.slice(0, MAX_PLATFORM_NAME_CHARS)}…` : safe;
}

/** Why the latest copy in Arbory is not the one that this machine has. */
export type ConflictCause = "other_platform" | "web_edit" | "other_machine" | "not_recorded";

const CONFLICT_CAUSES: Record<ConflictCause, string> = {
  other_platform: "This identity belongs to an agent on another platform.",
  web_edit: "The copy in Arbory was edited in the web app.",
  other_machine: "The copy in Arbory was uploaded from another machine or from an earlier installation.",
  not_recorded: "The copy in Arbory was uploaded from this machine, but this machine has no record of that upload.",
};

const MAX_DIFFERING_NAMES = 10;

/** The names of the files that differ between the copy in Arbory and what would be uploaded. */
function differingFiles(remote: BundleManifest, local: CollectionResult): string {
  const byPath = (files: ReadonlyArray<{ bundle_path: string; runtime_path: string; sha: string }>) =>
    new Map(files.map((f) => [normalizeBundleRelativePath(f.bundle_path), f]));
  const theirs = byPath(remote.files.map((f) => ({ ...f, sha: f.sha256 })));
  const ours = byPath(local.candidates.map((f) => ({ ...f, sha: sha256Hex(f.bytes) })));
  const names = new Set<string>();
  for (const path of [...theirs.keys(), ...ours.keys()].sort()) {
    if (theirs.get(path)?.sha === ours.get(path)?.sha) continue;
    names.add(describeHeldBackItem((ours.get(path) ?? theirs.get(path))!.runtime_path, local));
  }
  if (names.size === 0) return "none";
  const more = names.size > MAX_DIFFERING_NAMES ? ` and ${names.size - MAX_DIFFERING_NAMES} more` : "";
  return `${[...names].slice(0, MAX_DIFFERING_NAMES).map((name) => displayLine(name)).join(", ")}${more}`;
}

/** How this pass was run: the command that resolves a conflict has to read the same state. */
export interface ConflictRun {
  stateDir?: string;
  openbotRoot?: string;
  openbotExport?: string;
  allowFolderOnly?: boolean;
  noOpenBotConnection?: boolean;
  allowRemoteEdits?: boolean;
}

export interface Conflict {
  label: string;
  agent: Pick<DiscoveredAgent, "runtime" | "runtime_agent_id" | "agent_uid" | "sources">;
  cause: ConflictCause;
  remote: BundleManifest;
  local: CollectionResult;
  /** What this machine and Arbory last agreed on, by bundle path, when it has a record of that. */
  agreed?: Readonly<Record<string, string>>;
}

/** What `--replace-copy` says before it uploads over a conflict. */
export function formatReplacing({ label, cause, remote, local }: Conflict): string {
  if (cause === "other_platform") {
    const platform = formatPlatformName(remote.source.runtime);
    return `${displayLine(label)}: Arbory already has versions of an agent on ${platform} under this identity. --replace-copy adds this machine's version on top of those versions, and deletes nothing.`;
  }
  return `${displayLine(label)}: ${CONFLICT_CAUSES[cause]} Files that differ: ${differingFiles(remote, local)}. --replace-copy uploads this machine's version. The version in Arbory stays in the history.`;
}

/** Whether the copy in Arbory lacks a file of the last agreed one. Without a record, it may. */
function removedInArbory({ remote, local, agreed }: Conflict): boolean {
  const theirs = new Set(remote.files.map((f) => normalizeBundleRelativePath(f.bundle_path)));
  const before = agreed ? Object.keys(agreed) : local.candidates.map((f) => f.bundle_path);
  return before.some((path) => !theirs.has(normalizeBundleRelativePath(path)));
}

/**
 * How to keep the version in Arbory. Nothing is applied from here, so the same change has to be made
 * on this machine. A file of the agent folder wins over the same file of an OpenBot export.
 */
function keepSteps(conflict: Conflict): string[] {
  const { agent, cause, remote } = conflict;
  const change = cause === "web_edit" ? "edit" : "changes";
  const openbot = agent.runtime === "openbot";
  const hasFolder = !agent.sources || agent.sources.includes("folder");
  const usesExport =
    openbot &&
    (Boolean(agent.sources?.includes("openbot_export")) ||
      remote.files.some((f) => f.bundle_path === "openbot/agent.json"));
  const where = !openbot ? "in the agent's folder" : hasFolder ? "in OpenBot or in the agent's folder" : "in OpenBot";
  return [
    `First make the same ${change} ${where}.`,
    ...(openbot && cause === "web_edit" ? ["Arbory does not copy web edits back to OpenBot yet."] : []),
    ...(!usesExport
      ? []
      : hasFolder
        ? [
            "An edit of a file in the agent's folder, such as AGENTS.md, needs no new export.",
            // An older export still holds a removed file, and would bring it back.
            ...(cause === "web_edit" && removedInArbory(conflict)
              ? [
                  "If you remove a file to match, make a new export too, and give its path with --openbot-export in choice 2: an older export can bring the file back.",
                ]
              : []),
            "For what only the export holds, such as memories and routines, make a new export and give its path with --openbot-export in choice 2.",
          ]
        : ["Then make a new export and give its path with --openbot-export in choice 2."]),
    "Then use choice 2, so that both sides are the same again.",
  ];
}

export function formatConflict(conflict: Conflict, run: ConflictRun): string {
  const { label, agent, cause, remote, local } = conflict;
  const id = agentWord(agent);
  // A command without one of these paths would read other data, so then words take its place.
  const hidden: string[] = [];
  const path = (flag: string, value: string | undefined) => {
    if (!value) return [];
    const full = resolve(value);
    if (!isSecretPath(full)) return [flag, shellWord(full)];
    hidden.push(flag);
    return [];
  };
  const paths = [
    ...path("--state-dir", run.stateDir),
    ...path("--openbot-root", run.openbotRoot),
    ...path("--openbot-export", run.openbotExport),
  ];
  const flags = [
    ...(run.allowFolderOnly ? ["--allow-folder-only"] : []),
    ...(run.allowRemoteEdits ? ["--allow-remote-edits"] : []),
    ...(run.noOpenBotConnection ? ["--no-openbot-connection"] : []),
    "--replace-copy",
  ].join(" ");
  const args = [...paths, flags].join(" ");
  const command = suggestCommand(`sync ${id} ${args}`);
  if (cause === "other_platform") {
    const platform = formatPlatformName(remote.source.runtime);
    const migrateCmd = suggestCommand("migrate");
    const migrateStep = migrateCmd
      ? `If this agent is a copy: make the copy again with \`${displayLine(migrateCmd)}\` into an empty folder. The new copy gets its own identity.`
      : "If this agent is a copy: make the copy again with migrate into an empty folder. The new copy gets its own identity.";
    return [
      `Not uploaded: ${displayLine(label)} — this identity belongs to an agent on another platform.`,
      `Arbory has this identity for an agent on ${platform}. Nothing was uploaded, and that agent's versions did not change.`,
      migrateStep,
      ...(hidden.length > 0
        ? [
            `Only if this agent is the one that must go on with this history: sync ${displayLine(id)} with the same paths as before, and add ${flags}. It adds a version on top of the other agent's versions, and deletes nothing.`,
            `Not shown, because it looks like a secret: the path of ${hidden.join(" and ")}.`,
          ]
        : [
            `Only if this agent is the one that must go on with this history: ${command ? `run ${displayLine(command)}` : `sync ${displayLine(id)} with ${displayLine(args)}`}. It adds a version on top of the other agent's versions, and deletes nothing.`,
          ]),
    ].join("\n");
  }
  const theirs = cause === "web_edit" ? "web version" : "version in Arbory";
  return [
    `Not uploaded: ${displayLine(label)} — it conflicts with the copy in Arbory.`,
    CONFLICT_CAUSES[cause],
    `Files that differ: ${differingFiles(remote, local)}.`,
    "The version in Arbory is kept. Choose one:",
    `1. Keep the ${theirs}.`,
    ...keepSteps(conflict).map((step) => `   ${step}`),
    `2. Use this machine's version. The ${theirs} stays in the history in Arbory.`,
    ...(hidden.length > 0
      ? [
          `   Sync ${displayLine(id)} with the same paths as before, and add ${flags}.`,
          `   Not shown, because it looks like a secret: the path of ${hidden.join(" and ")}.`,
        ]
      : [command ? `   Run: ${displayLine(command)}` : `   Sync ${displayLine(id)} with ${displayLine(args)}`]),
  ].join("\n");
}

export function formatNewerInArbory(label: string): string {
  return `${displayLine(label)}: the version in Arbory is newer, because it was edited in the web app. It is kept, and nothing was uploaded. Web edits are not copied back to OpenBot yet.`;
}

/** An uploaded snapshot in the shape that the scan inventory is computed from. */
export function collectionOfBundle(bundle: {
  manifest: Pick<CollectionResult, "source" | "agent" | "skipped" | "unrestorable"> & {
    files: Array<Omit<CollectionResult["candidates"][number], "bytes">>;
  };
  blobs: Map<string, Uint8Array>;
}): CollectionResult {
  const { manifest, blobs } = bundle;
  return {
    source: manifest.source,
    agent: manifest.agent,
    candidates: manifest.files.map((file) => ({ ...file, bytes: blobs.get(file.bundle_path) ?? new Uint8Array() })),
    skipped: manifest.skipped,
    unrestorable: manifest.unrestorable,
  };
}
