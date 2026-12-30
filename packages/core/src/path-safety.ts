import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  DRIVE_NAME_DETAIL,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  type SkippedEntry,
} from "./types.js";

const FOLDER_NAME_SKIP_DETAILS: ReadonlySet<string> = new Set([
  BACKSLASH_FOLDER_DETAIL,
  NOT_UTF8_FOLDER_DETAIL,
]);

const NAME_SKIP_DETAILS: ReadonlySet<string> = new Set([
  BACKSLASH_NAME_DETAIL,
  DRIVE_NAME_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  BACKSLASH_FOLDER_DETAIL,
  NOT_UTF8_FOLDER_DETAIL,
]);

/** True only when an entry was excluded because its name cannot be backed up safely. */
export function isNameSkip(entry: SkippedEntry): boolean {
  return (
    entry.reason === "excluded_by_adapter" &&
    typeof entry.detail === "string" &&
    NAME_SKIP_DETAILS.has(entry.detail)
  );
}

/** True only when an entry is a folder name-skip (whose alias may cover child paths). */
export function isFolderNameSkip(entry: SkippedEntry): boolean {
  return (
    entry.reason === "excluded_by_adapter" &&
    typeof entry.detail === "string" &&
    FOLDER_NAME_SKIP_DETAILS.has(entry.detail)
  );
}

/**
 * Rejects absolute paths, drive prefixes, backslashes, NUL bytes, and `..` segments.
 */
export function isUnsafeRelativePath(candidate: string): boolean {
  if (!candidate || candidate.includes("\0") || candidate.includes("\\")) {
    return true;
  }
  if (candidate.startsWith("/") || /^[A-Za-z]:/.test(candidate)) {
    return true;
  }
  const segments = candidate.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return true;
    }
  }
  return false;
}

export function normalizeBundleRelativePath(candidate: string): string {
  const withoutTrailing = candidate.replace(/\/+$/, "");
  if (isUnsafeRelativePath(withoutTrailing)) {
    throw new Error(`Unsafe relative path rejected: ${candidate}`);
  }
  return withoutTrailing;
}

/**
 * Ensures `targetPath` resolves strictly inside `rootDir`, walking every existing
 * path component from `canonicalRoot` down to `resolvedTarget` and rejecting any
 * symlink component whose realpath escapes `canonicalRoot`.
 */
export function assertPathInsideRoot(rootDir: string, targetPath: string): string {
  const canonicalRoot = realpathSync(rootDir);
  const resolvedTarget = isAbsolute(targetPath)
    ? normalize(targetPath)
    : resolve(canonicalRoot, targetPath);

  const rel = relative(canonicalRoot, resolvedTarget);
  // `..name` is a legal name; only the segment `..` leaves the root.
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes root boundary: ${targetPath}`);
  }

  // Extra prefix check
  if (resolvedTarget !== canonicalRoot && !resolvedTarget.startsWith(canonicalRoot + sep)) {
    throw new Error(`Path escapes root boundary: ${targetPath}`);
  }

  // Walk every existing component from canonicalRoot down to resolvedTarget
  if (rel !== "") {
    const segments = rel.split(sep).filter((s) => s.length > 0);
    let current = canonicalRoot;
    for (const seg of segments) {
      current = join(current, seg);
      let st;
      try {
        st = lstatSync(current);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          break;
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        let real: string;
        try {
          real = realpathSync(current);
        } catch {
          throw new Error(`Symlink escapes root boundary: ${targetPath}`);
        }
        if (real !== canonicalRoot && !real.startsWith(canonicalRoot + sep)) {
          throw new Error(`Symlink escapes root boundary: ${targetPath}`);
        }
      }
    }
  }

  return resolvedTarget;
}

/** The workspace-relative target of a link that stays inside the workspace, or null. */
export function workspaceLinkTarget(workspaceDir: string, linkPath: string): string | null {
  try {
    const target = relative(realpathSync(workspaceDir), realpathSync(linkPath)).replace(/\\/g, "/");
    return target && target !== ".." && !target.startsWith("../") && !isAbsolute(target) ? target : null;
  } catch {
    return null;
  }
}

const RESERVED_VCS_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  ".husky",
  ".direnv",
]);

const RESERVED_VCS_BASENAMES: ReadonlySet<string> = new Set([
  ".gitconfig",
  ".gitmodules",
  ".gitattributes",
  ".envrc",
]);

const RESERVED_SECRET_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  ".secrets",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".config",
  "credentials",
  "sessions",
  "codex-home",
  ".openclaw",
]);

const RESERVED_TOOL_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  ".vscode",
  ".idea",
  ".claude",
  ".cursor",
  ".codex",
  ".github",
  ".gitlab",
]);

const RESERVED_SHELL_RC_BASENAMES: ReadonlySet<string> = new Set([
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
  ".kshrc",
  ".cshrc",
  ".tcshrc",
  ".fishrc",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".netrc",
  ".pypirc",
  ".curlrc",
  ".wgetrc",
]);

const RESERVED_PRIVATE_KEY_BASENAMES: ReadonlySet<string> = new Set([
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
]);

const RESERVED_SQLITE_ARTIFACT_RE = /\.sqlite3?(?:-(?:wal|shm|journal))?$/i;

/**
 * Returns a human-readable reason if `relPath` targets a reserved VCS, hook, secret,
 * credential, host-config, editor/CI auto-exec, shell RC, or hard-blocked runtime path
 * that must never be written during restore or remote snapshot apply.
 *
 * Note: `.agents` and `.agents/skills/...` are intentionally NOT reserved because
 * `.agents/skills/` is a legitimate OpenClaw skill namespace.
 */
export function getReservedRestorePathReason(relPath: string): string | null {
  const normalized = relPath
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .normalize("NFC")
    .toLowerCase();
  if (!normalized) return null;

  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const base = segments[segments.length - 1]!;

  for (const seg of segments) {
    if (RESERVED_VCS_DIR_SEGMENTS.has(seg)) {
      return `reserved VCS/hook directory (${seg})`;
    }
    if (RESERVED_SECRET_DIR_SEGMENTS.has(seg)) {
      return `reserved credential/host-config directory (${seg})`;
    }
    if (RESERVED_TOOL_DIR_SEGMENTS.has(seg)) {
      return `reserved editor/agent/CI config directory (${seg})`;
    }
  }

  if (RESERVED_VCS_BASENAMES.has(base)) {
    return `reserved VCS/environment config file (${base})`;
  }
  if (base === ".gitlab-ci.yml") {
    return "reserved CI configuration file (.gitlab-ci.yml)";
  }
  if (RESERVED_SHELL_RC_BASENAMES.has(base)) {
    return `reserved shell/tool startup file (${base})`;
  }
  if (base === ".env" || (base.startsWith(".env.") && !base.endsWith(".example") && !base.endsWith(".sample"))) {
    return "environment secret file (.env)";
  }
  if (
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    RESERVED_PRIVATE_KEY_BASENAMES.has(base)
  ) {
    return "private key material";
  }
  if (RESERVED_SQLITE_ARTIFACT_RE.test(base)) {
    return "runtime SQLite database";
  }
  if (base === "auth-profiles.json") {
    return "runtime credential store (auth-profiles.json)";
  }
  if (base === "openclaw.json") {
    return "OpenClaw runtime configuration (openclaw.json)";
  }

  return null;
}

export function isReservedRestorePath(relPath: string): boolean {
  return getReservedRestorePathReason(relPath) !== null;
}

/**
 * Executable bits are only permitted on safe, non-reserved paths inside
 * `skills/...` or `.agents/skills/...` (case-insensitive on those directory segments).
 */
export function isAllowedExecutableWorkspacePath(relPath: string): boolean {
  const cleaned = relPath.replace(/\/+$/, "");
  if (isUnsafeRelativePath(cleaned)) return false;
  if (isReservedRestorePath(cleaned)) return false;
  const segments = cleaned.normalize("NFC").toLowerCase().split("/");
  if (segments.length >= 2 && segments[0] === "skills") return true;
  if (segments.length >= 3 && segments[0] === ".agents" && segments[1] === "skills") return true;
  return false;
}

const MAX_SYMLINK_HOPS = 32;

export interface WorkspaceDestinationOptions {
  /**
   * When true, follow a leaf symlink (existing or dangling) to determine the effective target path.
   * Use `true` for in-place writes (such as `OpenClawAdapter.restore()`) and `false` for atomic
   * rename writes that replace the leaf entry rather than writing through it.
   */
  followLeaf?: boolean;
}

export interface SafeWorkspaceDestinationOptions extends WorkspaceDestinationOptions {
  executable?: boolean;
  action?: string;
}

function isInsideCanonicalRoot(canonicalRoot: string, absPath: string): boolean {
  return absPath === canonicalRoot || absPath.startsWith(canonicalRoot + sep);
}

/**
 * Resolves `relPath` relative to `rootDir`, following existing (and dangling) symlink
 * directory components — and the leaf component when `followLeaf: true` — while enforcing
 * that every resolved target stays strictly inside `rootDir`.
 *
 * When `rootDir` does not yet exist on disk, returns the normalized lexical `relPath`.
 */
export function resolveWorkspaceDestination(
  rootDir: string,
  relPath: string,
  options?: WorkspaceDestinationOptions,
): string {
  const normalizedRel = normalizeBundleRelativePath(relPath);
  if (!existsSync(rootDir)) {
    return normalizedRel;
  }

  const followLeaf = options?.followLeaf ?? false;
  const canonicalRoot = realpathSync(rootDir);
  const pending: string[] = normalizedRel.split("/");
  let currentAbs = canonicalRoot;
  let missingDepth = 0;
  let hops = 0;

  while (pending.length > 0) {
    const seg = pending.shift()!;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (missingDepth > 0) {
        throw new Error(`Unsafe symlink target traverses ".." after missing path component: ${normalizedRel}`);
      }
      if (currentAbs === canonicalRoot) {
        throw new Error(`Symlink escapes root boundary: ${normalizedRel}`);
      }
      currentAbs = dirname(currentAbs);
      if (!isInsideCanonicalRoot(canonicalRoot, currentAbs)) {
        throw new Error(`Symlink escapes root boundary: ${normalizedRel}`);
      }
      continue;
    }

    const nextAbs = join(currentAbs, seg);
    if (missingDepth > 0) {
      currentAbs = nextAbs;
      missingDepth++;
      continue;
    }

    let st;
    try {
      st = lstatSync(nextAbs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        currentAbs = nextAbs;
        missingDepth = 1;
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      if (pending.length > 0 || followLeaf) {
        hops++;
        if (hops > MAX_SYMLINK_HOPS) {
          throw new Error(`Too many symlink levels resolving path: ${normalizedRel}`);
        }
        const rawTarget = readlinkSync(nextAbs);
        if (!rawTarget || rawTarget.includes("\0") || rawTarget.includes("\\")) {
          throw new Error(`Unsafe symlink target rejected: ${normalizedRel}`);
        }
        if (isAbsolute(rawTarget)) {
          const rawSegments = rawTarget.split("/").filter(Boolean);
          if (rawSegments.includes("..") || !isInsideCanonicalRoot(canonicalRoot, rawTarget)) {
            throw new Error(`Symlink escapes root boundary: ${normalizedRel}`);
          }
          currentAbs = canonicalRoot;
          pending.unshift(...rawTarget.slice(canonicalRoot.length).split("/").filter(Boolean));
        } else {
          // Prepend raw target segments WITHOUT normalize()/resolve() so any symlink
          // appearing before ".." is resolved first (matching POSIX semantics).
          pending.unshift(...rawTarget.split("/"));
        }
      } else {
        currentAbs = nextAbs;
      }
    } else {
      currentAbs = nextAbs;
    }
  }

  if (!isInsideCanonicalRoot(canonicalRoot, currentAbs)) {
    throw new Error(`Symlink escapes root boundary: ${normalizedRel}`);
  }
  const resolvedRel = relative(canonicalRoot, currentAbs).replace(/\\/g, "/");
  if (!resolvedRel || resolvedRel === ".." || resolvedRel.startsWith("../") || isAbsolute(resolvedRel)) {
    throw new Error(`Symlink escapes root boundary: ${normalizedRel}`);
  }
  return resolvedRel;
}

/**
 * Validates both the lexical `relPath` and its symlink-resolved destination inside `rootDir`
 * against the reserved restore-path policy and (when `executable: true`) the skill-directory
 * executable allowlist. Throws a descriptive Error if either check fails.
 */
export function assertSafeWorkspaceDestination(
  rootDir: string,
  relPath: string,
  options?: SafeWorkspaceDestinationOptions,
): string {
  const action = options?.action ?? "write";
  const normalizedRel = normalizeBundleRelativePath(relPath);
  const lexicalReason = getReservedRestorePathReason(normalizedRel);
  if (lexicalReason) {
    throw new Error(`Refusing to ${action} reserved path "${normalizedRel}": ${lexicalReason}.`);
  }
  if (options?.executable && !isAllowedExecutableWorkspacePath(normalizedRel)) {
    throw new Error(
      `Refusing to ${action} executable file "${normalizedRel}": executable files are only permitted inside skills/ or .agents/skills/.`,
    );
  }

  const resolvedRel = resolveWorkspaceDestination(rootDir, normalizedRel, {
    followLeaf: options?.followLeaf,
  });
  const resolvedReason = getReservedRestorePathReason(resolvedRel);
  if (resolvedReason) {
    throw new Error(
      `Refusing to ${action} path "${normalizedRel}" (resolves to reserved path "${resolvedRel}"): ${resolvedReason}.`,
    );
  }
  if (options?.executable && !isAllowedExecutableWorkspacePath(resolvedRel)) {
    throw new Error(
      `Refusing to ${action} executable file "${normalizedRel}" (resolves to "${resolvedRel}"): executable files are only permitted inside skills/ or .agents/skills/.`,
    );
  }

  return resolvedRel;
}
