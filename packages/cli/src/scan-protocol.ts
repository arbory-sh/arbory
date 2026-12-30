import {
  generateUuidV7,
  isNamedLeftOut,
  isNameSkip,
  isOpenClawJobsFile,
  NESTED_REPOSITORY_DETAIL,
  OPENCLAW_JOBS_BUNDLE_PATH,
  openClawJobsNotReadReason,
  readOpenClawJobs,
  SYMLINK_MIRROR_DETAIL,
  type AgentDiscoverySource,
  type CollectionResult,
  type DiscoveredAgent,
  type SkipReason,
} from "@arbory/core";
import { openBotExportWorkspacePaths, withoutOpenBotOwnSkills } from "@arbory/adapter-openbot";
import { lstatSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  containsSecret,
  controlStrippedVariants,
  NEUTRAL_HOST_LABEL,
  neutralAgentLabel,
  redactCredentials,
  UNSAFE_DISPLAY_CHARS_RE,
  whereToRename,
} from "./outbound.js";
import { isSecretPath, suggestCommand } from "./cli-command.js";
import { DISPLAY_UNSAFE_RE, displayBlock, displayLine, escapeForLine } from "./display.js";
import { detectUnsupportedRuntimeInstallations } from "./runtime-registry.js";

export type DiscoveryDecision = "pending" | "accepted" | "declined";
export type DiscoverySyncState = "none" | "syncing" | "added" | "blocked";
export type DiscoveryReasonCode =
  | "secret_found"
  | "too_large"
  | "unreadable"
  | "server_rejected"
  | "other";

export type CoverageStatus = "included" | "partial" | "missing" | "not_applicable";

export interface ScanAgentCoverage {
  instructions: CoverageStatus;
  skills: CoverageStatus;
  memories: CoverageStatus;
  routines: CoverageStatus;
  files: CoverageStatus;
}

export interface ScanCategoryStat {
  files: number;
  bytes: number;
}

export interface ScanAgentStats {
  instructions: ScanCategoryStat;
  memory: ScanCategoryStat;
  skills: ScanCategoryStat;
  other: ScanCategoryStat;
  memory_items: number;
  routine_items: number;
}

/** How the optional OpenBot connection is, as the web app is told. Never a reason, path, port or key. */
export type ScanOpenBotConnection = "connected" | "disconnected" | "not_set_up";

export interface ScanAgentEntry {
  agent_uid: string;
  platform: "openclaw" | "openbot";
  display_name: string;
  sources: AgentDiscoverySource[];
  coverage: ScanAgentCoverage;
  stats: ScanAgentStats;
  /** OpenBot agents only: the day (UTC, `YYYY-MM-DD`) that the export of this agent's data was made. */
  openbot_export_date?: string;
  /** OpenBot agents only. Left out where the connection is not available or is switched off. */
  openbot_connection?: ScanOpenBotConnection;
}

/**
 * `YYYY-MM-DD` of a time, or null when it is not a real time. A day is never made up: no time, no
 * day.
 */
export function exportDay(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at).toISOString().slice(0, 10);
}

export interface MachineScanRequest {
  scan_id: string;
  host_name?: string;
  agents: ScanAgentEntry[];
  unsupported?: Array<{ platform: "buzz" }>;
}

export interface MachineScanDiscoveryEntry {
  agent_uid: string;
  decision: DiscoveryDecision;
  sync_state: DiscoverySyncState;
}

export interface MachineScanResponse {
  discoveries: MachineScanDiscoveryEntry[];
  web_url?: string;
}

export interface MachineDecisionEntry {
  agent_uid: string;
  decision: DiscoveryDecision;
  decided_at: string | null;
}

export interface DiscoveryStateUpdatePayload {
  state: "syncing" | "added" | "blocked";
  reason_code?: DiscoveryReasonCode;
  message?: string;
  held_back_files?: number;
  snapshot_id?: string;
  coverage?: ScanAgentCoverage;
}

export const AGENT_NOT_ACCEPTED_MESSAGE =
  "Accept this agent in the Arbory web app before it can be uploaded.";

/** `webUrl` is the address the server gave for its web app. Without one, no address is printed. */
export function formatDeclinedAgentMessage(displayName: string, webUrl?: string): string {
  const app = webUrl ? "the web app" : "the Arbory web app";
  const message = `${displayName} was declined in ${app}. Change that in ${app} to sync it.`;
  return webUrl ? `${message} Web app: ${webUrl}/` : message;
}

/** The line for an upload whose `added` state the server did not confirm. */
export function formatUnconfirmedBackup(label: string, code: string): string {
  return `Not confirmed: the web app could not confirm the backup of ${label} (${code}).`;
}

/** The only texts a discovery state update may carry: no paths, no exception text. */
export const DISCOVERY_STATE_MESSAGES: Record<DiscoveryReasonCode, string> = {
  secret_found: "Files were held back because they may contain secrets.",
  too_large: "The upload is larger than Arbory accepts.",
  unreadable: "Arbory could not read some files on this machine.",
  server_rejected: "Arbory Cloud rejected the upload.",
  other: "The sync did not finish. See the command output on this machine.",
};

export class AgentNotAcceptedError extends Error {
  readonly code = "agent_not_accepted" as const;
  readonly agentUid: string;
  readonly decision: DiscoveryDecision;

  constructor(agentUid: string, decision: DiscoveryDecision, message: string) {
    super(message);
    this.name = "AgentNotAcceptedError";
    this.agentUid = agentUid;
    this.decision = decision;
  }
}

export function sanitizeDisplayName(raw: string, fallback = "Unnamed agent"): string {
  const cleaned = raw.replace(UNSAFE_DISPLAY_CHARS_RE, "").trim();
  const sliced = Array.from(cleaned).slice(0, 80).join("").trim();
  return sliced || fallback;
}

export function sanitizeStateMessage(raw: string): string {
  const cleaned = raw.replace(UNSAFE_DISPLAY_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  return Array.from(cleaned).slice(0, 300).join("");
}

function readOpenBotAgentCountsFromCollection(collection: CollectionResult): {
  memoryItems: number;
  routineItems: number;
} {
  const agentJsonCand = collection.candidates.find((c) => c.bundle_path === "openbot/agent.json");
  if (!agentJsonCand) {
    return { memoryItems: 0, routineItems: 0 };
  }
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(agentJsonCand.bytes)) as {
      memories?: unknown;
      archivedMemories?: unknown;
      routines?: unknown;
      oneTimeRoutines?: unknown;
      webhookRoutines?: unknown;
    };
    const memoryItems =
      (Array.isArray(parsed.memories) ? parsed.memories.length : 0) +
      (Array.isArray(parsed.archivedMemories) ? parsed.archivedMemories.length : 0);
    const routineItems =
      (Array.isArray(parsed.routines) ? parsed.routines.length : 0) +
      (Array.isArray(parsed.oneTimeRoutines) ? parsed.oneTimeRoutines.length : 0) +
      (Array.isArray(parsed.webhookRoutines) ? parsed.webhookRoutines.length : 0);
    return { memoryItems, routineItems };
  } catch {
    return { memoryItems: 0, routineItems: 0 };
  }
}

export function computeScanAgentStats(collection: CollectionResult): ScanAgentStats {
  const { memoryItems, routineItems } = readOpenBotAgentCountsFromCollection(collection);
  const stats: ScanAgentStats = {
    instructions: { files: 0, bytes: 0 },
    memory: { files: 0, bytes: 0 },
    skills: { files: 0, bytes: 0 },
    other: { files: 0, bytes: 0 },
    memory_items: memoryItems,
    routine_items: routineItems,
  };

  // A kept copy of an earlier version can still hold OpenBot's own skills; they are not the agent's.
  for (const c of withoutOpenBotOwnSkills(collection.candidates).rest) {
    if (collection.source.runtime === "openbot" && c.bundle_path === "openbot/agent.json") {
      continue;
    }
    const size = c.bytes.byteLength;
    if (c.slot === "instructions" || c.slot === "identity" || c.slot === "persona") {
      stats.instructions.files += 1;
      stats.instructions.bytes += size;
    } else if (
      c.slot === "memory_curated" ||
      c.slot === "memory_daily" ||
      c.slot === "memory_engram" ||
      c.slot === "user_model"
    ) {
      stats.memory.files += 1;
      stats.memory.bytes += size;
    } else if (c.slot === "skill" || c.slot === "skill_learned") {
      stats.skills.files += 1;
      stats.skills.bytes += size;
    } else {
      stats.other.files += 1;
      stats.other.bytes += size;
    }
  }

  return stats;
}

type CoverageCategory = keyof ScanAgentCoverage;

function categoryOfSlot(slot: CollectionResult["candidates"][number]["slot"]): CoverageCategory {
  if (slot === "instructions" || slot === "identity" || slot === "persona") return "instructions";
  if (slot === "skill" || slot === "skill_learned") return "skills";
  if (slot === "memory_curated" || slot === "memory_daily" || slot === "memory_engram" || slot === "user_model") {
    return "memories";
  }
  return "files";
}

function classifyPathCategory(
  heldPath: string,
  collection: CollectionResult,
): CoverageCategory {
  const norm = heldPath.replace(/\\/g, "/");
  // A skills or memory folder that was left out as a whole.
  if (/^(?:\.(?:agents|claude)(?:\/skills)?|skills|workshop-skills|learned-skills|agents\/[^/]+\/skills)$/i.test(norm)) return "skills";
  if (/^(?:agents\/[^/]+\/workspace\/)?memory$/i.test(norm)) return "memories";
  if (
    /^openbot\/(?:archived-)?memories\//i.test(norm) ||
    /^(?:openbot\/)?MEMORY\.md$/i.test(norm) ||
    /^(?:openbot\/)?memory\//i.test(norm) ||
    /^agents\/[^/]+\/workspace\/(?:MEMORY\.md|memory\/)/i.test(norm)
  ) {
    return "memories";
  }
  if (/^openbot\/(?:one-time-|webhook-)?routines\//i.test(norm)) {
    return "routines";
  }
  if (
    /^(?:\.agents|\.claude)\/skills\//i.test(norm) ||
    /^skills\//i.test(norm) ||
    /^workshop-skills\//i.test(norm) ||
    /^learned-skills\//i.test(norm) ||
    /^agents\/[^/]+\/skills\//i.test(norm) ||
    /^openbot\/skills\//i.test(norm)
  ) {
    return "skills";
  }
  if (
    /^(?:AGENTS|CLAUDE|SOUL|IDENTITY|USER|TOOLS)\.md$/i.test(norm) ||
    /^agents\/[^/]+\/workspace\/(?:AGENTS|CLAUDE)\.md$/i.test(norm) ||
    /^openbot\/(?:AGENTS|CLAUDE|IDENTITY|INSTRUCTIONS)\.md$/i.test(norm) ||
    norm === "openbot/name" ||
    norm === "openbot/description" ||
    norm === "openbot/title"
  ) {
    return "instructions";
  }

  const cand = collection.candidates.find(
    (c) => c.runtime_path === heldPath || c.bundle_path === heldPath,
  );
  return cand ? categoryOfSlot(cand.slot) : "files";
}

/** Skip detail the adapters use for content they wanted but could not take. */
const BINARY_OMISSION_DETAIL = "Binary file excluded";

type LeftOutReason = "git" | "symlink" | "name";
type LeftOutUnit = "skill" | "skills_folder" | "skill_item" | "memory_item" | "instructions_file" | "other_item";

/** Content inside a kept category that was left out: a git checkout, a bad name, or a link that is not followed. */
interface LeftOut {
  category: CoverageCategory;
  unit: LeftOutUnit;
  reason: LeftOutReason;
  /** The skill's name, or the path for anything else. Local output only. */
  name: string;
}

const SKILL_ROOT_RE = /^(?:\.(?:agents|claude)\/skills|skills|workshop-skills|learned-skills|openbot\/skills|agents\/[^/]+\/skills)(?:\/|$)/i;

/** True when the skill was copied from the other place: the export for a folder path, or the reverse. */
function skillCopiedFromElsewhere(collection: CollectionResult, skillName: string, skippedPath: string): boolean {
  const fromExport = skippedPath.startsWith("agents/");
  return collection.candidates.some(
    (c) => c.runtime_path.startsWith("agents/") !== fromExport && c.runtime_path.endsWith(`/${skillName}/SKILL.md`),
  );
}

/** An OpenBot agent copies only these from the top of its folder; other links there lose nothing. */
const OPENBOT_COPIED_ROOT_NAMES = new Set(["AGENTS.md", "CLAUDE.md", "MEMORY.md", "memory", ".agents", ".claude"]);

function findLeftOut(collection: CollectionResult): LeftOut[] {
  const found = new Map<string, LeftOut>();
  const folderCheckouts = new Set(
    collection.skipped
      .filter((s) => s.detail === NESTED_REPOSITORY_DETAIL && !s.path.startsWith("agents/"))
      .map((s) => s.path),
  );
  for (const entry of collection.skipped) {
    const reason: LeftOutReason | null =
      entry.reason === "excluded_by_adapter" && entry.detail === NESTED_REPOSITORY_DETAIL
        ? "git"
        : isNameSkip(entry)
          ? "name"
          : entry.reason === "symlink_escape" && entry.detail !== SYMLINK_MIRROR_DETAIL && !/avatar/i.test(entry.detail ?? "")
            ? "symlink"
            : null;
    if (!reason) continue;
    // The export copy of a folder's git checkout is the same omission.
    if (
      reason === "git" &&
      entry.path.startsWith("agents/") &&
      openBotExportWorkspacePaths(entry.path).some((path) => folderCheckouts.has(path))
    ) {
      continue;
    }
    const atRoot = collection.source.runtime === "openbot" && !entry.path.includes("/");
    if (atRoot && !OPENBOT_COPIED_ROOT_NAMES.has(entry.path)) continue;
    const category = classifyPathCategory(entry.path, collection);
    let key = entry.path;
    let unit: LeftOutUnit =
      category === "memories" ? "memory_item" : category === "instructions" ? "instructions_file" : "other_item";
    let name = entry.path.replace(EXPORT_AGENT_PREFIX_RE, "");
    if (category === "skills") {
      const inRoot = SKILL_ROOT_RE.exec(entry.path);
      const rest = inRoot ? entry.path.slice(inRoot[0].length) : "";
      const [skillName = ""] = rest.split("/");
      if (skillName && reason !== "name" && skillCopiedFromElsewhere(collection, skillName, entry.path)) continue;
      unit = !skillName ? "skills_folder" : rest === skillName ? "skill" : "skill_item";
      // The same skill in two skill folders is one skill.
      if (unit === "skill") {
        key = `skill:${skillName}`;
        name = skillName;
      }
    }
    found.set(key, { category, unit, reason, name });
  }
  return [...found.values()];
}

const LEFT_OUT_SUBJECTS: Record<LeftOutUnit, (count: number) => string> = {
  skill: (n) => `${n} skill${n === 1 ? "" : "s"}`,
  skills_folder: (n) => (n === 1 ? "the skills folder" : `${n} skills folders`),
  skill_item: (n) => `${n} item${n === 1 ? "" : "s"} inside a skill`,
  memory_item: (n) => `${n} item${n === 1 ? "" : "s"} in memories`,
  instructions_file: (n) => `${n} instructions file${n === 1 ? "" : "s"}`,
  other_item: (n) => `${n} item${n === 1 ? "" : "s"} in other workspace files`,
};

const EXPORT_AGENT_PREFIX_RE = /^agents\/[^/]+\//;
const MAX_NAMES_SHOWN = 10;

const HIDDEN_NAME = "(name not shown)";

/** True when a path or name looks like it may hold a secret (same rule as `printableName`). */
export function isHiddenSecretName(name: string): boolean {
  const variants = controlStrippedVariants(name, { includeSpaced: true, includeDecoded: true });
  return containsSecret(name) || variants.some((variant) => redactCredentials(variant) !== variant);
}

/** Keeps the raw value for JSON unless it looks like a secret, in which case returns `(name not shown)`. */
export function jsonSafePath(name: string): string {
  return isHiddenSecretName(name) ? HIDDEN_NAME : name;
}

/** Text lines listing every name-skip (no limit, secret paths hidden); empty when there are none. */
export function formatNameSkips(
  skipped: ReadonlyArray<{ path: string; reason: SkipReason; detail?: string | null }>,
): string[] {
  const items = skipped.filter(isNamedLeftOut);
  if (items.length === 0) return [];
  return [
    `Left out because of their names (${items.length}):`,
    ...items.map((item) => `  - ${jsonSafePath(item.path)}${item.detail ? ` — ${item.detail}` : ""}`),
  ];
}

function formatSafeName(name: string): { hidden: boolean; text: string } {
  if (isHiddenSecretName(name)) {
    return { hidden: true, text: HIDDEN_NAME };
  }
  return {
    hidden: false,
    text: Array.from(name.replace(UNSAFE_DISPLAY_CHARS_RE, " ")).slice(0, 120).join(""),
  };
}

function formatEscapedName(name: string): { hidden: boolean; text: string } {
  if (isHiddenSecretName(name)) {
    return { hidden: true, text: HIDDEN_NAME };
  }
  const sliced = Array.from(name).slice(0, 120).join("");
  return {
    hidden: false,
    text: sliced.replace(DISPLAY_UNSAFE_RE, escapeForLine),
  };
}

/** A file or skill name for local output. A name that may itself be a secret is never printed. */
export function printableName(name: string): string {
  return formatSafeName(name).text;
}

/** A printable name in quotes. The note for a hidden name is not one. */
function quotedName(name: string): string {
  const { hidden, text } = formatSafeName(name);
  return hidden ? text : `"${text}"`;
}

/** The skill that a path is inside of, or null. */
function skillOfFile(path: string): string | null {
  const root = SKILL_ROOT_RE.exec(path);
  const [name, ...rest] = root ? path.slice(root[0].length).split("/") : [];
  return name && rest.length > 0 ? name : null;
}

/** What to do about skill files over the size limit. Null when there are none. */
function describeOversizeSkills(collection: CollectionResult, heldBackPaths: readonly string[]): string | null {
  const files = (collection.oversize_files ?? []).filter((file) => skillOfFile(file.path) !== null);
  if (files.length === 0) return null;
  const inSkill = (path: string, name: string) => skillOfFile(path) === name || path.endsWith(`/skills/${name}`);
  // "The rest is included" is said only of a skill that has other files and nothing else left out.
  const whole = [...new Set(files.map((file) => skillOfFile(file.path)!))].filter(
    (name) =>
      collection.candidates.some((c) => c.skill_name === name) &&
      !heldBackPaths.some((path) => inSkill(path, name)) &&
      !collection.skipped.some(
        (s) => s.reason !== "size_limit" && s.detail !== SYMLINK_MIRROR_DETAIL && inSkill(s.path, name),
      ),
  );
  const rest =
    whole.length === 0
      ? ""
      : `The rest of ${whole.length === 1 ? "skill" : "the skills"} ${joinWithAnd(whole.map(quotedName))} is included. `;
  // The folder and the export can both hold the same file.
  const count = new Set(files.map((file) => file.path.replace(SKILL_ROOT_RE, ""))).size;
  const where = files.every((file) => file.path.startsWith("agents/")) ? " in OpenBot, then export again" : "";
  return `${rest}To add the ${count === 1 ? "file, make it" : "files, make them"} smaller${where}.`;
}

/** For example `1 skill left out (it is a git checkout): notes`. */
function describeLeftOut(items: readonly LeftOut[]): string[] {
  const counts = new Map<string, { unit: LeftOutUnit; reason: LeftOutReason; names: string[] }>();
  for (const { unit, reason, name } of items) {
    const key = `${unit}|${reason}`;
    const group = counts.get(key) ?? { unit, reason, names: [] };
    if (reason === "name") {
      const { hidden, text } = formatEscapedName(name);
      group.names.push(unit === "skill" && !hidden ? `"${text}"` : text);
    } else {
      group.names.push(unit === "skill" ? quotedName(name) : printableName(name));
    }
    counts.set(key, group);
  }
  return [...counts.values()].map(({ unit, reason, names }) => {
    const count = names.length;
    const more = count > MAX_NAMES_SHOWN ? ` and ${count - MAX_NAMES_SHOWN} more` : "";
    const one = count === 1;
    const why =
      reason === "git"
        ? one ? "it is a git checkout" : "they are git checkouts"
        : reason === "name"
          ? one
            ? "its name cannot be backed up safely; rename it"
            : "their names cannot be backed up safely; rename them"
          : one ? "it is a symlink, which is not followed" : "they are symlinks, which are not followed";
    return `${LEFT_OUT_SUBJECTS[unit](count)} left out (${why}): ${names.slice(0, MAX_NAMES_SHOWN).join(", ")}${more}`;
  });
}

interface CoverageGaps {
  heldBack: Set<CoverageCategory>;
  /** Content left out by a size or format limit. Policy exclusions (tmp, backups, ignore rules) are not gaps. */
  oversize: Set<CoverageCategory>;
  binary: Set<CoverageCategory>;
  leftOut: LeftOut[];
  /** Paths the user excluded with `.arboryignore`, by category. */
  ignored: Map<CoverageCategory, string[]>;
}

/** What `.arboryignore` excluded. A file that is both in the folder and in the export counts once. */
function findIgnored(collection: CollectionResult): Map<CoverageCategory, string[]> {
  const paths = collection.skipped.filter((s) => s.reason === "excluded_by_ignore").map((s) => s.path);
  const inFolder = paths.filter((path) => !path.startsWith("agents/"));
  const covered = (path: string) => inFolder.some((other) => path === other || path.startsWith(`${other}/`));
  const found = new Map<CoverageCategory, string[]>();
  for (const path of paths) {
    if (path.startsWith("agents/") && openBotExportWorkspacePaths(path).some(covered)) continue;
    const atRoot = collection.source.runtime === "openbot" && !path.includes("/");
    if (atRoot && !OPENBOT_COPIED_ROOT_NAMES.has(path)) continue;
    const category = classifyPathCategory(path, collection);
    found.set(category, [...(found.get(category) ?? []), path]);
  }
  return found;
}

/** `1 file excluded by you (.arboryignore)`, or folders where a whole folder was excluded. */
function describeIgnored(paths: readonly string[], workspacePath: string): string {
  const isFolder = (path: string): boolean => {
    if (path.startsWith("agents/")) return false;
    try {
      return lstatSync(join(workspacePath, path)).isDirectory();
    } catch {
      return false;
    }
  };
  const folders = paths.filter(isFolder).length;
  const files = paths.length - folders;
  const counted = (n: number, noun: string) => (n > 0 ? [`${n} ${noun}${n === 1 ? "" : "s"}`] : []);
  return `${joinWithAnd([...counted(files, "file"), ...counted(folders, "folder")])} excluded by you (.arboryignore)`;
}

/** The files of a category that are over a size limit, with both numbers. */
function describeOversize(collection: CollectionResult, category: CoverageCategory): string[] {
  return (collection.oversize_files ?? [])
    .filter((file) => classifyPathCategory(file.path, collection) === category)
    .map(({ path, bytes, limit }) => {
      const exact = formatByteSize(bytes) === formatByteSize(limit);
      const size = (n: number) => (exact ? `${n} bytes` : formatByteSize(n));
      return `${printableName(path.replace(EXPORT_AGENT_PREFIX_RE, ""))} is ${size(bytes)}, the limit is ${size(limit)}`;
    });
}

function findCoverageGaps(collection: CollectionResult, heldBackPaths: readonly string[]): CoverageGaps {
  const gaps: CoverageGaps = {
    heldBack: new Set(),
    oversize: new Set(),
    binary: new Set(),
    leftOut: findLeftOut(collection),
    ignored: findIgnored(collection),
  };
  for (const path of heldBackPaths) {
    // The agent record carries the memories and routines.
    if (/^agents\/[^/]+\/agent\.json$/.test(path)) {
      gaps.heldBack.add("memories").add("routines");
    } else {
      gaps.heldBack.add(classifyPathCategory(path, collection));
    }
  }
  for (const entry of collection.skipped) {
    if (entry.reason === "size_limit") {
      gaps.oversize.add(classifyPathCategory(entry.path, collection));
    } else if (entry.reason === "excluded_by_adapter" && entry.detail === BINARY_OMISSION_DETAIL) {
      gaps.binary.add(classifyPathCategory(entry.path, collection));
    }
  }
  return gaps;
}

export function computeScanAgentCoverage(params: {
  agent: DiscoveredAgent;
  collection: CollectionResult;
  heldBackPaths?: readonly string[];
}): ScanAgentCoverage {
  const sources =
    params.agent.sources && params.agent.sources.length > 0 ? params.agent.sources : ["folder"];
  const gaps = findCoverageGaps(params.collection, params.heldBackPaths ?? []);
  const present = new Set(params.collection.candidates.map((c) => categoryOfSlot(c.slot)));
  const status = (category: CoverageCategory): CoverageStatus => {
    const leftOut = gaps.leftOut.some((item) => item.category === category);
    // A skill left out makes the skills partial, also when no other skill exists.
    if (leftOut && category === "skills") return "partial";
    if (gaps.ignored.has(category)) return "partial";
    const omitted = leftOut || gaps.oversize.has(category) || gaps.binary.has(category);
    if (omitted && !present.has(category) && category !== "files") return "missing";
    return omitted || gaps.heldBack.has(category) ? "partial" : "included";
  };

  if (params.agent.runtime === "openclaw") {
    return {
      instructions: status("instructions"),
      skills: status("skills"),
      memories: status("memories"),
      routines: "not_applicable",
      files: status("files"),
    };
  }

  const hasExport = sources.includes("openbot_export");
  // The connection gives the active memories only: without an export, the archived ones are not there.
  const connectionOnly = !hasExport && sources.includes("openbot_mcp");
  const memories = () => {
    const found = status("memories");
    return connectionOnly && found === "included" ? "partial" : found;
  };
  // With nothing left out and no file, an agent folder has none: that is not a gap. Without the
  // folder, the files were never read.
  const instructions = status("instructions");
  const none = instructions === "included" && !present.has("instructions");
  return {
    instructions: none ? (sources.includes("folder") ? "not_applicable" : "missing") : instructions,
    skills: status("skills"),
    memories: hasExport || connectionOnly ? memories() : "missing",
    routines: hasExport ? status("routines") : "missing",
    files: "not_applicable",
  };
}

const CATEGORY_LABELS: Record<CoverageCategory, string> = {
  instructions: "instructions",
  skills: "skills",
  memories: "memories",
  routines: "routines",
  files: "other workspace files",
};
const CATEGORIES = Object.keys(CATEGORY_LABELS) as CoverageCategory[];

function joinWithAnd(items: string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : (items[0] ?? "");
}

/** A name or another single value of the agent: not a file, and not a whole category. */
const SINGLE_SETTING_RE = /^(?:openbot\/(?:name|title|description|fields\/.+)|manifest:agent\.(?!routines_metadata)\w+(?:\[\d+\])?)$/;

/** `Partial copy: ...` with the reason for every gap, or null when the copy is complete. */
export function describePartialCopy(params: {
  agent: DiscoveredAgent;
  collection: CollectionResult;
  coverage: ScanAgentCoverage;
  heldBackPaths?: readonly string[];
  exportConfigured: boolean;
}): string | null {
  const { agent, coverage } = params;
  const heldBackPaths = params.heldBackPaths ?? [];
  // A single setting is named by itself; its category is still partial for the web app.
  const settings = heldBackPaths.filter((path) => SINGLE_SETTING_RE.test(path));
  const settingCategories = new Set(settings.map((path) => classifyPathCategory(path, params.collection)));
  const settingNames = [
    ...new Set(
      settings.map((path) =>
        path === "manifest:agent.display_name" || path === "manifest:agent.name"
          ? "agent name"
          : describeHeldBackItem(path, params.collection),
      ),
    ),
  ];
  const gaps = findCoverageGaps(
    params.collection,
    heldBackPaths.filter((path) => !SINGLE_SETTING_RE.test(path)),
  );
  const sources = agent.sources && agent.sources.length > 0 ? agent.sources : ["folder"];
  const groups = new Map<string, { status: string; reason: string; labels: string[] }>();

  const leftOut = gaps.leftOut.filter((item) => ["partial", "missing"].includes(coverage[item.category]));
  const connectionOnly =
    agent.runtime === "openbot" && !sources.includes("openbot_export") && sources.includes("openbot_mcp");
  const memoryGap = gaps.heldBack.has("memories") || gaps.oversize.has("memories") || gaps.binary.has("memories");

  for (const category of CATEGORIES) {
    const status = coverage[category];
    if (status !== "partial" && status !== "missing") continue;
    // Said in one part below.
    if (connectionOnly && (category === "routines" || (category === "memories" && !memoryGap))) continue;
    const reasons: string[] = [];
    if (
      agent.runtime === "openbot" &&
      !sources.includes("openbot_export") &&
      (category === "memories" || category === "routines")
    ) {
      reasons.push(params.exportConfigured ? "this agent is not in the export" : "no OpenBot export given");
    } else {
      if (gaps.heldBack.has(category)) reasons.push("held back as possible secrets");
      if (gaps.oversize.has(category)) {
        const named = describeOversize(params.collection, category).join("; ");
        reasons.push(named ? `files over the size limit: ${named}` : "files over the size limit");
      }
      if (gaps.binary.has(category)) reasons.push("binary files are not copied");
    }
    if (reasons.length === 0) {
      if (leftOut.some((item) => item.category === category) || gaps.ignored.has(category)) continue;
      if (settingCategories.has(category)) continue;
      reasons.push(sources.includes("folder") ? "no file found" : "this agent has no folder on this machine");
    }
    const reason = reasons.join(", ");
    const key = `${status}|${reason}`;
    const group = groups.get(key) ?? { status, reason, labels: [] };
    group.labels.push(CATEGORY_LABELS[category]);
    groups.set(key, group);
  }

  const excluded = CATEGORIES.filter((c) => ["partial", "missing"].includes(coverage[c])).flatMap((category) => {
    const paths = gaps.ignored.get(category);
    if (!paths) return [];
    return [`${CATEGORY_LABELS[category]} ${coverage[category]}: ${describeIgnored(paths, agent.workspace_path)}`];
  });

  const heldSettings =
    settingNames.length === 0
      ? []
      : [`${joinWithAnd(settingNames)} held back as ${settingNames.length === 1 ? "a possible secret" : "possible secrets"}`];

  const needExport = params.exportConfigured ? "this agent is not in the export" : "no OpenBot export given";
  const parts = [
    ...(connectionOnly ? [`the name, routines and archived memories are missing (${needExport})`] : []),
    ...heldSettings,
    ...describeLeftOut(leftOut),
    ...excluded,
    ...[...groups.values()].map((g) => `${joinWithAnd(g.labels)} ${g.status} (${g.reason})`),
  ];
  if (parts.length === 0) return null;
  const skillHint = gaps.oversize.has("skills") ? describeOversizeSkills(params.collection, heldBackPaths) : null;
  return `Partial copy: ${parts.join("; ")}.${skillHint ? ` ${skillHint}` : ""}`;
}

export function isPartialCoverage(coverage: ScanAgentCoverage): boolean {
  return (
    coverage.instructions === "missing" ||
    coverage.instructions === "partial" ||
    coverage.skills === "missing" ||
    coverage.skills === "partial" ||
    coverage.memories === "missing" ||
    coverage.memories === "partial" ||
    coverage.routines === "missing" ||
    coverage.routines === "partial" ||
    coverage.files === "missing" ||
    coverage.files === "partial"
  );
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** For example `instructions`, `skills`, `memories (2)`: what a copy with this coverage holds. */
function includedCategories(agent: DiscoveredAgent, stats: ScanAgentStats, coverage: ScanAgentCoverage): string[] {
  // Memory and routine counts are known only when an export supplies the items.
  const countsKnown = agent.sources?.some((s) => s === "openbot_export" || s === "openbot_mcp") ?? false;
  const counts: Record<CoverageCategory, number> = {
    instructions: stats.instructions.files,
    skills: stats.skills.files,
    memories: countsKnown ? stats.memory_items : stats.memory.files,
    routines: stats.routine_items,
    files: stats.other.files,
  };
  // A category with nothing in it is not listed.
  return CATEGORIES.filter((c) => counts[c] > 0 && (coverage[c] === "included" || coverage[c] === "partial")).map((c) => {
    if (countsKnown && c === "memories") return `memories (${stats.memory_items})`;
    if (countsKnown && c === "routines") return `routines (${stats.routine_items})`;
    return CATEGORY_LABELS[c];
  });
}

/** The local line for an agent whose last copy stays: nothing of it is about to be uploaded. */
export function formatKeptCoverageSummary(params: {
  agent: DiscoveredAgent;
  /** Both are absent when this machine cannot read the copy. */
  stats?: ScanAgentStats;
  coverage?: ScanAgentCoverage;
}): string {
  const { agent, stats, coverage } = params;
  const held = stats && coverage ? includedCategories(agent, stats, coverage) : [];
  const what = held.length > 0 ? `: ${held.join(", ")}` : "";
  return `${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id}): The last copy is kept${what}.`;
}

/** Number of scheduled jobs in a valid OpenClaw jobs file, or null when absent or unreadable. */
function countOpenClawJobs(collection: CollectionResult): number | null {
  if (collection.source.runtime !== "openclaw") return null;
  const cand = collection.candidates.find((c) => isOpenClawJobsFile(c));
  if (!cand) return null;
  const parsed = readOpenClawJobs(cand.bytes);
  return parsed ? parsed.jobs.length : null;
}

/** Local notice when OpenClaw's scheduled jobs could not be read, or null. */
export function openClawJobsNotReadLine(collected: CollectionResult): string | null {
  if (collected.source.runtime !== "openclaw") return null;
  const why = openClawJobsNotReadReason(collected.skipped);
  if (!why) return null;
  return `Scheduled jobs are not in this copy. Arbory could not read them: ${why}. This does not mean that there are none.`;
}

/** For OpenClaw: what was found, with counts. A category with nothing in it is not listed. */
function openClawContents(collection: CollectionResult, stats: ScanAgentStats, coverage: ScanAgentCoverage): string[] {
  const skills = new Set(
    collection.candidates.filter((c) => categoryOfSlot(c.slot) === "skills").map((c) => c.skill_name ?? c.bundle_path),
  );
  const jobsCount = countOpenClawJobs(collection);
  // Keep stats.other untouched for the server; locally show jobs by count, never as an other file.
  const otherFiles = Math.max(0, stats.other.files - (jobsCount !== null ? 1 : 0));
  const items: string[] = [];
  if (stats.instructions.files > 0 && (coverage.instructions === "included" || coverage.instructions === "partial")) {
    items.push("instructions");
  }
  if (skills.size > 0 && (coverage.skills === "included" || coverage.skills === "partial")) {
    items.push(`skills (${skills.size})`);
  }
  if (stats.memory.files > 0 && (coverage.memories === "included" || coverage.memories === "partial")) {
    items.push(`memory files (${stats.memory.files})`);
  }
  if (jobsCount !== null && jobsCount > 0) {
    items.push(`scheduled jobs (${jobsCount})`);
  }
  if (otherFiles > 0 && (coverage.files === "included" || coverage.files === "partial")) {
    items.push(`other workspace files (${otherFiles})`);
  }
  return items;
}

export function formatAgentCoverageSummary(params: {
  agent: DiscoveredAgent;
  collection: CollectionResult;
  stats: ScanAgentStats;
  coverage: ScanAgentCoverage;
  partialCopy?: string | null;
  /** A declined agent has no copy to describe; an added one already has one. */
  state?: "declined" | "added";
}): string {
  const { agent, stats, coverage } = params;
  const name = `${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id})`;
  if (params.state === "declined") return `${name}: Declined. Nothing is uploaded.`;
  const included =
    agent.runtime === "openclaw"
      ? openClawContents(params.collection, stats, coverage)
      : includedCategories(agent, stats, coverage);
  const categories = [stats.instructions, stats.memory, stats.skills, stats.other];
  const files = categories.reduce((sum, c) => sum + c.files, 0);
  const bytes = categories.reduce((sum, c) => sum + c.bytes, 0);

  const parts: string[] = [];
  if (params.partialCopy) parts.push(params.partialCopy);
  parts.push(
    `${params.state === "added" ? "Includes" : "Will include"}: ${included.length > 0 ? included.join(", ") : "nothing"}; ${files} file${files === 1 ? "" : "s"}, ${formatByteSize(bytes)}.`,
  );
  if (coverage.files === "not_applicable") parts.push("Not included: other workspace files.");

  return `${name}: ${parts.join(" ")}`;
}

interface OpenBotRecord {
  name?: unknown;
  memories?: unknown;
  archivedMemories?: unknown;
  routines?: unknown;
  oneTimeRoutines?: unknown;
  webhookRoutines?: unknown;
}

function readOpenBotRecord(collection: CollectionResult): OpenBotRecord | null {
  const file = collection.candidates.find((c) => c.bundle_path === "openbot/agent.json");
  if (!file) return null;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)) as OpenBotRecord;
  } catch {
    return null;
  }
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const ROUTINE_KINDS = {
  "": ["routine", "routines"],
  "one-time-": ["one-time routine", "oneTimeRoutines"],
  "webhook-": ["webhook routine", "webhookRoutines"],
} as const;

const JOB_FINDING_SUFFIX_RE = / \(scheduled job (\d+) of (\d+)\)$/;
const MAX_HELD_BACK_JOBS_SHOWN = 3;

function describeOpenClawJobsHeldBack(
  path: string,
  collection: CollectionResult,
  findings?: ReadonlyArray<{ path: string; description: string }>,
): string {
  const matched: Array<{ index: number; total: number }> = [];
  const seen = new Set<number>();
  for (const f of findings ?? []) {
    if (f.path !== path) continue;
    const m = JOB_FINDING_SUFFIX_RE.exec(f.description);
    if (!m) continue;
    const index = Number(m[1]);
    const total = Number(m[2]);
    if (!Number.isInteger(index) || index < 1 || !Number.isInteger(total) || total < index || seen.has(index)) {
      continue;
    }
    seen.add(index);
    matched.push({ index, total });
  }
  if (matched.length === 0) return "scheduled jobs";
  const jobsCand = collection.candidates.find((c) => isOpenClawJobsFile(c));
  const parsed = jobsCand ? readOpenClawJobs(jobsCand.bytes) : null;
  const labels = matched.slice(0, MAX_HELD_BACK_JOBS_SHOWN).map(({ index, total }) => {
    const entry = parsed?.jobs[index - 1];
    const rawName =
      entry && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).name === "string"
        ? ((entry as Record<string, unknown>).name as string).trim()
        : "";
    if (!rawName) return `job ${index} of ${total}`;
    const safe = formatSafeName(rawName);
    return safe.hidden ? `job ${index} of ${total}` : `"${safe.text}"`;
  });
  const more = matched.length > MAX_HELD_BACK_JOBS_SHOWN ? ` and ${matched.length - MAX_HELD_BACK_JOBS_SHOWN} more` : "";
  return `scheduled jobs (possible secret in ${labels.join(", ")}${more})`;
}

/**
 * A held-back path as a person can find it: the file, or for an item of an OpenBot export the place
 * in OpenBot. Never holds the secret: a name that looks like one is replaced by a number.
 */
export function describeHeldBackItem(
  path: string,
  collection: CollectionResult,
  findings?: ReadonlyArray<{ path: string; description: string }>,
): string {
  if (collection.source.runtime === "openclaw" && path === OPENCLAW_JOBS_BUNDLE_PATH) {
    return describeOpenClawJobsHeldBack(path, collection, findings);
  }
  const record = readOpenBotRecord(collection);
  const memory = /^openbot\/(archived-)?memories\/(\d+)$/.exec(path);
  if (memory) {
    // Numbered through both lists, out of the same total that `Included:` counts.
    const active = list(record?.memories).length;
    const total = active + list(record?.archivedMemories).length;
    const number = (memory[1] ? active : 0) + Number(memory[2]) + 1;
    return `memory ${number} of ${total}${memory[1] ? " (archived)" : ""}`;
  }
  const routine = /^openbot\/(one-time-|webhook-)?routines\/(\d+)$/.exec(path);
  if (routine) {
    const [kind, field] = ROUTINE_KINDS[(routine[1] ?? "") as keyof typeof ROUTINE_KINDS];
    const all = list(record?.[field]);
    const name = (all[Number(routine[2])] as { name?: unknown } | undefined)?.name;
    return typeof name === "string" && name.trim() && !containsSecret(name)
      ? `${kind} "${printableName(name)}"`
      : `${kind} ${Number(routine[2]) + 1} of ${all.length}`;
  }
  const field = /^openbot\/(name|title|description)$/.exec(path);
  if (field) return `agent ${field[1]}`;
  const setting = /^openbot\/fields\/(.+)$/.exec(path);
  if (setting) {
    return setting[1] === "[redacted-key]" ? "an agent setting" : `agent setting "${printableName(setting[1]!)}"`;
  }
  if (path.startsWith("manifest:agent.")) return `agent ${path.slice("manifest:agent.".length)}`;
  if (path.startsWith("manifest:")) return "a file or setting whose name looks like a secret";
  if (containsSecret(path)) return "a file whose name looks like a secret";
  if (path === "openbot-connection/memories.md") return "memory list";
  if (path === "openbot-connection/agent.json") return "agent record, with all memories";
  if (collection.source.runtime !== "openbot" || !EXPORT_AGENT_PREFIX_RE.test(path)) return printableName(path);

  const rest = path.replace(EXPORT_AGENT_PREFIX_RE, "");
  // Only when the fields alone do not explain what was found in the record.
  if (rest === "agent.json") return "agent record, with all memories and routines";
  if (rest === "identity.md") return "agent identity";
  if (rest === "instructions.md") return "agent description";
  if (rest === "memories.md") return "memory list";
  const skill = /^skills\/([^/]+)\/(.+)$/.exec(rest);
  if (skill) return `skill "${printableName(skill[1]!)}", file ${printableName(skill[2]!)}`;
  return printableName(rest.replace(/^workspace\//, "workspace file "));
}

/** Items of an export that are not files, so that `.arboryignore` cannot name them. */
const EXPORT_RECORD_PATH_RE =
  /^(?:openbot\/|manifest:|(?:agents\/[^/]+|openbot-connection)\/(?:agent\.json|identity\.md|instructions\.md|memories\.md)$)/;

const SKIP_REASON_ORDER: readonly string[] = [
  "size_limit",
  "secret_blocked",
  "symlink_escape",
  "external_shared_reference",
  "excluded_by_adapter",
  "outside_allowlist",
  "excluded_by_ignore",
];

const SKIP_REASON_WORDS = new Map<string, string>([
  ["size_limit", "too large"],
  ["secret_blocked", "possible secret"],
  ["symlink_escape", "symlink not followed"],
  ["external_shared_reference", "shared reference outside agent"],
  ["excluded_by_adapter", "excluded by adapter"],
  ["outside_allowlist", "not in the allowlist"],
  ["excluded_by_ignore", "excluded by .arboryignore"],
]);

function skipReasonRank(reason: string): number {
  const idx = SKIP_REASON_ORDER.indexOf(reason);
  return idx === -1 ? SKIP_REASON_ORDER.length : idx;
}

function skipReasonWords(reason: string): string {
  return SKIP_REASON_WORDS.get(reason) ?? reason;
}

/** Bounded plain-language summary of skipped files, one array entry per stderr line. */
export function formatSkippedSummary(skipped: readonly CollectionResult["skipped"][number][]): string[] {
  if (skipped.length === 0) return [];
  const sorted = [...skipped].sort((a, b) => {
    const rankDiff = skipReasonRank(a.reason) - skipReasonRank(b.reason);
    if (rankDiff !== 0) return rankDiff;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  const count = sorted.length;
  const lines = [`Left out ${count} ${count === 1 ? "item" : "items"}:`];
  for (const item of sorted.slice(0, MAX_NAMES_SHOWN)) {
    const path = displayLine(printableName(item.path));
    const reason = displayLine(skipReasonWords(item.reason));
    const detail = item.detail ? ` (${displayLine(printableName(item.detail))})` : "";
    lines.push(`  ${path}: ${reason}${detail}`);
  }
  const rest = sorted.slice(MAX_NAMES_SHOWN);
  if (rest.length > 0) {
    const counts = new Map<string, number>();
    for (const item of rest) {
      counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
    }
    const parts = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || skipReasonRank(a[0]) - skipReasonRank(b[0]))
      .map(([reason, n]) => `${n} ${displayLine(skipReasonWords(reason))}`);
    lines.push(`  ...and ${rest.length} more: ${parts.join(", ")}`);
  }
  return lines;
}

/**
 * The skills that are never copied, as notes for this machine. They are no gap in the copy, and no
 * request holds them.
 */
export function describeNotCopied(collected: CollectionResult): string[] {
  const note = (names: readonly string[] | undefined, what: (one: boolean) => string) => {
    if (!names?.length) return [];
    const one = names.length === 1;
    const [lead, rest] = what(one).split("|");
    return [
      `Not copied: ${names.length} ${one ? "skill" : "skills"} ${lead} (${names.map((n) => displayLine(printableName(n))).join(", ")}). ${rest}`,
    ];
  };
  const jobsNotRead = openClawJobsNotReadLine(collected);
  return [
    ...note(collected.own_skills_left_out, (one) =>
      `that OpenBot installs itself|Changes made inside ${one ? "it are" : "them are"} not copied.`),
    ...note(collected.disabled_skills, (one) =>
      `that ${one ? "is" : "are"} switched off in OpenBot|Switch ${one ? "it" : "them"} on and sync again to copy ${one ? "it" : "them"}.`),
    ...(jobsNotRead ? [jobsNotRead] : []),
  ];
}

/** For example `Included: instructions, 2 skills, 3 of 4 memories, 3 routines`. */
export function describeIncluded(collected: CollectionResult, uploaded: CollectionResult): string {
  const sent = new Set(uploaded.candidates.map((c) => c.bundle_path));
  const jobsBefore = countOpenClawJobs(collected);
  const found = collected.candidates.filter(
    (c) =>
      c.bundle_path !== "openbot/agent.json" &&
      !/^(?:agents\/[^/]+|openbot-connection)\/memories\.md$/.test(c.runtime_path) &&
      !(jobsBefore !== null && isOpenClawJobsFile(c)),
  );
  const parts: string[] = [];
  const counted = (included: number, total: number, one: string, many: string) => {
    if (total === 0) return;
    const of = included < total ? `${included} of ${total}` : `${total}`;
    parts.push(`${of} ${total === 1 ? one : many}`);
  };
  const inCategory = (category: CoverageCategory) => found.filter((c) => categoryOfSlot(c.slot) === category);

  if (inCategory("instructions").some((c) => sent.has(c.bundle_path))) parts.push("instructions");

  const skills = new Map<string, boolean>();
  for (const file of inCategory("skills")) {
    const name = file.skill_name ?? file.bundle_path;
    // A skill is included when a file of it is, and its SKILL.md is not held back.
    const isMain = file.runtime_path.endsWith("/SKILL.md");
    if (isMain && !sent.has(file.bundle_path)) skills.set(name, false);
    else if (skills.get(name) !== false) skills.set(name, skills.get(name) || sent.has(file.bundle_path));
  }
  counted([...skills.values()].filter(Boolean).length, skills.size, "skill", "skills");

  const before = readOpenBotRecord(collected);
  if (before) {
    const after = readOpenBotRecord(uploaded);
    const memories = (r: OpenBotRecord | null) => list(r?.memories).length + list(r?.archivedMemories).length;
    const routines = (r: OpenBotRecord | null) =>
      list(r?.routines).length + list(r?.oneTimeRoutines).length + list(r?.webhookRoutines).length;
    counted(memories(after), memories(before), "memory", "memories");
    counted(routines(after), routines(before), "routine", "routines");
  }
  if (jobsBefore !== null && jobsBefore > 0) {
    const jobsAfter = countOpenClawJobs(uploaded) ?? 0;
    counted(jobsAfter, jobsBefore, "scheduled job", "scheduled jobs");
  }
  for (const [category, one, many] of [
    ["memories", "memory file", "memory files"],
    ["files", "other file", "other files"],
  ] as const) {
    const files = inCategory(category);
    counted(files.filter((c) => sent.has(c.bundle_path)).length, files.length, one, many);
  }
  return [`Included: ${parts.join(", ") || "nothing"}`, ...describeNotCopied(collected)].join("\n");
}

export type SyncVerb = "Added" | "Updated" | "Unchanged";

const REST_OF_AGENT = {
  Added: "The rest was added.",
  Updated: "The rest was updated.",
  Unchanged: "The rest is added already and has not changed.",
  unconfirmed: "The rest was uploaded.",
  blocked: "Nothing was uploaded.",
} as const;

/** The report for an agent with held-back content: what to do about it, then the closing lines. */
export function formatHeldBackReport(params: {
  agent: DiscoveredAgent;
  paths: readonly string[];
  /** A name for each path, from `describeHeldBackItem`. */
  labels?: Readonly<Record<string, string>>;
  findings: ReadonlyArray<{ path: string; line: number; rule_id: string }>;
  verb: SyncVerb;
  /** What happened to the rest, when `verb` does not say it. */
  outcome?: "unconfirmed" | "blocked";
  partialCopy?: string | null;
  included?: string;
  /** Takes the place of the first closing line when the version in Arbory is newer and is kept. */
  newerInArbory?: string;
}): { details: string; finalLine: string } {
  const { agent, paths } = params;
  const label = (path: string) => displayLine(params.labels?.[path] ?? path);
  const names = [...new Set(paths.map(label))];
  const count = names.length;
  const noun = `${paths.some((p) => EXPORT_RECORD_PATH_RE.test(p)) ? "item" : "file"}${count === 1 ? "" : "s"}`;
  const details = [
    `${count} ${noun} of ${displayLine(agent.display_name)} ${count === 1 ? "was" : "were"} not uploaded, because ${count === 1 ? "it may contain a secret" : "they may contain secrets"} (values are never printed). ${params.newerInArbory && !params.outcome ? "The rest is added already." : REST_OF_AGENT[params.outcome ?? params.verb]}`,
  ];
  for (const name of names) {
    const inside = paths.filter((p) => label(p) === name);
    const where = [
      ...new Set(
        params.findings
          // A finding in a structured item names the field below it.
          .filter((f) => inside.some((p) => f.path === p || f.path.startsWith(`${p}.`) || f.path.startsWith(`${p}[`)))
          .map((f) => `line ${f.line} [${displayLine(f.rule_id)}]`),
      ),
    ];
    details.push(where.length > 0 ? `  ${name}: ${where.join(", ")}` : `  ${name}`);
  }

  // `.arboryignore` covers the files of an agent folder, and the same files in its OpenBot export.
  const inFolder = agent.sources ? agent.sources.includes("folder") : true;
  const fromExport = (path: string) => agent.runtime === "openbot" && path.startsWith("agents/");
  const ignoreLine = (path: string): string | undefined => {
    if (!inFolder || EXPORT_RECORD_PATH_RE.test(path)) return undefined;
    return fromExport(path) ? openBotExportWorkspacePaths(path)[0] : path;
  };
  const rescan = suggestCommand("scan --openbot-export <file>");
  const newExport = rescan
    ? `export again and pass the new file to \`${rescan}\``
    : "export again and pass the new file with --openbot-export <file>";
  const files = paths.filter((p) => !EXPORT_RECORD_PATH_RE.test(p));
  if (files.some((p) => !fromExport(p))) {
    details.push("To add a file, remove the secret from it. The next sync uploads it.");
  }
  if (files.some(fromExport)) {
    details.push(`To add a file from the OpenBot export, change it in OpenBot, then ${newExport}.`);
  }
  const ignorable = paths.filter((path) => ignoreLine(path) !== undefined);
  if (ignorable.length > 0) {
    const file = join(agent.workspace_path, ".arboryignore");
    const to = isSecretPath(file)
      ? "the .arboryignore file in the agent's folder (its path looks like a secret and is not shown)"
      : displayLine(file);
    // A file name that looks like a secret is never the example.
    const example = ignorable.find((path) => !containsSecret(path));
    details.push(
      `To leave a file out on purpose, add its path to ${to}${example === undefined ? "." : ", for example this line:"}`,
      ...(example === undefined ? [] : [`    ${displayLine(ignoreLine(example)!)}`]),
    );
  }
  const fromConnection = (path: string) =>
    Boolean(agent.sources?.includes("openbot_mcp")) && /^openbot\/memories\/\d+$/.test(path);
  if (paths.some(fromConnection)) {
    details.push("To add a memory, change it in OpenBot. The next sync reads it.");
  }
  if (paths.some((p) => !fromConnection(p) && (EXPORT_RECORD_PATH_RE.test(p) || ignoreLine(p) === undefined))) {
    const inOpenBot = `cannot be excluded with .arboryignore: change them in OpenBot, then ${newExport}.`;
    details.push(
      !agent.sources?.includes("openbot_export")
        ? "To add it, remove the secret from the agent's settings."
        : inFolder
          ? `Items of the OpenBot export that are not files of this agent, such as memories and agent settings, ${inOpenBot}`
          : `This agent has no folder on this machine, so items of its OpenBot export ${inOpenBot}`,
    );
  }

  const partial = params.partialCopy ? `. ${displayLine(params.partialCopy)}` : "";
  const heldBack = `${count} ${noun} held back: ${displayLine(agent.display_name)}${partial}`;
  const finalLine = [
    ...(params.newerInArbory ? [displayLine(params.newerInArbory), heldBack] : [`${params.verb}, ${heldBack}`]),
    ...names.map((name) => `  ${name}`),
    ...(params.included ? [displayBlock(params.included)] : []),
  ].join("\n");
  return { details: details.join("\n"), finalLine };
}

export const MAX_SCAN_AGENTS = 200;
export const MAX_SCAN_BODY_BYTES = 64 * 1024;

export function buildMachineScanPayload(params: {
  agents: Array<{
    agent: DiscoveredAgent;
    stats: ScanAgentStats;
    coverage: ScanAgentCoverage;
    /** The day of the export that gave data for this OpenBot agent, when it is known. */
    export_date?: string | null;
  }>;
  /** How the OpenBot connection is. Left out: not available here, or switched off. */
  openbotConnection?: ScanOpenBotConnection | null;
  hostName?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  warn?: (msg: string) => void;
}): MachineScanRequest {
  if (params.agents.length > MAX_SCAN_AGENTS) {
    throw new Error(`Too many agents discovered (${params.agents.length}); scan supports at most ${MAX_SCAN_AGENTS}.`);
  }

  const scanAgents: ScanAgentEntry[] = params.agents.map(({ agent, stats, coverage, export_date }) => {
    if (agent.runtime !== "openclaw" && agent.runtime !== "openbot") {
      throw new Error(`Unsupported scan platform: ${agent.runtime}`);
    }
    const sources: AgentDiscoverySource[] =
      agent.sources && agent.sources.length > 0 ? [...agent.sources] : ["folder"];
    let displayName = sanitizeDisplayName(agent.display_name, agent.agent_uid.slice(0, 8));
    // Discovery already replaces such names; this is the last check before the request.
    if (containsSecret(agent.display_name)) {
      displayName = neutralAgentLabel(agent);
      params.warn?.(
        `One agent name looks like it contains a secret. Arbory sends "${displayName}" instead. To fix this, rename it ${whereToRename(agent)}.`,
      );
    }
    return {
      agent_uid: agent.agent_uid,
      platform: agent.runtime,
      display_name: displayName,
      sources,
      coverage,
      stats,
      // Only OpenBot agents carry these two, and only when they are known.
      ...(agent.runtime === "openbot" && export_date && exportDay(export_date) === export_date
        ? { openbot_export_date: export_date }
        : {}),
      ...(agent.runtime === "openbot" && params.openbotConnection
        ? { openbot_connection: params.openbotConnection }
        : {}),
    };
  });

  const unsupported = detectUnsupportedRuntimeInstallations(params.homeDir, params.env).map((u) => ({
    platform: u.runtime,
  }));

  let resolvedHost = params.hostName?.trim() || hostname();
  if (containsSecret(resolvedHost)) {
    resolvedHost = NEUTRAL_HOST_LABEL;
    params.warn?.(`The machine name looks like it contains a secret. Arbory sends "${NEUTRAL_HOST_LABEL}" instead.`);
  }
  const payload: MachineScanRequest = {
    scan_id: generateUuidV7(),
    ...(resolvedHost ? { host_name: resolvedHost } : {}),
    agents: scanAgents,
    ...(unsupported.length > 0 ? { unsupported } : {}),
  };

  const bodyBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (bodyBytes > MAX_SCAN_BODY_BYTES) {
    throw new Error(`Scan request payload (${bodyBytes} bytes) exceeds 64 KiB limit.`);
  }

  return payload;
}

export function classifySyncErrorReason(err: unknown): DiscoveryReasonCode {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (code === "EACCES" || code === "EPERM" || code === "ENOENT" || /unreadable|permission denied/i.test(msg)) {
    return "unreadable";
  }
  if (/too large|exceeds .* limit|413|payload too large/i.test(msg)) {
    return "too_large";
  }
  if (/secret/i.test(msg)) {
    return "secret_found";
  }
  if (/\(\d{3}\)|HTTP \d{3}|rejected/i.test(msg)) {
    return "server_rejected";
  }
  return "other";
}
