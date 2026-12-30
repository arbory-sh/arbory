import {
  AgentIdentityRegistry,
  assertPathInsideRoot,
  assertSafeWorkspaceDestination,
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  createMigrationReport,
  DRIVE_NAME_DETAIL,
  findNameClashes,
  foldPath,
  hardLinkWarnings,
  isNameSkip,
  isOpenClawJobsFile,
  isUnsafeRelativePath,
  listDirEntries,
  nameOnDisk,
  nonUtf8Detail,
  normalizeBundleRelativePath,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  NOT_UTF8_NAME_NOTE,
  OPENCLAW_JOBS_BUNDLE_PATH,
  OPENCLAW_JOBS_NOT_READ,
  quarantinedFilesRefusalMessage,
  sha256Hex,
  shellWord,
  unusualNameDetail,
  verifyBundlePayload,
  writeFileInsideRoot,
  WriteLedger,
  type AgentMetadata,
  type BundleFileEntry,
  type BundlePayload,
  type CollectedCandidateFile,
  type CollectionResult,
  type DiscoveredAgent,
  type FileSlot,
  type MigrationCompatibilityReport,
  type MigrationMappingItem,
  type RawDirEntry,
  type RestoreOptions,
  type RestoreResult,
  type RuntimeAdapter,
  type OversizeFile,
  type SkippedEntry,
  type TrustState,
  type UnrestorableEntry,
  SYMLINK_MIRROR_DETAIL,
  workspaceLinkTarget,
} from "@arbory/core";
import {
  disambiguateDestination,
  listOpenClawMove,
  mapCrossRuntimeFileToOpenClaw,
  planOpenClawRestore,
  resolveOpenClawRestoreTarget,
  type OpenClawRestorePlan,
  type PlannedOpenClawFile,
} from "./restore-plan.js";

export {
  disambiguateDestination,
  listOpenClawMove,
  mapCrossRuntimeFileToOpenClaw,
  planOpenClawRestore,
  resolveOpenClawRestoreTarget,
  type OpenClawRestorePlan,
  type PlannedOpenClawFile,
};
import { isHardBlockedFilePath, isVerifiedBinaryRasterImage, loadArboryIgnore, matchesIgnorePattern, scanTextForSecrets } from "@arbory/scanner";
import JSON5 from "json5";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { DatabaseSync as SqliteDatabaseSync } from "node:sqlite";
import {
  encodeOpenClawJobsFile,
  OPENCLAW_JOBS_REASON_CHANGING,
  OPENCLAW_JOBS_REASON_NOT_FOUND,
  OPENCLAW_JOBS_REASON_UNREADABLE,
  readOpenClawJobsFromConnection,
  resolveKnownOpenClawAgentIds,
  type OpenClawJobsReadResult,
} from "./jobs.js";

export interface OpenClawDiscoverOptions {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  stateDir?: string;
  configPath?: string;
  identityRegistry?: AgentIdentityRegistry;
}

export interface OpenClawCollectOptions {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  stateDir?: string;
  /** Relative workspace paths known to be quarantined by OpenClaw memory provenance. */
  quarantinedPaths?: ReadonlySet<string>;
  /**
   * Explicitly confirms that `quarantinedPaths` (or sidecar state) came from a verified
   * provenance source so unlisted memory files may be marked `"trusted"`.
   */
  verifiedProvenance?: boolean;
  /**
   * Optional live provenance prober returning quarantined workspace-relative paths,
   * or `null` when live OpenClaw provenance could not be verified.
   */
  provenanceProber?: (wsRoot: string, agentId: string) => ReadonlySet<string> | null;
}

export interface OpenClawRestoreResult extends RestoreResult {
  backup_path?: string;
  agent_uid?: string;
  /**
   * Where each file of the bundle is on the disk (`bundle_path` -> path in the workspace), with the
   * names that the disk holds. A name can differ from the bundle's when the disk treats two names as
   * one file.
   */
  restored_names?: Record<string, string>;
}

const MAX_CONFIG_INCLUDE_DEPTH = 4;

const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_DEPTH = 6;
const STANDARD_WORKSPACE_FILES: ReadonlyMap<string, FileSlot> = new Map([
  ["AGENTS.md", "instructions"],
  ["TOOLS.md", "instructions"],
  ["SOUL.md", "persona"],
  ["IDENTITY.md", "identity"],
  ["USER.md", "user_model"],
  ["BOOT.md", "instructions"],
  ["MEMORY.md", "memory_curated"],
  ["memory.md", "memory_curated"],
  ["DREAMS.md", "memory_curated"],
]);

interface ParsedIdentityMd {
  name?: string;
  theme?: string;
  emoji?: string;
  avatar?: string;
}

function stripSurroundingEmphasis(text: string): string {
  let out = text.trim();
  while (out.length >= 2) {
    if (out.startsWith("**") && out.endsWith("**") && out.length > 4) {
      out = out.slice(2, -2).trim();
    } else if (out.startsWith("__") && out.endsWith("__") && out.length > 4) {
      out = out.slice(2, -2).trim();
    } else if (out.startsWith("*") && out.endsWith("*") && !out.startsWith("**") && out.length > 2) {
      out = out.slice(1, -1).trim();
    } else if (out.startsWith("_") && out.endsWith("_") && !out.startsWith("__") && out.length > 2) {
      out = out.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return out;
}

export function parseIdentityMarkdown(markdown: string): ParsedIdentityMd {
  const result: ParsedIdentityMd = {};
  const lines = markdown.split(/\r?\n/);
  let creature: string | undefined;
  let vibe: string | undefined;

  for (const line of lines) {
    const cleaned = line.trim().replace(/^[-*+]\s+/, "");
    const colonIdx = cleaned.indexOf(":");
    if (colonIdx <= 0) continue;

    let rawKey = cleaned.slice(0, colonIdx).trim();
    let rawValue = cleaned.slice(colonIdx + 1).trim();

    // Handle labels where the colon sits inside emphasis markers, e.g. "- **Name:** Scout"
    for (const marker of ["**", "__", "*", "_"]) {
      if (rawKey.startsWith(marker) && !rawKey.endsWith(marker) && rawValue.startsWith(marker)) {
        rawKey = rawKey.slice(marker.length).trim();
        rawValue = rawValue.slice(marker.length).trim();
        break;
      }
    }

    const cleanKey = stripSurroundingEmphasis(rawKey);
    if (!/^[A-Za-z ]+$/.test(cleanKey)) continue;
    const label = cleanKey.trim().toLowerCase();
    const value = stripSurroundingEmphasis(rawValue);
    if (!value || /^\(.*\)$/.test(value)) continue; // Ignore placeholders like "(pick something you like)"

    if (label === "name") result.name = value;
    else if (label === "theme") result.theme = value;
    else if (label === "creature") creature = value;
    else if (label === "vibe") vibe = value;
    else if (label === "emoji") result.emoji = value;
    else if (label === "avatar") result.avatar = value;
  }

  // OpenClaw precedence: Theme > Creature > Vibe
  if (!result.theme) {
    result.theme = creature ?? vibe;
  }
  return result;
}

function expandTilde(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/")) return join(home, input.slice(2));
  return input;
}

function resolveStateDir(home: string, env: Record<string, string | undefined>, explicit?: string): string {
  if (explicit) return resolve(expandTilde(explicit, home));
  if (env.OPENCLAW_STATE_DIR) return resolve(expandTilde(env.OPENCLAW_STATE_DIR, home));
  const profile = env.OPENCLAW_PROFILE;
  if (profile && profile !== "default") {
    return resolve(home, `.openclaw-${profile}`);
  }
  return resolve(home, ".openclaw");
}

export function resolveOpenClawStateDir(options?: {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  stateDir?: string;
}): string {
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  return resolveStateDir(home, env, options?.stateDir);
}

function resolveDefaultWorkspace(
  stateDir: string,
  home: string,
  env: Record<string, string | undefined>,
  defaultsWorkspace?: string,
): string {
  if (env.OPENCLAW_WORKSPACE_DIR) return resolve(expandTilde(env.OPENCLAW_WORKSPACE_DIR, home));
  if (defaultsWorkspace) return resolve(expandTilde(defaultsWorkspace, home));
  return resolve(stateDir, "workspace");
}

interface OpenClawRawConfig {
  version?: string;
  meta?: {
    lastTouchedVersion?: string;
  };
  agents?: {
    ownership?: string;
    defaults?: {
      workspace?: string;
      model?: string | { primary?: string };
      skills?: string[];
    };
    entries?: Record<string, OpenClawAgentEntry>;
    list?: Array<OpenClawAgentEntry & { id?: string }>;
  };
  plugins?: {
    entries?: Record<string, { enabled?: boolean }>;
  };
  mcp?: {
    servers?: Record<string, unknown>;
  };
  channels?: Record<string, unknown>;
}

interface OpenClawAgentEntry {
  id?: string;
  name?: string;
  displayName?: string;
  workspace?: string;
  agentDir?: string;
  model?: string | { primary?: string };
  skills?: string[];
  identity?: {
    name?: string;
    theme?: string;
    emoji?: string;
    avatar?: string;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepMergeConfig(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const existing = out[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      out[key] = deepMergeConfig(existing, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function resolveConfigIncludes(
  node: unknown,
  baseDir: string,
  depth: number,
  ancestors: ReadonlySet<string>,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => resolveConfigIncludes(item, baseDir, depth, ancestors));
  }
  if (!isPlainObject(node)) {
    return node;
  }

  let merged: Record<string, unknown> = {};
  const rawInclude = node.$include;

  if (depth < MAX_CONFIG_INCLUDE_DEPTH && (typeof rawInclude === "string" || Array.isArray(rawInclude))) {
    const includePaths = (Array.isArray(rawInclude) ? rawInclude : [rawInclude]).filter(
      (p): p is string => typeof p === "string" && p.trim().length > 0,
    );
    let lastNonObjectInclude: unknown = undefined;
    let sawOnlyNonObject = true;

    for (const incRel of includePaths) {
      const incAbs = resolve(baseDir, incRel);
      if (!existsSync(incAbs)) continue;
      let st;
      let realInc: string;
      try {
        st = statSync(incAbs);
        if (!st.isFile()) continue;
        realInc = realpathSync(incAbs);
      } catch {
        continue;
      }
      if (ancestors.has(realInc)) continue;

      const nextAncestors = new Set(ancestors);
      nextAncestors.add(realInc);
      const parsedInc = JSON5.parse(readFileSync(realInc, "utf8")) as unknown;
      const resolvedInc = resolveConfigIncludes(parsedInc, dirname(realInc), depth + 1, nextAncestors);
      if (isPlainObject(resolvedInc)) {
        sawOnlyNonObject = false;
        merged = deepMergeConfig(merged, resolvedInc);
      } else {
        lastNonObjectInclude = resolvedInc;
      }
    }

    const ownKeys = Object.keys(node).filter((k) => k !== "$include");
    if (ownKeys.length === 0 && sawOnlyNonObject && lastNonObjectInclude !== undefined) {
      return lastNonObjectInclude;
    }
  }

  const ownEntries: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$include") continue;
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    ownEntries[key] = resolveConfigIncludes(value, baseDir, depth, ancestors);
  }

  return deepMergeConfig(merged, ownEntries);
}

export function readOpenClawConfigLocally(configPath: string): OpenClawRawConfig | null {
  if (!existsSync(configPath)) return null;
  const st = statSync(configPath);
  if (!st.isFile()) return null;
  const realConfig = realpathSync(configPath);
  const raw = readFileSync(realConfig, "utf8");
  const parsed = JSON5.parse(raw) as unknown;
  const resolved = resolveConfigIncludes(parsed, dirname(realConfig), 0, new Set([realConfig]));
  return isPlainObject(resolved) ? (resolved as OpenClawRawConfig) : null;
}

function extractModelString(model: string | { primary?: string } | undefined): string | null {
  if (typeof model === "string" && model.trim()) return model.trim();
  if (model && typeof model === "object" && typeof model.primary === "string" && model.primary.trim()) {
    return model.primary.trim();
  }
  return null;
}

function checkRealTargetHardBlocked(
  canonicalBoundary: string,
  absPath: string,
  runtimePath: string,
  isSymlink: boolean,
): { detail: string } | null {
  const realPath = realpathSync(absPath);
  if (realPath !== canonicalBoundary && !realPath.startsWith(canonicalBoundary + sep)) {
    throw new Error(`Symlink resolves outside boundary: ${runtimePath}`);
  }
  const realRel = relative(canonicalBoundary, realPath).replace(/\\/g, "/");
  const realBlocked = isHardBlockedFilePath(realRel);
  if (!realBlocked) return null;
  const normalizedRuntime = runtimePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return {
    detail:
      isSymlink || realRel !== normalizedRuntime
        ? `Symlink target resolves to hard-blocked path (${realBlocked})`
        : realBlocked,
  };
}

/** A link is never followed. One that only mirrors a skill or memory note collected elsewhere loses nothing. */
function unfollowedLink(boundaryRoot: string, absPath: string, runtimePath: string): SkippedEntry {
  const target = workspaceLinkTarget(boundaryRoot, absPath);
  const area = (path: string) => /^(?:skills|\.agents\/skills|memory)\//.exec(path)?.[0].replace(".agents/", "");
  const mirrors = target !== null && area(runtimePath) !== undefined && area(target) === area(runtimePath);
  return { path: runtimePath, reason: "symlink_escape", detail: mirrors ? SYMLINK_MIRROR_DETAIL : "Symlink not followed" };
}

/** A link out of one skill folder may still mirror a skill that another skill folder holds. */
function outsideSkillRoot(boundaryRoot: string, absPath: string, runtimePath: string, detail: string): SkippedEntry {
  const link = unfollowedLink(boundaryRoot, absPath, runtimePath);
  return link.detail === SYMLINK_MIRROR_DETAIL ? link : { ...link, detail };
}

function isBufInsideRoot(rootBuf: Buffer, targetBuf: Buffer): boolean {
  if (targetBuf.equals(rootBuf)) return true;
  const sepBuf = Buffer.from(sep, "utf8");
  const prefix =
    rootBuf.length >= sepBuf.length && rootBuf.subarray(rootBuf.length - sepBuf.length).equals(sepBuf)
      ? rootBuf
      : Buffer.concat([rootBuf, sepBuf]);
  return targetBuf.length > prefix.length && targetBuf.subarray(0, prefix.length).equals(prefix);
}

/** Per-collect() cache mapping raw directory Buffer hex to entries indexed by decoded name. */
type DirEntryCache = Map<string, Map<string, RawDirEntry[]>>;

function getCachedDirEntries(dirBuf: Buffer, cache: DirEntryCache, seg: string): RawDirEntry[] {
  const key = dirBuf.toString("hex");
  let byName = cache.get(key);
  if (!byName) {
    byName = new Map<string, RawDirEntry[]>();
    try {
      for (const entry of listDirEntries(dirBuf)) {
        const bucket = byName.get(entry.name);
        if (bucket) bucket.push(entry);
        else byName.set(entry.name, [entry]);
      }
    } catch {
      // Unreadable directory caches as empty, matching the previous return behavior.
    }
    cache.set(key, byName);
  }
  return byName.get(seg) ?? [];
}

function walkForNonUtf8Paths(
  canonicalRootBuf: Buffer,
  dirBuf: Buffer,
  segments: string[],
  idx: number,
  sawInvalid: boolean,
  followFinalSymlink: boolean,
  visitedDirs: Set<string>,
  cache: DirEntryCache,
  out: Buffer[],
): void {
  const seg = segments[idx]!;
  const isLast = idx === segments.length - 1;
  const entries = getCachedDirEntries(dirBuf, cache, seg);
  const sepBuf = Buffer.from(sep, "utf8");
  for (const entry of entries) {
    const entryBuf = Buffer.concat([dirBuf, sepBuf, entry.dirent.name]);
    const nextInvalid = sawInvalid || !entry.validName;

    if (entry.dirent.isSymbolicLink()) {
      if (!followFinalSymlink) continue;
      let realBuf: Buffer;
      try {
        realBuf = realpathSync.native(entryBuf, { encoding: "buffer" });
      } catch {
        continue;
      }
      if (!isBufInsideRoot(canonicalRootBuf, realBuf)) continue;
      if (isLast) {
        if (nextInvalid) {
          try {
            if (statSync(realBuf).isFile()) out.push(realBuf);
          } catch {
            // Ignore vanished or unreadable target.
          }
        }
        continue;
      }
      let isDir = false;
      try {
        isDir = statSync(realBuf).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      const key = `${idx}:${nextInvalid}:${realBuf.toString("hex")}`;
      if (visitedDirs.has(key)) continue;
      visitedDirs.add(key);
      walkForNonUtf8Paths(canonicalRootBuf, realBuf, segments, idx + 1, nextInvalid, followFinalSymlink, visitedDirs, cache, out);
      continue;
    }

    if (isLast) {
      if (nextInvalid && entry.dirent.isFile()) out.push(entryBuf);
      continue;
    }
    if (!entry.dirent.isDirectory()) continue;
    const dirKey = `${idx}:${nextInvalid}:${entryBuf.toString("hex")}`;
    if (followFinalSymlink) {
      if (visitedDirs.has(dirKey)) continue;
      visitedDirs.add(dirKey);
    }
    walkForNonUtf8Paths(canonicalRootBuf, entryBuf, segments, idx + 1, nextInvalid, followFinalSymlink, visitedDirs, cache, out);
  }
}

/**
 * Walks `relPath` segment by segment using raw Buffer directory entries and returns every
 * matching file path containing at least one invalid UTF-8 segment. Never traverses `.` or `..`
 * segments and returns immediately when `relPath` has no U+FFFD replacement character.
 */
function findNonUtf8Paths(
  rootDir: string,
  relPath: string,
  options: { followFinalSymlink: boolean },
  cache: DirEntryCache,
): Buffer[] {
  if (!relPath.includes("\uFFFD") || isAbsolute(relPath)) return [];
  const segments = relPath.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === ".." || s === ".")) return [];
  let canonicalRootBuf: Buffer;
  try {
    canonicalRootBuf = realpathSync.native(rootDir, { encoding: "buffer" });
  } catch {
    return [];
  }
  const out: Buffer[] = [];
  const visitedDirs = new Set<string>();
  walkForNonUtf8Paths(canonicalRootBuf, canonicalRootBuf, segments, 0, false, options.followFinalSymlink, visitedDirs, cache, out);
  return out;
}

function tryNormalizeBundlePath(candidate: string): string | null {
  try {
    return normalizeBundleRelativePath(candidate);
  } catch {
    return null;
  }
}

function fallbackNameSkipDetail(path: string): string {
  if (path.includes("\\")) return BACKSLASH_NAME_DETAIL;
  if (/^[A-Za-z]:/.test(path)) return DRIVE_NAME_DETAIL;
  return NOT_UTF8_NAME_DETAIL;
}

function walkSkillDir(
  rootDir: string,
  currentDir: string,
  depth: number,
  bundlePrefix: string,
  runtimePrefix: string,
  slot: "skill" | "skill_learned",
  ignorePatterns: string[],
  candidates: CollectedCandidateFile[],
  skipped: SkippedEntry[],
  isUntrustedFile: (writtenPath: string, absPath: string, bytes: Uint8Array) => boolean,
  boundaryRoot?: string,
): void {
  if (depth > MAX_SKILL_DEPTH || !existsSync(currentDir)) return;
  const canonicalRoot = realpathSync(rootDir);
  const canonicalBoundary = boundaryRoot ? realpathSync(boundaryRoot) : canonicalRoot;

  for (const { name, validName, dirent } of listDirEntries(currentDir)) {
    if (name === ".archive" || name === ".drafts") {
      skipped.push({
        path: `${runtimePrefix}/${name}`,
        reason: "excluded_by_adapter",
        detail: "OpenClaw Skill Workshop archive/drafts directory excluded from active snapshot",
      });
      continue;
    }

    const absPath = join(currentDir, name);
    const relFromRoot = relative(rootDir, absPath).split(sep).join("/");
    const runtimePath = `${runtimePrefix}/${relFromRoot}`;

    if (matchesIgnorePattern(runtimePath, ignorePatterns)) {
      skipped.push({ path: runtimePath, reason: "excluded_by_ignore", detail: "Matched .arboryignore" });
      continue;
    }

    if (!validName) {
      if (dirent.isSymbolicLink()) {
        skipped.push({ path: runtimePath, reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL });
        continue;
      }
      if (!dirent.isDirectory()) continue;
      const hardBlock = isHardBlockedFilePath(runtimePath);
      skipped.push({
        path: runtimePath,
        reason: "excluded_by_adapter",
        detail: hardBlock ?? NOT_UTF8_FOLDER_DETAIL,
      });
      continue;
    }

    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink()) {
      try {
        const real = realpathSync(absPath);
        if (real !== canonicalRoot && !real.startsWith(canonicalRoot + sep)) {
          skipped.push(
            outsideSkillRoot(boundaryRoot ?? rootDir, absPath, runtimePath, "Symlink resolves outside skill root"),
          );
          continue;
        }
      } catch {
        skipped.push({ path: runtimePath, reason: "symlink_escape", detail: "Dangling symlink" });
        continue;
      }
      if (statSync(absPath).isDirectory()) {
        skipped.push(unfollowedLink(boundaryRoot ?? rootDir, absPath, runtimePath));
        continue;
      }
    }

    if (lst.isDirectory()) {
      if (name.includes("\\")) {
        const hardBlock = isHardBlockedFilePath(runtimePath);
        skipped.push({
          path: runtimePath,
          reason: "excluded_by_adapter",
          detail: hardBlock ?? BACKSLASH_FOLDER_DETAIL,
        });
        continue;
      }
      // Check if this directory contains SKILL.md -> capture entire skill folder
      const skillMd = join(absPath, "SKILL.md");
      if (existsSync(skillMd)) {
        let skillName = name;
        try {
          const skillMdLst = lstatSync(skillMd);
          const realSkillMd = realpathSync(skillMd);
          const insideRoot =
            realSkillMd === canonicalRoot || realSkillMd.startsWith(canonicalRoot + sep);
          const block = checkRealTargetHardBlocked(
            canonicalBoundary,
            skillMd,
            `${runtimePath}/SKILL.md`,
            skillMdLst.isSymbolicLink(),
          );
          if (insideRoot && !block) {
            const skillMdBytes = new Uint8Array(readFileSync(skillMd));
            if (!isUntrustedFile(`${runtimePath}/SKILL.md`, skillMd, skillMdBytes)) {
              skillName = extractSkillNameFromFrontmatter(
                new TextDecoder().decode(skillMdBytes),
                name,
              );
            }
          }
        } catch {
          // Do not follow broken or escaping SKILL.md symlink when extracting frontmatter
        }
        collectWholeSkillFolder(
          rootDir,
          absPath,
          bundlePrefix,
          runtimePrefix,
          slot,
          skillName,
          ignorePatterns,
          candidates,
          skipped,
          isUntrustedFile,
          canonicalBoundary,
        );
      } else {
        walkSkillDir(
          rootDir,
          absPath,
          depth + 1,
          bundlePrefix,
          runtimePrefix,
          slot,
          ignorePatterns,
          candidates,
          skipped,
          isUntrustedFile,
          canonicalBoundary,
        );
      }
    }
  }
}

function extractSkillNameFromFrontmatter(content: string, fallback: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!m) return fallback;
  const nameLine = /^\s*name\s*:\s*["']?([^"'\r\n]+)["']?\s*$/m.exec(m[1]!);
  return nameLine?.[1]?.trim() || fallback;
}

function collectWholeSkillFolder(
  rootDir: string,
  skillDir: string,
  bundlePrefix: string,
  runtimePrefix: string,
  slot: "skill" | "skill_learned",
  skillName: string,
  ignorePatterns: string[],
  candidates: CollectedCandidateFile[],
  skipped: SkippedEntry[],
  isUntrustedFile: (writtenPath: string, absPath: string, bytes: Uint8Array) => boolean,
  boundaryRoot?: string,
): void {
  const canonicalRoot = realpathSync(rootDir);
  const canonicalBoundary = boundaryRoot ? realpathSync(boundaryRoot) : canonicalRoot;

  function recurse(dir: string): void {
    for (const { name, validName, dirent } of listDirEntries(dir)) {
      const abs = join(dir, name);
      const rel = relative(rootDir, abs).split(sep).join("/");
      const runtimePath = `${runtimePrefix}/${rel}`;
      if (matchesIgnorePattern(runtimePath, ignorePatterns)) {
        skipped.push({ path: runtimePath, reason: "excluded_by_ignore", detail: "Matched .arboryignore" });
        continue;
      }
      if (!validName) {
        const hardBlock = isHardBlockedFilePath(runtimePath);
        if (hardBlock) {
          skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: nonUtf8Detail(hardBlock, dirent) });
          continue;
        }
        if (dirent.isSymbolicLink()) {
          skipped.push({ path: runtimePath, reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL });
          continue;
        }
        if (dirent.isDirectory()) {
          skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL });
        } else if (dirent.isFile()) {
          skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL });
        }
        continue;
      }
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) {
        try {
          const real = realpathSync(abs);
          if (real !== canonicalRoot && !real.startsWith(canonicalRoot + sep)) {
            skipped.push(outsideSkillRoot(canonicalBoundary, abs, runtimePath, "Symlink outside skill root"));
            continue;
          }
          const block = checkRealTargetHardBlocked(canonicalBoundary, abs, runtimePath, true);
          if (block) {
            skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: block.detail });
            continue;
          }
        } catch {
          skipped.push({ path: runtimePath, reason: "symlink_escape", detail: "Dangling symlink" });
          continue;
        }
      }
      if (lst.isDirectory()) {
        if (name.includes("\\")) {
          const hardBlock = isHardBlockedFilePath(runtimePath);
          skipped.push({
            path: runtimePath,
            reason: "excluded_by_adapter",
            detail: hardBlock ?? BACKSLASH_FOLDER_DETAIL,
          });
          continue;
        }
        recurse(abs);
        continue;
      }
      if (lst.isSymbolicLink()) {
        skipped.push(unfollowedLink(canonicalBoundary, abs, runtimePath));
        continue;
      }
      if (!lst.isFile()) continue;

      const blocked = isHardBlockedFilePath(runtimePath);
      if (blocked) {
        skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: blocked });
        continue;
      }
      const badName = unusualNameDetail(name, validName);
      if (badName) {
        skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: badName });
        continue;
      }
      try {
        const realBlock = checkRealTargetHardBlocked(canonicalBoundary, abs, runtimePath, false);
        if (realBlock) {
          skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: realBlock.detail });
          continue;
        }
      } catch {
        skipped.push({ path: runtimePath, reason: "symlink_escape", detail: "Symlink outside workspace" });
        continue;
      }
      const bundlePath = tryNormalizeBundlePath(`${bundlePrefix}/${rel}`);
      if (!bundlePath) {
        skipped.push({ path: runtimePath, reason: "excluded_by_adapter", detail: fallbackNameSkipDetail(runtimePath) });
        continue;
      }
      const bytes = new Uint8Array(readFileSync(abs));
      const executable = (lst.mode & 0o111) !== 0;
      candidates.push({
        bundle_path: bundlePath,
        runtime_path: runtimePath,
        source_abs_path: abs,
        slot,
        bytes,
        executable,
        mime_type: guessMime(abs),
        trust_state: isUntrustedFile(runtimePath, abs, bytes) ? "quarantined" : "trusted",
        skill_name: skillName,
      });
    }
  }

  recurse(skillDir);
}

function guessMime(path: string): string {
  const ext = extname(path).toLowerCase();
  if (ext === ".md") return "text/markdown";
  if (ext === ".json") return "application/json";
  if (ext === ".yaml" || ext === ".yml") return "text/yaml";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".sh" || ext === ".ts" || ext === ".js" || ext === ".py") return "text/plain";
  return "application/octet-stream";
}

interface SqliteProvenanceEntry {
  originClass?: string;
  fileHash?: string;
  relativePath?: string;
  rawRelativePath?: string;
  workspaceKey?: string;
}

interface SqliteProvenanceStore {
  canonicalWsKey: string;
  rawWsKey: string;
  byEntryKey: Map<string, SqliteProvenanceEntry>;
  byRelPath: Map<string, SqliteProvenanceEntry>;
}

interface FileStamp {
  exists: boolean;
  size: bigint;
  mtimeNs: bigint;
}

function statFileStamp(path: string): FileStamp | null {
  try {
    const st = statSync(path, { bigint: true });
    if (!st.isFile()) return null;
    return { exists: true, size: st.size, mtimeNs: st.mtimeNs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { exists: false, size: 0n, mtimeNs: 0n };
    }
    return null;
  }
}

function sameFileStamp(a: FileStamp, b: FileStamp): boolean {
  return a.exists === b.exists && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function readOpenClawProvenanceFromConnection(
  conn: SqliteDatabaseSync,
  canonicalWsRoot: string,
  rawWsRoot: string,
): SqliteProvenanceStore | null {
  try {
    const tableCols = conn.prepare("PRAGMA table_info(plugin_state_entries)").all() as Array<{ name?: unknown }>;
    if (!Array.isArray(tableCols) || tableCols.length === 0) return null;

    const colNames = new Set(
      tableCols.map((c) => (typeof c.name === "string" ? c.name : "")).filter(Boolean),
    );
    const pluginCol = colNames.has("plugin_id") ? "plugin_id" : colNames.has("pluginId") ? "pluginId" : null;
    const nsCol = colNames.has("namespace") ? "namespace" : null;
    const keyCol =
      ["entry_key", "key", "state_key"].find((c) => colNames.has(c)) ?? null;
    const valCol =
      ["value_json", "value", "payload_json", "state_json", "data_json", "data", "json"].find((c) =>
        colNames.has(c),
      ) ?? null;

    if (!pluginCol || !nsCol || !keyCol || !valCol) return null;

    const canonicalWsKey = sha256Hex(canonicalWsRoot);
    const rawWsKey = sha256Hex(rawWsRoot);

    const rows = conn
      .prepare(
        `SELECT "${keyCol}" AS entry_key, "${valCol}" AS raw_value
         FROM plugin_state_entries
         WHERE "${pluginCol}" = ? AND "${nsCol}" = ?`,
      )
      .all("core:memory-artifact-provenance", "workspace-files") as Array<{
      entry_key?: unknown;
      raw_value?: unknown;
    }>;

    const byEntryKey = new Map<string, SqliteProvenanceEntry>();
    const byRelPath = new Map<string, SqliteProvenanceEntry>();

    for (const row of rows) {
      const entryKey = typeof row.entry_key === "string" ? row.entry_key : "";
      const rawValue =
        typeof row.raw_value === "string"
          ? row.raw_value
          : Buffer.isBuffer(row.raw_value)
            ? row.raw_value.toString("utf8")
            : "";
      if (!rawValue) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawValue);
      } catch {
        continue;
      }
      if (!isPlainObject(parsed)) continue;

      const rowWsKey = typeof parsed.workspaceKey === "string" ? parsed.workspaceKey : undefined;
      const matchesWs =
        entryKey.startsWith(`${canonicalWsKey}:`) ||
        entryKey.startsWith(`${rawWsKey}:`) ||
        rowWsKey === canonicalWsKey ||
        rowWsKey === rawWsKey;
      if (!matchesWs) continue;

      const record: SqliteProvenanceEntry = {
        originClass: typeof parsed.originClass === "string" ? parsed.originClass : undefined,
        fileHash: typeof parsed.fileHash === "string" ? parsed.fileHash.toLowerCase() : undefined,
        relativePath:
          typeof parsed.relativePath === "string"
            ? parsed.relativePath.replace(/\\/g, "/").replace(/^\.\//, "")
            : undefined,
        rawRelativePath: typeof parsed.relativePath === "string" ? parsed.relativePath : undefined,
        workspaceKey: rowWsKey,
      };
      if (entryKey) {
        byEntryKey.set(entryKey, record);
      }
      if (record.relativePath) {
        byRelPath.set(record.relativePath, record);
      }
    }

    return { canonicalWsKey, rawWsKey, byEntryKey, byRelPath };
  } catch {
    return null;
  }
}

async function readOpenClawSqlite(
  sqlitePath: string,
  canonicalWsRoot: string,
  rawWsRoot: string,
  options: {
    readProvenance: boolean;
    readJobs: boolean;
    currentAgentId: string;
    knownAgentIds: ReadonlySet<string>;
  },
): Promise<{ provenance: SqliteProvenanceStore | null; jobs: OpenClawJobsReadResult | null }> {
  const jobsNotRead = (reason: typeof OPENCLAW_JOBS_REASON_NOT_FOUND | typeof OPENCLAW_JOBS_REASON_UNREADABLE | typeof OPENCLAW_JOBS_REASON_CHANGING) =>
    options.readJobs ? ({ ok: false, reason } as const) : null;

  if (!existsSync(sqlitePath)) {
    return { provenance: null, jobs: jobsNotRead(OPENCLAW_JOBS_REASON_NOT_FOUND) };
  }

  let db: SqliteDatabaseSync | undefined;
  let tmpDir: string | undefined;
  try {
    let realDb: string;
    try {
      realDb = realpathSync(sqlitePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return {
        provenance: null,
        jobs: jobsNotRead(code === "ENOENT" ? OPENCLAW_JOBS_REASON_NOT_FOUND : OPENCLAW_JOBS_REASON_UNREADABLE),
      };
    }
    try {
      if (!statSync(realDb).isFile()) {
        return { provenance: null, jobs: jobsNotRead(OPENCLAW_JOBS_REASON_UNREADABLE) };
      }
    } catch {
      return { provenance: null, jobs: jobsNotRead(OPENCLAW_JOBS_REASON_UNREADABLE) };
    }

    // P1-6: Never trust a provenance/jobs DB located inside the workspace itself.
    const wsPrefix = canonicalWsRoot.endsWith(sep) ? canonicalWsRoot : canonicalWsRoot + sep;
    if (realDb === canonicalWsRoot || realDb.startsWith(wsPrefix)) {
      return { provenance: null, jobs: jobsNotRead(OPENCLAW_JOBS_REASON_UNREADABLE) };
    }

    // Import node:sqlite before copying so an unavailable runtime fails fast without temp files.
    let DatabaseSync: typeof import("node:sqlite").DatabaseSync;
    try {
      ({ DatabaseSync } = await import("node:sqlite"));
    } catch {
      return { provenance: null, jobs: jobsNotRead(OPENCLAW_JOBS_REASON_UNREADABLE) };
    }

    // P2-4: Copy SQLite + WAL/SHM siblings into a private temp dir so opening in WAL mode
    // never creates -shm/-wal files inside OpenClaw's state directory.
    tmpDir = mkdtempSync(join(tmpdir(), "arbory-oc-prov-"));
    const tmpDbPath = join(tmpDir, "openclaw.sqlite");

    let copySucceeded = false;
    let walCopyFailed = false;
    let changed = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      copySucceeded = false;
      walCopyFailed = false;
      changed = false;
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${tmpDbPath}${suffix}`, { force: true });
      }

      const beforeDb = statFileStamp(realDb);
      if (!beforeDb || !beforeDb.exists) {
        break;
      }
      const walSibling = `${realDb}-wal`;
      const beforeWal = statFileStamp(walSibling);
      if (beforeWal === null) {
        walCopyFailed = true;
      }

      try {
        copyFileSync(realDb, tmpDbPath);
        copySucceeded = true;
      } catch {
        break;
      }

      if (existsSync(walSibling) || (beforeWal && beforeWal.exists)) {
        try {
          const realWal = realpathSync(walSibling);
          if (
            realWal === canonicalWsRoot ||
            realWal.startsWith(wsPrefix) ||
            !statSync(realWal).isFile()
          ) {
            walCopyFailed = true;
          } else {
            copyFileSync(realWal, `${tmpDbPath}-wal`);
          }
        } catch {
          walCopyFailed = true;
        }
      }

      const shmSibling = `${realDb}-shm`;
      if (existsSync(shmSibling)) {
        try {
          const realShm = realpathSync(shmSibling);
          if (
            realShm !== canonicalWsRoot &&
            !realShm.startsWith(wsPrefix) &&
            statSync(realShm).isFile()
          ) {
            copyFileSync(realShm, `${tmpDbPath}-shm`);
          }
        } catch {
          // ignore unreadable SHM sibling; SQLite rebuilds it in the private copy
        }
      }

      const afterDb = statFileStamp(realDb);
      const afterWal = statFileStamp(walSibling);
      if (
        !afterDb ||
        !sameFileStamp(beforeDb, afterDb) ||
        beforeWal === null ||
        afterWal === null ||
        !sameFileStamp(beforeWal, afterWal)
      ) {
        changed = true;
        continue;
      }
      break;
    }

    if (!copySucceeded) {
      return { provenance: null, jobs: jobsNotRead(OPENCLAW_JOBS_REASON_UNREADABLE) };
    }

    let provenance: SqliteProvenanceStore | null = null;
    let jobs: OpenClawJobsReadResult | null = null;
    if (options.readJobs) {
      if (walCopyFailed) {
        jobs = { ok: false, reason: OPENCLAW_JOBS_REASON_UNREADABLE };
      } else if (changed) {
        jobs = { ok: false, reason: OPENCLAW_JOBS_REASON_CHANGING };
      }
    }

    if (options.readProvenance || (options.readJobs && jobs === null)) {
      const conn = new DatabaseSync(tmpDbPath, { readOnly: true });
      db = conn;
      if (options.readProvenance) {
        provenance = readOpenClawProvenanceFromConnection(conn, canonicalWsRoot, rawWsRoot);
      }
      if (options.readJobs && jobs === null) {
        jobs = readOpenClawJobsFromConnection(conn, {
          currentAgentId: options.currentAgentId,
          knownAgentIds: options.knownAgentIds,
        });
      }
    }

    return { provenance, jobs };
  } catch {
    return { provenance: null, jobs: jobsNotRead(OPENCLAW_JOBS_REASON_UNREADABLE) };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on read-only SQLite handle
    }
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // ignore temp directory cleanup errors
      }
    }
  }
}

function defaultProvenanceProber(wsRoot: string, _agentId: string): ReadonlySet<string> | null {
  const qPath = join(wsRoot, ".arbory-quarantine.json");
  if (!existsSync(qPath)) return null;
  try {
    const safePath = assertPathInsideRoot(wsRoot, ".arbory-quarantine.json");
    if (!statSync(safePath).isFile()) return null;
    const parsed = JSON.parse(readFileSync(safePath, "utf8")) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : isPlainObject(parsed)
        ? (parsed.quarantinedPaths ?? parsed.quarantined ?? parsed.paths)
        : null;
    if (!Array.isArray(rawList)) return null;
    return new Set(rawList.filter((item): item is string => typeof item === "string"));
  } catch {
    return null;
  }
}

export class OpenClawAdapter implements RuntimeAdapter {
  readonly runtime = "openclaw" as const;
  private readonly defaultOptions: OpenClawDiscoverOptions;

  constructor(options: OpenClawDiscoverOptions = {}) {
    this.defaultOptions = options;
  }

  async discover(options?: OpenClawDiscoverOptions): Promise<DiscoveredAgent[]> {
    const opts = { ...this.defaultOptions, ...options };
    const home = opts.homeDir ?? homedir();
    const env = opts.env ?? process.env;
    const stateDir = resolveStateDir(home, env, opts.stateDir);
    const configPath = opts.configPath
      ? resolve(expandTilde(opts.configPath, home))
      : env.OPENCLAW_CONFIG_PATH
        ? resolve(expandTilde(env.OPENCLAW_CONFIG_PATH, home))
        : join(stateDir, "openclaw.json");

    const registry =
      opts.identityRegistry ?? new AgentIdentityRegistry(join(home, ".arbory", "identities.json"));

    const config = readOpenClawConfigLocally(configPath);
    const defaultsWorkspace = config?.agents?.defaults?.workspace;
    const discovered: DiscoveredAgent[] = [];

    // Build normalized list of (agentId, entry) supporting both modern agents.entries and legacy agents.list
    const roster: Array<{ id: string; entry: OpenClawAgentEntry; legacy: boolean }> = [];
    if (config?.agents?.entries && Object.keys(config.agents.entries).length > 0) {
      for (const [id, entry] of Object.entries(config.agents.entries)) {
        roster.push({ id, entry: entry ?? {}, legacy: false });
      }
    } else if (Array.isArray(config?.agents?.list) && config.agents.list.length > 0) {
      for (const entry of config.agents.list) {
        const id = entry.id || "main";
        roster.push({ id, entry, legacy: true });
      }
    } else {
      // Single-agent default install
      const ws = resolveDefaultWorkspace(stateDir, home, env, defaultsWorkspace);
      if (existsSync(ws)) {
        roster.push({ id: "main", entry: { workspace: ws }, legacy: false });
      }
    }

    const isMultiAgent = roster.length > 1;
    for (const item of roster) {
      const warnings: string[] = [];
      if (item.legacy) {
        warnings.push("Legacy openclaw.json agents.list roster detected; run `openclaw doctor --fix` to migrate.");
      }

      let wsPath: string;
      if (item.entry.workspace) {
        wsPath = resolve(expandTilde(item.entry.workspace, home));
      } else if (!isMultiAgent) {
        wsPath = resolveDefaultWorkspace(stateDir, home, env, defaultsWorkspace);
      } else if (defaultsWorkspace) {
        wsPath = resolve(expandTilde(defaultsWorkspace, home), item.id);
      } else {
        wsPath = resolve(stateDir, `workspace-${item.id}`);
      }

      const agentDir = item.entry.agentDir
        ? resolve(expandTilde(item.entry.agentDir, home))
        : resolve(stateDir, "agents", item.id, "agent");

      // Reconcile display name: openclaw.json identity/name takes precedence over IDENTITY.md
      const identityMdPath = join(wsPath, "IDENTITY.md");
      const parsedIdMd = existsSync(identityMdPath)
        ? parseIdentityMarkdown(readFileSync(identityMdPath, "utf8"))
        : {};
      const configName = item.entry.identity?.name ?? item.entry.displayName ?? item.entry.name;
      const identityOverride = Boolean(
        item.entry.identity?.name ||
          item.entry.identity?.theme ||
          item.entry.identity?.emoji ||
          item.entry.identity?.avatar,
      );
      if (identityOverride) {
        warnings.push(
          "openclaw.json sets identity fields that take precedence over workspace IDENTITY.md.",
        );
      }

      const idRec = registry.resolveOrCreate({
        runtime: "openclaw",
        runtime_agent_id: item.id,
        workspace_path: wsPath,
      });

      discovered.push({
        agent_uid: idRec.agent_uid,
        runtime: "openclaw",
        runtime_agent_id: item.id,
        display_name: configName || parsedIdMd.name || item.id,
        workspace_path: wsPath,
        agent_dir: agentDir,
        config_path: existsSync(configPath) ? configPath : null,
        identity_config_override: identityOverride,
        sources: ["folder"],
        warnings,
      });
    }

    return discovered;
  }

  async collect(agent: DiscoveredAgent, options?: OpenClawCollectOptions): Promise<CollectionResult> {
    const home = options?.homeDir ?? this.defaultOptions.homeDir ?? homedir();
    const env = options?.env ?? this.defaultOptions.env ?? process.env;
    const explicitStateDir = options?.stateDir ?? this.defaultOptions.stateDir;
    const stateDir = explicitStateDir
      ? resolve(expandTilde(explicitStateDir, home))
      : env.OPENCLAW_STATE_DIR
        ? resolve(expandTilde(env.OPENCLAW_STATE_DIR, home))
        : agent.config_path
          ? dirname(resolve(agent.config_path))
          : resolveStateDir(home, env);
    const wsRoot = resolve(agent.workspace_path);
    if (!existsSync(wsRoot)) {
      throw new Error(`OpenClaw workspace does not exist: ${wsRoot}`);
    }

    const canonicalWs = realpathSync(wsRoot);
    const config = agent.config_path ? readOpenClawConfigLocally(agent.config_path) : null;
    const entry: OpenClawAgentEntry | undefined =
      config?.agents?.entries?.[agent.runtime_agent_id] ??
      config?.agents?.list?.find((e) => (e.id || "main") === agent.runtime_agent_id);

    const ignorePatterns = loadArboryIgnore(wsRoot);
    // An unverified workspace .arbory-quarantine.json sidecar can mark listed files as
    // "quarantined", but MUST NEVER promote unlisted memory files to "trusted".
    const sidecarQuarantined = defaultProvenanceProber(wsRoot, agent.runtime_agent_id);
    const hasInjectedProber = options?.provenanceProber !== undefined;
    const proberResult = hasInjectedProber ? options!.provenanceProber!(wsRoot, agent.runtime_agent_id) : null;
    const ignoreJobs = matchesIgnorePattern(OPENCLAW_JOBS_BUNDLE_PATH, ignorePatterns);
    const knownAgentIds = resolveKnownOpenClawAgentIds(config, agent.runtime_agent_id);
    const sqliteData =
      hasInjectedProber && ignoreJobs
        ? { provenance: null, jobs: null }
        : await readOpenClawSqlite(join(stateDir, "state", "openclaw.sqlite"), canonicalWs, wsRoot, {
            readProvenance: !hasInjectedProber,
            readJobs: !ignoreJobs,
            currentAgentId: agent.runtime_agent_id,
            knownAgentIds,
          });
    const sqliteProvenance = sqliteData.provenance;
    const proberVerified =
      options?.verifiedProvenance ?? (hasInjectedProber && proberResult !== null);
    const normalizeRelPath = (p: string): string => {
      const norm = posix.normalize(p.replace(/\\/g, "/")).replace(/\/+$/, "");
      return norm.startsWith("./") ? norm.slice(2) : norm === "." ? "" : norm;
    };
    const workshopDir = agent.agent_dir ? join(agent.agent_dir, "workshop-skills") : null;
    const resolvePathInside = (rootDir: string, targetPath: string): string | null => {
      try {
        const rel = isAbsolute(targetPath) ? relative(realpathSync(rootDir), targetPath) : targetPath;
        return assertPathInsideRoot(rootDir, rel);
      } catch {
        if (!isAbsolute(targetPath)) return null;
        try {
          return assertPathInsideRoot(rootDir, relative(rootDir, targetPath));
        } catch {
          return null;
        }
      }
    };
    type DiskPath = string | Buffer;
    const diskPathKey = (p: DiskPath): string =>
      Buffer.isBuffer(p) ? `b:${p.toString("hex")}` : `s:${p}`;
    const relFromRootForWalk = (rootDir: string, targetPath: string): string | null => {
      const rel = isAbsolute(targetPath) ? relative(rootDir, targetPath) : targetPath;
      if (rel && !isAbsolute(rel) && !rel.split(sep).some((s) => s === ".." || s === ".")) {
        return rel.split(sep).join("/");
      }
      if (!isAbsolute(targetPath)) return null;
      try {
        const canonRel = relative(realpathSync(rootDir), targetPath);
        if (canonRel && !isAbsolute(canonRel) && !canonRel.split(sep).some((s) => s === ".." || s === ".")) {
          return canonRel.split(sep).join("/");
        }
      } catch {
        return null;
      }
      return null;
    };
    const nonUtf8DirCache: DirEntryCache = new Map();
    const resolveListedFiles = (candidate: string): DiskPath[] => {
      const hits: DiskPath[] = [];
      const wsAbs = resolvePathInside(wsRoot, candidate);
      if (wsAbs && existsSync(wsAbs)) hits.push(wsAbs);
      if (candidate.includes("\uFFFD")) {
        const wsRel = relFromRootForWalk(wsRoot, candidate);
        if (wsRel) hits.push(...findNonUtf8Paths(wsRoot, wsRel, { followFinalSymlink: true }, nonUtf8DirCache));
      }
      if (workshopDir && existsSync(workshopDir)) {
        if (isAbsolute(candidate)) {
          const wkAbs = resolvePathInside(workshopDir, candidate);
          if (wkAbs && existsSync(wkAbs)) hits.push(wkAbs);
          if (candidate.includes("\uFFFD")) {
            const wkRel = relFromRootForWalk(workshopDir, candidate);
            if (wkRel) hits.push(...findNonUtf8Paths(workshopDir, wkRel, { followFinalSymlink: true }, nonUtf8DirCache));
          }
        } else {
          const workshopMatch = /^workshop-skills\/(.+)$/is.exec(candidate);
          if (workshopMatch) {
            const wkRel = workshopMatch[1]!;
            const wkAbs = resolvePathInside(workshopDir, wkRel);
            if (wkAbs && existsSync(wkAbs)) hits.push(wkAbs);
            if (wkRel.includes("\uFFFD")) {
              hits.push(...findNonUtf8Paths(workshopDir, wkRel, { followFinalSymlink: true }, nonUtf8DirCache));
            }
          }
        }
      }
      return hits;
    };
    // Treat backslashes as path separators only when no file exists at the literal spelling.
    const listedSpellings = (rawPath: string): string[] => {
      if (rawPath.includes("\\")) {
        const literalExists = resolveListedFiles(rawPath).some((abs) => {
          try {
            return statSync(abs).isFile();
          } catch {
            return false;
          }
        });
        if (literalExists) return [rawPath];
      }
      const norm = normalizeRelPath(rawPath);
      return norm === rawPath ? [rawPath] : [rawPath, norm];
    };
    const quarantined = new Set<string>();
    for (const rawPath of [
      ...(sidecarQuarantined ?? []),
      ...(proberResult ?? []),
      ...(options?.quarantinedPaths ?? []),
    ]) {
      for (const spelling of listedSpellings(rawPath)) {
        quarantined.add(spelling);
      }
    }
    let nativeWsRoot: string | undefined;
    const workspaceRelativeRealPath = (absPath: string): string | null => {
      try {
        nativeWsRoot ??= realpathSync.native(wsRoot);
        const nativeAbs = realpathSync.native(absPath);
        if (nativeAbs === nativeWsRoot) return "";
        const prefix = nativeWsRoot.endsWith(sep) ? nativeWsRoot : nativeWsRoot + sep;
        if (!nativeAbs.startsWith(prefix)) return null;
        return nativeAbs.slice(prefix.length).replace(/\\/g, "/");
      } catch {
        return null;
      }
    };
    const resolveMemoryTrustState = (
      relPath: string,
      verifyProvenance: boolean,
      fileBytes: Uint8Array,
    ): TrustState => {
      const normalizedRel = normalizeRelPath(relPath);
      if (quarantined.has(relPath) || quarantined.has(normalizedRel)) return "quarantined";
      if (!verifyProvenance) return "trusted";

      if (hasInjectedProber) {
        return proberVerified ? "trusted" : "unknown";
      }

      if (sqliteProvenance) {
        const relHash = sha256Hex(normalizedRel);
        const rec =
          sqliteProvenance.byEntryKey.get(`${sqliteProvenance.canonicalWsKey}:${relHash}`) ??
          sqliteProvenance.byEntryKey.get(`${sqliteProvenance.rawWsKey}:${relHash}`) ??
          sqliteProvenance.byRelPath.get(normalizedRel);
        if (rec) {
          if (rec.originClass === "untrusted") return "quarantined";
          if (rec.originClass === "agent") {
            const actualHash = sha256Hex(fileBytes);
            return rec.fileHash === actualHash ? "trusted" : "unknown";
          }
          return "unknown";
        }
      }

      return options?.verifiedProvenance === true ? "trusted" : "unknown";
    };
    interface UntrustedDiskFile {
      absPath: DiskPath;
      dev: bigint;
      ino: bigint;
      size: bigint;
      /** Cached SHA-256 hex for non-empty files; "" when empty or unreadable. */
      hash?: string;
    }
    interface UntrustedIndex {
      hasAny: boolean;
      hasUntrustedWithoutRelPath: boolean;
      hashes: Set<string>;
      files: UntrustedDiskFile[];
      filesBySize: Map<bigint, UntrustedDiskFile[]>;
    }
    let untrustedIndex: UntrustedIndex | undefined;
    // Build the lookup once, lazily, so normal agents with nothing untrusted return early.
    const getUntrustedIndex = (): UntrustedIndex => {
      if (untrustedIndex) return untrustedIndex;
      const untrustedPaths = new Set<string>(quarantined);
      const addUntrustedPath = (rawPath: string): void => {
        for (const spelling of listedSpellings(rawPath)) {
          untrustedPaths.add(spelling);
        }
      };
      const hashes = new Set<string>();
      let hasUntrustedWithoutRelPath = false;
      if (sqliteProvenance) {
        for (const rec of sqliteProvenance.byRelPath.values()) {
          if (rec.originClass !== "untrusted") continue;
          if (rec.fileHash) hashes.add(rec.fileHash);
          const raw = rec.rawRelativePath ?? rec.relativePath;
          if (raw) addUntrustedPath(raw);
        }
        for (const rec of sqliteProvenance.byEntryKey.values()) {
          if (rec.originClass !== "untrusted") continue;
          if (rec.fileHash) hashes.add(rec.fileHash);
          const raw = rec.rawRelativePath ?? rec.relativePath;
          if (raw) {
            addUntrustedPath(raw);
          } else {
            hasUntrustedWithoutRelPath = true;
          }
        }
      }
      const hasAny =
        untrustedPaths.size > 0 || hashes.size > 0 || hasUntrustedWithoutRelPath;
      const files: UntrustedDiskFile[] = [];
      const filesBySize = new Map<bigint, UntrustedDiskFile[]>();
      const seenAbs = new Set<string>();
      const indexDiskFile = (qAbs: DiskPath | null): void => {
        if (!qAbs) return;
        const key = diskPathKey(qAbs);
        if (seenAbs.has(key)) return;
        try {
          if (!existsSync(qAbs)) return;
          const qStat = statSync(qAbs, { bigint: true });
          if (!qStat.isFile()) return;
          seenAbs.add(key);
          const item: UntrustedDiskFile = {
            absPath: qAbs,
            dev: qStat.dev,
            ino: qStat.ino,
            size: qStat.size,
          };
          files.push(item);
          // Ignore empty files for content-copy matching.
          if (qStat.size > 0n) {
            const bucket = filesBySize.get(qStat.size);
            if (bucket) bucket.push(item);
            else filesBySize.set(qStat.size, [item]);
          }
        } catch {
          // Ignore missing, unreadable, or escaping quarantine entries.
        }
      };
      if (hasAny) {
        for (const qPath of untrustedPaths) {
          for (const qAbs of resolveListedFiles(qPath)) {
            indexDiskFile(qAbs);
          }
        }
      }
      untrustedIndex = {
        hasAny,
        hasUntrustedWithoutRelPath,
        hashes,
        files,
        filesBySize,
      };
      return untrustedIndex;
    };
    const getUntrustedFileHash = (item: UntrustedDiskFile): string | null => {
      if (item.hash !== undefined) return item.hash || null;
      try {
        const diskBytes = readFileSync(item.absPath);
        if (diskBytes.byteLength === 0) {
          item.hash = "";
          return null;
        }
        item.hash = sha256Hex(diskBytes);
        return item.hash;
      } catch {
        item.hash = "";
        return null;
      }
    };
    // Checks listed paths, real path inside the workspace, same-file (dev/ino), hard links when an
    // untrusted SQLite record lacks relativePath, and non-empty content copies.
    const isUntrustedFile = (
      writtenPath: string,
      absPath: string,
      fileBytes: Uint8Array,
    ): boolean => {
      const index = getUntrustedIndex();
      if (!index.hasAny) return false;
      if (resolveMemoryTrustState(writtenPath, true, fileBytes) === "quarantined") return true;
      const realRel = workspaceRelativeRealPath(absPath);
      if (realRel !== null && resolveMemoryTrustState(realRel, true, fileBytes) === "quarantined") {
        return true;
      }

      if (index.hasUntrustedWithoutRelPath || index.files.length > 0) {
        let fileStat: BigIntStats | undefined;
        try {
          fileStat = statSync(absPath, { bigint: true });
        } catch {
          // Proceed to content checks even if stat fails.
        }
        if (fileStat) {
          // An entry-key record without relativePath hides which file it marks; fail closed for hard links.
          if (index.hasUntrustedWithoutRelPath && fileStat.nlink > 1n) {
            return true;
          }
          for (const untrusted of index.files) {
            if (untrusted.dev === fileStat.dev && untrusted.ino === fileStat.ino) {
              return true;
            }
          }
        }
      }

      // Skip content comparison for empty files so empty placeholders stay untouched.
      if (fileBytes.byteLength > 0) {
        const sizeMatches = index.filesBySize.get(BigInt(fileBytes.byteLength));
        if (index.hashes.size > 0 || (sizeMatches && sizeMatches.length > 0)) {
          const fileHash = sha256Hex(fileBytes);
          if (index.hashes.has(fileHash)) return true;
          if (sizeMatches) {
            for (const untrusted of sizeMatches) {
              if (getUntrustedFileHash(untrusted) === fileHash) {
                return true;
              }
            }
          }
        }
      }

      return false;
    };
    const resolveWorkspaceFileTrustState = (
      runtimePath: string,
      absPath: string,
      verifyProvenance: boolean,
      fileBytes: Uint8Array,
    ): TrustState => {
      if (isUntrustedFile(runtimePath, absPath, fileBytes)) {
        return "quarantined";
      }
      return resolveMemoryTrustState(runtimePath, verifyProvenance, fileBytes);
    };
    const resolveAvatarTrustState = (
      rawAvatar: string,
      absAvatar: string,
      fileBytes: Uint8Array,
    ): TrustState => {
      if (isUntrustedFile(rawAvatar, absAvatar, fileBytes)) {
        return "quarantined";
      }
      if (isVerifiedBinaryRasterImage(fileBytes)) {
        return "trusted";
      }
      const writtenTrust = resolveMemoryTrustState(rawAvatar, true, fileBytes);
      const realRel = workspaceRelativeRealPath(absAvatar);
      const realTrust = realRel !== null ? resolveMemoryTrustState(realRel, true, fileBytes) : null;
      return writtenTrust === "unknown" || realTrust === "unknown" ? "unknown" : "trusted";
    };
    const candidates: CollectedCandidateFile[] = [];
    const skipped: SkippedEntry[] = [];
    const oversize: OversizeFile[] = [];
    const rejectedRootNames = new Set<string>();

    let parsedIdentity: ParsedIdentityMd = {};

    // 1. Collect allowlisted root workspace Markdown files + record non-allowlisted root items
    for (const { name, validName, dirent } of listDirEntries(wsRoot)) {
      const abs = join(wsRoot, name);

      if (matchesIgnorePattern(name, ignorePatterns)) {
        skipped.push({ path: name, reason: "excluded_by_ignore", detail: "Matched .arboryignore" });
        continue;
      }

      if (!validName) {
        const hardBlock = isHardBlockedFilePath(name);
        if (hardBlock) {
          skipped.push({ path: name, reason: "excluded_by_adapter", detail: nonUtf8Detail(hardBlock, dirent) });
          continue;
        }
        skipped.push({
          path: name,
          reason: "outside_allowlist",
          detail: nonUtf8Detail("Non-allowlisted workspace item (not a standard OpenClaw durable file)", dirent),
        });
        continue;
      }

      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) {
        try {
          const block = checkRealTargetHardBlocked(canonicalWs, abs, name, true);
          if (block) {
            rejectedRootNames.add(name);
            skipped.push({ path: name, reason: "excluded_by_adapter", detail: block.detail });
            continue;
          }
        } catch {
          rejectedRootNames.add(name);
          const detail = existsSync(abs) ? "Symlink resolves outside workspace" : "Dangling symlink";
          skipped.push({ path: name, reason: "symlink_escape", detail });
          continue;
        }
      }

      if (lst.isFile() && STANDARD_WORKSPACE_FILES.has(name)) {
        const slot = STANDARD_WORKSPACE_FILES.get(name)!;
        const bytes = new Uint8Array(readFileSync(abs));
        if (name === "IDENTITY.md") {
          parsedIdentity = parseIdentityMarkdown(new TextDecoder().decode(bytes));
        }
        const needsProvenanceCheck = slot === "memory_curated" || slot === "user_model";
        candidates.push({
          bundle_path: normalizeBundleRelativePath(`workspace/${name}`),
          runtime_path: name,
          source_abs_path: abs,
          slot,
          bytes,
          executable: false,
          mime_type: "text/markdown",
          trust_state: resolveWorkspaceFileTrustState(name, abs, needsProvenanceCheck, bytes),
        });
        continue;
      }

      // Known directories handled explicitly below
      if (lst.isDirectory() && (name === "memory" || name === "skills" || name === ".agents" || name === "users")) {
        continue;
      }

      if (name === "BOOTSTRAP.md") {
        skipped.push({
          path: name,
          reason: "excluded_by_adapter",
          detail: "One-time OpenClaw bootstrap ritual file",
        });
        continue;
      }

      const hardBlock = isHardBlockedFilePath(name);
      if (hardBlock) {
        skipped.push({ path: name, reason: "excluded_by_adapter", detail: hardBlock });
        continue;
      }

      if (name === ".git") {
        skipped.push({ path: ".git", reason: "excluded_by_adapter", detail: "Git metadata excluded" });
        continue;
      }

      if (name === ".arboryignore" || name === ".arbory-quarantine.json") continue;

      // Record any other non-allowlisted root files/folders honestly (avatars handled separately below)
      skipped.push({
        path: name,
        reason: "outside_allowlist",
        detail: "Non-allowlisted workspace item (not a standard OpenClaw durable file)",
      });
    }

    const isSafeWorkspaceDir = (relDir: string): string | null => {
      const top = relDir.split("/")[0]!;
      if (rejectedRootNames.has(top)) return null;
      const absDir = join(wsRoot, relDir);
      if (!existsSync(absDir)) return null;
      try {
        const safe = assertPathInsideRoot(wsRoot, relDir);
        return statSync(safe).isDirectory() ? safe : null;
      } catch {
        skipped.push({
          path: relDir,
          reason: "symlink_escape",
          detail: "Symlink resolves outside workspace",
        });
        return null;
      }
    };

    // 2. Daily memory notes (`memory/YYYY-MM-DD*.md`)
    const memoryDir = isSafeWorkspaceDir("memory");
    if (memoryDir) {
      for (const { name, validName, dirent } of listDirEntries(memoryDir)) {
        const rel = `memory/${name}`;
        if (matchesIgnorePattern(rel, ignorePatterns)) {
          skipped.push({ path: rel, reason: "excluded_by_ignore", detail: "Matched .arboryignore" });
          continue;
        }
        if (!validName) {
          const hardBlock = isHardBlockedFilePath(rel);
          if (hardBlock) {
            skipped.push({ path: rel, reason: "excluded_by_adapter", detail: nonUtf8Detail(hardBlock, dirent) });
            continue;
          }
          if (dirent.isSymbolicLink()) {
            skipped.push({ path: rel, reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL });
          } else if (dirent.isFile() && name.endsWith(".md")) {
            skipped.push({ path: rel, reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL });
          } else {
            skipped.push({
              path: rel,
              reason: "outside_allowlist",
              detail: nonUtf8Detail("Non-markdown item inside memory/", dirent),
            });
          }
          continue;
        }
        const abs = join(memoryDir, name);
        const lst = lstatSync(abs);
        try {
          if (lst.isSymbolicLink()) {
            assertPathInsideRoot(wsRoot, rel);
          }
          const block = checkRealTargetHardBlocked(canonicalWs, abs, rel, lst.isSymbolicLink());
          if (block) {
            skipped.push({ path: rel, reason: "excluded_by_adapter", detail: block.detail });
            continue;
          }
        } catch {
          skipped.push({ path: rel, reason: "symlink_escape", detail: "Symlink resolves outside workspace" });
          continue;
        }
        if (lst.isFile() && name.endsWith(".md")) {
          const badName = unusualNameDetail(name, validName);
          if (badName) {
            skipped.push({ path: rel, reason: "excluded_by_adapter", detail: badName });
            continue;
          }
          const bundlePath = tryNormalizeBundlePath(`workspace/${rel}`);
          if (!bundlePath) {
            skipped.push({ path: rel, reason: "excluded_by_adapter", detail: fallbackNameSkipDetail(rel) });
            continue;
          }
          const bytes = new Uint8Array(readFileSync(abs));
          candidates.push({
            bundle_path: bundlePath,
            runtime_path: rel,
            source_abs_path: abs,
            slot: "memory_daily",
            bytes,
            executable: false,
            mime_type: "text/markdown",
            trust_state: resolveWorkspaceFileTrustState(rel, abs, true, bytes),
          });
        } else if (lst.isSymbolicLink()) {
          skipped.push(unfollowedLink(wsRoot, abs, rel));
        } else if (name === ".dreams") {
          skipped.push({ path: rel, reason: "excluded_by_adapter", detail: "Internal dreaming session corpus" });
        } else {
          skipped.push({ path: rel, reason: "outside_allowlist", detail: "Non-markdown item inside memory/" });
        }
      }
    }

    // 3. Personal profile user models (`users/<profile-id>/USER.md`)
    const usersDir = isSafeWorkspaceDir("users");
    if (usersDir) {
      for (const { name, validName, dirent: profileDirent } of listDirEntries(usersDir)) {
        if (!profileDirent.isDirectory()) continue;
        const rel = `users/${name}/USER.md`;
        const userMdPath: string | Buffer = validName
          ? join(usersDir, name, "USER.md")
          : Buffer.concat([
              Buffer.from(usersDir + sep, "utf8"),
              profileDirent.name,
              Buffer.from(`${sep}USER.md`, "utf8"),
            ]);
        if (existsSync(userMdPath) && !matchesIgnorePattern(rel, ignorePatterns)) {
          const badName = unusualNameDetail(name, validName, true);
          if (badName) {
            const hardBlock = isHardBlockedFilePath(rel);
            skipped.push({
              path: rel,
              reason: "excluded_by_adapter",
              detail: hardBlock ?? badName,
            });
            continue;
          }
          const userMdAbs = userMdPath as string;
          try {
            assertPathInsideRoot(wsRoot, rel);
          } catch {
            skipped.push({ path: rel, reason: "symlink_escape", detail: "Symlink resolves outside workspace" });
            continue;
          }
          const userMdLst = lstatSync(userMdAbs);
          try {
            const block = checkRealTargetHardBlocked(canonicalWs, userMdAbs, rel, userMdLst.isSymbolicLink());
            if (block) {
              skipped.push({ path: rel, reason: "excluded_by_adapter", detail: block.detail });
              continue;
            }
          } catch {
            skipped.push({ path: rel, reason: "symlink_escape", detail: "Symlink resolves outside workspace" });
            continue;
          }
          if (!statSync(userMdAbs).isFile()) continue;
          const bundlePath = tryNormalizeBundlePath(`workspace/${rel}`);
          if (!bundlePath) {
            skipped.push({ path: rel, reason: "excluded_by_adapter", detail: fallbackNameSkipDetail(rel) });
            continue;
          }
          const bytes = new Uint8Array(readFileSync(userMdAbs));
          candidates.push({
            bundle_path: bundlePath,
            runtime_path: rel,
            source_abs_path: userMdAbs,
            slot: "user_model",
            bytes,
            executable: false,
            mime_type: "text/markdown",
            trust_state: resolveWorkspaceFileTrustState(rel, userMdAbs, true, bytes),
          });
        }
      }
    }

    // 4. Avatar referenced in IDENTITY.md (bounded <= 2 MiB, strictly inside workspace)
    let capturedAvatarBundlePath: string | null = null;
    let ignoredAvatar: { path: string; realPath: string | null } | null = null;
    let avatarNameSkip: SkippedEntry | null = null;
    const rawAvatar = entry?.identity?.avatar ?? parsedIdentity.avatar;
    if (rawAvatar && !/^https?:\/\//i.test(rawAvatar) && !rawAvatar.startsWith("data:")) {
      const recordSkippedAvatar = (detail: string, absAvatar?: string): SkippedEntry | null => {
        const cleanAvatarPath = rawAvatar.replace(/^(?:\.\/)+/, "");
        const isRootAvatar = !cleanAvatarPath.includes("/");
        for (let i = skipped.length - 1; i >= 0; i--) {
          const s = skipped[i]!;
          if (
            s.path === rawAvatar ||
            (isRootAvatar &&
              s.path === cleanAvatarPath &&
              (s.reason === "outside_allowlist" || s.reason === "excluded_by_ignore"))
          ) {
            skipped.splice(i, 1);
          }
        }
        const realAvatarRel = absAvatar ? workspaceRelativeRealPath(absAvatar) : null;
        const isIgnored =
          matchesIgnorePattern(rawAvatar, ignorePatterns) ||
          matchesIgnorePattern(cleanAvatarPath, ignorePatterns) ||
          (realAvatarRel !== null && matchesIgnorePattern(realAvatarRel, ignorePatterns));
        if (isIgnored) {
          skipped.push({
            path: rawAvatar,
            reason: "excluded_by_ignore",
            detail: "Matched .arboryignore",
          });
          return null;
        }
        const hardBlock = isHardBlockedFilePath(rawAvatar);
        const skipEntry: SkippedEntry = {
          path: rawAvatar,
          reason: "excluded_by_adapter",
          // The avatar is a file, so a non-UTF-8 name must not cover a folder that shows the same name.
          detail: hardBlock && detail === NOT_UTF8_NAME_DETAIL ? `${hardBlock}${NOT_UTF8_NAME_NOTE}` : (hardBlock ?? detail),
        };
        skipped.push(skipEntry);
        return isNameSkip(skipEntry) ? skipEntry : null;
      };

      if (!isUnsafeRelativePath(rawAvatar)) {
        try {
          const absAvatar = assertPathInsideRoot(wsRoot, rawAvatar);
          if (existsSync(absAvatar) && statSync(absAvatar).isFile()) {
            const normalizedRawAvatar = normalizeRelPath(rawAvatar);
            const removeTopAllowlist = () => {
              const topSeg = normalizedRawAvatar.split("/")[0];
              for (let i = skipped.length - 1; i >= 0; i--) {
                if (skipped[i]?.path === topSeg && skipped[i]?.reason === "outside_allowlist") {
                  skipped.splice(i, 1);
                }
              }
            };
            const realAvatarRel = workspaceRelativeRealPath(absAvatar);
            const writtenAvatarIgnored = matchesIgnorePattern(normalizedRawAvatar, ignorePatterns);
            const realAvatarIgnored =
              realAvatarRel !== null && matchesIgnorePattern(realAvatarRel, ignorePatterns);
            if (writtenAvatarIgnored || realAvatarIgnored) {
              removeTopAllowlist();
              let ignoredRealPath: string | null = null;
              if (realAvatarIgnored) {
                try {
                  ignoredRealPath = realpathSync.native(absAvatar);
                } catch {
                  ignoredRealPath = null;
                }
              }
              ignoredAvatar = { path: rawAvatar, realPath: ignoredRealPath };
            } else {
              const avatarLst = lstatSync(absAvatar);
              const avatarBlock = checkRealTargetHardBlocked(
                canonicalWs,
                absAvatar,
                rawAvatar,
                avatarLst.isSymbolicLink(),
              );
              if (avatarBlock) {
                removeTopAllowlist();
                skipped.push({
                  path: rawAvatar,
                  reason: "excluded_by_adapter",
                  detail: avatarBlock.detail,
                });
              } else {
                const st = statSync(absAvatar);
                if (st.size <= MAX_AVATAR_BYTES) {
                  const avatarBytes = new Uint8Array(readFileSync(absAvatar));
                  capturedAvatarBundlePath = normalizeBundleRelativePath(`workspace/${rawAvatar}`);
                  candidates.push({
                    bundle_path: capturedAvatarBundlePath,
                    runtime_path: rawAvatar,
                    source_abs_path: absAvatar,
                    slot: "avatar",
                    bytes: avatarBytes,
                    executable: false,
                    mime_type: guessMime(absAvatar),
                    trust_state: resolveAvatarTrustState(rawAvatar, absAvatar, avatarBytes),
                  });
                  // Remove from skipped outside_allowlist if its parent directory was listed
                  removeTopAllowlist();
                } else {
                  removeTopAllowlist();
                  skipped.push({
                    path: rawAvatar,
                    reason: "size_limit",
                    detail: `Avatar exceeds ${MAX_AVATAR_BYTES} byte limit`,
                  });
                  oversize.push({ path: rawAvatar, bytes: st.size, limit: MAX_AVATAR_BYTES });
                }
              }
            }
          } else if (
            rawAvatar.includes("\uFFFD") &&
            findNonUtf8Paths(wsRoot, rawAvatar, { followFinalSymlink: false }, nonUtf8DirCache).length > 0
          ) {
            avatarNameSkip = recordSkippedAvatar(NOT_UTF8_NAME_DETAIL);
          }
        } catch {
          skipped.push({ path: rawAvatar, reason: "symlink_escape", detail: "Avatar path escapes workspace" });
        }
      } else {
        const unsafeDetail = rawAvatar.includes("\\")
          ? BACKSLASH_NAME_DETAIL
          : /^[A-Za-z]:/.test(rawAvatar)
            ? DRIVE_NAME_DETAIL
            : null;
        let handledUnsafeAvatar = false;
        if (unsafeDetail) {
          try {
            const absAvatar = assertPathInsideRoot(wsRoot, rawAvatar);
            if (existsSync(absAvatar) && statSync(absAvatar).isFile()) {
              avatarNameSkip = recordSkippedAvatar(unsafeDetail, absAvatar);
              handledUnsafeAvatar = true;
            }
          } catch {
            // Fall through to symlink_escape below.
          }
          if (!handledUnsafeAvatar && rawAvatar.includes("\uFFFD")) {
            const walkRel = rawAvatar.replace(/^(?:\.\/)+/, "");
            if (findNonUtf8Paths(wsRoot, walkRel, { followFinalSymlink: false }, nonUtf8DirCache).length > 0) {
              avatarNameSkip = recordSkippedAvatar(NOT_UTF8_NAME_DETAIL);
              handledUnsafeAvatar = true;
            }
          }
        }
        if (!handledUnsafeAvatar) {
          skipped.push({ path: rawAvatar, reason: "symlink_escape", detail: "Unsafe relative avatar path" });
        }
      }
    }

    // 5. Workspace skills (`skills/` & `.agents/skills/`)
    const wsSkillsDir = isSafeWorkspaceDir("skills");
    if (wsSkillsDir) {
      walkSkillDir(
        wsSkillsDir,
        wsSkillsDir,
        0,
        "workspace/skills",
        "skills",
        "skill",
        ignorePatterns,
        candidates,
        skipped,
        isUntrustedFile,
        canonicalWs,
      );
    }
    const projSkillsDir = isSafeWorkspaceDir(".agents/skills");
    if (projSkillsDir) {
      walkSkillDir(
        projSkillsDir,
        projSkillsDir,
        0,
        "workspace/.agents/skills",
        ".agents/skills",
        "skill",
        ignorePatterns,
        candidates,
        skipped,
        isUntrustedFile,
        canonicalWs,
      );
    }

    // 6. Agent-learned skills (`<agentDir>/workshop-skills/`) — FIRST-CLASS CAPTURE!
    if (workshopDir && existsSync(workshopDir)) {
      walkSkillDir(
        workshopDir,
        workshopDir,
        0,
        "learned-skills",
        "workshop-skills",
        "skill_learned",
        ignorePatterns,
        candidates,
        skipped,
        isUntrustedFile,
      );
    }

    // Remove the single duplicate name-skip when a later skill/memory walk visits the same avatar path.
    if (avatarNameSkip !== null) {
      let seenAvatarSkip = false;
      let removedOne = false;
      for (let i = 0; i < skipped.length; ) {
        const s = skipped[i]!;
        if (
          isNameSkip(s) &&
          s.path === avatarNameSkip.path &&
          s.reason === avatarNameSkip.reason &&
          s.detail === avatarNameSkip.detail
        ) {
          if (seenAvatarSkip && !removedOne) {
            skipped.splice(i, 1);
            removedOne = true;
            continue;
          }
          seenAvatarSkip = true;
        }
        i++;
      }
    }

    // Remove any candidates reintroduced by root/memory/skill scans for an ignored avatar,
    // and keep exactly one excluded_by_ignore skipped entry for the avatar path.
    if (ignoredAvatar !== null) {
      const normalizedIgnored = normalizeRelPath(ignoredAvatar.path);
      const ignoredBundlePath = normalizeBundleRelativePath(`workspace/${normalizedIgnored}`);
      for (let i = candidates.length - 1; i >= 0; i--) {
        const cand = candidates[i]!;
        if (cand.bundle_path === ignoredBundlePath) {
          candidates.splice(i, 1);
          continue;
        }
        if (ignoredAvatar.realPath !== null && cand.source_abs_path) {
          try {
            if (realpathSync.native(cand.source_abs_path) === ignoredAvatar.realPath) {
              candidates.splice(i, 1);
            }
          } catch {
            // Ignore unreadable or vanished candidate path.
          }
        }
      }
      for (let i = skipped.length - 1; i >= 0; i--) {
        if (normalizeRelPath(skipped[i]!.path) === normalizedIgnored) {
          skipped.splice(i, 1);
        }
      }
      skipped.push({
        path: ignoredAvatar.path,
        reason: "excluded_by_ignore",
        detail: "Matched .arboryignore",
      });
    }

    // Drop the avatar candidate when another collected file already claims the same bundle_path
    // (for example MEMORY.md, memory/<date>.md, or skills/x/logo.png). Keep agent.avatar_path as is.
    if (
      capturedAvatarBundlePath &&
      candidates.some((c) => c.slot !== "avatar" && c.bundle_path === capturedAvatarBundlePath)
    ) {
      const avatarIdx = candidates.findIndex(
        (c) => c.slot === "avatar" && c.bundle_path === capturedAvatarBundlePath,
      );
      if (avatarIdx >= 0) candidates.splice(avatarIdx, 1);
    }

    // 7. Inventory external/shared skill roots as read-only references (not duplicated silently)
    const sharedSkillsDir = join(stateDir, "skills");
    if (existsSync(sharedSkillsDir)) {
      for (const d of listDirEntries(sharedSkillsDir)) {
        if (d.validName && d.dirent.isDirectory() && existsSync(join(sharedSkillsDir, d.name, "SKILL.md"))) {
          skipped.push({
            path: `~/.openclaw/skills/${d.name}`,
            reason: "external_shared_reference",
            detail: "Shared Gateway managed skill (host-scoped, not duplicated into per-agent bundle)",
          });
        }
      }
    }

    // 7b. Scheduled jobs from state/openclaw.sqlite (never restored to OpenClaw)
    if (ignoreJobs) {
      skipped.push({
        path: OPENCLAW_JOBS_BUNDLE_PATH,
        reason: "excluded_by_ignore",
        detail: "Matched .arboryignore",
      });
    } else if (sqliteData.jobs?.ok) {
      candidates.push({
        bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
        runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
        slot: "runtime_asset",
        bytes: encodeOpenClawJobsFile(sqliteData.jobs.jobs),
        executable: false,
        mime_type: "application/json",
        trust_state: "trusted",
      });
    } else {
      skipped.push({
        path: OPENCLAW_JOBS_BUNDLE_PATH,
        reason: "excluded_by_adapter",
        detail: `${OPENCLAW_JOBS_NOT_READ}: ${sqliteData.jobs?.reason ?? OPENCLAW_JOBS_REASON_UNREADABLE}`,
      });
    }

    // 8. Sanitized non-secret metadata projection from openclaw.json
    const effectiveSkills = entry?.skills ?? config?.agents?.defaults?.skills ?? [];
    const declaredPlugins = config?.plugins?.entries
      ? Object.entries(config.plugins.entries)
          .filter(([, v]) => v?.enabled !== false)
          .map(([k]) => k)
          .sort()
      : [];
    const declaredMcp = config?.mcp?.servers ? Object.keys(config.mcp.servers).sort() : [];
    const channelTypes = config?.channels ? Object.keys(config.channels).sort() : [];

    const agentMeta: AgentMetadata = {
      name: agent.runtime_agent_id,
      display_name: agent.display_name,
      description: parsedIdentity.theme ?? null,
      emoji: entry?.identity?.emoji ?? parsedIdentity.emoji ?? null,
      theme: entry?.identity?.theme ?? parsedIdentity.theme ?? null,
      avatar_path: capturedAvatarBundlePath,
      identity_config_override: Boolean(agent.identity_config_override),
      model: extractModelString(entry?.model) ?? extractModelString(config?.agents?.defaults?.model),
      skill_allowlist: effectiveSkills,
      declared_plugins: declaredPlugins,
      declared_mcp_servers: declaredMcp,
      channel_types: channelTypes,
    };

    const unrestorable: UnrestorableEntry[] = [
      {
        category: "credentials_and_auth",
        summary: "OpenClaw credentials/, auth_profile_store, and OAuth tokens are excluded by design; sign in again after restore.",
      },
      {
        category: "sessions_and_transcripts",
        summary: "SQLite session transcripts and vector indexes (openclaw-agent.sqlite) are runtime state and excluded.",
      },
      {
        category: "automations_and_cron",
        summary: "Arbory does not make scheduled jobs in OpenClaw. After a restore to OpenClaw, make them again there.",
      },
      {
        category: "shared_skill_library",
        summary: "Shared Gateway SQLite skill-library revisions and ~/.openclaw/skills are host-scoped references.",
      },
    ];

    const rawRuntimeVersion =
      typeof config?.meta?.lastTouchedVersion === "string" && config.meta.lastTouchedVersion.trim()
        ? config.meta.lastTouchedVersion.trim()
        : typeof config?.version === "string" && config.version.trim()
          ? config.version.trim()
          : undefined;

    return {
      source: {
        runtime: "openclaw",
        ...(rawRuntimeVersion !== undefined ? { runtime_version: rawRuntimeVersion } : {}),
        runtime_agent_id: agent.runtime_agent_id,
        workspace_label: basename(wsRoot),
        host_name: hostname(),
      },
      agent: agentMeta,
      candidates,
      skipped,
      oversize_files: oversize,
      unrestorable,
    };
  }

  /**
   * Restores ANY arbory-bundle v0.1 (same-runtime OpenClaw OR migrated from OpenBot/Buzz)
   * into an OpenClaw workspace completely offline, without ever blindly clobbering openclaw.json.
   */
  async restore(bundle: BundlePayload, options: RestoreOptions): Promise<OpenClawRestoreResult> {
    const check = verifyBundlePayload(bundle);
    if (!check.valid) {
      throw new Error(`Bundle integrity verification failed: ${check.errors.join("; ")}`);
    }

    // Trust-laundering guard for quarantined files
    if (check.quarantined_files.length > 0 && !options.allow_quarantined) {
      throw new Error(quarantinedFilesRefusalMessage("restore", check.quarantined_files));
    }

    const targetDir = resolve(options.target_dir);
    const targetExisted = existsSync(targetDir);
    if (targetExisted) {
      const existing = readdirSync(targetDir);
      if (existing.length > 0 && !options.force) {
        throw new Error(
          `Restore target directory is not empty: ${targetDir}. Pass --force or choose a fresh directory.`,
        );
      }
    }

    const restoredFiles: string[] = [];
    const nextStepsExtra: string[] = [];
    const warnings: string[] = [...check.warnings];
    let restoredLearnedSkillsCount = 0;

    interface PlannedEntry {
      entry: BundleFileEntry;
      relDest: string;
      bytes: Uint8Array;
      executable: boolean;
    }
    const plannedEntries: PlannedEntry[] = [];
    const restorePlan = planOpenClawRestore(bundle.manifest);
    let skippedJobsFile = restorePlan.jobsEntry !== undefined;

    // Validate every target destination (including symlink resolution inside targetDir when it exists)
    // and executable bit BEFORE creating targetDir, making any backup, or writing any file.
    for (const planned of restorePlan.files) {
      const { entry, rawDest, relDest } = planned;
      assertSafeWorkspaceDestination(targetDir, rawDest, {
        executable: entry.executable,
        followLeaf: true,
        action: "restore",
      });

      const bytes = bundle.blobs.get(entry.bundle_path);
      if (!bytes) continue;

      if (entry.slot === "skill_learned") {
        restoredLearnedSkillsCount++;
      }
      assertSafeWorkspaceDestination(targetDir, relDest, {
        executable: entry.executable,
        followLeaf: true,
        action: "restore",
      });
      if (relDest !== rawDest) {
        warnings.push(`Destination collision for "${rawDest}"; restored "${entry.runtime_path}" to "${relDest}".`);
      }
      plannedEntries.push({ entry, relDest, bytes, executable: entry.executable });
    }

    mkdirSync(targetDir, { recursive: true, mode: 0o700 });

    interface PlannedWrite {
      entry: BundleFileEntry;
      relDest: string;
      absDest: string;
      bytes: Uint8Array;
      executable: boolean;
      /** The name that the disk holds for a file that is there already (other case), when it differs. */
      existingRel?: string;
      /** Set for a file that was moved to a free name because the disk treats its name as another file's. */
      keeperRel?: string;
      renamedFrom?: string;
      why?: string;
    }
    const plannedWrites: PlannedWrite[] = plannedEntries.map((item) => ({
      ...item,
      absDest: assertPathInsideRoot(targetDir, item.relDest),
    }));

    // The IDENTITY.md that is generated when the bundle brings none: its place is checked now, before the
    // first write, as the place of every other file is. A link that leads out of the target stops the
    // restore here, with nothing written.
    const identityAbs = assertPathInsideRoot(targetDir, "IDENTITY.md");
    let generateIdentity = !existsSync(identityAbs) && !plannedWrites.some((w) => w.relDest === "IDENTITY.md");
    // Only a name that this restore added itself is the generated one. An IDENTITY.md of the bundle is an
    // ordinary planned file.
    const identityIsGenerated = generateIdentity;

    // Names that the disk treats as one file (other case, another Unicode form, a file and a folder of
    // the same name), and names that meet in a link. They are found before anything is written, on the
    // disk that the files go to. The name that OpenClaw prefers keeps its place; each other file gets a
    // free name, and the person is told. Nothing is asked of the disk when no two names look alike.
    // The generated IDENTITY.md takes part: when it would be one file with a planned name, the planned
    // file is the identity and nothing is generated.
    const allClashes = findNameClashes(
      [...plannedWrites.map((w) => w.relDest), ...(generateIdentity ? ["IDENTITY.md"] : [])],
      targetDir,
      options.name_check,
    );
    const clashes: typeof allClashes = [];
    for (const clash of allClashes) {
      if (identityIsGenerated && clash.names.includes("IDENTITY.md")) {
        generateIdentity = false;
        const rest = clash.names.filter((n) => n !== "IDENTITY.md");
        if (rest.length > 1) clashes.push({ ...clash, names: rest });
      } else {
        clashes.push(clash);
      }
    }
    // Names that a free name must not take: every planned name and every folder of one, every name that
    // is in the target already (a file or a folder, also under --force), and the generated IDENTITY.md.
    const reservedKeys = new Set<string>();
    const reserve = (name: string) => {
      const segments = foldPath(name).split("/");
      for (let i = 1; i <= segments.length; i++) reservedKeys.add(segments.slice(0, i).join("/"));
    };
    plannedWrites.forEach((w) => reserve(w.relDest));
    if (generateIdentity) reserve("IDENTITY.md");
    const inTarget = (candidate: string) => nameOnDisk(targetDir, candidate, new Map()) !== null;
    if (clashes.length > 0) {
      for (const clash of clashes) {
        const names = clash.names;
        const blocksFolder = (name: string) =>
          names.some((other) => other !== name && foldPath(other).startsWith(`${foldPath(name)}/`));
        const rank = (name: string) => {
          if (blocksFolder(name)) return 100_000;
          const known = [...STANDARD_WORKSPACE_FILES.keys()].indexOf(name);
          if (known >= 0) return known;
          if (basename(name) === "SKILL.md") return 50;
          return 1000 + plannedWrites.findIndex((w) => w.relDest === name);
        };
        const ordered = [...names].sort((a, b) => rank(a) - rank(b));
        const keeper = ordered[0]!;
        for (const loser of ordered.slice(1)) {
          const fresh = freeDestination(loser, reservedKeys, inTarget);
          const item = plannedWrites.find((w) => w.relDest === loser)!;
          assertSafeWorkspaceDestination(targetDir, fresh, {
            executable: item.executable,
            followLeaf: true,
            action: "restore",
          });
          reserve(fresh);
          item.renamedFrom = loser;
          item.keeperRel = keeper;
          item.why = clash.why;
          item.relDest = fresh;
          item.absDest = assertPathInsideRoot(targetDir, fresh);
        }
      }
      // The files that kept their names are written first, so that their folders keep their case.
      plannedWrites.sort((a, b) => Number(a.renamedFrom !== undefined) - Number(b.renamedFrom !== undefined));
    }

    // Warn before the backup and first write when a planned target is hard-linked elsewhere.
    warnings.push(...hardLinkWarnings(targetDir, plannedWrites.map((item) => item.relDest)));

    // Pre-write backup when --force overwrites existing files in a non-empty target directory
    const listings = new Map<string, string[] | null>();
    let backupPath: string | undefined;
    if (options.force && targetExisted) {
      const toBackup = plannedWrites.filter((item) => {
        if (!existsSync(item.absDest)) return false;
        try {
          if (!statSync(item.absDest).isFile()) return false;
        } catch {
          return false;
        }
        // On a disk that ignores case the file that is there can have another name: it is the file
        // that is replaced, so it is saved under its own name.
        const onDisk = nameOnDisk(targetDir, item.relDest, listings);
        if (onDisk !== null && onDisk !== item.relDest) item.existingRel = onDisk;
        return true;
      });
      if (toBackup.length > 0) {
        const home = this.defaultOptions.homeDir ?? homedir();
        const env = this.defaultOptions.env ?? process.env;
        const arboryHome = env.ARBORY_HOME
          ? resolve(expandTilde(env.ARBORY_HOME, home))
          : join(home, ".arbory");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        let backupsRoot = join(arboryHome, "pre-restore-backups");
        if (backupsRoot === targetDir || backupsRoot.startsWith(targetDir + sep)) {
          backupsRoot = dirname(targetDir);
        }
        mkdirSync(backupsRoot, { recursive: true, mode: 0o700 });
        let candidateBackup = join(backupsRoot, backupsRoot === dirname(targetDir) ? `.arbory-pre-restore-${stamp}` : stamp);
        let suffix = 2;
        while (existsSync(candidateBackup)) {
          candidateBackup = join(
            backupsRoot,
            backupsRoot === dirname(targetDir) ? `.arbory-pre-restore-${stamp}-${suffix}` : `${stamp}-${suffix}`,
          );
          suffix++;
        }
        mkdirSync(candidateBackup, { recursive: true, mode: 0o700 });
        for (const item of toBackup) {
          const backupDest = assertPathInsideRoot(candidateBackup, item.existingRel ?? item.relDest);
          mkdirSync(dirname(backupDest), { recursive: true, mode: 0o700 });
          writeFileInsideRoot(candidateBackup, backupDest, readFileSync(item.absDest), { mode: 0o600 });
        }
        backupPath = candidateBackup;
      }
    }

    const ledger = new WriteLedger();
    const restoredNames: Record<string, string> = {};
    const resolveFresh = clashes.length > 0 || plannedWrites.some((w) => w.existingRel !== undefined);
    const writtenReal = new Map<string, string>();
    for (const item of plannedWrites) {
      mkdirSync(dirname(item.absDest), { recursive: true, mode: 0o700 });
      // A second guard: a planned file never lands on a file that this run wrote a moment ago.
      const earlier = ledger.earlierName(item.absDest);
      if (earlier !== null) {
        const fresh = freeDestination(
          item.relDest,
          reservedKeys,
          (candidate) => inTarget(candidate) || ledger.earlierName(assertPathInsideRoot(targetDir, candidate)) !== null,
        );
        reserve(fresh);
        warnings.push(
          `"${item.relDest}" is the same file on this disk as "${earlier}", which was written a moment ago. It was written as "${fresh}" so that nothing is replaced. Open "${fresh}" and merge what you need into "${earlier}" by hand.`,
        );
        item.relDest = fresh;
        item.absDest = assertPathInsideRoot(targetDir, fresh);
        mkdirSync(dirname(item.absDest), { recursive: true, mode: 0o700 });
      }
      writeFileInsideRoot(targetDir, item.absDest, item.bytes, {
        mode: item.executable ? 0o700 : 0o600,
        noReplace: !options.force,
      });
      ledger.record(item.absDest, item.relDest);
      const real = resolveFresh ? (nameOnDisk(targetDir, item.relDest, new Map()) ?? item.relDest) : item.relDest;
      writtenReal.set(item.relDest, real);
      restoredNames[item.entry.bundle_path] = real;
      restoredFiles.push(real);
    }

    // What really happened on the disk is told with the names that the disk holds.
    for (const item of plannedWrites) {
      const real = writtenReal.get(item.relDest) ?? item.relDest;
      if (item.renamedFrom !== undefined && item.keeperRel !== undefined) {
        const keeperItem = plannedWrites.find((w) => w.relDest === item.keeperRel && w.renamedFrom === undefined);
        const keeper = (keeperItem ? writtenReal.get(keeperItem.relDest) : undefined) ?? item.keeperRel;
        warnings.push(
          `"${keeper}" and "${item.renamedFrom}" are one file on this disk (${item.why}). "${keeper}" kept its name; "${item.renamedFrom}" was written as "${real}" so that nothing is lost. ` +
            `OpenClaw does not read "${real}" in place of "${keeper}": open "${real}" and merge what you need into "${keeper}" by hand.`,
        );
        nextStepsExtra.push(`Open "${real}" and merge what you need into "${keeper}" by hand, then delete "${real}". This disk treats "${item.renamedFrom}" and "${keeper}" as one file.`);
      } else if (item.existingRel !== undefined) {
        warnings.push(
          `"${item.relDest}" replaced the file "${item.existingRel}" that was already in the folder: this disk treats the two names as one file. The file keeps the name "${item.existingRel}". The old content is in the pre-restore backup.`,
        );
      }
    }

    // Ensure IDENTITY.md exists on cross-runtime import so OpenClaw shows the agent's identity cleanly.
    // Its place was checked before the first write; the record of this run is the last guard.
    if (generateIdentity && ledger.earlierName(identityAbs) === null) {
      const lines = [
        "# Identity",
        "",
        `- Name: ${bundle.manifest.agent.display_name}`,
        ...(bundle.manifest.agent.theme ? [`- Theme: ${bundle.manifest.agent.theme}`] : []),
        ...(bundle.manifest.agent.emoji ? [`- Emoji: ${bundle.manifest.agent.emoji}`] : []),
      ];
      writeFileInsideRoot(targetDir, identityAbs, lines.join("\n") + "\n", {
        mode: 0o600,
        noReplace: !options.force,
      });
      ledger.record(identityAbs, "IDENTITY.md");
      restoredFiles.push("IDENTITY.md");
    }

    const unknownTrustFiles = bundle.manifest.files
      .filter((f) => f.trust_state === "unknown")
      .map((f) => f.runtime_path);
    if (skippedJobsFile) {
      warnings.push(
        "This copy holds the scheduled jobs of the agent; a restore does not write them or make jobs.",
      );
    }
    if (unknownTrustFiles.length > 0) {
      warnings.push(
        `Restored memory/user-model file(s) with unverified provenance (trust_state: "unknown": ${unknownTrustFiles.join(", ")}). Live OpenClaw provenance could not be verified; review before trusting.`,
      );
    }
    if (restoredLearnedSkillsCount > 0) {
      warnings.push(
        `Restored ${restoredLearnedSkillsCount} agent-learned workshop skill file(s) into workspace skills/ so they load immediately without touching <agentDir> SQLite state.`,
      );
    }
    if (bundle.manifest.agent.identity_config_override) {
      warnings.push(
        "Source OpenClaw agent had identity overrides in openclaw.json; verify `openclaw agents list` after registration.",
      );
    }

    const agentId = options.existing_agent_id ?? bundle.manifest.agent.name ?? "restored-agent";
    const registry = options.identity_registry ?? this.defaultOptions.identityRegistry;
    let resultingUid: string | undefined;
    if (registry) {
      const record =
        bundle.manifest.source.runtime !== "openclaw"
          ? registry.resolveCopyIdentity({
              runtime: "openclaw",
              runtime_agent_id: agentId,
              workspace_path: targetDir,
              copied_from_uid: bundle.manifest.agent_uid,
            })
          : registry.resolveOrCreate({
              runtime: "openclaw",
              runtime_agent_id: agentId,
              workspace_path: targetDir,
              preferred_uid: bundle.manifest.agent_uid,
            });
      resultingUid = record.agent_uid;
      if (resultingUid !== bundle.manifest.agent_uid) {
        warnings.push(
          `This copy has its own identity in Arbory (${resultingUid}). The history of the original agent is not changed.`,
        );
      }
    }
    const nextSteps = openClawNextSteps(agentId, targetDir, Boolean(options.existing_agent_id));

    return {
      target_dir: targetDir,
      restored_files: restoredFiles.sort(),
      ...(backupPath ? { backup_path: backupPath } : {}),
      ...(resultingUid ? { agent_uid: resultingUid } : {}),
      warnings,
      not_restored: bundle.manifest.unrestorable,
      skipped_in_bundle: bundle.manifest.skipped,
      next_steps: [...nextSteps, ...nextStepsExtra],
      restored_names: restoredNames,
    };
  }

  /**
   * Builds a MigrationCompatibilityReport when importing an external bundle into OpenClaw.
   */
  buildImportReport(bundle: BundlePayload, result: RestoreResult): MigrationCompatibilityReport {
    // The names that the disk holds, when the restore has told them.
    const restoredNames = (result as OpenClawRestoreResult).restored_names;
    const restorePlan = planOpenClawRestore(bundle.manifest);
    const plannedByPath = new Map(restorePlan.files.map((p) => [p.entry.bundle_path, p]));
    const mappings: MigrationMappingItem[] = bundle.manifest.files.map((f) => {
      if (isOpenClawJobsFile(f)) {
        return {
          slot: f.slot,
          source_path: f.runtime_path,
          target_path: null,
          fidelity: "omitted",
          note: "Scheduled jobs are not written or created by a restore",
        };
      }
      const planned = plannedByPath.get(f.bundle_path)!;
      const target = restoredNames?.[f.bundle_path] ?? planned.relDest;
      return {
        slot: f.slot,
        source_path: f.runtime_path,
        target_path: target,
        fidelity: bundle.manifest.source.runtime === "openclaw" ? "exact" : "adapted",
        note:
          bundle.manifest.source.runtime === "openclaw"
            ? "Lossless same-runtime restore"
            : `Mapped ${f.slot} into OpenClaw workspace convention`,
      };
    });

    return createMigrationReport({
      source_runtime: bundle.manifest.source.runtime,
      target_runtime: "openclaw",
      agent_uid: (result as OpenClawRestoreResult).agent_uid ?? bundle.manifest.agent_uid,
      agent_name: bundle.manifest.agent.display_name,
      mappings,
      warnings: result.warnings,
      unrestorable: result.not_restored,
      next_steps: result.next_steps,
    });
  }
}

/** Whether a value can be part of a printed command: no control character and no likely secret. */
function fitsInCommand(value: string): boolean {
  return !/[\u0000-\u001f\u007f-\u009f]/.test(value) && scanTextForSecrets("restore-next-steps", value).length === 0;
}

/**
 * How to register a restored workspace. The commands are pasted into a shell, and the agent id can
 * come from the bundle, so every value is one shell word. Words take the place of the command when a
 * value cannot be printed, or when the id would be read as an option.
 */
function openClawNextSteps(agentId: string, targetDir: string, existing: boolean): string[] {
  const shown = fitsInCommand(agentId) && fitsInCommand(targetDir) && !agentId.startsWith("-");
  const command = existing
    ? `openclaw config set ${shellWord(`agents.entries.${agentId}.workspace`)} ${shellWord(targetDir)}`
    : `openclaw agents add ${shellWord(agentId)} --workspace ${shellWord(targetDir)}`;
  const words = existing
    ? "Point the existing OpenClaw agent to the restored workspace yourself (never blindly overwriting openclaw.json)."
    : "Add an OpenClaw agent for the restored workspace yourself.";
  return [
    ...(shown
      ? [
          existing
            ? `Point existing agent to restored workspace (never blindly overwriting openclaw.json):`
            : `Register restored workspace as a new OpenClaw agent:`,
          `  ${command}`,
        ]
      : [
          `${words} No command is shown: the folder or the agent id cannot be put in one (it looks like a secret, has control characters, or would be read as an option).`,
        ]),
    `Verify registration and health:`,
    `  openclaw agents list && openclaw doctor`,
  ];
}

/**
 * A name next to `relDest` that no other name uses, also for a disk that ignores case or Unicode form:
 * `name-2.ext`, `name-3.ext`, and so on. `usedKeys` holds `foldPath` of every name that is planned.
 */
function freeDestination(relDest: string, usedKeys: ReadonlySet<string>, alsoTaken?: (candidate: string) => boolean): string {
  const dir = dirname(relDest);
  const ext = extname(relDest);
  const stem = basename(relDest, ext);
  let counter = 2;
  let candidate: string;
  do {
    const numbered = `${stem}-${counter}${ext}`;
    candidate = normalizeBundleRelativePath(dir === "." ? numbered : `${dir}/${numbered}`);
    counter++;
  } while (usedKeys.has(foldPath(candidate)) || alsoTaken?.(candidate));
  return candidate;
}
