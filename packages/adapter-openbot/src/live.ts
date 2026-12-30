import {
  AgentIdentityRegistry,
  isFolderNameSkip,
  isNameSkip,
  isValidUtf8,
  listDirEntries,
  NESTED_REPOSITORY_DETAIL,
  nonUtf8Detail,
  normalizeBundleRelativePath,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  NOT_UTF8_NAME_NOTE,
  realPathText,
  SYMLINK_MIRROR_DETAIL,
  unusualNameDetail,
  workspaceLinkTarget,
  type AgentDiscoverySource,
  type BundlePayload,
  type CollectedCandidateFile,
  type CollectionResult,
  type DiscoveredAgent,
  type RestoreOptions,
  type RestoreResult,
  type RuntimeAdapter,
  type OversizeFile,
  type SkippedEntry,
} from "@arbory/core";
import { isHardBlockedFilePath, loadArboryIgnore, matchesIgnorePattern } from "@arbory/scanner";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import {
  guessOpenBotExportMime,
  isNonBinaryText,
  isZipEntryExecutable,
  mapTransferRoutinesToMetadata,
  readOpenBotZipSelectively,
  serializeCanonicalOpenBotAgentRecord,
} from "./transfer.js";
import { buildExportMemoriesMarkdown } from "./rendered.js";
import {
  getOpenBotExclusionReason,
  hasOpenBotOwnMarker,
  listDisabledOpenBotSkills,
  withoutOpenBotOwnSkills,
} from "./exclusions.js";

export const OPENBOT_MAX_FILE_BYTES = 512 * 1024;
export const OPENBOT_STAGE_B_APPLY_ERROR =
  "Applying web edits back to OpenBot is not supported yet (stage B). Your OpenBot files were not changed.";
export const OPENBOT_STAGE_B_RESTORE_ERROR =
  "Restoring directly into an OpenBot workspace is not supported yet (stage B). Your OpenBot files were not changed.";

const OPENBOT_AGENT_DIR_RE = /^agent-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const OPENBOT_EXPORT_MATCHABLE_KEY_RE = /^agent-[0-9a-f-]{36}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOT_ALLOWLIST_FILES = new Set(["AGENTS.md", "CLAUDE.md", "MEMORY.md"]);
const ALLOWLIST_ROOT_DIRS = new Set(["memory", ".agents", ".claude"]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".tiff",
  ".tif",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".rar",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".class",
  ".pyc",
  ".o",
  ".a",
  ".mp3",
  ".mp4",
  ".mov",
  ".wav",
  ".ogg",
  ".webm",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".sqlite",
  ".sqlite3",
  ".db",
]);

export interface OpenBotNameSource {
  resolveName(agentId: string): string | undefined | Promise<string | undefined>;
}

export function formatDefaultOpenBotDisplayName(agentId: string): string {
  const match = OPENBOT_AGENT_DIR_RE.exec(agentId);
  if (match) {
    return `OpenBot agent ${match[1]!.slice(0, 8).toLowerCase()}`;
  }
  if (UUID_RE.test(agentId)) {
    return `OpenBot agent ${agentId.slice(0, 8).toLowerCase()}`;
  }
  return `OpenBot agent ${agentId}`;
}

export class DefaultOpenBotNameSource implements OpenBotNameSource {
  resolveName(agentId: string): string {
    return formatDefaultOpenBotDisplayName(agentId);
  }
}

export interface OpenBotAdapterOptions {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  openbotRoot?: string;
  openbotExport?: string;
  identityRegistry?: AgentIdentityRegistry;
  nameSource?: OpenBotNameSource;
}

export function formatUnmatchedOpenBotExportNote(displayName: string): string {
  return `${displayName} is in the export but has no folder on this machine. This is normal, for example for an agent that has not been used here. It is listed separately; its instructions come only from the export.`;
}

function expandTilde(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/")) return join(home, input.slice(2));
  return input;
}

export function resolveOpenBotRoot(options?: {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  openbotRoot?: string;
}): string {
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  if (options?.openbotRoot) {
    return resolve(expandTilde(options.openbotRoot, home));
  }
  if (env.OPENBOT_AGENTS_ROOT && env.OPENBOT_AGENTS_ROOT.trim()) {
    return resolve(expandTilde(env.OPENBOT_AGENTS_ROOT.trim(), home));
  }
  return resolve(home, "OpenBot");
}

/**
 * The shared exclusion policy for a workspace-relative path. Paths inside `.agents/skills/` or
 * `.claude/skills/` use the skills scope, so a skill keeps its `scripts/` helpers.
 */
export function isOpenBotStageAHardDeniedPath(relPath: string): string | null {
  const inSkillTree = /^\.(?:agents|claude)\/skills\//i.test(relPath.replace(/\\/g, "/"));
  return getOpenBotExclusionReason(relPath, inSkillTree ? "skills" : "workspace");
}

/** Which collected area a workspace path belongs to. */
function collectedArea(relPath: string): "skills" | "memory" | "instructions" | null {
  if (/^\.(?:agents|claude)(?:\/skills(?:\/|$)|$)/.test(relPath)) return "skills";
  if (/^(?:MEMORY\.md$|memory(?:\/|$))/.test(relPath)) return "memory";
  return /^(?:AGENTS|CLAUDE)\.md$/.test(relPath) ? "instructions" : null;
}

/** Checks the real target path as raw bytes relative to the real workspace root. */
function rawTargetIsNormal(wsRoot: string, linkPath: string): boolean {
  try {
    return !relative(realPathText(wsRoot), realPathText(linkPath)).split(sep).join("/").includes("\\");
  } catch {
    return false;
  }
}

/** A link is never followed. One that only mirrors collected content, like CLAUDE.md -> AGENTS.md, loses nothing. */
function symlinkSkip(wsRoot: string, relPath: string): SkippedEntry {
  const target = workspaceLinkTarget(wsRoot, join(wsRoot, relPath));
  const area = collectedArea(relPath);
  const mirrors =
    target !== null &&
    area !== null &&
    collectedArea(target) === area &&
    !isOpenBotStageAHardDeniedPath(target) &&
    rawTargetIsNormal(wsRoot, join(wsRoot, relPath));
  return {
    path: relPath,
    reason: "symlink_escape",
    detail: mirrors ? SYMLINK_MIRROR_DETAIL : "Symlink excluded (OpenBot never follows symlinks)",
  };
}

/** For a name with a backslash, avoid letting `getOpenBotExclusionReason` turn `\` into a fake folder separator. */
function entryHardDeny(relDir: string | null, name: string): string | null {
  const rel = relDir ? `${relDir}/${name}` : name;
  if (!name.includes("\\")) return isOpenBotStageAHardDeniedPath(rel);
  const safeName = name.replace(/\\/g, "_");
  const safeRel = relDir ? `${relDir}/${safeName}` : safeName;
  return isHardBlockedFilePath(rel) ?? isOpenBotStageAHardDeniedPath(safeRel);
}

/** Patterns of the agent folder's `.arboryignore`, when it is a plain file. */
function folderIgnorePatterns(wsRoot: string): string[] {
  const lst = lstatSafe(join(wsRoot, ".arboryignore"));
  return lst && !lst.isSymbolicLink() && lst.isFile() ? loadArboryIgnore(wsRoot) : [];
}

/** Whether `.arboryignore` of an agent folder names a file of an export. */
export function openBotFolderIgnores(workspacePath: string): (entryPath: string) => boolean {
  const patterns = folderIgnorePatterns(resolve(workspacePath));
  return (entryPath) => openBotExportWorkspacePaths(entryPath).some((path) => matchesIgnorePattern(path, patterns));
}

/**
 * The workspace paths an export entry stands for, as `.arboryignore` names them. Export skills come
 * from `.agents/skills` or `.claude/skills`, and a skill pack holds its child skills.
 */
export function openBotExportWorkspacePaths(entryPath: string): string[] {
  const workspace = /^agents\/[^/]+\/workspace\/(.+)$/.exec(entryPath)?.[1];
  if (workspace) return [workspace];
  const skill = /^agents\/[^/]+\/skills\/(.+)$/.exec(entryPath)?.[1];
  if (!skill) return [];
  const child = /^[^/]+\/skills\/(.+)$/.exec(skill)?.[1];
  return (child ? [skill, child] : [skill]).flatMap((rel) => [`.agents/skills/${rel}`, `.claude/skills/${rel}`]);
}

/**
 * When the entry is a copy of something inside one of the folder's git checkouts, the directory of
 * the export to report as left out (at least the skill, never the whole skills folder), else null.
 */
function exportCopyOfCheckout(entryPath: string, checkouts: readonly string[]): string | null {
  for (const path of openBotExportWorkspacePaths(entryPath)) {
    const root = checkouts.find((checkout) => path === checkout || path.startsWith(`${checkout}/`));
    if (root === undefined) continue;
    const dir = entryPath.slice(0, entryPath.length - (path.length - root.length));
    const skill = /^agents\/[^/]+\/skills\/[^/]+/.exec(entryPath)?.[0];
    return skill && skill.length > dir.length ? skill : dir;
  }
  return null;
}

function leaveOutTooLarge(skipped: SkippedEntry[], oversize: OversizeFile[], path: string, bytes: number): void {
  skipped.push({ path, reason: "size_limit", detail: `File exceeds ${OPENBOT_MAX_FILE_BYTES} bytes limit` });
  oversize.push({ path, bytes, limit: OPENBOT_MAX_FILE_BYTES });
}

function isTextFileBytes(bytes: Uint8Array, fileName: string): boolean {
  const ext = extname(fileName).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    return false;
  }
  if (bytes.includes(0)) {
    return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function guessOpenBotMime(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".md") return "text/markdown";
  if (ext === ".json") return "application/json";
  if (ext === ".yaml" || ext === ".yml") return "text/yaml";
  return "text/plain";
}

function lstatSafe(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function hasNestedGitEntry(dirPath: string): boolean {
  try {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isNonSymlinkDirectory(dirPath: string): boolean {
  const lst = lstatSafe(dirPath);
  return Boolean(lst && !lst.isSymbolicLink() && lst.isDirectory());
}

/**
 * Returns only the allowlisted filesystem paths to watch for an OpenBot workspace.
 * Never returns `.secrets`, `tmp`, `browser-screenshots`, `scripts`, `.openbot`, symlinks,
 * or directories containing `.git`.
 */
export function getOpenBotAllowlistedWatchRoots(workspaceDir: string): {
  filePaths: string[];
  dirPaths: string[];
} {
  const wsRoot = resolve(workspaceDir);
  const filePaths: string[] = [];
  const dirPaths: string[] = [];
  if (!isNonSymlinkDirectory(wsRoot)) {
    return { filePaths, dirPaths };
  }

  for (const name of ROOT_ALLOWLIST_FILES) {
    const abs = join(wsRoot, name);
    const lst = lstatSafe(abs);
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      filePaths.push(abs);
    }
  }

  const candidateDirs = ["memory", ".agents/skills", ".claude/skills"];
  for (const relDir of candidateDirs) {
    const segments = relDir.split("/");
    let cur = wsRoot;
    let valid = true;
    for (const seg of segments) {
      cur = join(cur, seg);
      if (!isNonSymlinkDirectory(cur) || hasNestedGitEntry(cur)) {
        valid = false;
        break;
      }
    }
    if (valid) {
      dirPaths.push(cur);
    }
  }

  return { filePaths, dirPaths };
}

export function isAllowlistedOpenBotWatchRelPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm) return false;
  if (isOpenBotStageAHardDeniedPath(norm) !== null) return false;
  if (ROOT_ALLOWLIST_FILES.has(norm)) return true;
  if (norm.startsWith("memory/") && norm.toLowerCase().endsWith(".md")) return true;
  if (norm.startsWith(".agents/skills/") || norm.startsWith(".claude/skills/")) return true;
  return false;
}

/** The export's own time in one form, or null when it gives none that can be read. */
function normalizeExportTime(value: unknown): string | null {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

/** The files to copy, and the names of the skills that are not among them. */
function leftOutSkills(
  candidates: readonly CollectedCandidateFile[],
  ownFolders: ReadonlySet<string>,
  workspace: string | null,
): Pick<CollectionResult, "candidates" | "own_skills_left_out" | "disabled_skills"> {
  const split = withoutOpenBotOwnSkills(candidates);
  const own = [...new Set([...ownFolders, ...split.names])].sort();
  const disabled = workspace ? listDisabledOpenBotSkills(workspace) : [];
  return {
    candidates: split.rest,
    ...(own.length > 0 ? { own_skills_left_out: own } : {}),
    ...(disabled.length > 0 ? { disabled_skills: disabled } : {}),
  };
}

interface WalkAllowlistedTreeState {
  wsRoot: string;
  ignorePatterns: string[];
  candidates: CollectedCandidateFile[];
  skipped: SkippedEntry[];
  oversize: OversizeFile[];
  ownSkills: Set<string>;
}

function walkAllowlistedTree(
  state: WalkAllowlistedTreeState,
  treeRel: string,
  mode: "memory_md" | "skills",
): void {
  const { wsRoot, ignorePatterns, candidates, skipped, oversize, ownSkills } = state;
  const segments = treeRel.split("/");
  let curDir = wsRoot;
  let curRel = "";

  for (const seg of segments) {
    curDir = join(curDir, seg);
    curRel = curRel ? `${curRel}/${seg}` : seg;

    if (matchesIgnorePattern(curRel, ignorePatterns)) {
      skipped.push({ path: curRel, reason: "excluded_by_ignore", detail: "Matched .arboryignore" });
      return;
    }
    const lst = lstatSafe(curDir);
    if (!lst) return;
    if (lst.isSymbolicLink()) {
      skipped.push(symlinkSkip(wsRoot, curRel));
      return;
    }
    if (!lst.isDirectory()) {
      skipped.push({
        path: curRel,
        reason: "outside_allowlist",
        detail: "Expected directory in OpenBot allowlist",
      });
      return;
    }
    const hardDeny = isOpenBotStageAHardDeniedPath(curRel);
    if (hardDeny) {
      skipped.push({ path: curRel, reason: "excluded_by_adapter", detail: hardDeny });
      return;
    }
    if (hasNestedGitEntry(curDir)) {
      skipped.push({
        path: curRel,
        reason: "excluded_by_adapter",
        detail: NESTED_REPOSITORY_DETAIL,
      });
      return;
    }
  }

  const recurse = (dirPath: string, relDir: string): void => {
    const entries = listDirEntries(dirPath).sort((a, b) => a.name.localeCompare(b.name));
    for (const { name, validName, dirent } of entries) {
      const abs = join(dirPath, name);
      const rel = `${relDir}/${name}`;

      if (matchesIgnorePattern(rel, ignorePatterns)) {
        skipped.push({ path: rel, reason: "excluded_by_ignore", detail: "Matched .arboryignore" });
        continue;
      }

      const hardDeny = entryHardDeny(relDir, name);
      if (hardDeny) {
        skipped.push({
          path: rel,
          reason: "excluded_by_adapter",
          detail: validName ? hardDeny : nonUtf8Detail(hardDeny, dirent),
        });
        continue;
      }

      if (!validName) {
        if (dirent.isSymbolicLink()) {
          skipped.push({ path: rel, reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL });
        } else if (dirent.isDirectory()) {
          skipped.push({ path: rel, reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL });
        } else if (dirent.isFile()) {
          if (mode === "memory_md" && !name.toLowerCase().endsWith(".md")) {
            skipped.push({
              path: rel,
              reason: "outside_allowlist",
              detail: nonUtf8Detail("Only Markdown (*.md) files are collected under memory/", dirent),
            });
          } else {
            skipped.push({ path: rel, reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL });
          }
        }
        continue;
      }

      const lst = lstatSafe(abs);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        skipped.push(symlinkSkip(wsRoot, rel));
        continue;
      }

      if (lst.isDirectory()) {
        // A skill of OpenBot itself is not the agent's: nothing of its folder is read or counted.
        if (mode === "skills" && dirPath === curDir && hasOpenBotOwnMarker(abs)) {
          ownSkills.add(name);
          continue;
        }
        if (hasNestedGitEntry(abs)) {
          skipped.push({
            path: rel,
            reason: "excluded_by_adapter",
            detail: NESTED_REPOSITORY_DETAIL,
          });
          continue;
        }
        const badName = unusualNameDetail(name, validName, true);
        if (badName) {
          skipped.push({ path: rel, reason: "excluded_by_adapter", detail: badName });
          continue;
        }
        recurse(abs, rel);
        continue;
      }

      if (!lst.isFile()) continue;

      if (mode === "memory_md" && !name.toLowerCase().endsWith(".md")) {
        skipped.push({
          path: rel,
          reason: "outside_allowlist",
          detail: "Only Markdown (*.md) files are collected under memory/",
        });
        continue;
      }

      const badName = unusualNameDetail(name, validName, false);
      if (badName) {
        skipped.push({ path: rel, reason: "excluded_by_adapter", detail: badName });
        continue;
      }

      if (lst.size > OPENBOT_MAX_FILE_BYTES) {
        leaveOutTooLarge(skipped, oversize, rel, lst.size);
        continue;
      }

      const bytes = new Uint8Array(readFileSync(abs));
      if (bytes.byteLength > OPENBOT_MAX_FILE_BYTES) {
        leaveOutTooLarge(skipped, oversize, rel, bytes.byteLength);
        continue;
      }

      if (!isTextFileBytes(bytes, name)) {
        skipped.push({
          path: rel,
          reason: "excluded_by_adapter",
          detail: "Binary file excluded",
        });
        continue;
      }

      if (mode === "memory_md") {
        candidates.push({
          bundle_path: normalizeBundleRelativePath(`openbot/${rel}`),
          runtime_path: rel,
          source_abs_path: abs,
          slot: "memory_daily",
          bytes,
          executable: false,
          mime_type: "text/markdown",
          trust_state: "trusted",
        });
      } else {
        const relInsideTree = rel.slice(`${treeRel}/`.length);
        const skillName = relInsideTree.split("/")[0] || "skill";
        candidates.push({
          bundle_path: normalizeBundleRelativePath(`openbot/${rel}`),
          runtime_path: rel,
          source_abs_path: abs,
          slot: "skill",
          bytes,
          executable: (lst.mode & 0o111) !== 0,
          mime_type: guessOpenBotMime(name),
          trust_state: "trusted",
          skill_name: skillName,
        });
      }
    }
  };

  recurse(curDir, curRel);
}

/** Collects Markdown files under `memory/` from an OpenBot workspace using the live Stage A rules. */
export function collectOpenBotMemoryFiles(workspaceRoot: string): {
  candidates: CollectedCandidateFile[];
  skipped: SkippedEntry[];
  oversize: OversizeFile[];
} {
  const wsRoot = resolve(workspaceRoot);
  const candidates: CollectedCandidateFile[] = [];
  const skipped: SkippedEntry[] = [];
  const oversize: OversizeFile[] = [];
  walkAllowlistedTree(
    {
      wsRoot,
      ignorePatterns: folderIgnorePatterns(wsRoot),
      candidates,
      skipped,
      oversize,
      ownSkills: new Set(),
    },
    "memory",
    "memory_md",
  );
  return { candidates, skipped, oversize };
}

/**
 * Stage A (read-only, one-way up) OpenBot runtime adapter.
 * Discovers `~/OpenBot/Agents/agent-<uuid>/` and legacy `~/OpenBot/Bots/<id>/`,
 * never reads OpenBot app data (the optional memory connection is separate, see `connection.ts`),
 * never follows symlinks, and enforces strict allowlist + hard-deny collection rules.
 */
export class OpenBotAdapter implements RuntimeAdapter {
  readonly runtime = "openbot" as const;
  private readonly defaultOptions: OpenBotAdapterOptions;

  constructor(options: OpenBotAdapterOptions = {}) {
    this.defaultOptions = options;
  }

  async discover(options?: OpenBotAdapterOptions): Promise<DiscoveredAgent[]> {
    const opts = { ...this.defaultOptions, ...options };
    const home = opts.homeDir ?? homedir();
    const env = opts.env ?? process.env;
    const openbotRoot = resolveOpenBotRoot({
      homeDir: home,
      env,
      openbotRoot: opts.openbotRoot,
    });
    const exportPathRaw = opts.openbotExport?.trim() || env.OPENBOT_EXPORT?.trim() || "";
    const resolvedExportPath = exportPathRaw ? resolve(expandTilde(exportPathRaw, home)) : undefined;

    const registry =
      opts.identityRegistry ?? new AgentIdentityRegistry(join(home, ".arbory", "identities.json"));
    const nameSource = opts.nameSource ?? new DefaultOpenBotNameSource();
    const discovered: DiscoveredAgent[] = [];

    const scanContainer = async (containerName: "Agents" | "Bots", requireAgentUuidName: boolean): Promise<void> => {
      const containerPath = join(openbotRoot, containerName);
      if (!isNonSymlinkDirectory(containerPath)) return;

      const entries = readdirSync(containerPath, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (!requireAgentUuidName && (entry.name === "Shared" || entry.name === "Downloads")) continue;
        if (requireAgentUuidName && !OPENBOT_AGENT_DIR_RE.test(entry.name)) continue;

        const wsPath = join(containerPath, entry.name);
        const lst = lstatSafe(wsPath);
        if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
          continue;
        }

        const resolvedWs = resolve(wsPath);
        const idRec = registry.resolveOrCreate({
          runtime: "openbot",
          runtime_agent_id: entry.name,
          workspace_path: resolvedWs,
        });
        const resolvedName = await nameSource.resolveName(entry.name);
        const displayName = resolvedName?.trim() || formatDefaultOpenBotDisplayName(entry.name);

        discovered.push({
          agent_uid: idRec.agent_uid,
          runtime: "openbot",
          runtime_agent_id: entry.name,
          display_name: displayName,
          workspace_path: resolvedWs,
          sources: ["folder"],
          warnings: [],
        });
      }
    };

    if (isNonSymlinkDirectory(openbotRoot)) {
      await scanContainer("Agents", true);
      await scanContainer("Bots", false);
    }

    if (resolvedExportPath) {
      if (!existsSync(resolvedExportPath)) {
        throw new Error(`OpenBot export archive not found: ${resolvedExportPath}`);
      }
      const zipBytes = new Uint8Array(readFileSync(resolvedExportPath));
      const parsed = readOpenBotZipSelectively(zipBytes, {
        allowImportFormat: false,
        manifestOnly: true,
      });

      for (const exportAgent of parsed.selectedAgents) {
        const canMatchFolder = OPENBOT_EXPORT_MATCHABLE_KEY_RE.test(exportAgent.key);
        const folderMatch = canMatchFolder
          ? discovered.find((d) => d.runtime_agent_id === exportAgent.key && d.sources?.includes("folder"))
          : undefined;
        const exportDisplayName = exportAgent.name?.trim() || formatDefaultOpenBotDisplayName(exportAgent.key);

        if (folderMatch) {
          folderMatch.display_name = exportDisplayName;
          folderMatch.sources = ["folder", "openbot_export"];
          folderMatch.openbot_export_path = resolvedExportPath;
        } else {
          const syntheticWs = resolve(openbotRoot, ".arbory-export", exportAgent.key);
          const idRec = registry.resolveOrCreate({
            runtime: "openbot",
            runtime_agent_id: exportAgent.key,
            workspace_path: syntheticWs,
          });
          discovered.push({
            agent_uid: idRec.agent_uid,
            runtime: "openbot",
            runtime_agent_id: exportAgent.key,
            display_name: exportDisplayName,
            workspace_path: syntheticWs,
            sources: ["openbot_export"],
            openbot_export_path: resolvedExportPath,
            warnings: [formatUnmatchedOpenBotExportNote(exportDisplayName)],
          });
        }
      }
    }

    return discovered;
  }

  async collect(agent: DiscoveredAgent, options?: Record<string, unknown>): Promise<CollectionResult> {
    const sources: AgentDiscoverySource[] =
      agent.sources && agent.sources.length > 0 ? agent.sources : ["folder"];
    const hasFolderSource = sources.includes("folder");
    const hasExportSource = sources.includes("openbot_export");
    const exportPathRaw =
      (typeof options?.openbotExport === "string" ? options.openbotExport : undefined) ??
      agent.openbot_export_path ??
      this.defaultOptions.openbotExport;

    const candidates: CollectedCandidateFile[] = [];
    const skipped: SkippedEntry[] = [];
    const oversize: OversizeFile[] = [];

    const ownSkills = new Set<string>();
    if (hasFolderSource) {
      this.collectFromFolder(agent.workspace_path, candidates, skipped, oversize, ownSkills);
    }

    let sourceVersion: string | null = null;
    let exportedAt: string | null = null;
    let exportAgentMeta: Partial<CollectionResult["agent"]> = {};

    if (hasExportSource) {
      if (!exportPathRaw) {
        throw new Error(`OpenBot export archive path is required for agent ${agent.runtime_agent_id}.`);
      }
      const absExport = resolve(exportPathRaw);
      const zipBytes = new Uint8Array(readFileSync(absExport));
      const parsed = readOpenBotZipSelectively(zipBytes, {
        agentKey: agent.runtime_agent_id,
        allowImportFormat: false,
        allowAvatar: false,
        allowNonWorkspaceFilesPrefix: false,
      });

      const exportAgent = parsed.selectedAgents[0];
      if (!exportAgent) {
        throw new Error(`Agent "${agent.runtime_agent_id}" not found in OpenBot export ${absExport}.`);
      }
      sourceVersion = parsed.manifest.source?.appVersion ?? null;
      exportedAt = normalizeExportTime(parsed.manifest.source?.exportedAt);
      // The folder's ignore rules cover the same files in the export.
      const isIgnored = hasFolderSource ? openBotFolderIgnores(agent.workspace_path) : () => false;
      const ignoredEntry = (path: string): SkippedEntry => ({
        path,
        reason: "excluded_by_ignore",
        detail: "Matched .arboryignore",
      });
      const skillsPrefix = `agents/${exportAgent.key}/skills/`;
      const workspacePrefix = `agents/${exportAgent.key}/workspace/`;
      const denied = parsed.deniedByAgent.get(exportAgent.key) ?? [];
      skipped.push(
        ...denied.map((entry): SkippedEntry => {
          if (isIgnored(entry.path)) return ignoredEntry(entry.path);
          if (isNameSkip(entry) && entry.path.startsWith(workspacePrefix)) {
            const relInside = entry.path.slice(workspacePrefix.length);
            const isMemoryEntry =
              relInside.startsWith("memory/") &&
              (isFolderNameSkip(entry) || relInside.toLowerCase().endsWith(".md"));
            if (!isMemoryEntry) {
              return {
                path: entry.path,
                reason: "outside_allowlist",
                detail:
                  entry.detail === NOT_UTF8_NAME_DETAIL
                    ? `Other workspace files are excluded by OpenBot Stage A design${NOT_UTF8_NAME_NOTE}`
                    : "Other workspace files are excluded by OpenBot Stage A design",
              };
            }
          }
          return entry;
        }),
      );

      const seenBundlePaths = new Set(candidates.map((c) => normalizeBundleRelativePath(c.bundle_path)));

      // 1. Canonical lossless export record
      candidates.push({
        bundle_path: "openbot/agent.json",
        runtime_path: `agents/${exportAgent.key}/agent.json`,
        slot: "runtime_asset",
        bytes: serializeCanonicalOpenBotAgentRecord(exportAgent),
        executable: false,
        mime_type: "application/json",
        trust_state: "trusted",
      });
      seenBundlePaths.add("openbot/agent.json");

      // 2. Human-readable MEMORY.md from export memories if folder didn't already provide MEMORY.md
      if (!seenBundlePaths.has("openbot/MEMORY.md")) {
        const memMd = buildExportMemoriesMarkdown(exportAgent);
        if (memMd) {
          candidates.push({
            bundle_path: "openbot/MEMORY.md",
            runtime_path: `agents/${exportAgent.key}/memories.md`,
            slot: "memory_curated",
            bytes: new TextEncoder().encode(memMd),
            executable: false,
            mime_type: "text/markdown",
            trust_state: "trusted",
          });
          seenBundlePaths.add("openbot/MEMORY.md");
        }
      }

      // 3. Export skills under agents/<key>/skills/**
      // A git checkout left out of the folder is left out of the export too: it is the same content.
      const checkouts = skipped.filter((s) => s.detail === NESTED_REPOSITORY_DETAIL && !s.path.startsWith("agents/"));
      const reported = new Set<string>();
      for (const [entryPath, bytes] of parsed.files.entries()) {
        if (isIgnored(entryPath)) {
          skipped.push(ignoredEntry(entryPath));
          continue;
        }
        const checkout = exportCopyOfCheckout(entryPath, checkouts.map((s) => s.path));
        if (checkout !== null) {
          if (!reported.has(checkout)) {
            reported.add(checkout);
            skipped.push({ path: checkout, reason: "excluded_by_adapter", detail: NESTED_REPOSITORY_DETAIL });
          }
          continue;
        }
        if (entryPath.startsWith(skillsPrefix)) {
          const relAfterSkills = entryPath.slice(skillsPrefix.length);
          const slashIdx = relAfterSkills.indexOf("/");
          const skillName = slashIdx > 0 ? relAfterSkills.slice(0, slashIdx) : "skill";
          const relInside = slashIdx > 0 ? relAfterSkills.slice(slashIdx + 1) : relAfterSkills;
          if (!relInside) continue;
          const bundlePath = normalizeBundleRelativePath(`openbot/skills/${skillName}/${relInside}`);
          if (seenBundlePaths.has(bundlePath)) continue;
          if (bytes.byteLength > OPENBOT_MAX_FILE_BYTES) {
            leaveOutTooLarge(skipped, oversize, entryPath, bytes.byteLength);
            continue;
          }
          if (!isNonBinaryText(bytes)) {
            skipped.push({
              path: entryPath,
              reason: "excluded_by_adapter",
              detail: "Binary file excluded",
            });
            continue;
          }
          const modeInfo = parsed.cdModes.get(entryPath);
          candidates.push({
            bundle_path: bundlePath,
            runtime_path: entryPath,
            slot: "skill",
            bytes,
            executable: relInside.endsWith(".sh") || isZipEntryExecutable(modeInfo),
            mime_type: guessOpenBotExportMime(relInside),
            trust_state: "trusted",
            skill_name: skillName,
          });
          seenBundlePaths.add(bundlePath);
        } else if (entryPath.startsWith(workspacePrefix)) {
          const relInside = entryPath.slice(workspacePrefix.length);
          if (relInside === "AGENTS.md" || relInside === "CLAUDE.md") {
            const bundlePath = normalizeBundleRelativePath(`openbot/${relInside}`);
            if (seenBundlePaths.has(bundlePath)) continue;
            if (bytes.byteLength > OPENBOT_MAX_FILE_BYTES) {
              leaveOutTooLarge(skipped, oversize, entryPath, bytes.byteLength);
              continue;
            }
            if (!isNonBinaryText(bytes)) {
              skipped.push({
                path: entryPath,
                reason: "excluded_by_adapter",
                detail: "Binary file excluded",
              });
              continue;
            }
            candidates.push({
              bundle_path: bundlePath,
              runtime_path: entryPath,
              slot: "instructions",
              bytes,
              executable: false,
              mime_type: "text/markdown",
              trust_state: "trusted",
            });
            seenBundlePaths.add(bundlePath);
          } else if (relInside === "MEMORY.md") {
            const bundlePath = seenBundlePaths.has("openbot/MEMORY.md")
              ? "openbot/workspace-MEMORY.md"
              : "openbot/MEMORY.md";
            if (seenBundlePaths.has(bundlePath)) continue;
            if (bytes.byteLength > OPENBOT_MAX_FILE_BYTES) {
              leaveOutTooLarge(skipped, oversize, entryPath, bytes.byteLength);
            } else if (!isNonBinaryText(bytes)) {
              skipped.push({ path: entryPath, reason: "excluded_by_adapter", detail: "Binary file excluded" });
            } else {
              candidates.push({
                bundle_path: bundlePath,
                runtime_path: entryPath,
                slot: "memory_curated",
                bytes,
                executable: false,
                mime_type: "text/markdown",
                trust_state: "trusted",
              });
              seenBundlePaths.add(bundlePath);
            }
          } else if (relInside.startsWith("memory/") && relInside.toLowerCase().endsWith(".md")) {
            const bundlePath = normalizeBundleRelativePath(`openbot/${relInside}`);
            if (seenBundlePaths.has(bundlePath)) continue;
            if (bytes.byteLength > OPENBOT_MAX_FILE_BYTES) {
              leaveOutTooLarge(skipped, oversize, entryPath, bytes.byteLength);
            } else if (!isNonBinaryText(bytes)) {
              skipped.push({ path: entryPath, reason: "excluded_by_adapter", detail: "Binary file excluded" });
            } else {
              candidates.push({
                bundle_path: bundlePath,
                runtime_path: entryPath,
                slot: "memory_daily",
                bytes,
                executable: false,
                mime_type: "text/markdown",
                trust_state: "trusted",
              });
              seenBundlePaths.add(bundlePath);
            }
          } else {
            skipped.push({
              path: entryPath,
              reason: "outside_allowlist",
              detail: "Other workspace files are excluded by OpenBot Stage A design",
            });
          }
        }
      }

      exportAgentMeta = {
        display_name: exportAgent.name?.trim() || agent.display_name,
        title: exportAgent.title ?? null,
        description: exportAgent.description ?? null,
        model: exportAgent.model ?? null,
        provider: exportAgent.provider ?? null,
        routines_metadata: mapTransferRoutinesToMetadata(exportAgent),
      };
    }

    return {
      source: {
        runtime: "openbot",
        ...(sourceVersion ? { runtime_version: sourceVersion } : {}),
        runtime_agent_id: agent.runtime_agent_id,
        workspace_label: agent.runtime_agent_id,
        ...(exportedAt ? { exported_at: exportedAt } : {}),
      },
      agent: {
        name: agent.runtime_agent_id,
        display_name: agent.display_name,
        ...exportAgentMeta,
      },
      ...leftOutSkills(candidates, ownSkills, hasFolderSource ? resolve(agent.workspace_path) : null),
      skipped,
      oversize_files: oversize,
      unrestorable: [
        {
          category: "openbot_stage_a",
          summary: hasExportSource
            ? "OpenBot stage A captures workspace instructions, skills, and exported memories/routines read-only; other workspace files and app-data credentials remain local."
            : "OpenBot stage A captures workspace instructions, memory, and skills read-only; app-data memories, routines, and channels remain local.",
        },
      ],
    };
  }

  private collectFromFolder(
    workspacePath: string,
    candidates: CollectedCandidateFile[],
    skipped: SkippedEntry[],
    oversize: OversizeFile[],
    ownSkills: Set<string>,
  ): void {
    const wsRoot = resolve(workspacePath);
    const rootLst = lstatSafe(wsRoot);
    if (!rootLst) {
      throw new Error(`OpenBot workspace does not exist: ${wsRoot}`);
    }
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
      throw new Error(`OpenBot workspace must be a real non-symlink directory: ${wsRoot}`);
    }

    const ignorePatterns = folderIgnorePatterns(wsRoot);

    // 1. Inspect workspace root entries without ever following symlinks or descending into non-allowlisted folders
    const rootEntries = listDirEntries(wsRoot).sort((a, b) => a.name.localeCompare(b.name));
    for (const { name, validName, dirent } of rootEntries) {
      const abs = join(wsRoot, name);

      if (name === ".arboryignore") continue;

      if (matchesIgnorePattern(name, ignorePatterns)) {
        skipped.push({ path: name, reason: "excluded_by_ignore", detail: "Matched .arboryignore" });
        continue;
      }

      if (!validName) {
        const hardDeny = entryHardDeny(null, name);
        if (hardDeny) {
          skipped.push({ path: name, reason: "excluded_by_adapter", detail: nonUtf8Detail(hardDeny, dirent) });
        } else if (dirent.isSymbolicLink()) {
          skipped.push({ path: name, reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL });
        } else {
          skipped.push({
            path: name,
            reason: "outside_allowlist",
            detail: nonUtf8Detail("Not in OpenBot stage A allowlist", dirent),
          });
        }
        continue;
      }

      const lst = lstatSafe(abs);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        skipped.push(symlinkSkip(wsRoot, name));
        continue;
      }

      const hardDeny = entryHardDeny(null, name);
      if (hardDeny) {
        skipped.push({ path: name, reason: "excluded_by_adapter", detail: hardDeny });
        continue;
      }

      if (lst.isDirectory() && ALLOWLIST_ROOT_DIRS.has(name)) {
        continue;
      }

      if (lst.isFile() && ROOT_ALLOWLIST_FILES.has(name)) {
        if (lst.size > OPENBOT_MAX_FILE_BYTES) {
          leaveOutTooLarge(skipped, oversize, name, lst.size);
          continue;
        }
        const bytes = new Uint8Array(readFileSync(abs));
        if (bytes.byteLength > OPENBOT_MAX_FILE_BYTES) {
          leaveOutTooLarge(skipped, oversize, name, bytes.byteLength);
          continue;
        }
        if (!isTextFileBytes(bytes, name)) {
          skipped.push({
            path: name,
            reason: "excluded_by_adapter",
            detail: "Binary file excluded",
          });
          continue;
        }
        candidates.push({
          bundle_path: normalizeBundleRelativePath(`openbot/${name}`),
          runtime_path: name,
          source_abs_path: abs,
          slot: name === "MEMORY.md" ? "memory_curated" : "instructions",
          bytes,
          executable: false,
          mime_type: "text/markdown",
          trust_state: "trusted",
        });
        continue;
      }

      skipped.push({
        path: name,
        reason: "outside_allowlist",
        detail: "Not in OpenBot stage A allowlist",
      });
    }

    // 2. Walk allowlisted subtrees (`memory/**/*.md`, `.agents/skills/**`, `.claude/skills/**`)
    const walkState: WalkAllowlistedTreeState = {
      wsRoot,
      ignorePatterns,
      candidates,
      skipped,
      oversize,
      ownSkills,
    };
    walkAllowlistedTree(walkState, "memory", "memory_md");
    walkAllowlistedTree(walkState, ".agents/skills", "skills");
    walkAllowlistedTree(walkState, ".claude/skills", "skills");
  }

  async restore(_bundle: BundlePayload, _options: RestoreOptions): Promise<RestoreResult> {
    throw new Error(OPENBOT_STAGE_B_RESTORE_ERROR);
  }
}
