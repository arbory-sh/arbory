import { isHardBlockedFilePath } from "@arbory/scanner";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The one exclusion policy for everything Arbory reads from OpenBot: agent folders and export ZIP
 * entries, skills and workspace. Callers apply it to a path before the file is read or decompressed.
 *
 * `skills` scope is the content of a skill tree, where `scripts/` helpers are part of the skill.
 * Everywhere else `scripts` is excluded.
 */
export type OpenBotExclusionScope = "workspace" | "skills";

/** A skill folder may have one of these names; inside a skill or a workspace they are excluded. */
const SKILL_FOLDER_NAMES = new Set(["tmp", "cache"]);

/** Position of the segment that names a skill folder, directly under the skills folder. */
function skillFolderIndex(segments: readonly string[], scope: OpenBotExclusionScope): number {
  if (/^\.(?:agents|claude)$/i.test(segments[0] ?? "") && segments[1]?.toLowerCase() === "skills") return 2;
  return scope === "skills" ? 0 : -1;
}

const CACHE_DIRS = new Set(["cache", "caches", ".cache", "__pycache__", ".turbo", ".parcel-cache"]);

export function getOpenBotExclusionReason(relPath: string, scope: OpenBotExclusionScope): string | null {
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const skillFolder = skillFolderIndex(segments, scope);
  for (const [index, rawSeg] of segments.entries()) {
    const seg = rawSeg.toLowerCase();
    if (index === skillFolder && SKILL_FOLDER_NAMES.has(seg)) continue;
    if (seg === ".secrets") return "excluded secret directory (.secrets)";
    if (seg.startsWith(".env")) return "environment secret file (.env*)";
    if (seg.endsWith(".pem")) return "private key material (*.pem)";
    if (seg.endsWith(".key")) return "private key material (*.key)";
    if (seg.startsWith("id_rsa")) return "private key material (id_rsa*)";
    if (seg.endsWith(".p12")) return "private key material (*.p12)";
    if (/private.*key/.test(seg)) return "private key filename";
    if (seg === ".openbot") return "OpenBot internal directory (.openbot)";
    if (seg === "tmp") return "temporary directory (tmp)";
    if (seg === "browser-screenshots") return "browser screenshots directory (browser-screenshots)";
    if (seg === "scripts" && scope === "workspace") return "scripts directory (scripts)";
    if (seg === "node_modules") return "dependencies directory (node_modules)";
    if (seg === ".git") return "git metadata directory (.git)";
    if (CACHE_DIRS.has(seg) || /^\..+_cache$/.test(seg)) return `cache directory (${rawSeg})`;
    if (seg.includes(".bak")) return "backup file (*.bak*)";
    if (seg.endsWith("~")) return "backup file (*~)";
    if (seg === ".ds_store") return "macOS Finder metadata (.DS_Store)";
  }
  if (/\.(?:zip|tar|tgz|gz|7z|rar)$/i.test(segments[segments.length - 1] ?? "")) {
    return "nested archive file";
  }
  return isHardBlockedFilePath(normalized);
}

/**
 * Directories that hold a `.git` entry, taken from a list of archive or folder paths.
 * The whole subtree of each one is a nested repository.
 */
export function findRepositoryRoots(paths: Iterable<string>): string[] {
  const roots = new Set<string>();
  for (const path of paths) {
    const segments = path.split("/").filter(Boolean);
    const gitIndex = segments.findIndex((seg) => seg.toLowerCase() === ".git");
    if (gitIndex > 0) roots.add(segments.slice(0, gitIndex).join("/"));
  }
  return [...roots];
}

/**
 * OpenBot installs skills of its own for every agent and marks their folders with this file. They are
 * not the agent's: its own export leaves such a folder out.
 */
export const OPENBOT_OWN_SKILL_MARKER = ".openbot-managed.json";

/** The marker of one skill folder, of the agent folder or of an export, and nowhere else. */
const OWN_SKILL_MARKER_PATH_RE = /^((?:\.agents|\.claude|agents\/[^/]+)\/skills\/[^/]+\/)\.openbot-managed\.json$/;

/** Splits the files of an agent into those of OpenBot's own skills and the rest. */
export function withoutOpenBotOwnSkills<T extends { slot: string; runtime_path: string }>(
  files: readonly T[],
): { own: T[]; rest: T[]; names: string[] } {
  const isSkill = (file: T) => file.slot === "skill" || file.slot === "skill_learned";
  const ownedDirs = new Set<string>();
  for (const file of files) {
    if (!isSkill(file)) continue;
    const match = OWN_SKILL_MARKER_PATH_RE.exec(file.runtime_path);
    if (match) ownedDirs.add(match[1]!);
  }
  const own: T[] = [];
  const rest: T[] = [];
  for (const file of files) {
    let owned = false;
    if (ownedDirs.size > 0 && isSkill(file)) {
      const path = file.runtime_path;
      // Marker roots always end at the 3rd slash (.agents/.claude) or 4th slash (agents/<key>).
      let slash = -1;
      for (let depth = 0; depth < 4; depth++) {
        slash = path.indexOf("/", slash + 1);
        if (slash < 0) break;
        if (depth >= 2 && ownedDirs.has(path.slice(0, slash + 1))) {
          owned = true;
          break;
        }
      }
    }
    if (owned) own.push(file);
    else rest.push(file);
  }
  return {
    own,
    rest,
    names: [...new Set([...ownedDirs].map((dir) => dir.split("/").at(-2)!))].sort(),
  };
}

const isRealDirectory = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** A link named like the marker does not make a folder OpenBot's. */
export function hasOpenBotOwnMarker(skillDir: string): boolean {
  try {
    return lstatSync(join(skillDir, OPENBOT_OWN_SKILL_MARKER)).isFile();
  } catch {
    return false;
  }
}

/**
 * The names of the skills that are switched off in OpenBot. It moves them under `.openbot`, so
 * nothing copies them; only the names are read, to say so.
 */
export function listDisabledOpenBotSkills(workspace: string): string[] {
  const dir = join(workspace, ".openbot", "skills-disabled");
  if (!isRealDirectory(join(workspace, ".openbot")) || !isRealDirectory(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
    .sort();
}
