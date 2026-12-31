import {
  assertPathInsideRoot,
  buildMoveList,
  BundleReader,
  createMigrationReport,
  describeNameClashes,
  findNameClashes,
  hardLinkWarnings,
  isOpenClawJobsFile,
  isUnsafeRelativePath,
  listDirEntries,
  MEMORY_SLUG_DETAIL,
  NameClashError,
  nonUtf8Detail,
  normalizeBundleRelativePath,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  NumberedNames,
  readOpenClawJobs,
  realPathText,
  resolveJobsStatus,
  runPlanner,
  runPlannerSync,
  settingItems,
  streamZip,
  unusualNameDetail,
  verifyBundleManifest,
  verifyBundlePayload,
  withoutUntrustedFiles,
  WriteLedger,
  writeFileAtomicFromChunks,
  writeFileInsideRoot,
  type BundleFileEntry,
  type BundleManifest,
  type BundlePayload,
  type BundleReadOptions,
  type BundleSource,
  type CollectedCandidateFile,
  type CollectionResult,
  type DiskNameCheck,
  type FilePlanner,
  type MigrationCompatibilityReport,
  type MigrationMappingItem,
  type MoveCounts,
  type MoveFileFact,
  type MoveItem,
  type MoveList,
  type MoveReason,
  type SkippedEntry,
  type UnrestorableEntry,
  type ZipStreamEntry,
} from "@arbory/core";
import { isHardBlockedFilePath, isVerifiedBinaryRasterImage, scanTextForSecrets, type SecretFinding } from "@arbory/scanner";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { BorderScan } from "./border-scan.js";
import { checkPackLink, lookupPackPath } from "./pack-files.js";

// Constants from block/buzz `crates/buzz-persona/src/persona.rs`, `docs/nips/NIP-AP.md` & `docs/nips/NIP-AE.md`
export const BUZZ_MAX_FRONTMATTER_BYTES = 1_048_576;
export const BUZZ_MAX_BODY_BYTES = 262_144;
export const BUZZ_MAX_PERSONA_NAME_BYTES = 64;
export const NIP_AE_MAX_BODY_BYTES = 65_535;
export const NIP_AP_MAX_BODY_BYTES = 65_535;
export const NIP_AE_MAX_SLUG_BYTES = 255;
export const NIP_AE_KIND = 30174;
export const NIP_AP_KIND = 30175;

export const NIP_AP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const BUZZ_PERSONA_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const NIP_AE_MEM_SLUG_RE = /^mem\/[a-z0-9][a-z0-9_-]{0,63}(\/[a-z0-9][a-z0-9_-]{0,63})*$/;
export const HEX_64_RE = /^[0-9a-f]{64}$/;

const ALLOWED_HOOK_NAMES = new Set(["on_start", "on_stop", "on_message"]);
const ALLOWED_RESPOND_TO_KEYS = new Set(["mentions", "keywords", "all_messages"]);
const PERSONA_BODY_WRAPPER_OVERHEAD_BYTES = 2; // leading "\n" + trailing "\n" after closing "---\n"
// A split memory file of up to this `length` is also scanned as one text. The limit keeps one scan step bounded.
const FULL_SCAN_MAX_CHARS = 256 * 1024;

// Allowed keys in Buzz `.persona.md` frontmatter (`#[serde(deny_unknown_fields)]`)
const ALLOWED_PERSONA_FRONTMATTER_KEYS = new Set([
  "name",
  "display_name",
  "avatar",
  "description",
  "version",
  "author",
  "skills",
  "mcp_servers",
  "subscribe",
  "triggers",
  "respond_to",
  "model",
  "runtime",
  "temperature",
  "max_context_tokens",
  "thread_replies",
  "broadcast_replies",
  "hooks",
]);

export interface BuzzRespondTo {
  mentions?: boolean;
  keywords?: string[];
  all_messages?: boolean;
}

export interface BuzzHooks {
  on_start?: string;
  on_stop?: string;
  on_message?: string;
}

export interface BuzzSafeMcpServer {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  transport?: string;
  type?: string;
}

export interface BuzzMcpServerInput extends BuzzSafeMcpServer {
  env?: Record<string, string>;
  env_vars?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface BuzzPackManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  license?: string;
  personas: string[];
  pack_instructions?: string;
  hooks_config?: string;
  mcp_config?: string;
  defaults?: {
    model?: string;
    temperature?: number;
    max_context_tokens?: number;
    subscribe?: string[];
    triggers?: BuzzRespondTo;
    respond_to?: BuzzRespondTo;
    thread_replies?: boolean;
    broadcast_replies?: boolean;
  };
}

export interface BuzzPersonaFrontmatter {
  name: string;
  display_name: string;
  description: string;
  avatar?: string;
  version?: string;
  author?: string;
  skills?: string[];
  mcp_servers?: BuzzMcpServerInput[];
  subscribe?: string[];
  triggers?: BuzzRespondTo;
  respond_to?: BuzzRespondTo;
  model?: string;
  runtime?: string;
  temperature?: number;
  max_context_tokens?: number;
  thread_replies?: boolean;
  broadcast_replies?: boolean;
  hooks?: BuzzHooks;
}

export interface NipApPersonaContent {
  display_name: string;
  system_prompt: string | null;
  acp_command?: string | null;
  avatar_url?: string | null;
  runtime?: string | null;
  model?: string | null;
  provider?: string | null;
  name_pool?: string[];
  respond_to?: "anyone" | "owner-only" | "allowlist" | string | null;
  respond_to_allowlist?: string[];
  parallelism?: number | null;
  session_policy?: "channel" | "thread";
}

export interface BuzzAgentMetadataExtension {
  buzz_persona_config?: Partial<BuzzPersonaFrontmatter>;
  buzz_nip_ap?: Omit<NipApPersonaContent, "display_name" | "system_prompt">;
  buzz_mcp_servers?: BuzzSafeMcpServer[];
  mcp_servers?: BuzzMcpServerInput[];
}

export interface NipApUnsignedEvent {
  kind: typeof NIP_AP_KIND;
  created_at: number;
  tags: string[][];
  content: string;
}

export type NipAeEngramBody =
  | { slug: "core"; profile: string }
  | { slug: string; value: string | null };

export function toBuzzSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64);
  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) return `agent-${cleaned || "default"}`.slice(0, 64);
  return cleaned;
}

export function toBuzzSkillSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, BUZZ_MAX_PERSONA_NAME_BYTES)
    .replace(/^[-_]+|[-_]+$/g, "");
  if (cleaned && /^[a-z0-9]/.test(cleaned) && /[a-z0-9]/.test(cleaned)) {
    return cleaned;
  }
  const hash = createHash("sha256").update(raw || "skill").digest("hex").slice(0, 8);
  return `skill-${hash}`;
}

function allocateUniqueBuzzSkillSlug(
  baseSlug: string,
  usedSlugs: Set<string>,
  numbered: NumberedNames,
): { slug: string; disambiguated: boolean } {
  if (!usedSlugs.has(baseSlug)) {
    usedSlugs.add(baseSlug);
    return { slug: baseSlug, disambiguated: false };
  }
  const familyOf = (digits: number): string => {
    const maxPrefixLen = Math.max(1, BUZZ_MAX_PERSONA_NAME_BYTES - (digits + 1));
    const prefix = baseSlug.slice(0, maxPrefixLen).replace(/[-_]+$/g, "");
    return `${prefix || "skill"}-`;
  };
  let chosen = "";
  numbered.firstFree(familyOf, (n, family) => {
    const candidate = `${family}${n}`;
    if (usedSlugs.has(candidate) || !BUZZ_PERSONA_NAME_RE.test(candidate)) return false;
    chosen = candidate;
    return true;
  });
  usedSlugs.add(chosen);
  return { slug: chosen, disambiguated: true };
}

export function isValidNipAeMemSlug(slug: string): boolean {
  return (
    typeof slug === "string" &&
    Buffer.byteLength(slug, "utf8") <= NIP_AE_MAX_SLUG_BYTES &&
    NIP_AE_MEM_SLUG_RE.test(slug)
  );
}

export function isValidNipAeSlug(slug: string): boolean {
  return slug === "core" || isValidNipAeMemSlug(slug);
}

const HIDDEN_SOURCE_PATH = "(path not shown: it looks like a secret)";
const KNOWN_NIP_AP_KEYS = new Set([
  "display_name", "system_prompt", "acp_command", "avatar_url", "runtime", "model",
  "provider", "name_pool", "respond_to", "respond_to_allowlist", "parallelism", "session_policy",
]);

/**
 * Thrown when the secret scan stops a Buzz copy. Holds rule names and file paths, never the secret
 * or text around it. `source_paths` are the `runtime_path` values of the files that the refused text
 * comes from; it is empty when the text comes from the agent profile and not from a file.
 */
export class SecretFoundError extends Error {
  readonly code = "SECRET_FOUND";
  readonly rule_ids: readonly string[];
  readonly source_paths: readonly string[];

  constructor(findings: readonly Pick<SecretFinding, "rule_id" | "path" | "line">[], sources: readonly string[]) {
    const summary = [...new Set(findings.map((f) => `${f.rule_id} (${f.path}:${f.line})`))].join(", ");
    const safeSources = [...new Set(sources.map((p) => (
      scanTextForSecrets("source-path", p).length > 0 ? HIDDEN_SOURCE_PATH : p
    )))];
    const where = safeSources.length > 0
      ? `Source file(s): ${safeSources.join(", ")}.`
      : "Not from a file: check the agent profile (name, description, settings).";
    super(`Refusing to process Buzz payload containing detected secret(s): ${summary}. ${where}`);
    this.name = "SecretFoundError";
    this.rule_ids = [...new Set(findings.map((f) => f.rule_id))];
    this.source_paths = safeSources;
  }
}

interface SecretPiece { text: string; path?: string }
interface SourceMark { start: number; path?: string }

/** The files behind a refused text: only the pieces that hold a secret alone, when there are any. */
function secretSources(pieces: readonly SecretPiece[]): string[] {
  const alone = pieces.filter((p) => scanTextForSecrets("piece", p.text).length > 0);
  return (alone.length > 0 ? alone : pieces).flatMap((p) => p.path ?? []);
}

/** Cuts a joined text at its marks. Files that a size limit cut off are not in it. */
function piecesOf(text: string, marks: readonly SourceMark[]): SecretPiece[] {
  return marks
    .map((m, i) => ({ path: m.path, text: text.slice(m.start, marks[i + 1]?.start) }))
    .filter((p) => p.text.length > 0);
}

/**
 * Scans UTF-8 text via `@arbory/scanner` and throws a sanitized error
 * (containing only rule IDs, locations, and source paths, never secret values) if any secret is found.
 */
export function assertNoSecrets(label: string, text: string, sources: () => readonly string[] = () => []): void {
  const findings = scanTextForSecrets(label, text);
  if (findings.length > 0) {
    throw new SecretFoundError(findings, sources());
  }
}

/**
 * Recursively scans decoded JSON/object values (every string and object key) for secrets,
 * catching patterns that JSON escaping (such as `\nghp_...`) would otherwise mask.
 */
export function assertNoSecretsInValue(
  label: string, value: unknown, sources: () => readonly string[] = () => [],
): void {
  if (typeof value === "string") {
    assertNoSecrets(label, value, sources);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoSecretsInValue(`${label}[${i}]`, value[i], sources);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      assertNoSecrets(`${label}.[redacted-key]`, key, sources);
      assertNoSecretsInValue(`${label}.${KNOWN_NIP_AP_KEYS.has(key) ? key : "[key]"}`, val, sources);
    }
  }
}

export function normalizePackRelativePath(raw: string): string {
  return raw.trim().replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

const SECRET_URL_PATH_PRECEDING_RE = /^(?:tokens?|keys?|secrets?|auth|webhooks?)$/i;
const GENERIC_TOKEN_URL_PATH_PRECEDING_RE = /^(?:s|sse|mcp)$/i;
const BENIGN_MCP_ROUTE_SEGMENTS_RE =
  /^(?:s|sse|mcp|tokens?|keys?|secrets?|auth|webhooks?|v\d+|api|rpc|jsonrpc|messages?|events?|stream|health|status|ping|info|docs|oauth|callback|session|connect|register)$/i;

function isSecretUrlPathSegment(seg: string, prevOriginalSeg: string): boolean {
  if (!seg || seg === "[REDACTED]") return false;
  let decoded = seg;
  try {
    decoded = decodeURIComponent(seg);
  } catch {
    // Keep raw segment if percent-encoding is malformed
  }
  if (decoded === "[REDACTED]") return false;
  if (prevOriginalSeg && SECRET_URL_PATH_PRECEDING_RE.test(prevOriginalSeg)) {
    return true;
  }
  if (
    prevOriginalSeg &&
    GENERIC_TOKEN_URL_PATH_PRECEDING_RE.test(prevOriginalSeg) &&
    !BENIGN_MCP_ROUTE_SEGMENTS_RE.test(decoded)
  ) {
    return true;
  }
  if (scanTextForSecrets("url-path", decoded).length > 0) {
    return true;
  }
  if (decoded.length >= 16 && /^[A-Za-z0-9._~+=-]+$/.test(decoded)) {
    const hasDigit = /\d/.test(decoded);
    const hasUpper = /[A-Z]/.test(decoded);
    const hasLower = /[a-z]/.test(decoded);
    const digitCount = (decoded.match(/\d/g) ?? []).length;
    if (/^[0-9a-f]{16,}$/i.test(decoded) && hasDigit && (hasLower || hasUpper)) {
      return true;
    }
    if ((hasUpper && hasLower) || (hasUpper && hasDigit)) {
      return true;
    }
    if (
      (hasLower || hasUpper) &&
      digitCount >= 2 &&
      (!decoded.includes("-") || decoded.split("-").some((part) => part.length >= 12 && /\d/.test(part) && /[a-z]/i.test(part)))
    ) {
      return true;
    }
  }
  return false;
}

function sanitizeUrlPathSegments(pathname: string): { pathname: string; redacted: boolean } {
  const parts = pathname.split("/");
  let redacted = false;
  let prevOriginal = "";
  const cleaned = parts.map((seg) => {
    const hit = isSecretUrlPathSegment(seg, prevOriginal);
    prevOriginal = seg;
    if (hit) {
      redacted = true;
      return "[REDACTED]";
    }
    return seg;
  });
  return { pathname: cleaned.join("/"), redacted };
}

function sanitizeUrlNoSecrets(rawUrl: string): { sanitized: string; stripped: boolean } {
  try {
    const parsed = new URL(rawUrl);
    const hadAuthOrQueryOrHash = Boolean(parsed.username || parsed.password || parsed.search || parsed.hash);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const { pathname: cleanPath, redacted: pathRedacted } = sanitizeUrlPathSegments(parsed.pathname);
    if (pathRedacted) {
      parsed.pathname = cleanPath;
    }
    return { sanitized: parsed.toString(), stripped: hadAuthOrQueryOrHash || pathRedacted };
  } catch {
    const hadQueryOrHash = /[?#]/.test(rawUrl);
    const withoutQueryOrHash = rawUrl.replace(/[?#][\s\S]*$/, "");
    const { pathname: cleanPath, redacted: pathRedacted } = sanitizeUrlPathSegments(withoutQueryOrHash);
    return { sanitized: cleanPath, stripped: hadQueryOrHash || pathRedacted };
  }
}

const SENSITIVE_CLI_FLAG_OR_KEY_RE = /(?:token|key|secret|pass|pwd|auth|header|bearer|cred|cookie|sig)/i;
const NUMERIC_PORT_RE = /^\d{1,5}$/;
const URL_TOKEN_RE = /^(?:https?|wss?):\/\//i;

function isSensitiveCliFlag(flag: string): boolean {
  if (/\s/.test(flag)) return false;
  if (flag === "-H") return true;
  if (!flag.startsWith("-") || flag === "-" || flag === "--" || flag.includes("=")) return false;
  const normalized = flag.replace(/^-+/, "").toLowerCase();
  return SENSITIVE_CLI_FLAG_OR_KEY_RE.test(normalized);
}

function isLikelyCredentialValue(value: string): boolean {
  if (!value || value === "[REDACTED]") return false;
  if (scanTextForSecrets("cli-user", value).length > 0) return true;
  if (value.length >= 16 && /^[A-Za-z0-9._~+/=-]+$/.test(value)) {
    const hasDigit = /\d/.test(value);
    const hasUpper = /[A-Z]/.test(value);
    const hasLower = /[a-z]/.test(value);
    const digitCount = (value.match(/\d/g) ?? []).length;
    if ((hasUpper && hasLower) || (hasUpper && hasDigit) || (hasLower && digitCount >= 2)) {
      return true;
    }
  }
  if (value.length >= 8 && /[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value)) {
    return true;
  }
  return false;
}

function redactUserFlagValue(value: string): { sanitized: string; redacted: boolean } {
  const colonIdx = value.indexOf(":");
  if (colonIdx !== -1) {
    const beforeColon = value.slice(0, colonIdx);
    const afterColon = value.slice(colonIdx + 1);
    const cleanBefore = isLikelyCredentialValue(beforeColon) ? "[REDACTED]" : beforeColon;
    const beforeChanged = cleanBefore !== beforeColon;
    if (afterColon === "") {
      return beforeChanged
        ? { sanitized: `${cleanBefore}:`, redacted: true }
        : { sanitized: value, redacted: false };
    }
    if (afterColon === "[REDACTED]") {
      return beforeChanged
        ? { sanitized: `${cleanBefore}:[REDACTED]`, redacted: true }
        : { sanitized: value, redacted: false };
    }
    return { sanitized: `${cleanBefore}:[REDACTED]`, redacted: true };
  }
  if (isLikelyCredentialValue(value)) {
    return { sanitized: "[REDACTED]", redacted: true };
  }
  return { sanitized: value, redacted: false };
}

interface ShellToken {
  start: number;
  end: number;
  value: string;
  quote: "'" | '"' | null;
  isOperator: boolean;
}

function tokenizeShellCommand(cmd: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  const n = cmd.length;

  while (i < n) {
    while (i < n && /\s/.test(cmd[i]!)) {
      i++;
    }
    if (i >= n) break;

    if (cmd.startsWith("&&", i) || cmd.startsWith("||", i)) {
      tokens.push({ start: i, end: i + 2, value: cmd.slice(i, i + 2), quote: null, isOperator: true });
      i += 2;
      continue;
    }
    if (cmd[i] === ";" || cmd[i] === "|" || cmd[i] === "&") {
      tokens.push({ start: i, end: i + 1, value: cmd[i]!, quote: null, isOperator: true });
      i += 1;
      continue;
    }

    const start = i;
    let value = "";
    const quote: "'" | '"' | null = cmd[i] === "'" ? "'" : cmd[i] === '"' ? '"' : null;
    let inSingle = false;
    let inDouble = false;

    while (i < n) {
      const ch = cmd[i]!;
      if (inSingle) {
        if (ch === "'") {
          inSingle = false;
          i++;
        } else {
          value += ch;
          i++;
        }
      } else if (inDouble) {
        if (ch === '"') {
          inDouble = false;
          i++;
        } else if (ch === "\\" && i + 1 < n) {
          const next = cmd[i + 1]!;
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            value += next;
            i += 2;
          } else {
            value += ch;
            i++;
          }
        } else {
          value += ch;
          i++;
        }
      } else {
        if (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&") {
          break;
        }
        if (ch === "'") {
          inSingle = true;
          i++;
        } else if (ch === '"') {
          inDouble = true;
          i++;
        } else if (ch === "\\" && i + 1 < n) {
          value += cmd[i + 1]!;
          i += 2;
        } else {
          value += ch;
          i++;
        }
      }
    }

    tokens.push({ start, end: i, value, quote, isOperator: false });
  }

  return tokens;
}

function formatShellReplacement(value: string, originalQuote: "'" | '"' | null): string {
  if (!/\s|["'\\;&|]/.test(value)) {
    return value;
  }
  if (originalQuote === "'" && !value.includes("'")) {
    return `'${value}'`;
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function sanitizeCommandString(cmd: string, depth = 0): { sanitized: string; redacted: boolean } {
  if (depth > 4) {
    return { sanitized: cmd, redacted: false };
  }
  const tokens = tokenizeShellCommand(cmd);
  if (tokens.length === 0) {
    return { sanitized: cmd, redacted: false };
  }

  const sanitizedValues: string[] = new Array(tokens.length);
  let anyRedacted = false;

  let segStart = 0;
  while (segStart < tokens.length) {
    if (tokens[segStart]!.isOperator) {
      sanitizedValues[segStart] = tokens[segStart]!.value;
      segStart++;
      continue;
    }
    let segEnd = segStart;
    while (segEnd < tokens.length && !tokens[segEnd]!.isOperator) {
      segEnd++;
    }
    const segArgs = tokens.slice(segStart, segEnd).map((t) => t.value);
    const { args: cleanSeg, redacted } = sanitizeMcpArgs(segArgs, depth + 1);
    if (redacted) anyRedacted = true;
    for (let k = 0; k < cleanSeg.length; k++) {
      sanitizedValues[segStart + k] = cleanSeg[k]!;
    }
    segStart = segEnd;
  }

  if (!anyRedacted) {
    return { sanitized: cmd, redacted: false };
  }

  let out = "";
  let cursor = 0;
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const newVal = sanitizedValues[idx]!;
    if (newVal !== tok.value) {
      out += cmd.slice(cursor, tok.start) + formatShellReplacement(newVal, tok.quote);
      cursor = tok.end;
    }
  }
  out += cmd.slice(cursor);
  return { sanitized: out, redacted: true };
}

function sanitizeMcpArgs(rawArgs: string[], depth = 0): { args: string[]; redacted: boolean } {
  const sanitized: string[] = [];
  let redacted = false;
  let sawCurlCommand = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (/(?:^|\/)curl$/i.test(arg)) {
      sawCurlCommand = true;
    }
    const eqIdx = arg.indexOf("=");
    const firstWs = arg.search(/\s/);
    const isAttachedShortP = arg.startsWith("-p") && arg.length > 2 && arg[2] !== "=";
    const isAttachedShortU = arg.startsWith("-u") && arg.length > 2 && arg[2] !== "=";

    if (eqIdx > 0 && (firstWs === -1 || eqIdx < firstWs) && !URL_TOKEN_RE.test(arg) && !isAttachedShortP && !isAttachedShortU) {
      const prefix = arg.slice(0, eqIdx);
      const rest = arg.slice(eqIdx + 1);

      if (prefix === "-p") {
        if (NUMERIC_PORT_RE.test(rest) || rest === "[REDACTED]") {
          sanitized.push(arg);
        } else {
          sanitized.push("-p=[REDACTED]");
          redacted = true;
        }
        continue;
      }

      if (prefix === "-u" || prefix.toLowerCase() === "--user") {
        const { sanitized: cleanUser, redacted: userRedacted } = redactUserFlagValue(rest);
        if (userRedacted) {
          sanitized.push(`${prefix}=${cleanUser}`);
          redacted = true;
        } else {
          sanitized.push(arg);
        }
        continue;
      }

      if (isSensitiveCliFlag(prefix)) {
        sanitized.push(`${prefix}=[REDACTED]`);
        redacted = true;
        continue;
      }

      if ((prefix.toLowerCase() === "--env" || prefix === "-e") && rest.includes("=")) {
        const innerEq = rest.indexOf("=");
        const innerKey = rest.slice(0, innerEq);
        const innerVal = rest.slice(innerEq + 1);
        if (innerKey && SENSITIVE_CLI_FLAG_OR_KEY_RE.test(innerKey)) {
          sanitized.push(`${prefix}=${innerKey}=[REDACTED]`);
          redacted = true;
          continue;
        }
        if (firstWs === -1 && URL_TOKEN_RE.test(innerVal)) {
          const { sanitized: cleanUrl, stripped } = sanitizeUrlNoSecrets(innerVal);
          if (stripped) {
            sanitized.push(`${prefix}=${innerKey}=${cleanUrl}`);
            redacted = true;
            continue;
          }
        }
      }

      if (!prefix.startsWith("-") && SENSITIVE_CLI_FLAG_OR_KEY_RE.test(prefix)) {
        const hasNestedCommandAssignOrFlag =
          firstWs !== -1 && (/(?:^|\s)--?[a-zA-Z]/.test(rest) || /(?:^|\s)[A-Za-z_][A-Za-z0-9_]*=/.test(rest));
        if (!hasNestedCommandAssignOrFlag) {
          sanitized.push(`${prefix}=[REDACTED]`);
          redacted = true;
          continue;
        }
      }

      if (firstWs === -1 && URL_TOKEN_RE.test(rest)) {
        const { sanitized: cleanUrl, stripped } = sanitizeUrlNoSecrets(rest);
        if (stripped) {
          sanitized.push(`${prefix}=${cleanUrl}`);
          redacted = true;
          continue;
        }
      }

      if (prefix.startsWith("-") && firstWs !== -1 && depth <= 4) {
        const { sanitized: cleanRest, redacted: restRedacted } = sanitizeCommandString(rest, depth);
        if (restRedacted) {
          sanitized.push(`${prefix}=${cleanRest}`);
          redacted = true;
          continue;
        }
      }
    }

    // Handle whitespace-containing arguments BEFORE bare flags so single-arg flags like
    // "--token Zq7hunter2Pw" or "--password secret" are tokenized instead of treated as bare flags.
    if (firstWs !== -1 && depth <= 4) {
      const { sanitized: cleanArg, redacted: argRedacted } = sanitizeCommandString(arg, depth);
      if (argRedacted) {
        sanitized.push(cleanArg);
        redacted = true;
        continue;
      }
    }

    if (firstWs === -1 && URL_TOKEN_RE.test(arg)) {
      const { sanitized: cleanUrl, stripped } = sanitizeUrlNoSecrets(arg);
      if (stripped) {
        sanitized.push(cleanUrl);
        redacted = true;
        continue;
      }
    }

    if (arg === "-p") {
      sanitized.push(arg);
      if (i + 1 < rawArgs.length) {
        const nextArg = rawArgs[i + 1]!;
        if (NUMERIC_PORT_RE.test(nextArg) || nextArg === "[REDACTED]") {
          sanitized.push(nextArg);
        } else {
          sanitized.push("[REDACTED]");
          redacted = true;
        }
        i++;
      }
      continue;
    }

    if (firstWs === -1 && isAttachedShortP) {
      const rest = arg.slice(2);
      if (NUMERIC_PORT_RE.test(rest) || rest === "[REDACTED]") {
        sanitized.push(arg);
      } else {
        sanitized.push("-p[REDACTED]");
        redacted = true;
      }
      continue;
    }

    if (arg === "-u" || arg === "--user") {
      sanitized.push(arg);
      if (i + 1 < rawArgs.length) {
        const nextArg = rawArgs[i + 1]!;
        const { sanitized: cleanUser, redacted: userRedacted } = redactUserFlagValue(nextArg);
        // `curl-basic-auth` in @arbory/scanner treats `curl -u user:[REDACTED]` as non-placeholder
        // because `[...]` is not in PLACEHOLDER_WORD_RE; collapse to `[REDACTED]` when `curl` precedes it.
        sanitized.push(userRedacted && sawCurlCommand ? "[REDACTED]" : cleanUser);
        if (userRedacted) {
          redacted = true;
        }
        i++;
      }
      continue;
    }

    if (firstWs === -1 && isAttachedShortU) {
      const rest = arg.slice(2);
      const { sanitized: cleanUser, redacted: userRedacted } = redactUserFlagValue(rest);
      if (userRedacted) {
        sanitized.push(`-u${cleanUser}`);
        redacted = true;
      } else {
        sanitized.push(arg);
      }
      continue;
    }

    if (isSensitiveCliFlag(arg)) {
      sanitized.push(arg);
      if (i + 1 < rawArgs.length) {
        sanitized.push("[REDACTED]");
        redacted = true;
        i++;
      }
      continue;
    }

    sanitized.push(arg);
  }

  return { args: sanitized, redacted };
}

const SECRET_MCP_FIELD_NAMES = new Set([
  "env",
  "env_vars",
  "headers",
  "secret",
  "secrets",
  "token",
  "api_key",
  "apikey",
  "password",
  "passwd",
  "authorization",
]);

function sanitizeMcpServerConfig(
  raw: unknown,
  fallbackName?: string,
): { safe: BuzzSafeMcpServer | null; strippedFields: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { safe: null, strippedFields: [] };
  }
  const obj = raw as Record<string, unknown>;
  const name =
    typeof obj.name === "string" && obj.name.trim()
      ? obj.name.trim()
      : fallbackName?.trim() || "";
  if (!name) {
    return { safe: null, strippedFields: [] };
  }

  const strippedFields: string[] = [];
  for (const key of Object.keys(obj)) {
    if (SECRET_MCP_FIELD_NAMES.has(key.toLowerCase())) {
      const val = obj[key];
      if (val !== undefined && val !== null && (typeof val !== "object" || Object.keys(val as object).length > 0)) {
        strippedFields.push(key);
      }
    }
  }

  const safe: BuzzSafeMcpServer = { name };
  if (typeof obj.command === "string" && obj.command.trim()) {
    const { sanitized: cleanCommand, redacted } = sanitizeCommandString(obj.command);
    safe.command = cleanCommand;
    if (redacted) {
      strippedFields.push("command");
    }
  }
  if (Array.isArray(obj.args) && obj.args.every((a) => typeof a === "string")) {
    const { args: cleanArgs, redacted } = sanitizeMcpArgs(obj.args);
    safe.args = cleanArgs;
    if (redacted) {
      strippedFields.push("args");
    }
  }
  if (typeof obj.url === "string" && obj.url.trim()) {
    const { sanitized, stripped } = sanitizeUrlNoSecrets(obj.url.trim());
    safe.url = sanitized;
    if (stripped) {
      strippedFields.push("url");
    }
  }
  if (typeof obj.transport === "string" && obj.transport.trim()) {
    safe.transport = obj.transport.trim();
  }
  if (typeof obj.type === "string" && obj.type.trim()) {
    safe.type = obj.type.trim();
  }
  return { safe, strippedFields };
}

export function validateNipApContentObject(
  obj: unknown,
  context: string,
  options?: { requireNonEmptyPrompt?: boolean },
): NipApPersonaContent {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error(`Invalid ${context}: expected JSON object.`);
  }
  const rec = obj as Record<string, unknown>;
  if ("env_vars" in rec && rec.env_vars !== undefined) {
    throw new Error("NIP-AP prohibited field `env_vars` detected; refusing to process secrets in public persona.");
  }
  if (typeof rec.display_name !== "string" || !rec.display_name.trim()) {
    throw new Error(`Invalid ${context}: display_name must be a non-empty string.`);
  }
  if (options?.requireNonEmptyPrompt) {
    if (typeof rec.system_prompt !== "string" || !rec.system_prompt.trim()) {
      throw new Error(`Invalid ${context}: system_prompt must be a non-empty string.`);
    }
  } else if (
    rec.system_prompt !== undefined &&
    rec.system_prompt !== null &&
    typeof rec.system_prompt !== "string"
  ) {
    throw new Error(`Invalid ${context}: system_prompt must be string or null.`);
  }

  const optionalNullableStrings = ["acp_command", "avatar_url", "runtime", "model", "provider"] as const;
  for (const field of optionalNullableStrings) {
    const v = rec[field];
    if (v !== undefined && v !== null && typeof v !== "string") {
      throw new Error(`Invalid ${context}: ${field} must be string or null.`);
    }
  }
  if (rec.name_pool !== undefined) {
    if (!Array.isArray(rec.name_pool) || !rec.name_pool.every((x) => typeof x === "string")) {
      throw new Error(`Invalid ${context}: name_pool must be an array of strings.`);
    }
  }
  if (rec.respond_to !== undefined && rec.respond_to !== null) {
    if (rec.respond_to !== "anyone" && rec.respond_to !== "owner-only" && rec.respond_to !== "allowlist") {
      throw new Error(`Invalid ${context}: respond_to must be "anyone", "owner-only", "allowlist", or null.`);
    }
  }
  if (rec.respond_to_allowlist !== undefined) {
    if (
      !Array.isArray(rec.respond_to_allowlist) ||
      !rec.respond_to_allowlist.every((x) => typeof x === "string" && HEX_64_RE.test(x))
    ) {
      throw new Error(`Invalid ${context}: respond_to_allowlist must be an array of 64-char lowercase hex pubkeys.`);
    }
  }
  if (rec.parallelism !== undefined && rec.parallelism !== null) {
    if (typeof rec.parallelism !== "number" || !Number.isInteger(rec.parallelism) || rec.parallelism < 0) {
      throw new Error(`Invalid ${context}: parallelism must be a non-negative integer or null.`);
    }
  }
  if (rec.session_policy !== undefined && rec.session_policy !== null) {
    if (rec.session_policy !== "channel" && rec.session_policy !== "thread") {
      throw new Error(`Invalid ${context}: session_policy must be "channel" or "thread".`);
    }
  }

  return {
    display_name: rec.display_name,
    system_prompt: (rec.system_prompt as string | null | undefined) ?? null,
    ...(rec.acp_command !== undefined ? { acp_command: rec.acp_command as string | null } : {}),
    ...(rec.avatar_url !== undefined ? { avatar_url: rec.avatar_url as string | null } : {}),
    ...(rec.runtime !== undefined ? { runtime: rec.runtime as string | null } : {}),
    ...(rec.model !== undefined ? { model: rec.model as string | null } : {}),
    ...(rec.provider !== undefined ? { provider: rec.provider as string | null } : {}),
    ...(rec.name_pool !== undefined ? { name_pool: [...(rec.name_pool as string[])] } : {}),
    ...(rec.respond_to !== undefined ? { respond_to: rec.respond_to as NipApPersonaContent["respond_to"] } : {}),
    ...(rec.respond_to_allowlist !== undefined
      ? { respond_to_allowlist: [...(rec.respond_to_allowlist as string[])] }
      : {}),
    ...(rec.parallelism !== undefined ? { parallelism: rec.parallelism as number | null } : {}),
    ...(rec.session_policy !== undefined && rec.session_policy !== null
      ? { session_policy: rec.session_policy as "channel" | "thread" }
      : {}),
  };
}

export function toNipAeMemSlug(raw: string): string {
  const normalized = raw
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/^(?:mem|memory)\//i, "");
  const rawSegs = normalized.split("/").filter(Boolean);
  const segments = rawSegs
    .map((seg, idx) => {
      const withoutExt = idx === rawSegs.length - 1 ? seg.replace(/\.md$/i, "") : seg;
      return withoutExt
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^[-_]+|[-_]+$/g, "")
        .slice(0, 63);
    })
    .filter(Boolean)
    .map((seg) => (/^[a-z0-9]/.test(seg) ? seg : `m-${seg}`.slice(0, 63)));
  const slug = `mem/${segments.length > 0 ? segments.join("/") : "notes"}`;
  return slug.slice(0, NIP_AE_MAX_SLUG_BYTES).replace(/\/+$/, "");
}

function makeUniqueEngramSlug(
  candidate: string,
  usedSlugs: Set<string>,
  numbered: NumberedNames,
): { slug: string; collided: boolean } {
  const validCandidate = isValidNipAeMemSlug(candidate) ? candidate : toNipAeMemSlug(candidate);
  if (!usedSlugs.has(validCandidate)) {
    usedSlugs.add(validCandidate);
    return { slug: validCandidate, collided: false };
  }

  const parts = validCandidate.split("/");
  const lastSeg = parts.pop() || "notes";
  const prefix = parts.join("/") || "mem";
  const familyOf = (digits: number): string => {
    const suffixLen = digits + 1;
    const maxLastLen = Math.max(1, Math.min(64 - suffixLen, NIP_AE_MAX_SLUG_BYTES - prefix.length - 1 - suffixLen));
    const trimmedPrefix =
      prefix.length + 1 + 1 + suffixLen <= NIP_AE_MAX_SLUG_BYTES
        ? prefix
        : prefix.slice(0, NIP_AE_MAX_SLUG_BYTES - 2 - suffixLen).replace(/\/+$/, "");
    const baseSeg = lastSeg.slice(0, maxLastLen).replace(/[-_]+$/, "") || "m";
    return `${trimmedPrefix}/${baseSeg}-`;
  };
  let chosen = "";
  numbered.firstFree(familyOf, (k, family) => {
    const next = `${family}${k}`;
    if (usedSlugs.has(next) || !isValidNipAeMemSlug(next)) return false;
    chosen = next;
    return true;
  });
  usedSlugs.add(chosen);
  return { slug: chosen, collided: true };
}

function makeChunkedMemSlug(
  baseSlug: string,
  part: number,
  usedSlugs: Set<string>,
  numbered: NumberedNames,
): string {
  const parts = baseSlug.split("/");
  const lastSeg = parts.pop() || "notes";
  let prefix = parts.join("/") || "mem";
  const suffix = `-p${part}`;
  if (prefix.length + 1 + 1 + suffix.length > NIP_AE_MAX_SLUG_BYTES) {
    prefix = prefix.slice(0, NIP_AE_MAX_SLUG_BYTES - 2 - suffix.length).replace(/\/+$/, "") || "mem";
  }
  const maxBaseLen = Math.max(1, Math.min(64 - suffix.length, NIP_AE_MAX_SLUG_BYTES - prefix.length - 1 - suffix.length));
  const baseSeg = lastSeg.slice(0, maxBaseLen).replace(/[-_]+$/, "") || "m";
  const candidate = `${prefix}/${baseSeg}${suffix}`;
  if (!usedSlugs.has(candidate) && isValidNipAeMemSlug(candidate)) {
    usedSlugs.add(candidate);
    return candidate;
  }
  const stemOf = (digits: number): string => {
    const extraSuffixLen = 1 + digits + suffix.length;
    let p = prefix;
    if (p.length + 1 + 1 + extraSuffixLen > NIP_AE_MAX_SLUG_BYTES) {
      p = p.slice(0, NIP_AE_MAX_SLUG_BYTES - 2 - extraSuffixLen).replace(/\/+$/, "") || "mem";
    }
    const maxLen = Math.max(1, Math.min(64 - extraSuffixLen, NIP_AE_MAX_SLUG_BYTES - p.length - 1 - extraSuffixLen));
    const b = lastSeg.slice(0, maxLen).replace(/[-_]+$/, "") || "m";
    return `${p}/${b}-`;
  };
  let chosen = "";
  numbered.firstFree(
    (digits) => `${stemOf(digits)}\0${suffix}`,
    (k, family) => {
      const stem = family.slice(0, -(suffix.length + 1));
      const disambiguated = `${stem}${k}${suffix}`;
      if (usedSlugs.has(disambiguated) || !isValidNipAeMemSlug(disambiguated)) return false;
      chosen = disambiguated;
      return true;
    },
  );
  usedSlugs.add(chosen);
  return chosen;
}

function parseYamlSafe(yamlText: string, context: string): unknown {
  try {
    return parseYaml(yamlText);
  } catch (err) {
    const line = (err as { linePos?: Array<{ line?: number }> })?.linePos?.[0]?.line;
    const loc = typeof line === "number" ? ` at line ${line}` : "";
    throw new Error(`Invalid ${context}: malformed YAML${loc}.`);
  }
}

function parseJsonSafe(jsonText: string, context: string): unknown {
  try {
    return JSON.parse(jsonText);
  } catch {
    throw new Error(`Invalid ${context}: malformed JSON.`);
  }
}

function utf8CodePointBytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3; // includes lone surrogates (encoded as U+FFFD)
  return 4;
}

function jsonEscapedCodePointUtf8Bytes(cp: number): number {
  if (cp === 0x22 || cp === 0x5c || cp === 0x08 || cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d) {
    return 2;
  }
  if (cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) {
    return 6; // \u00XX or \udXXX
  }
  return utf8CodePointBytes(cp);
}

function truncateUtf8ByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const b = utf8CodePointBytes(cp);
    if (bytes + b > maxBytes) {
      return text.slice(0, i);
    }
    bytes += b;
    i += step;
  }
  return text;
}

function fitJsonEscapedPrefix(
  text: string,
  startIdx: number,
  maxContentJsonBytes: number,
  allowEmpty: boolean,
): { endIdx: number; text: string; jsonBytes: number } {
  if (maxContentJsonBytes < 0) {
    throw new Error("JSON record overhead exceeds byte limit.");
  }
  let jsonBytes = 0;
  let i = startIdx;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const b = jsonEscapedCodePointUtf8Bytes(cp);
    if (jsonBytes + b > maxContentJsonBytes) break;
    jsonBytes += b;
    i += step;
  }
  if (!allowEmpty && i === startIdx && startIdx < text.length) {
    throw new Error("JSON record overhead exceeds byte limit.");
  }
  return { endIdx: i, text: text.slice(startIdx, i), jsonBytes };
}

function fitJsonRecordPrefix(
  text: string,
  startIdx: number,
  buildRecord: (value: string) => unknown,
  maxJsonBytes: number,
  allowEmpty = false,
): { endIdx: number; text: string } {
  const overhead = Buffer.byteLength(JSON.stringify(buildRecord("")), "utf8");
  const maxContentBytes = maxJsonBytes - overhead;
  if (maxContentBytes < 0) {
    throw new Error(`JSON record overhead exceeds ${maxJsonBytes}-byte limit.`);
  }
  const fitted = fitJsonEscapedPrefix(text, startIdx, maxContentBytes, true);
  if (!allowEmpty && fitted.endIdx === startIdx) {
    throw new Error(`JSON record overhead exceeds ${maxJsonBytes}-byte limit.`);
  }
  return { endIdx: fitted.endIdx, text: fitted.text };
}

export { truncateUtf8ByCodePoints as _truncateUtf8ByCodePoints, fitJsonRecordPrefix as _fitJsonRecordPrefix };

export function parseBuzzPersonaMd(content: string): { frontmatter: BuzzPersonaFrontmatter; prompt: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!m) {
    throw new Error("Invalid .persona.md: missing `---` YAML frontmatter delimiters.");
  }
  const fmRaw = m[1]!;
  const body = m[2] ?? "";
  if (Buffer.byteLength(fmRaw, "utf8") > BUZZ_MAX_FRONTMATTER_BYTES) {
    throw new Error(`Persona frontmatter exceeds ${BUZZ_MAX_FRONTMATTER_BYTES} bytes.`);
  }
  if (Buffer.byteLength(body, "utf8") > BUZZ_MAX_BODY_BYTES) {
    throw new Error(`Persona prompt body exceeds ${BUZZ_MAX_BODY_BYTES} bytes.`);
  }

  const parsed = parseYamlSafe(fmRaw, ".persona.md frontmatter") as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid .persona.md: frontmatter must be a YAML mapping.");
  }
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_PERSONA_FRONTMATTER_KEYS.has(key)) {
      throw new Error(`Unknown key "${key}" in .persona.md frontmatter (Buzz rejects unknown fields).`);
    }
  }
  const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
  const displayName = typeof parsed.display_name === "string" ? parsed.display_name.trim() : "";
  const description = typeof parsed.description === "string" ? parsed.description.trim() : "";
  if (!name || !displayName || !description) {
    throw new Error("Invalid .persona.md: name, display_name, and description are required non-empty strings.");
  }

  // Typed frontmatter checks matching upstream `buzz-persona` serde schema
  for (const strKey of ["avatar", "version", "author", "model", "runtime"] as const) {
    const v = parsed[strKey];
    if (v !== undefined && v !== null && typeof v !== "string") {
      throw new Error(`Invalid .persona.md: ${strKey} must be a string.`);
    }
  }
  for (const arrKey of ["skills", "subscribe"] as const) {
    const v = parsed[arrKey];
    if (v !== undefined && v !== null) {
      if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
        throw new Error(`Invalid .persona.md: ${arrKey} must be an array of strings.`);
      }
    }
  }
  if (parsed.temperature !== undefined && parsed.temperature !== null) {
    if (typeof parsed.temperature !== "number" || !Number.isFinite(parsed.temperature)) {
      throw new Error("Invalid .persona.md: temperature must be a finite number.");
    }
  }
  if (parsed.max_context_tokens !== undefined && parsed.max_context_tokens !== null) {
    if (
      typeof parsed.max_context_tokens !== "number" ||
      !Number.isInteger(parsed.max_context_tokens) ||
      parsed.max_context_tokens < 0
    ) {
      throw new Error("Invalid .persona.md: max_context_tokens must be a non-negative integer.");
    }
  }
  for (const boolKey of ["thread_replies", "broadcast_replies"] as const) {
    const v = parsed[boolKey];
    if (v !== undefined && v !== null && typeof v !== "boolean") {
      throw new Error(`Invalid .persona.md: ${boolKey} must be a boolean.`);
    }
  }
  if (parsed.hooks !== undefined && parsed.hooks !== null) {
    if (typeof parsed.hooks !== "object" || Array.isArray(parsed.hooks)) {
      throw new Error("Invalid .persona.md: hooks must be a mapping.");
    }
    for (const [hk, hv] of Object.entries(parsed.hooks as Record<string, unknown>)) {
      if (!ALLOWED_HOOK_NAMES.has(hk)) {
        throw new Error(`Invalid .persona.md: hooks contains unknown field "${hk}" (expected on_start, on_stop, or on_message).`);
      }
      if (hv !== undefined && hv !== null && typeof hv !== "string") {
        throw new Error(`Invalid .persona.md: hooks.${hk} must be a string.`);
      }
    }
  }
  const triggersVal = parsed.triggers ?? parsed.respond_to;
  if (triggersVal !== undefined && triggersVal !== null) {
    if (typeof triggersVal !== "object" || Array.isArray(triggersVal)) {
      throw new Error("Invalid .persona.md: triggers/respond_to must be a mapping.");
    }
    const trigObj = triggersVal as Record<string, unknown>;
    for (const [tk, tv] of Object.entries(trigObj)) {
      if (!ALLOWED_RESPOND_TO_KEYS.has(tk)) {
        throw new Error(`Invalid .persona.md: triggers contains unknown field "${tk}".`);
      }
      if ((tk === "mentions" || tk === "all_messages") && tv !== undefined && tv !== null && typeof tv !== "boolean") {
        throw new Error(`Invalid .persona.md: triggers.${tk} must be a boolean.`);
      }
      if (tk === "keywords" && tv !== undefined && tv !== null) {
        if (!Array.isArray(tv) || !tv.every((item) => typeof item === "string")) {
          throw new Error("Invalid .persona.md: triggers.keywords must be an array of strings.");
        }
      }
    }
  }
  if (parsed.mcp_servers !== undefined && parsed.mcp_servers !== null) {
    if (!Array.isArray(parsed.mcp_servers)) {
      throw new Error("Invalid .persona.md: mcp_servers must be an array.");
    }
    for (const srv of parsed.mcp_servers) {
      if (!srv || typeof srv !== "object" || Array.isArray(srv)) {
        throw new Error("Invalid .persona.md: each mcp_servers entry must be an object.");
      }
      const srvObj = srv as Record<string, unknown>;
      if (typeof srvObj.name !== "string" || !srvObj.name.trim()) {
        throw new Error("Invalid .persona.md: mcp_servers[].name must be a non-empty string.");
      }
      if (srvObj.command !== undefined && srvObj.command !== null && typeof srvObj.command !== "string") {
        throw new Error("Invalid .persona.md: mcp_servers[].command must be a string.");
      }
      if (srvObj.args !== undefined && srvObj.args !== null) {
        if (!Array.isArray(srvObj.args) || !srvObj.args.every((a) => typeof a === "string")) {
          throw new Error("Invalid .persona.md: mcp_servers[].args must be an array of strings.");
        }
      }
    }
  }

  return {
    frontmatter: {
      ...(parsed as unknown as BuzzPersonaFrontmatter),
      name,
      display_name: displayName,
      description,
    },
    prompt: body,
  };
}

function normalizeSkillLeafName(rawRef: string): string {
  const cleaned = normalizePackRelativePath(rawRef);
  const parts = cleaned.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

type ResolveBuzzSkillResult =
  /** `leftOut`: the place that comes first was left out, and this is the next one. */
  | { status: "ok"; resolvedRel: string; absPath: string; leftOut: SkippedEntry | null }
  | { status: "left_out"; skip: SkippedEntry }
  | null;

function resolveBuzzSkillDir(
  packRoot: string,
  rawRef: string,
): ResolveBuzzSkillResult {
  const normalized = normalizePackRelativePath(rawRef);
  if (!normalized) {
    return null;
  }

  const candidatesToTry = normalized.includes("/")
    ? [normalized]
    : [`skills/${normalized}`, normalized];

  let firstLeftOut: SkippedEntry | null = null;
  for (const rel of candidatesToTry) {
    const res = lookupPackPath(packRoot, rel, "folder");
    if (res.status === "left_out") {
      if (!firstLeftOut) firstLeftOut = res.skip;
      continue;
    }
    if (res.status === "ok" && statSync(res.abs).isDirectory()) {
      return { status: "ok", resolvedRel: rel, absPath: res.abs, leftOut: firstLeftOut };
    }
  }
  return firstLeftOut ? { status: "left_out", skip: firstLeftOut } : null;
}

function recordWalkSkip(
  dir: string,
  rawName: Buffer,
  entry: SkippedEntry,
  skipped: SkippedEntry[],
  seenWalkSkips?: Set<string>,
): void {
  if (seenWalkSkips) {
    const key = `${dir}\0${rawName.toString("latin1")}`;
    if (seenWalkSkips.has(key)) return;
    seenWalkSkips.add(key);
  }
  skipped.push(entry);
}

function handleInvalidUtf8Entry(
  curr: string,
  rel: string,
  rawName: Buffer,
  dirent: ReturnType<typeof listDirEntries>[number]["dirent"],
  skipped: SkippedEntry[],
  seenWalkSkips?: Set<string>,
): void {
  const blocked = isHardBlockedFilePath(rel);
  if (blocked) {
    if (dirent.isSymbolicLink() || dirent.isDirectory() || dirent.isFile()) {
      recordWalkSkip(curr, rawName, { path: rel, reason: "excluded_by_adapter", detail: nonUtf8Detail(blocked, dirent) }, skipped, seenWalkSkips);
    }
  } else if (dirent.isSymbolicLink()) {
    recordWalkSkip(curr, rawName, { path: rel, reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL }, skipped, seenWalkSkips);
  } else if (dirent.isDirectory()) {
    recordWalkSkip(curr, rawName, { path: rel, reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL }, skipped, seenWalkSkips);
  } else if (dirent.isFile()) {
    recordWalkSkip(curr, rawName, { path: rel, reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL }, skipped, seenWalkSkips);
  }
}

function appendUniqueSkips(target: SkippedEntry[], extra: readonly SkippedEntry[]): void {
  const seen = new Set(target.map((s) => normalizePackRelativePath(s.path)));
  for (const skip of extra) {
    const key = normalizePackRelativePath(skip.path);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(skip);
  }
}

function collectBuzzRuntimeAssets(
  packRoot: string,
  importedAssetsDir: string,
  candidates: CollectedCandidateFile[],
  skipped: SkippedEntry[],
  seenBundlePaths: Set<string>,
  seenWalkSkips?: Set<string>,
): void {
  if (!statSync(importedAssetsDir).isDirectory()) {
    return;
  }

  const walk = (curr: string): void => {
    for (const { name, validName, dirent: d } of listDirEntries(curr)) {
      const abs = join(curr, name);
      const rel = relative(packRoot, abs).split(sep).join("/");
      if (!validName) {
        handleInvalidUtf8Entry(curr, rel, d.name, d, skipped, seenWalkSkips);
        continue;
      }
      if (d.isSymbolicLink()) {
        const linkSkip = checkPackLink(packRoot, abs, rel);
        if (linkSkip) recordWalkSkip(curr, d.name, linkSkip, skipped, seenWalkSkips);
      } else if (d.isDirectory()) {
        if (name.includes("\\")) {
          const detail = isHardBlockedFilePath(rel) ?? unusualNameDetail(name, true, true)!;
          recordWalkSkip(curr, d.name, { path: rel, reason: "excluded_by_adapter", detail }, skipped, seenWalkSkips);
          continue;
        }
        walk(abs);
      } else if (d.isFile()) {
        if (name.includes("\\")) {
          const detail = isHardBlockedFilePath(rel) ?? unusualNameDetail(name, true, false)!;
          recordWalkSkip(curr, d.name, { path: rel, reason: "excluded_by_adapter", detail }, skipped, seenWalkSkips);
          continue;
        }
        const blocked = isHardBlockedFilePath(rel);
        if (blocked) {
          skipped.push({ path: rel, reason: "excluded_by_adapter", detail: blocked });
          continue;
        }
        const bundlePath = normalizeBundleRelativePath(`buzz/${rel}`);
        if (seenBundlePaths.has(bundlePath)) continue;
        seenBundlePaths.add(bundlePath);

        const ext = extname(rel).toLowerCase();
        const mime =
          ext === ".json"
            ? "application/json"
            : ext === ".md"
              ? "text/markdown"
              : ext === ".yaml" || ext === ".yml"
                ? "application/yaml"
                : "text/plain";
        candidates.push({
          bundle_path: bundlePath,
          runtime_path: rel,
          source_abs_path: abs,
          slot: "runtime_asset",
          bytes: new Uint8Array(readFileSync(abs)),
          executable: rel.endsWith(".sh"),
          mime_type: mime,
          trust_state: "trusted",
        });
      }
    }
  };
  walk(importedAssetsDir);
}

/**
 * Exports agent(s) from a Buzz Persona Pack directory (`.plugin/plugin.json`, `personas/*.persona.md`,
 * `instructions.md`, `skills/`, `assets/imported/`, sanitized `.mcp.json`) AND optional decrypted NIP-AE engrams JSONL.
 * Strictly strips MCP `env`/credential values and rejects Nostr `nsec` keys.
 */
export function exportFromBuzzPersonaPack(
  packDir: string,
  options?: {
    personaName?: string;
    engramsJsonlPath?: string;
    relayUrl?: string;
    agentNpub?: string;
  },
): CollectionResult[] {
  const resolvedDir = resolve(packDir);
  if (!existsSync(resolvedDir)) {
    throw new Error(`Buzz pack manifest not found: ${join(resolvedDir, ".plugin", "plugin.json")}`);
  }
  const root = realPathText(resolvedDir);
  const manifestLookup = lookupPackPath(root, ".plugin/plugin.json", "file");
  if (manifestLookup.status === "left_out") {
    throw new Error(`Buzz pack manifest ".plugin/plugin.json" cannot be read: ${manifestLookup.skip.detail}`);
  }
  if (manifestLookup.status === "missing") {
    throw new Error(`Buzz pack manifest not found: ${join(root, ".plugin/plugin.json")}`);
  }
  const manifestPath = manifestLookup.abs;
  const manifest = parseJsonSafe(readFileSync(manifestPath, "utf8"), ".plugin/plugin.json") as BuzzPackManifest;
  if (!manifest || typeof manifest !== "object" || !manifest.id?.trim() || !manifest.name?.trim() || !manifest.version?.trim()) {
    throw new Error("Invalid Buzz .plugin/plugin.json: id, name, and version are required.");
  }

  const personaPaths = manifest.personas ?? [];
  if (personaPaths.length === 0) {
    throw new Error("Buzz pack declares no personas.");
  }

  const packSkips: SkippedEntry[] = [];

  // Optional pack-level instructions & sanitized MCP server metadata (NEVER env/header secrets)
  let packInstructionsBytes: Uint8Array | null = null;
  let packInstructionsRel: string | null = null;
  if (manifest.pack_instructions) {
    const normInstr = normalizePackRelativePath(manifest.pack_instructions);
    if (normInstr) {
      const instrLookup = lookupPackPath(root, normInstr, "file");
      if (instrLookup.status === "left_out") {
        packSkips.push(instrLookup.skip);
      } else if (instrLookup.status === "ok") {
        packInstructionsBytes = new Uint8Array(readFileSync(instrLookup.abs));
        packInstructionsRel = normInstr;
      }
    }
  } else {
    const instrLookup = lookupPackPath(root, "instructions.md", "file");
    if (instrLookup.status === "left_out") {
      packSkips.push(instrLookup.skip);
    } else if (instrLookup.status === "ok") {
      packInstructionsBytes = new Uint8Array(readFileSync(instrLookup.abs));
      packInstructionsRel = "instructions.md";
    }
  }

  const sharedMcpNames = new Set<string>();
  const sharedSafeMcpServers: BuzzSafeMcpServer[] = [];
  const mcpRelName = manifest.mcp_config ?? ".mcp.json";
  const normMcpRel = normalizePackRelativePath(mcpRelName);
  const mcpLookup = lookupPackPath(root, normMcpRel, "file");
  if (isUnsafeRelativePath(normMcpRel) && mcpLookup.status !== "left_out") {
    throw new Error(`Unsafe mcp_config path: ${mcpRelName}`);
  }
  let mcpPath: string | null = null;
  if (mcpLookup.status === "left_out") {
    packSkips.push(mcpLookup.skip);
  } else if (mcpLookup.status === "ok") {
    mcpPath = mcpLookup.abs;
    const mcpJson = parseJsonSafe(readFileSync(mcpPath, "utf8"), `MCP config (${mcpRelName})`) as {
      mcpServers?: Record<string, unknown>;
    };
    for (const [name, cfg] of Object.entries(mcpJson?.mcpServers ?? {})) {
      sharedMcpNames.add(name);
      const { safe } = sanitizeMcpServerConfig(cfg, name);
      if (safe) sharedSafeMcpServers.push(safe);
    }
  }

  // Optional decrypted NIP-AE engrams JSONL exported by owner from relay
  const engrams: NipAeEngramBody[] = [];
  if (options?.engramsJsonlPath && existsSync(options.engramsJsonlPath)) {
    const raw = readFileSync(options.engramsJsonlPath, "utf8");
    for (const [idx, line] of raw.split(/\r?\n/).entries()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const obj = parseJsonSafe(trimmed, `NIP-AE engrams JSONL line ${idx + 1}`) as Record<string, unknown>;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      if (obj.slug === "core") {
        if (typeof obj.profile === "string") {
          engrams.push({ slug: "core", profile: obj.profile });
        }
      } else if (typeof obj.slug === "string" && isValidNipAeMemSlug(obj.slug)) {
        if (typeof obj.value === "string") {
          engrams.push({ slug: obj.slug, value: obj.value });
        }
        // value: null is a tombstone and omitted from exported engrams
      } else if (typeof obj.slug === "string" && typeof obj.value === "string") {
        packSkips.push({
          path: `nip-ae:${obj.slug}`,
          reason: "excluded_by_adapter",
          detail: MEMORY_SLUG_DETAIL,
        });
      }
    }
  }

  // Pre-parse all declared personas so shared/unclaimed skills match upstream `resolve_skills`
  const loadedPersonas: Array<{
    relPersona: string;
    frontmatter: BuzzPersonaFrontmatter;
    prompt: string;
  }> = [];
  const claimedSkillNames = new Set<string>();
  const claimedSkillPaths = new Set<string>();
  const leftOutPersonas: SkippedEntry[] = [];
  let firstPersonaLeftOut: SkippedEntry | null = null;
  for (let i = 0; i < personaPaths.length; i++) {
    const relPersona = personaPaths[i]!;
    const normPersona = normalizePackRelativePath(relPersona);
    // Keep persona files with backslashes working as before: their bundle path comes from frontmatter.name.
    const personaLookup = lookupPackPath(root, normPersona, "file", normPersona, { skipUnsafeCheck: true });
    if (personaLookup.status === "left_out") {
      leftOutPersonas.push(personaLookup.skip);
      packSkips.push(personaLookup.skip);
      if (i === 0) firstPersonaLeftOut = personaLookup.skip;
      continue;
    }
    const absPersona = personaLookup.status === "ok" ? personaLookup.abs : join(root, normPersona);
    const rawContent = readFileSync(absPersona, "utf8");
    const parsed = parseBuzzPersonaMd(rawContent);
    loadedPersonas.push({ relPersona: normPersona, ...parsed });
    for (const s of parsed.frontmatter.skills ?? []) {
      claimedSkillNames.add(normalizeSkillLeafName(s));
      const claimed = normalizePackRelativePath(s);
      claimedSkillPaths.add(claimed.includes("/") ? claimed : `skills/${claimed}`);
    }
  }

  const formatLeftOutPersonas = (entries: readonly SkippedEntry[]): string =>
    entries.map((s) => `${JSON.stringify(s.path)} (${s.detail ?? s.reason})`).join(", ");

  if (loadedPersonas.length === 0) {
    throw new Error(`All declared personas were left out in Buzz pack: ${formatLeftOutPersonas(leftOutPersonas)}.`);
  }
  if (!options?.personaName && firstPersonaLeftOut) {
    throw new Error(
      `First declared persona ${JSON.stringify(firstPersonaLeftOut.path)} cannot be read: ${firstPersonaLeftOut.detail ?? firstPersonaLeftOut.reason}.`,
    );
  }

  // Enumerate unclaimed top-level skills under `skills/` (shared across all personas per pack.rs)
  const skillsRootLookup = lookupPackPath(root, "skills", "folder");
  const skillsRootDir = skillsRootLookup.status === "ok" ? skillsRootLookup.abs : null;
  const unclaimedSharedSkills: string[] = [];
  const unclaimedSkillSkips: SkippedEntry[] = [];
  if (skillsRootLookup.status === "left_out") {
    packSkips.push(skillsRootLookup.skip);
  } else if (skillsRootDir && statSync(skillsRootDir).isDirectory()) {
    for (const { name, validName, dirent: entry } of listDirEntries(skillsRootDir)) {
      const rel = `skills/${name}`;
      if (!validName) {
        if (entry.isSymbolicLink() || entry.isDirectory()) {
          handleInvalidUtf8Entry(skillsRootDir, rel, entry.name, entry, unclaimedSkillSkips);
        }
        continue;
      }
      if (name.startsWith(".")) continue;
      const abs = join(skillsRootDir, name);
      if (entry.isSymbolicLink()) {
        const linkSkip = checkPackLink(root, abs, rel);
        if (linkSkip && !claimedSkillPaths.has(rel)) {
          unclaimedSkillSkips.push(linkSkip);
        }
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (name.includes("\\")) {
        // Named for the persona that declares this path. The same name in another folder does not count.
        if (claimedSkillPaths.has(rel)) continue;
        const detail = isHardBlockedFilePath(rel) ?? unusualNameDetail(name, true, true)!;
        unclaimedSkillSkips.push({ path: rel, reason: "excluded_by_adapter", detail });
        continue;
      }
      if (!claimedSkillNames.has(name)) unclaimedSharedSkills.push(rel);
    }
  }

  const assetsLookup = lookupPackPath(root, "assets/imported", "folder");
  if (assetsLookup.status === "left_out") {
    packSkips.push(assetsLookup.skip);
  }

  const encoder = new TextEncoder();
  const results: CollectionResult[] = [];

  for (const { relPersona, frontmatter, prompt } of loadedPersonas) {
    if (options?.personaName && frontmatter.name !== options.personaName) {
      continue;
    }

    const candidates: CollectedCandidateFile[] = [];
    const skipped: SkippedEntry[] = [];
    const personaSkips: SkippedEntry[] = [];
    const seenWalkSkips = new Set<string>();
    const seenBundlePaths = new Set<string>();

    // Materialize pack defaults for fields not explicitly set on the persona
    const defaults = manifest.defaults;
    const effectiveFm: BuzzPersonaFrontmatter = {
      ...frontmatter,
      ...(frontmatter.model === undefined && defaults?.model !== undefined ? { model: defaults.model } : {}),
      ...(frontmatter.temperature === undefined && defaults?.temperature !== undefined
        ? { temperature: defaults.temperature }
        : {}),
      ...(frontmatter.max_context_tokens === undefined && defaults?.max_context_tokens !== undefined
        ? { max_context_tokens: defaults.max_context_tokens }
        : {}),
      ...(frontmatter.subscribe === undefined && defaults?.subscribe !== undefined
        ? { subscribe: [...defaults.subscribe] }
        : {}),
      ...(frontmatter.triggers === undefined &&
      frontmatter.respond_to === undefined &&
      (defaults?.triggers ?? defaults?.respond_to) !== undefined
        ? { triggers: structuredClone(defaults?.triggers ?? defaults?.respond_to) }
        : {}),
      ...(frontmatter.thread_replies === undefined && defaults?.thread_replies !== undefined
        ? { thread_replies: defaults.thread_replies }
        : {}),
      ...(frontmatter.broadcast_replies === undefined && defaults?.broadcast_replies !== undefined
        ? { broadcast_replies: defaults.broadcast_replies }
        : {}),
    };

    // 1. Persona markdown (strip any mcp_servers credential fields before persisting!)
    const sanitizedFm: BuzzPersonaFrontmatter = { ...effectiveFm };
    const personaMcpNames = new Set<string>(sharedMcpNames);
    const safeMcpMap = new Map<string, BuzzSafeMcpServer>();
    for (const s of sharedSafeMcpServers) {
      safeMcpMap.set(s.name, s);
    }

    if (Array.isArray(sanitizedFm.mcp_servers)) {
      const sanitizedPersonaMcpList: BuzzSafeMcpServer[] = [];
      for (const srv of sanitizedFm.mcp_servers) {
        if (srv.name) personaMcpNames.add(srv.name);
        const { safe, strippedFields } = sanitizeMcpServerConfig(srv);
        if (strippedFields.length > 0) {
          skipped.push({
            path: `${relPersona}#mcp_servers.${srv.name}.${strippedFields[0]}`,
            reason: "excluded_by_adapter",
            detail: `Stripped MCP credential field(s) (${strippedFields.join(", ")}) from Buzz persona config`,
          });
        }
        if (safe) {
          sanitizedPersonaMcpList.push(safe);
          safeMcpMap.set(safe.name, safe);
        }
      }
      sanitizedFm.mcp_servers = sanitizedPersonaMcpList;
    }

    const fmYaml = stringifyYaml(sanitizedFm).trim();
    const trimmedPrompt = prompt.trim();
    const wrappedBody =
      Buffer.byteLength(`\n${trimmedPrompt}\n`, "utf8") <= BUZZ_MAX_BODY_BYTES
        ? `\n${trimmedPrompt}\n`
        : prompt;
    const sanitizedPersonaMd = `---\n${fmYaml}\n---\n${wrappedBody}`;
    const personaBundlePath = normalizeBundleRelativePath(`buzz/personas/${frontmatter.name}.persona.md`);
    seenBundlePaths.add(personaBundlePath);
    candidates.push({
      bundle_path: personaBundlePath,
      runtime_path: relPersona,
      slot: "persona",
      bytes: encoder.encode(sanitizedPersonaMd),
      executable: false,
      mime_type: "text/markdown",
      trust_state: "trusted",
    });

    if (packInstructionsBytes && packInstructionsRel) {
      seenBundlePaths.add("buzz/instructions.md");
      candidates.push({
        bundle_path: "buzz/instructions.md",
        runtime_path: packInstructionsRel,
        slot: "instructions",
        bytes: packInstructionsBytes,
        executable: false,
        mime_type: "text/markdown",
        trust_state: "trusted",
      });
    }

    // 2. Avatar
    let avatarBundlePath: string | null = null;
    if (frontmatter.avatar) {
      const normAvatar = normalizePackRelativePath(frontmatter.avatar);
      if (normAvatar) {
        const avatarLookup = lookupPackPath(root, normAvatar, "file", frontmatter.avatar);
        if (avatarLookup.status === "left_out") {
          personaSkips.push(avatarLookup.skip);
        } else if (avatarLookup.status === "ok" && statSync(avatarLookup.abs).isFile()) {
          const absAv = avatarLookup.abs;
          const ext = extname(absAv) || ".png";
          avatarBundlePath = normalizeBundleRelativePath(`buzz/avatar${ext}`);
          seenBundlePaths.add(avatarBundlePath);
          candidates.push({
            bundle_path: avatarBundlePath,
            runtime_path: frontmatter.avatar,
            source_abs_path: absAv,
            slot: "avatar",
            bytes: new Uint8Array(readFileSync(absAv)),
            executable: false,
            mime_type: `image/${ext.slice(1) || "png"}`,
            trust_state: "trusted",
          });
        }
      }
    }

    // 3. Skills (normalized persona.skills[] + unclaimed shared skills under skills/)
    if (frontmatter.skills && frontmatter.skills.length > 0) {
      for (const rawSkillRef of frontmatter.skills) {
        const resolved = resolveBuzzSkillDir(root, rawSkillRef);
        if (!resolved) {
          skipped.push({
            path: rawSkillRef,
            reason: "excluded_by_adapter",
            detail: `Declared skill path "${rawSkillRef}" could not be resolved inside pack`,
          });
          continue;
        }
        if (resolved.status === "left_out") {
          personaSkips.push(resolved.skip);
          continue;
        }
        if (resolved.leftOut) personaSkips.push(resolved.leftOut);
        collectBuzzSkills(root, resolved.absPath, candidates, skipped, seenBundlePaths, seenWalkSkips);
      }
      for (const sharedSkillRel of unclaimedSharedSkills) {
        const resolved = resolveBuzzSkillDir(root, sharedSkillRel);
        if (resolved?.status === "ok") {
          collectBuzzSkills(root, resolved.absPath, candidates, skipped, seenBundlePaths, seenWalkSkips);
        } else if (resolved?.status === "left_out") {
          personaSkips.push(resolved.skip);
        }
      }
      skipped.push(...unclaimedSkillSkips);
    } else if (skillsRootDir && statSync(skillsRootDir).isDirectory()) {
      collectBuzzSkills(root, skillsRootDir, candidates, skipped, seenBundlePaths, seenWalkSkips);
    }

    // 4. Runtime assets under `assets/imported/**`
    if (assetsLookup.status === "ok") {
      collectBuzzRuntimeAssets(root, assetsLookup.abs, candidates, skipped, seenBundlePaths, seenWalkSkips);
    }

    // 5. NIP-AE Engrams (decrypted owner export)
    for (const engram of engrams) {
      if (engram.slug === "core" && "profile" in engram) {
        if (!seenBundlePaths.has("buzz/engrams/core.md")) {
          seenBundlePaths.add("buzz/engrams/core.md");
          candidates.push({
            bundle_path: "buzz/engrams/core.md",
            runtime_path: "nip-ae:core",
            slot: "memory_engram",
            bytes: encoder.encode(engram.profile),
            executable: false,
            mime_type: "text/markdown",
            trust_state: "trusted",
            engram_slug: "core",
          });
        }
      } else if ("value" in engram && typeof engram.value === "string" && isValidNipAeMemSlug(engram.slug)) {
        const safeSub = engram.slug.replace(/^mem\//, "");
        const engramBundlePath = normalizeBundleRelativePath(`buzz/engrams/${safeSub}.md`);
        if (!seenBundlePaths.has(engramBundlePath)) {
          seenBundlePaths.add(engramBundlePath);
          candidates.push({
            bundle_path: engramBundlePath,
            runtime_path: `nip-ae:${engram.slug}`,
            slot: "memory_engram",
            bytes: encoder.encode(engram.value),
            executable: false,
            mime_type: "text/markdown",
            trust_state: "trusted",
            engram_slug: engram.slug,
          });
        }
      }
    }

    if (mcpPath) {
      skipped.push({
        path: manifest.mcp_config ?? ".mcp.json",
        reason: "excluded_by_adapter",
        detail: "Raw .mcp.json excluded to prevent credential leaks; safe non-secret server definitions preserved in metadata",
      });
    }

    appendUniqueSkips(skipped, [...packSkips, ...personaSkips]);

    const {
      name: _omitName,
      display_name: _omitDisplayName,
      description: _omitDesc,
      avatar: _omitAvatar,
      mcp_servers: _omitMcp,
      ...preservedPersonaFields
    } = sanitizedFm;

    const agentMeta: CollectionResult["agent"] & BuzzAgentMetadataExtension = {
      name: frontmatter.name,
      display_name: frontmatter.display_name,
      description: frontmatter.description,
      avatar_path: avatarBundlePath,
      model: effectiveFm.model ?? null,
      runtime_hint: effectiveFm.runtime ?? null,
      declared_mcp_servers: [...personaMcpNames].sort(),
      buzz_npub: options?.agentNpub ?? null,
      buzz_relay_url: options?.relayUrl ?? null,
      ...(Object.keys(preservedPersonaFields).length > 0 ? { buzz_persona_config: preservedPersonaFields } : {}),
      ...(safeMcpMap.size > 0 ? { buzz_mcp_servers: [...safeMcpMap.values()] } : {}),
    };

    results.push({
      source: {
        runtime: "buzz",
        runtime_version: manifest.version,
        runtime_agent_id: frontmatter.name,
        workspace_label: manifest.id,
      },
      agent: agentMeta,
      candidates,
      skipped,
      unrestorable: [
        {
          category: "nostr_private_key",
          summary:
            "Buzz agent Nostr private keys (nsec) are strictly excluded from Arbory bundles. Bind imported personas/engrams to a local or newly generated keypair in Buzz.",
        },
        {
          category: "relay_signed_event_history",
          summary: "Signed Nostr channel chat history and NIP-OA owner attestations remain on the Buzz relay.",
        },
      ],
    });
  }

  if (results.length === 0) {
    const note =
      leftOutPersonas.length > 0 ? ` Left-out persona(s): ${formatLeftOutPersonas(leftOutPersonas)}.` : "";
    throw new Error(`Persona "${options?.personaName ?? ""}" not found in Buzz pack.${note}`);
  }
  return results;
}

function collectBuzzSkills(
  packRoot: string,
  dir: string,
  candidates: CollectedCandidateFile[],
  skipped: SkippedEntry[],
  seenBundlePaths?: Set<string>,
  seenWalkSkips?: Set<string>,
): void {
  const relDir = relative(packRoot, dir).split(sep).join("/") || ".";
  const verifiedDir = assertPathInsideRoot(packRoot, relDir);
  const dirIsSkillsRoot = basename(verifiedDir) === "skills";
  const walk = (curr: string, inheritedSkillName?: string): void => {
    const skillMdPath = join(curr, "SKILL.md");
    const hasSkillMd = existsSync(skillMdPath) && statSync(skillMdPath).isFile();
    const currentSkillName = hasSkillMd ? basename(curr) : inheritedSkillName;

    for (const { name, validName, dirent: d } of listDirEntries(curr)) {
      const abs = join(curr, name);
      const rel = relative(packRoot, abs).split(sep).join("/");
      if (!validName) {
        handleInvalidUtf8Entry(curr, rel, d.name, d, skipped, seenWalkSkips);
        continue;
      }
      if (d.isSymbolicLink()) {
        const linkSkip = checkPackLink(packRoot, abs, rel);
        if (linkSkip) recordWalkSkip(curr, d.name, linkSkip, skipped, seenWalkSkips);
      } else if (d.isDirectory()) {
        if (name.includes("\\")) {
          const detail = isHardBlockedFilePath(rel) ?? unusualNameDetail(name, true, true)!;
          recordWalkSkip(curr, d.name, { path: rel, reason: "excluded_by_adapter", detail }, skipped, seenWalkSkips);
          continue;
        }
        walk(abs, currentSkillName);
      } else if (d.isFile()) {
        if (name.includes("\\")) {
          const detail = isHardBlockedFilePath(rel) ?? unusualNameDetail(name, true, false)!;
          recordWalkSkip(curr, d.name, { path: rel, reason: "excluded_by_adapter", detail }, skipped, seenWalkSkips);
          continue;
        }
        const blocked = isHardBlockedFilePath(rel);
        if (blocked) {
          skipped.push({ path: rel, reason: "excluded_by_adapter", detail: blocked });
          continue;
        }
        const bundlePath = normalizeBundleRelativePath(`buzz/${rel}`);
        if (seenBundlePaths?.has(bundlePath)) continue;
        seenBundlePaths?.add(bundlePath);

        let skillName = currentSkillName;
        if (!skillName) {
          if (!dirIsSkillsRoot) {
            skillName = basename(dir);
          } else {
            const relFromDir = relative(dir, curr).split(sep).join("/");
            const firstSeg = relFromDir.split("/").filter(Boolean)[0];
            skillName = firstSeg || basename(abs, extname(abs)) || "skill";
          }
        }
        candidates.push({
          bundle_path: bundlePath,
          runtime_path: rel,
          source_abs_path: abs,
          slot: "skill",
          bytes: new Uint8Array(readFileSync(abs)),
          executable: rel.endsWith(".sh"),
          mime_type: rel.endsWith(".md") ? "text/markdown" : "text/plain",
          trust_state: "trusted",
          skill_name: skillName,
        });
      }
    }
  };
  walk(verifiedDir);
}

/**
 * Exports a Buzz agent directly from NIP-AP (`kind:30175`) persona JSON + decrypted NIP-AE (`kind:30174`) engrams.
 */
export function exportFromBuzzRelayEvents(params: {
  personaSlug: string;
  nipApContent: NipApPersonaContent & { env_vars?: unknown };
  engrams?: NipAeEngramBody[];
  agentNpub?: string;
  relayUrl?: string;
  skipped?: SkippedEntry[];
}): CollectionResult {
  const validatedAp = validateNipApContentObject(params.nipApContent, "NIP-AP persona content");
  const slug = toBuzzSlug(params.personaSlug);
  assertNoSecretsInValue("nip-ap:content", params.nipApContent, () => [`nip-ap:30175:${slug}`]);
  const encoder = new TextEncoder();
  const candidates: CollectedCandidateFile[] = [];

  const fm: BuzzPersonaFrontmatter = {
    name: slug,
    display_name: validatedAp.display_name,
    description: `Exported from Buzz NIP-AP persona ${slug}`,
    ...(validatedAp.model ? { model: validatedAp.model } : {}),
    ...(validatedAp.runtime ? { runtime: validatedAp.runtime } : {}),
  };
  const prompt = validatedAp.system_prompt ?? "";
  const trimmedPrompt = prompt.trim();
  const wrappedBody =
    Buffer.byteLength(`\n${trimmedPrompt}\n`, "utf8") <= BUZZ_MAX_BODY_BYTES
      ? `\n${trimmedPrompt}\n`
      : prompt;
  const personaMd = `---\n${stringifyYaml(fm).trim()}\n---\n${wrappedBody}`;
  candidates.push({
    bundle_path: `buzz/personas/${slug}.persona.md`,
    runtime_path: `nip-ap:30175:${slug}`,
    slot: "persona",
    bytes: encoder.encode(personaMd),
    executable: false,
    mime_type: "text/markdown",
    trust_state: "trusted",
  });

  for (const engram of params.engrams ?? []) {
    if (engram.slug === "core" && "profile" in engram && typeof engram.profile === "string") {
      candidates.push({
        bundle_path: "buzz/engrams/core.md",
        runtime_path: "nip-ae:core",
        slot: "memory_engram",
        bytes: encoder.encode(engram.profile),
        executable: false,
        mime_type: "text/markdown",
        trust_state: "trusted",
        engram_slug: "core",
      });
    } else if ("value" in engram && typeof engram.value === "string" && isValidNipAeMemSlug(engram.slug)) {
      const safeSub = engram.slug.replace(/^mem\//, "");
      candidates.push({
        bundle_path: normalizeBundleRelativePath(`buzz/engrams/${safeSub}.md`),
        runtime_path: `nip-ae:${engram.slug}`,
        slot: "memory_engram",
        bytes: encoder.encode(engram.value),
        executable: false,
        mime_type: "text/markdown",
        trust_state: "trusted",
        engram_slug: engram.slug,
      });
    }
  }

  const { display_name: _dn, system_prompt: _sp, ...nipApSettings } = validatedAp;
  const agentMeta: CollectionResult["agent"] & BuzzAgentMetadataExtension = {
    name: slug,
    display_name: validatedAp.display_name,
    model: validatedAp.model ?? null,
    provider: validatedAp.provider ?? null,
    runtime_hint: validatedAp.runtime ?? null,
    buzz_npub: params.agentNpub ?? null,
    buzz_relay_url: params.relayUrl ?? null,
    ...(Object.keys(nipApSettings).length > 0 ? { buzz_nip_ap: nipApSettings } : {}),
  };

  return {
    source: {
      runtime: "buzz",
      runtime_version: "nip-ap+nip-ae",
      runtime_agent_id: slug,
    },
    agent: agentMeta,
    candidates,
    skipped: params.skipped ? [...params.skipped] : [],
    unrestorable: [
      {
        category: "nostr_private_key",
        summary: "Nostr agent private keys (nsec) are never exported into Arbory bundles.",
      },
    ],
  };
}

export interface BuzzImportOutput {
  /** Pack files relative to target output directory. */
  files: Map<string, Uint8Array>;
  manifest: BuzzPackManifest;
  nipApEvent: NipApUnsignedEvent;
  engrams: NipAeEngramBody[];
  /** Maps each `mem/*` engram slug to its source file's `runtime_path`. */
  engram_sources?: ReadonlyMap<string, string>;
  report: MigrationCompatibilityReport;
  list: MoveList;
}

export interface BuzzPackStream {
  manifest: BuzzPackManifest;
  report: MigrationCompatibilityReport;
  list: MoveList;
  /** Every path of the pack, known before the first file is written. */
  paths: readonly string[];
  /** The files in order. Each `data` must be used before the next file is asked for. */
  files: AsyncGenerator<ZipStreamEntry, void, void>;
  /** The pack as a ZIP. */
  zipChunks(zipOptions?: { maxBufferedEntryBytes?: number }): AsyncGenerator<Uint8Array, void, void>;
}

interface PlannedBuzzFile {
  name: string;
  executable: boolean;
  entry?: BundleFileEntry;
  bytes?: Uint8Array;
  kind?: "engrams_jsonl";
}

interface PlannedEngramRange {
  slug: string;
  startIdx: number;
  endIdx: number;
}

interface PlannedEngramSource {
  entry: BundleFileEntry;
  ranges: PlannedEngramRange[];
}

interface PlannedBuzzPack {
  manifest: BuzzPackManifest;
  nipApEvent: NipApUnsignedEvent;
  coreProfile: string;
  engramSources: PlannedEngramSource[];
  files: PlannedBuzzFile[];
  report: MigrationCompatibilityReport;
  list: MoveList;
}

function deriveBundleMemorySlug(entry: BundleManifest["files"][number]): string {
  if (entry.engram_slug && isValidNipAeMemSlug(entry.engram_slug)) {
    return entry.engram_slug;
  }
  const raw = (entry.runtime_path || entry.bundle_path)
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "");
  const withoutWrapper = entry.runtime_path
    ? raw
    : raw.replace(/^(?:buzz\/engrams|openclaw|openbot|workspace)\//i, "");
  return toNipAeMemSlug(withoutWrapper);
}

function* planBuzzPack(
  inputManifest: BundleManifest,
  options?: { targetMode?: "pack" | "relay" },
): FilePlanner<PlannedBuzzPack> {
  const safe = withoutUntrustedFiles(inputManifest);
  const manifest = safe.manifest;
  const targetMode = options?.targetMode ?? "pack";
  const slug = toBuzzSlug(manifest.agent.name || manifest.agent.display_name);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();

  const plannedFiles: PlannedBuzzFile[] = [];
  const plannedFileIndices = new Map<string, number>();
  const setPlannedFile = (name: string, file: Omit<PlannedBuzzFile, "name">) => {
    const existing = plannedFileIndices.get(name);
    if (existing !== undefined) {
      plannedFiles[existing] = { name, ...file };
    } else {
      plannedFileIndices.set(name, plannedFiles.length);
      plannedFiles.push({ name, ...file });
    }
  };
  const hasPlannedFile = (name: string): boolean => plannedFileIndices.has(name);

  const mappings: MigrationMappingItem[] = [...safe.mappings];
  const fileFacts: MoveFileFact[] = [];
  const memoryStats = new Map<string, { total: number; split: number; to_file: number }>();
  const plannedFileOwner = new Map<string, MoveFileFact>();
  const pushFileFact = (
    entry: BundleFileEntry,
    mapping: MigrationMappingItem,
    extra?: { kind?: MoveFileFact["kind"]; reasons?: MoveReason[]; notes?: string[]; skill_folder?: string },
  ): MoveFileFact => {
    mappings.push(mapping);
    const fact: MoveFileFact = {
      bundle_path: entry.bundle_path,
      mapping,
      ...(extra?.kind ? { kind: extra.kind } : {}),
      ...(extra?.reasons ? { reasons: extra.reasons } : {}),
      ...(extra?.notes ? { notes: extra.notes } : {}),
      ...(extra?.skill_folder ? { skill_folder: extra.skill_folder } : {}),
    };
    fileFacts.push(fact);
    return fact;
  };
  const warnings: string[] = [...safe.warnings];
  const jobItems: MoveItem[] = [];
  let parsedJobsOk = false;
  let jobsEntryInSafe: BundleFileEntry | undefined;

  const personaRel = `personas/${slug}.persona.md`;

  const maxPromptBodyBytes = BUZZ_MAX_BODY_BYTES - PERSONA_BODY_WRAPPER_OVERHEAD_BYTES;
  let promptBody = "";
  let promptBytes = 0;
  let personaBodyTruncated = false;
  const promptMarks: SourceMark[] = [];
  const promptSpans: Array<{ fact: MoveFileFact; start: number | null; fullEnd: number }> = [];
  const appendPromptPart = (text: string, path: string): { start: number | null; fullEnd: number } => {
    if (personaBodyTruncated) return { start: null, fullEnd: 0 };
    const sep = promptBody.length > 0 ? "\n\n---\n\n" : "";
    const start = promptBody.length + sep.length;
    const fullEnd = start + text.length;
    promptMarks.push({ start, path });
    const piece = `${sep}${text}`;
    const pieceBytes = Buffer.byteLength(piece, "utf8");
    if (promptBytes + pieceBytes > maxPromptBodyBytes) {
      personaBodyTruncated = true;
      const remaining = maxPromptBodyBytes - promptBytes;
      if (remaining > 0) {
        promptBody += truncateUtf8ByCodePoints(piece, remaining);
        promptBytes = Buffer.byteLength(promptBody, "utf8");
      }
      return { start, fullEnd };
    }
    promptBody += piece;
    promptBytes += pieceBytes;
    return { start, fullEnd };
  };

  const skillDirs = new Set<string>();
  const pendingSkillGroups = new Map<
    string,
    {
      slot: "skill" | "skill_learned";
      rawSkillName: string;
      baseSlug: string;
      items: Array<{
        entry: BundleFileEntry;
        relInside: string;
      }>;
    }
  >();
  let avatarRel: string | undefined;
  const engramSources: PlannedEngramSource[] = [];
  const usedEngramSlugs = new Set<string>(["core"]);
  const usedEngramNumbers = new NumberedNames();
  const usedChunkedNumbers = new NumberedNames();
  let sourceBuzzFrontmatter: BuzzPersonaFrontmatter | null = null;
  let sourceBuzzFrontmatterPath: string | undefined;
  const sourceFrontmatterPieces = (): SecretPiece[] => {
    if (!sourceBuzzFrontmatter || !sourceBuzzFrontmatterPath) return [];
    const {
      name: _n, display_name: _d, description: _de, avatar: _a, skills: _s,
      model, runtime, mcp_servers, respond_to, ...kept
    } = sourceBuzzFrontmatter;
    const used: Record<string, unknown> = { ...kept };
    if (effectiveTriggers === respond_to) used.respond_to = respond_to;
    if (manifest.agent.model == null && model !== undefined) used.model = model;
    if (manifest.agent.runtime_hint == null && runtime !== undefined) used.runtime = runtime;
    if (Array.isArray(mcp_servers)) {
      used.mcp_servers = mcp_servers.flatMap((s) => sanitizeMcpServerConfig(s).safe ?? []);
    }
    return [{ text: stringifyYaml(used), path: sourceBuzzFrontmatterPath }];
  };
  const agentExt = manifest.agent as typeof manifest.agent & BuzzAgentMetadataExtension;

  const description =
    manifest.agent.description?.trim() ||
    manifest.agent.title?.trim() ||
    manifest.agent.theme?.trim() ||
    `Migrated persistent agent ${manifest.agent.display_name}`;
  const displayName = manifest.agent.display_name.trim() || slug;

  const coreOverhead = Buffer.byteLength(JSON.stringify({ slug: "core", profile: "" }), "utf8");
  let coreProfile = "";
  let coreContentJsonBytes = 0;
  let hasCorePart = false;
  let coreTruncated = false;
  const coreMarks: SourceMark[] = [];
  const coreSpans: Array<{ fact: MoveFileFact; start: number | null; fullEnd: number }> = [];
  const appendCorePart = (text: string, path?: string): { start: number | null; fullEnd: number } => {
    if (coreTruncated) return { start: null, fullEnd: 0 };
    const sep = hasCorePart ? "\n\n" : "";
    const start = coreProfile.length + sep.length;
    const fullEnd = start + text.length;
    coreMarks.push({ start, ...(path ? { path } : {}) });
    const piece = `${sep}${text}`;
    hasCorePart = true;
    const room = NIP_AE_MAX_BODY_BYTES - coreOverhead - coreContentJsonBytes;
    const fitted = fitJsonEscapedPrefix(piece, 0, room, true);
    coreProfile += fitted.text;
    coreContentJsonBytes += fitted.jsonBytes;
    if (fitted.endIdx < piece.length) {
      coreTruncated = true;
    }
    return { start, fullEnd };
  };
  appendCorePart(`# ${displayName}`);
  appendCorePart(description);

  for (const entry of manifest.files) {
    switch (entry.slot) {
      case "persona":
      case "instructions":
      case "user_model":
      case "identity": {
        const bytes = yield { read: entry };
        if (!bytes) {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Missing blob content in bundle payload",
          }, { reasons: ["no_place"] });
          break;
        }
        let text = decoder.decode(bytes).trim();
        // If source was already a `.persona.md`, capture supported frontmatter & unwrap body
        if (entry.bundle_path.endsWith(".persona.md")) {
          try {
            const parsedPersona = parseBuzzPersonaMd(text);
            if (!sourceBuzzFrontmatter) {
              sourceBuzzFrontmatter = parsedPersona.frontmatter;
              sourceBuzzFrontmatterPath = entry.runtime_path;
            }
            text = parsedPersona.prompt.trim();
          } catch {
            // keep text as-is
          }
        }
        if (!text) {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Empty prompt/identity file omitted",
          }, { reasons: ["empty"] });
          break;
        }
        const promptSpan = appendPromptPart(text, entry.runtime_path);
        const promptFact = pushFileFact(entry, {
          slot: entry.slot,
          source_path: entry.runtime_path,
          target_path: targetMode === "relay" ? "buzz-nip-ap.json#system_prompt" : personaRel,
          fidelity: entry.slot === "identity" ? "adapted" : manifest.source.runtime === "buzz" ? "exact" : "adapted",
          note:
            targetMode === "relay"
              ? "Combined into NIP-AP kind:30175 public system_prompt"
              : entry.slot === "identity"
                ? "Combined identity file into Buzz .persona.md system prompt body"
                : "Combined into Buzz .persona.md system prompt body",
        }, { reasons: [] });
        promptSpans.push({ fact: promptFact, start: promptSpan.start, fullEnd: promptSpan.fullEnd });
        break;
      }

      case "skill":
      case "skill_learned": {
        if (targetMode === "relay") {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Skills are not transmitted by NIP-AP/NIP-AE relay transport; install via Buzz Persona Pack",
          }, { kind: "file", reasons: ["no_place"] });
          break;
        }
        const parts = entry.bundle_path.split("/");
        const inferredDirName =
          parts.length >= 2 && basename(entry.bundle_path).toLowerCase() === "skill.md"
            ? parts[parts.length - 2]
            : undefined;
        const rawSkillName =
          entry.skill_name?.trim() ||
          inferredDirName ||
          basename(entry.bundle_path, extname(entry.bundle_path));
        const baseSkillSlug = toBuzzSkillSlug(rawSkillName);
        const skillsRootIdx = parts.findIndex((p) => p === "skills" || p === "workshop-skills");
        const searchFrom = skillsRootIdx >= 0 ? skillsRootIdx + 1 : 0;
        const matchOffset = parts
          .slice(searchFrom)
          .findIndex(
            (p) =>
              p.toLowerCase() === baseSkillSlug ||
              p === entry.skill_name ||
              p === rawSkillName ||
              toBuzzSkillSlug(p) === baseSkillSlug,
          );
        const idx = matchOffset >= 0 ? searchFrom + matchOffset : -1;
        const relInside =
          idx >= 0 && idx < parts.length - 1 ? parts.slice(idx + 1).join("/") : basename(entry.bundle_path);
        const sourceSkillDir =
          idx >= 0 && idx < parts.length - 1 ? parts.slice(0, idx + 1).join("/") : parts.slice(0, -1).join("/");
        const sourceSkillKey = `${entry.slot}:${sourceSkillDir}:${rawSkillName}`;
        let group = pendingSkillGroups.get(sourceSkillKey);
        if (!group) {
          group = {
            slot: entry.slot,
            rawSkillName,
            baseSlug: baseSkillSlug,
            items: [],
          };
          pendingSkillGroups.set(sourceSkillKey, group);
        }
        group.items.push({ entry, relInside });
        break;
      }

      case "avatar": {
        if (targetMode === "relay") {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Local avatar image files are not transmitted by NIP-AP/NIP-AE relay transport (use avatar_url if hosted)",
          }, { reasons: ["no_place"] });
          break;
        }
        if (avatarRel) {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Additional avatar omitted; Buzz persona supports a single avatar",
          }, { reasons: ["duplicate"] });
          break;
        }
        const bytes = yield { read: entry };
        if (!bytes) {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Missing blob content in bundle payload",
          }, { reasons: ["no_place"] });
          break;
        }
        if (!isVerifiedBinaryRasterImage(bytes)) {
          warnings.push(
            `Skipped avatar "${entry.runtime_path}" (not a valid PNG/JPEG/WebP/GIF image); Buzz persona only accepts raster image avatars.`,
          );
          pushFileFact(entry, {
            slot: "avatar",
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Skipped invalid Buzz avatar (not a valid PNG/JPEG/WebP/GIF image)",
          }, { reasons: ["no_place"] });
          break;
        }
        const ext = extname(entry.bundle_path) || ".png";
        avatarRel = normalizeBundleRelativePath(`assets/avatar${ext}`);
        setPlannedFile(avatarRel, { executable: false, entry });
        pushFileFact(entry, {
          slot: "avatar",
          source_path: entry.runtime_path,
          target_path: avatarRel,
          fidelity: "exact",
          note: "Preserved agent avatar",
        }, { reasons: [] });
        break;
      }

      case "memory_curated":
      case "memory_daily":
      case "memory_engram": {
        // Read memory files one at a time during planning.
        const bytes = yield { read: entry };
        if (!bytes) {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Missing blob content in bundle payload",
          }, { reasons: ["no_place"] });
          break;
        }
        const text = decoder.decode(bytes).trim();
        if (!text) {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Empty memory file omitted",
          }, { reasons: ["empty"] });
          break;
        }

        if (entry.engram_slug === "core") {
          const coreSpan = appendCorePart(text, entry.runtime_path);
          const coreFact = pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: "buzz-nip-ae-engrams.jsonl#core",
            fidelity: "exact",
            note: "Preserved NIP-AE core engram",
          }, { reasons: [] });
          coreSpans.push({ fact: coreFact, start: coreSpan.start, fullEnd: coreSpan.fullEnd });
          break;
        }

        const candidateMemSlug = deriveBundleMemorySlug(entry);
        // Check single-record fit first without permanently reserving if chunking is needed
        const tempOverhead = Buffer.byteLength(JSON.stringify({ slug: candidateMemSlug, value: "" }), "utf8");
        const tempCheck = fitJsonEscapedPrefix(text, 0, NIP_AE_MAX_BODY_BYTES - tempOverhead, true);
        if (tempCheck.endIdx === text.length) {
          const { slug: memSlug, collided } = makeUniqueEngramSlug(candidateMemSlug, usedEngramSlugs, usedEngramNumbers);
          if (collided) {
            warnings.push(
              `Engram slug "${candidateMemSlug}" collided with an existing memory; disambiguated "${entry.runtime_path}" to "${memSlug}".`,
            );
          }
          // Re-check byte size in case disambiguation suffix slightly lengthened slug
          const finalOverhead = Buffer.byteLength(JSON.stringify({ slug: memSlug, value: "" }), "utf8");
          if (finalOverhead + tempCheck.jsonBytes <= NIP_AE_MAX_BODY_BYTES) {
            assertNoSecrets("buzz-nip-ae-engrams.jsonl#mem", text, () => [entry.runtime_path]);
            yield { pause: true };
            engramSources.push({ entry, ranges: [{ slug: memSlug, startIdx: 0, endIdx: text.length }] });
            memoryStats.set(entry.bundle_path, { total: 1, split: 0, to_file: 0 });
            pushFileFact(entry, {
              slot: entry.slot,
              source_path: entry.runtime_path,
              target_path: `buzz-nip-ae-engrams.jsonl#${memSlug}`,
              fidelity: "adapted",
              note: `Mapped to NIP-AE engram slug "${memSlug}"`,
            }, { reasons: collided ? ["renamed"] : [] });
            break;
          }
        }

        // Chunked across multiple NIP-AE records (`-p1..pN`) within 255-byte slug & 65,535-byte JSON limits
        // Each part and each border window is scanned, and a split file of up to FULL_SCAN_MAX_CHARS also as one
        // text. Known limit (see SECURITY.md): a longer file is not, so a secret whose context is in neither its
        // part nor its window is not found here.
        const ranges: PlannedEngramRange[] = [];
        const borderScan = new BorderScan();
        let part = 1;
        let startIdx = 0;
        const assignedPartSlugs: string[] = [];
        while (startIdx < text.length) {
          const partSlug = makeChunkedMemSlug(candidateMemSlug, part, usedEngramSlugs, usedChunkedNumbers);
          const fitted = fitJsonRecordPrefix(
            text,
            startIdx,
            (value) => ({ slug: partSlug, value }),
            NIP_AE_MAX_BODY_BYTES,
          );
          assertNoSecrets(`buzz-nip-ae-engrams.jsonl#part${part}`, fitted.text, () => [entry.runtime_path]);
          yield { pause: true };
          if (startIdx > 0) {
            const border = borderScan.window(fitted.text);
            if (border !== null) {
              const borderLabel = `buzz-nip-ae-engrams.jsonl#part${part - 1}..part${part}`;
              assertNoSecrets(borderLabel, border, () => [entry.runtime_path]);
              yield { pause: true };
            }
          }
          borderScan.push(fitted.text);
          ranges.push({ slug: partSlug, startIdx, endIdx: fitted.endIdx });
          assignedPartSlugs.push(partSlug);
          startIdx = fitted.endIdx;
          part++;
        }
        if (ranges.length > 1 && text.length <= FULL_SCAN_MAX_CHARS) {
          const fullLabel = `buzz-nip-ae-engrams.jsonl#part1..part${ranges.length}`;
          assertNoSecrets(fullLabel, text, () => [entry.runtime_path]);
          yield { pause: true };
        }
        engramSources.push({ entry, ranges });
        memoryStats.set(entry.bundle_path, { total: 1, split: part - 1 > 1 ? 1 : 0, to_file: 0 });
        warnings.push(
          `Memory file ${entry.runtime_path} exceeded NIP-44 65 KiB limit and was split into ${part - 1} NIP-AE engrams.`,
        );
        pushFileFact(entry, {
          slot: entry.slot,
          source_path: entry.runtime_path,
          target_path: `buzz-nip-ae-engrams.jsonl#${assignedPartSlugs[0]}..p${part - 1}`,
          fidelity: "lossy",
          note: `Split across ${part - 1} NIP-AE engrams to fit NIP-44 plaintext ceiling`,
        }, { reasons: ["split"] });
        break;
      }

      case "runtime_asset": {
        if (isOpenClawJobsFile(entry)) {
          jobsEntryInSafe = entry;
          if (manifest.source.runtime === "openclaw") {
            const jobsBytes = yield { read: entry };
            const parsed = jobsBytes ? readOpenClawJobs(jobsBytes) : null;
            if (parsed) {
              parsedJobsOk = true;
              for (const raw of parsed.jobs) {
                const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
                const name = typeof obj?.name === "string" && obj.name.trim() ? obj.name.trim() : "(no name)";
                const wasOn = typeof obj?.enabled === "boolean" ? obj.enabled : null;
                jobItems.push({
                  kind: "job",
                  name,
                  group: "stays_behind",
                  reasons: ["job_not_supported"],
                  notes: ["Buzz does not run scheduled jobs."],
                  bundle_paths: [],
                  job: {
                    was_on: wasOn,
                    schedule: obj?.schedule ?? null,
                    timezone: null,
                    loses: [],
                  },
                });
              }
            }
            mappings.push({
              slot: entry.slot,
              source_path: entry.runtime_path,
              target_path: null,
              fidelity: "omitted",
              note: "Scheduled jobs are not included in a Buzz pack",
            });
          } else {
            pushFileFact(
              entry,
              {
                slot: entry.slot,
                source_path: entry.runtime_path,
                target_path: null,
                fidelity: "omitted",
                note: "Reserved OpenClaw scheduled jobs file; not included in a Buzz pack",
              },
              { kind: "file", reasons: ["no_place"] },
            );
          }
          break;
        }
        if (targetMode === "relay") {
          pushFileFact(entry, {
            slot: entry.slot,
            source_path: entry.runtime_path,
            target_path: null,
            fidelity: "omitted",
            note: "Runtime assets are not transmitted by NIP-AP/NIP-AE relay transport",
          }, { reasons: ["no_place"] });
          break;
        }
        const strippedAssetPath = entry.bundle_path.replace(/^buzz\/assets\/imported\//, "");
        const assetRel = normalizeBundleRelativePath(`assets/imported/${strippedAssetPath}`);
        setPlannedFile(assetRel, { executable: entry.executable || assetRel.endsWith(".sh"), entry });
        pushFileFact(entry, {
          slot: entry.slot,
          source_path: entry.runtime_path,
          target_path: assetRel,
          fidelity: "adapted",
          note: "Preserved runtime asset under assets/imported/",
        }, { reasons: ["as_files"] });
        break;
      }

      default: {
        pushFileFact(entry, {
          slot: entry.slot,
          source_path: entry.runtime_path,
          target_path: null,
          fidelity: "omitted",
          note: `Slot "${entry.slot}" has no Buzz Persona Pack equivalent and was omitted`,
        }, { reasons: ["no_place"] });
        break;
      }
    }
  }

  if (pendingSkillGroups.size > 0) {
    const usedSkillSlugs = new Set<string>();
    const usedSkillNumbers = new NumberedNames();
    const orderedSkillGroups = [...pendingSkillGroups.values()].sort((a, b) => {
      if (a.slot === b.slot) return 0;
      return a.slot === "skill" ? -1 : 1;
    });
    for (const group of orderedSkillGroups) {
      const { slug: finalSlug, disambiguated } = allocateUniqueBuzzSkillSlug(
        group.baseSlug,
        usedSkillSlugs,
        usedSkillNumbers,
      );
      const skillDir = `skills/${finalSlug}`;
      skillDirs.add(skillDir);
      if (disambiguated) {
        warnings.push(
          `Skill "${group.rawSkillName}" collided with existing slug "${group.baseSlug}" and was disambiguated to "${finalSlug}" (${skillDir}).`,
        );
      }
      for (const item of group.items) {
        const targetPath = normalizeBundleRelativePath(`${skillDir}/${item.relInside}`);
        const fileOverwritten = hasPlannedFile(targetPath);
        if (fileOverwritten) {
          const prevOwner = plannedFileOwner.get(targetPath);
          if (prevOwner) {
            prevOwner.mapping = {
              ...prevOwner.mapping,
              target_path: null,
            };
            prevOwner.kind = "file";
            prevOwner.reasons = ["duplicate"];
            prevOwner.notes = [`Replaced by "${item.entry.runtime_path}" at "${targetPath}".`];
            prevOwner.skill_folder = undefined;
          }
          warnings.push(
            `Skill file "${item.entry.runtime_path}" collided at "${targetPath}" and replaced an earlier entry.`,
          );
        }
        setPlannedFile(targetPath, { executable: item.entry.executable || targetPath.endsWith(".sh"), entry: item.entry });
        const adapted = disambiguated || fileOverwritten;
        const fact = pushFileFact(item.entry, {
          slot: item.entry.slot,
          source_path: item.entry.runtime_path,
          target_path: targetPath,
          fidelity: adapted ? "adapted" : "exact",
          note: disambiguated
            ? `Disambiguated colliding Buzz skill from "${group.baseSlug}" to "${finalSlug}"`
            : item.entry.slot === "skill_learned"
              ? "OpenClaw learned skill exported as Buzz skill"
              : "Portable Agent Skill",
        }, {
          reasons: disambiguated ? ["renamed"] : [],
          skill_folder: skillDir,
        });
        plannedFileOwner.set(targetPath, fact);
      }
    }
  }

  if (targetMode === "relay") {
    const omittedRelayItems = mappings.filter(
      (m) => m.fidelity === "omitted" && (m.slot === "skill" || m.slot === "skill_learned" || m.slot === "runtime_asset" || m.slot === "avatar"),
    );
    if (omittedRelayItems.length > 0) {
      warnings.push(
        `${omittedRelayItems.length} local bundle item(s) (skills/runtime assets/avatar) cannot be transmitted over NIP-AP/NIP-AE relay transport and were omitted.`,
      );
    }
  }

  if (!promptBody) {
    promptBody = `You are ${manifest.agent.display_name}.`;
    if (Buffer.byteLength(`\n${promptBody}\n`, "utf8") > BUZZ_MAX_BODY_BYTES) {
      promptBody = truncateUtf8ByCodePoints(promptBody, maxPromptBodyBytes);
      personaBodyTruncated = true;
    }
  }
  if (personaBodyTruncated) {
    warnings.push(`Persona prompt exceeded Buzz 256 KiB limit; truncated cleanly.`);
    if (targetMode === "pack") {
      for (const mapping of mappings) {
        if (mapping.target_path === personaRel) {
          mapping.fidelity = "lossy";
        }
      }
    }
  }

  // Gather and sanitize safe non-secret MCP server definitions
  const safeMcpMap = new Map<string, BuzzSafeMcpServer>();
  let strippedMcpCredentials = false;
  const ingestMcpList = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const { safe, strippedFields } = sanitizeMcpServerConfig(item);
      if (strippedFields.length > 0) strippedMcpCredentials = true;
      if (safe) {
        const prev = safeMcpMap.get(safe.name);
        safeMcpMap.set(safe.name, { ...prev, ...safe });
      }
    }
  };
  ingestMcpList(agentExt.buzz_mcp_servers);
  ingestMcpList(agentExt.mcp_servers);
  ingestMcpList(sourceBuzzFrontmatter?.mcp_servers);
  for (const name of manifest.agent.declared_mcp_servers ?? []) {
    const trimmed = name?.trim();
    if (trimmed && !safeMcpMap.has(trimmed)) {
      safeMcpMap.set(trimmed, { name: trimmed });
    }
  }
  const safeMcpServers = [...safeMcpMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  const personaMcpServers = safeMcpServers
    .filter((s): s is BuzzSafeMcpServer & { command: string } => typeof s.command === "string" && s.command.length > 0)
    .map((s) => ({
      name: s.name,
      command: s.command,
      ...(s.args ? { args: s.args } : {}),
    }));

  if (safeMcpServers.length > 0) {
    warnings.push(
      strippedMcpCredentials
        ? "MCP server credential fields (env/env_vars/headers) were stripped; safe non-secret server definitions were retained and credentials must be reconnected locally in Buzz."
        : "MCP server definitions were retained without credentials; reconnect any required MCP server credentials locally in Buzz.",
    );
  }

  // Restore supported Buzz persona frontmatter fields (merged: agentExt.buzz_persona_config < sourceBuzzFrontmatter < explicit agent fields)
  const preservedCfg: Partial<BuzzPersonaFrontmatter> = {
    ...(agentExt.buzz_persona_config ?? {}),
    ...(sourceBuzzFrontmatter ?? {}),
  };
  const effectiveTriggers = preservedCfg.triggers ?? preservedCfg.respond_to;
  const effectiveModel = manifest.agent.model ?? preservedCfg.model;
  const effectiveRuntime = manifest.agent.runtime_hint ?? preservedCfg.runtime;

  // 4. Write strict Buzz `.persona.md` and `.plugin/plugin.json`
  const fm: BuzzPersonaFrontmatter = {
    name: slug,
    display_name: displayName,
    description,
    ...(avatarRel ? { avatar: avatarRel } : {}),
    ...(preservedCfg.version ? { version: preservedCfg.version } : {}),
    ...(preservedCfg.author ? { author: preservedCfg.author } : {}),
    ...(skillDirs.size > 0 ? { skills: [...skillDirs].sort() } : {}),
    ...(personaMcpServers.length > 0 ? { mcp_servers: personaMcpServers } : {}),
    ...(preservedCfg.subscribe && preservedCfg.subscribe.length > 0 ? { subscribe: [...preservedCfg.subscribe] } : {}),
    ...(effectiveTriggers ? { triggers: effectiveTriggers } : {}),
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(effectiveRuntime ? { runtime: effectiveRuntime } : {}),
    ...(preservedCfg.temperature !== undefined ? { temperature: preservedCfg.temperature } : {}),
    ...(preservedCfg.max_context_tokens !== undefined ? { max_context_tokens: preservedCfg.max_context_tokens } : {}),
    ...(preservedCfg.thread_replies !== undefined ? { thread_replies: preservedCfg.thread_replies } : {}),
    ...(preservedCfg.broadcast_replies !== undefined ? { broadcast_replies: preservedCfg.broadcast_replies } : {}),
    ...(preservedCfg.hooks ? { hooks: preservedCfg.hooks } : {}),
  };

  const personaFrontmatterText = `---\n${stringifyYaml(fm).trim()}\n---\n\n`;
  const personaContent = `${personaFrontmatterText}${promptBody}\n`;
  assertNoSecrets("persona.md", personaContent, () => secretSources([
    { text: personaFrontmatterText }, ...sourceFrontmatterPieces(), ...piecesOf(promptBody, promptMarks),
  ]));
  setPlannedFile(personaRel, { executable: false, bytes: encoder.encode(personaContent) });

  let mcpConfigFileIncluded = false;
  if (targetMode === "pack" && safeMcpServers.length > 0) {
    const mcpServersObj: Record<string, Record<string, unknown>> = {};
    for (const srv of safeMcpServers) {
      const entryObj: Record<string, unknown> = {};
      if (srv.command) entryObj.command = srv.command;
      if (srv.args) entryObj.args = srv.args;
      if (srv.url) entryObj.url = srv.url;
      if (srv.transport) entryObj.transport = srv.transport;
      if (srv.type) entryObj.type = srv.type;
      mcpServersObj[srv.name] = entryObj;
    }
    const mcpJsonText = JSON.stringify({ mcpServers: mcpServersObj }, null, 2) + "\n";
    assertNoSecrets(".mcp.json", mcpJsonText, () =>
      secretSources([{ text: mcpJsonText }, ...sourceFrontmatterPieces()]),
    );
    setPlannedFile(".mcp.json", { executable: false, bytes: encoder.encode(mcpJsonText) });
    mcpConfigFileIncluded = true;
  }

  const packManifest: BuzzPackManifest = {
    id: `${slug}-pack`,
    name: `${fm.display_name} Pack`,
    version: preservedCfg.version ?? "1.0.0",
    description,
    ...(preservedCfg.author ? { author: preservedCfg.author } : {}),
    personas: [personaRel],
    ...(mcpConfigFileIncluded ? { mcp_config: ".mcp.json" } : {}),
  };
  setPlannedFile(".plugin/plugin.json", {
    executable: false,
    bytes: encoder.encode(JSON.stringify(packManifest, null, 2) + "\n"),
  });

  // 5. Build NIP-AP (kind:30175) unsigned persona event (strictly NO env_vars, <= 65,535 bytes)
  const savedNipAp = agentExt.buzz_nip_ap;
  const buildNipApContent = (sysPrompt: string): NipApPersonaContent => ({
    display_name: fm.display_name,
    system_prompt: sysPrompt,
    acp_command: savedNipAp?.acp_command !== undefined ? savedNipAp.acp_command : "buzz-acp",
    avatar_url: savedNipAp?.avatar_url !== undefined ? savedNipAp.avatar_url : null,
    runtime: effectiveRuntime ?? savedNipAp?.runtime ?? null,
    model: effectiveModel ?? savedNipAp?.model ?? null,
    provider: manifest.agent.provider ?? savedNipAp?.provider ?? null,
    name_pool: Array.isArray(savedNipAp?.name_pool) ? [...savedNipAp.name_pool] : [],
    ...(savedNipAp?.respond_to !== undefined ? { respond_to: savedNipAp.respond_to } : {}),
    ...(savedNipAp?.respond_to_allowlist !== undefined
      ? { respond_to_allowlist: [...savedNipAp.respond_to_allowlist] }
      : {}),
    ...(savedNipAp?.parallelism !== undefined ? { parallelism: savedNipAp.parallelism } : {}),
    session_policy: savedNipAp?.session_policy ?? "thread",
  });

  let nipApContent = buildNipApContent(promptBody);
  let nipApJson = JSON.stringify(nipApContent);
  if (Buffer.byteLength(nipApJson, "utf8") > NIP_AP_MAX_BODY_BYTES) {
    const fittedAp = fitJsonRecordPrefix(
      promptBody,
      0,
      (sp) => buildNipApContent(sp),
      NIP_AP_MAX_BODY_BYTES,
      true,
    );
    nipApContent = buildNipApContent(fittedAp.text);
    nipApJson = JSON.stringify(nipApContent);
    warnings.push(
      `Lossy NIP-AP truncation: public NIP-AP system_prompt was truncated to fit the ${NIP_AP_MAX_BODY_BYTES}-byte NIP-AP content limit.`,
    );
    if (targetMode === "relay" || personaBodyTruncated) {
      for (const mapping of mappings) {
        if (mapping.target_path === "buzz-nip-ap.json#system_prompt" || mapping.target_path === personaRel) {
          mapping.fidelity = "lossy";
        }
      }
    }
  }
  const finalPromptLength =
    targetMode === "relay" ? (nipApContent.system_prompt ?? "").length : promptBody.length;
  for (const span of promptSpans) {
    if (span.start === null || finalPromptLength <= span.start) {
      span.fact.mapping = { ...span.fact.mapping, target_path: null };
      span.fact.reasons = [...new Set([...(span.fact.reasons ?? []), "too_long" as const])];
      span.fact.notes = ["Does not fit in the Buzz prompt; its text is not in the new agent."];
    } else if (finalPromptLength < span.fullEnd) {
      span.fact.reasons = [...new Set([...(span.fact.reasons ?? []), "too_long" as const])];
      span.fact.notes = ["Only the first part fits in the Buzz prompt; the rest is not in the new agent."];
    }
  }
  assertNoSecrets("buzz-nip-ap.json#content", nipApJson, () =>
    secretSources([
      { text: JSON.stringify(buildNipApContent("")) },
      ...sourceFrontmatterPieces(),
      ...piecesOf(nipApContent.system_prompt ?? "", promptMarks),
    ]),
  );

  const nipApEvent: NipApUnsignedEvent = {
    kind: NIP_AP_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ["d", slug],
      ["alt", "agent persona definition"],
    ],
    content: nipApJson,
  };
  setPlannedFile("buzz-nip-ap.json", {
    executable: false,
    bytes: encoder.encode(JSON.stringify(nipApEvent, null, 2) + "\n"),
  });

  // 6. Finalize NIP-AE core engram (`core`) enforcing exact 65,535-byte serialized JSON ceiling
  if (coreTruncated) {
    warnings.push("Core NIP-AE profile truncated to fit NIP-44 65 KiB plaintext ceiling.");
    for (const mapping of mappings) {
      if (mapping.target_path === "buzz-nip-ae-engrams.jsonl#core") {
        mapping.fidelity = "lossy";
        mapping.note = "Core NIP-AE profile truncated to fit NIP-44 65 KiB plaintext ceiling";
      }
    }
  }
  const finalCoreLength = coreProfile.length;
  for (const span of coreSpans) {
    if (span.start === null || finalCoreLength <= span.start) {
      span.fact.mapping = { ...span.fact.mapping, target_path: null };
      span.fact.reasons = [...new Set([...(span.fact.reasons ?? []), "too_long" as const])];
      span.fact.notes = ["Does not fit in the Buzz core memory; its text is not in the new agent."];
    } else if (finalCoreLength < span.fullEnd) {
      span.fact.reasons = [...new Set([...(span.fact.reasons ?? []), "too_long" as const])];
      span.fact.notes = ["Only the first part fits in the Buzz core memory; the rest is not in the new agent."];
    }
  }
  assertNoSecrets("buzz-nip-ae-engrams.jsonl#core", coreProfile, () => secretSources(piecesOf(coreProfile, coreMarks)));
  setPlannedFile("buzz-nip-ae-engrams.jsonl", { executable: false, kind: "engrams_jsonl" });

  const unrestorable: UnrestorableEntry[] = [
    ...manifest.unrestorable,
    {
      category: "nostr_keypair_binding",
      summary:
        "Arbory bundles never carry Nostr private keys (nsec). Sign and publish buzz-nip-ap.json and buzz-nip-ae-engrams.jsonl using your local Buzz owner/agent keypair.",
    },
  ];

  const report = createMigrationReport({
    source_runtime: manifest.source.runtime,
    target_runtime: "buzz",
    agent_uid: manifest.agent_uid,
    agent_name: manifest.agent.display_name,
    mappings,
    warnings,
    unrestorable,
    next_steps:
      targetMode === "relay"
        ? [
            "Sign & publish buzz-nip-ap.json (kind:30175) with your owner key and NIP-44 encrypt buzz-nip-ae-engrams.jsonl (kind:30174) with your agent↔owner conversation key.",
            "Deploy any omitted skills, runtime assets, or avatar files locally in Buzz.",
            "Reconnect any stripped MCP server credentials (env, env_vars, headers) locally in Buzz.",
          ]
        : [
            `Install the generated Buzz Persona Pack directory (contains .plugin/plugin.json, ${personaRel}, and skills/).`,
            "Optionally sign & publish buzz-nip-ap.json (kind:30175) with your owner key and NIP-44 encrypt buzz-nip-ae-engrams.jsonl (kind:30174) with your agent↔owner conversation key.",
            "MCP server credentials (env/env_vars/headers) were intentionally stripped; reconnect required MCP server credentials locally in Buzz.",
          ],
  });

  // Non-OpenClaw routines also stay behind by name.
  if (manifest.source.runtime !== "openclaw") {
    for (const r of manifest.agent.routines_metadata ?? []) {
      const name = (r.name ?? "").trim() || "(no name)";
      jobItems.push({
        kind: "job",
        name,
        group: "stays_behind",
        reasons: ["job_not_supported"],
        notes: ["Buzz does not run scheduled jobs."],
        bundle_paths: [],
        job: {
          was_on: typeof r.active === "boolean" ? r.active : null,
          schedule: r.schedule ?? null,
          timezone: r.timezone ?? null,
          loses: [],
        },
      });
    }
  }

  const jobsStatus = resolveJobsStatus({
    input: inputManifest,
    jobsEntry: inputManifest.files.find(isOpenClawJobsFile),
    parsedOk: parsedJobsOk && jobsEntryInSafe !== undefined,
    safeManifest: manifest,
    droppedAgentDetails: safe.droppedAgentDetails,
  });

  const memEngramCount = engramSources.reduce((sum, src) => sum + src.ranges.length, 0);
  const counts: MoveCounts = {
    files: plannedFiles.length,
    skills: skillDirs.size,
    more_skills: 0,
    memories: memEngramCount,
    memories_to_file: 0,
    archived_memories: 0,
    jobs: 0,
    jobs_on: 0,
    jobs_stay_behind: jobItems.length,
  };

  const list = buildMoveList(inputManifest, {
    target_runtime: "buzz",
    safe_manifest: manifest,
    left_out: safe.leftOutEntries,
    dropped_agent_details: safe.droppedAgentDetails,
    jobs_status: jobsStatus,
    files: fileFacts,
    jobs: jobItems,
    settings: settingItems(manifest.agent, {
      target: "buzz",
      source_runtime: manifest.source.runtime,
      mcp_server_names: safeMcpServers.map((s) => s.name),
      buzz_target_mode: targetMode,
      dropped_agent_details: safe.droppedAgentDetails,
    }),
    memories: memoryStats,
    counts,
  });

  return { manifest: packManifest, nipApEvent, coreProfile, engramSources, files: plannedFiles, report, list };
}

/**
 * Runs the Buzz planner and returns the move list without writing a pack.
 */
export async function listBuzzMove(
  source: BundleSource,
  options?: { targetMode?: "pack" | "relay" } & BundleReadOptions,
): Promise<MoveList> {
  const check = verifyBundleManifest(source.manifest);
  if (!check.valid) {
    throw new Error(`Refusing to import invalid bundle into Buzz: ${check.errors.join("; ")}`);
  }
  const reader = new BundleReader(source, options);
  try {
    const plan = await runPlanner(planBuzzPack(source.manifest, { targetMode: options?.targetMode }), reader);
    return plan.list;
  } finally {
    await reader.close();
  }
}

/**
 * Converts ANY verified arbory-bundle v0.1 (from OpenClaw, OpenBot, or Buzz) into:
 * 1. A spec-compliant Buzz Persona Pack (`.plugin/plugin.json`, `personas/<slug>.persona.md`, `skills/`)
 * 2. Unsigned `NIP-AP` (`kind:30175`) persona event JSON (zero `env_vars` / secrets, `<= 65,535` bytes)
 * 3. `NIP-AE` (`kind:30174`) plaintext engram bodies (`core` + `mem/*`) ready for local NIP-44 signing
 *
 * This function is synchronous. The CLI uses it for relay import. Code that serves requests must use
 * `streamBuzzPack`, which gives other work a turn between its steps.
 */
export function importBundleToBuzzPack(
  bundle: BundlePayload,
  options?: { targetMode?: "pack" | "relay" },
): BuzzImportOutput {
  const check = verifyBundlePayload(bundle);
  if (!check.valid) {
    throw new Error(`Refusing to import invalid bundle into Buzz: ${check.errors.join("; ")}`);
  }

  const plan = runPlannerSync(planBuzzPack(bundle.manifest, options), bundle);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();

  const engrams: NipAeEngramBody[] = [{ slug: "core", profile: plan.coreProfile }];
  const engram_sources = new Map<string, string>();
  for (const src of plan.engramSources) {
    const raw = bundle.blobs.get(src.entry.bundle_path);
    if (!raw) throw new Error(`Missing blob for declared file: ${src.entry.bundle_path}`);
    const text = decoder.decode(raw).trim();
    for (const r of src.ranges) {
      engrams.push({ slug: r.slug, value: text.slice(r.startIdx, r.endIdx) });
      engram_sources.set(r.slug, src.entry.runtime_path);
    }
  }

  const files = new Map<string, Uint8Array>();
  for (const item of plan.files) {
    if (item.kind === "engrams_jsonl") {
      files.set(item.name, encoder.encode(engrams.map((e) => JSON.stringify(e)).join("\n") + "\n"));
    } else if (item.bytes) {
      files.set(item.name, item.bytes);
    } else if (item.entry) {
      const raw = bundle.blobs.get(item.entry.bundle_path);
      if (!raw) throw new Error(`Missing blob for declared file: ${item.entry.bundle_path}`);
      files.set(item.name, raw);
    }
  }

  return { files, manifest: plan.manifest, nipApEvent: plan.nipApEvent, engrams, engram_sources, report: plan.report, list: plan.list };
}

const streamClosers = new WeakMap<BuzzPackStream, () => Promise<void>>();

/**
 * Streaming version of `importBundleToBuzzPack`. Reads files one at a time during planning,
 * runs all checks and secret scans before exposing any file data, and streams
 * `buzz-nip-ae-engrams.jsonl` one record at a time.
 */
export async function streamBuzzPack(
  source: BundleSource,
  options?: BundleReadOptions,
): Promise<BuzzPackStream> {
  const check = verifyBundleManifest(source.manifest);
  if (!check.valid) {
    throw new Error(`Refusing to import invalid bundle into Buzz: ${check.errors.join("; ")}`);
  }

  const reader = new BundleReader(source, options);
  let plan: PlannedBuzzPack;
  try {
    plan = await runPlanner(planBuzzPack(source.manifest, { targetMode: "pack" }), reader);
  } catch (err) {
    await reader.close();
    throw err;
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();
  const paths = plan.files.map((f) => f.name);
  let started = false;

  async function* produceFiles(): AsyncGenerator<ZipStreamEntry, void, void> {
    if (started) {
      throw new Error("BuzzPackStream can only be consumed once (files or zipChunks()).");
    }
    started = true;
    try {
      for (const item of plan.files) {
        if (item.kind === "engrams_jsonl") {
          async function* engramChunks(): AsyncGenerator<Uint8Array, void, void> {
            yield encoder.encode(JSON.stringify({ slug: "core", profile: plan.coreProfile }) + "\n");
            for (const src of plan.engramSources) {
              const raw = await reader.read(src.entry);
              const text = decoder.decode(raw).trim();
              for (const r of src.ranges) {
                yield encoder.encode(
                  JSON.stringify({ slug: r.slug, value: text.slice(r.startIdx, r.endIdx) }) + "\n",
                );
              }
            }
          }
          yield { name: item.name, executable: false, data: engramChunks() };
        } else if (item.bytes) {
          yield { name: item.name, executable: item.executable, data: item.bytes };
        } else {
          const raw = await reader.read(item.entry!);
          yield { name: item.name, executable: item.executable, data: raw };
        }
      }
    } finally {
      await reader.close();
    }
  }

  const stream: BuzzPackStream = {
    manifest: plan.manifest,
    report: plan.report,
    list: plan.list,
    paths,
    files: produceFiles(),
    zipChunks(zipOptions?: { maxBufferedEntryBytes?: number }) {
      return streamZip(produceFiles(), {
        mtime: new Date(),
        signal: options?.signal,
        ...(zipOptions?.maxBufferedEntryBytes !== undefined
          ? { maxBufferedEntryBytes: zipOptions.maxBufferedEntryBytes }
          : {}),
      });
    },
  };
  streamClosers.set(stream, () => reader.close());
  return stream;
}

function assertNoBuzzPackNameClashes(paths: readonly string[], root: string, nameCheck?: DiskNameCheck): void {
  const clashes = findNameClashes(paths, root, nameCheck, root);
  if (clashes.length > 0) {
    throw new NameClashError(
      clashes,
      `Cannot write the Buzz Persona Pack here: this disk treats these names as one file (${describeNameClashes(clashes).join("; ")}). ` +
        `Nothing was written. The file names of a Persona Pack are part of the Buzz format, so Arbory does not rename them. ` +
        `For names that differ only in case: write the pack to a disk that tells upper and lower case apart (a Linux disk, or a case-sensitive volume on a Mac), or give the files in the source agent names that differ by more than case. ` +
        `For names that meet in a link: write the pack to a new, empty folder.`,
    );
  }
}

function assertNotAlreadyWritten(ledger: WriteLedger, abs: string, relPath: string): void {
  const earlier = ledger.earlierName(abs);
  if (earlier !== null) {
    throw new NameClashError(
      [{ names: [earlier, relPath], why: "one file on this disk" }],
      `Refusing to write "${relPath}": it is the same file on this disk as "${earlier}", which was written a moment ago. The files before it are already in the folder. Write the pack to a new, empty folder.`,
    );
  }
}

async function readZipEntryData(data: Uint8Array | AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of data) {
    parts.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

/**
 * Writes a streamed Buzz Persona Pack folder. Checks all `paths` for disk name clashes before
 * creating any directory or writing any file, checks each file against `WriteLedger`, removes
 * any file being written on error/abort, and writes `.plugin/plugin.json` LAST.
 */
export async function writeBuzzPackStream(
  stream: BuzzPackStream,
  outDir: string,
  options: { nameCheck?: DiskNameCheck; signal?: AbortSignal; onWarning?: (message: string) => void; noReplace?: boolean } = {},
): Promise<void> {
  const signal = options.signal;
  const root = resolve(outDir);
  let streamDone = false;
  try {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Operation aborted.");
    }
    assertNoBuzzPackNameClashes(stream.paths, root, options.nameCheck);
    if (options.onWarning) {
      for (const warning of hardLinkWarnings(root, stream.paths)) {
        options.onWarning(warning);
      }
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const ledger = new WriteLedger();
    let pluginManifest: { abs: string; bytes: Uint8Array } | null = null;

    for await (const entry of stream.files) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Operation aborted.");
      }
      const abs = assertPathInsideRoot(root, entry.name);
      if (entry.name === ".plugin/plugin.json") {
        pluginManifest = { abs, bytes: await readZipEntryData(entry.data) };
        continue;
      }
      mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
      assertNotAlreadyWritten(ledger, abs, entry.name);
      const mode = entry.executable || entry.name.endsWith(".sh") ? 0o700 : 0o600;
      const chunks = entry.data instanceof Uint8Array ? [entry.data] : entry.data;
      await writeFileAtomicFromChunks(abs, chunks, { mode, signal, rootDir: root, noReplace: options.noReplace });
      ledger.record(abs, entry.name);
    }
    streamDone = true;

    if (pluginManifest) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Operation aborted.");
      }
      mkdirSync(dirname(pluginManifest.abs), { recursive: true, mode: 0o700 });
      assertNotAlreadyWritten(ledger, pluginManifest.abs, ".plugin/plugin.json");
      await writeFileAtomicFromChunks(pluginManifest.abs, [pluginManifest.bytes], { mode: 0o600, signal, rootDir: root, noReplace: options.noReplace });
      ledger.record(pluginManifest.abs, ".plugin/plugin.json");
    }
  } finally {
    if (!streamDone) {
      await stream.files.return?.();
    }
    await streamClosers.get(stream)?.();
  }
}

/**
 * Writes a Persona Pack folder. The names in a pack are part of the Buzz format, so they are never
 * changed. When the disk treats two of them as one file (other case, or another Unicode form), nothing
 * is written, no folder is made, and an error names the files. `nameCheck` is for tests only.
 */
export function writeBuzzPackToDisk(
  output: BuzzImportOutput,
  outDir: string,
  options: { nameCheck?: DiskNameCheck; onWarning?: (message: string) => void } = {},
): void {
  const root = resolve(outDir);
  const paths = [...output.files.keys()];
  assertNoBuzzPackNameClashes(paths, root, options.nameCheck);
  if (options.onWarning) {
    for (const warning of hardLinkWarnings(root, paths)) {
      options.onWarning(warning);
    }
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const ledger = new WriteLedger();
  for (const [relPath, bytes] of output.files.entries()) {
    const abs = assertPathInsideRoot(root, relPath);
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    // A second guard: a file must never land on one that this run wrote a moment ago.
    assertNotAlreadyWritten(ledger, abs, relPath);
    writeFileInsideRoot(root, abs, bytes, { mode: relPath.endsWith(".sh") ? 0o700 : 0o600 });
    ledger.record(abs, relPath);
  }
}

/**
 * Validates a generated Buzz Persona Pack directory against `crates/buzz-persona` rules
 * + NIP-AP/NIP-AE grammar and size ceilings.
 */
export function validateBuzzPersonaPack(packDir: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const resolvedDir = resolve(packDir);
  if (!existsSync(resolvedDir)) {
    return { valid: false, errors: ["Missing .plugin/plugin.json"] };
  }
  const root = realpathSync(resolvedDir);
  let manifestPath: string;
  try {
    manifestPath = assertPathInsideRoot(root, ".plugin/plugin.json");
  } catch (err) {
    return { valid: false, errors: [(err as Error).message] };
  }
  if (!existsSync(manifestPath)) {
    return { valid: false, errors: ["Missing .plugin/plugin.json"] };
  }

  let manifest: BuzzPackManifest;
  try {
    manifest = parseJsonSafe(readFileSync(manifestPath, "utf8"), ".plugin/plugin.json") as BuzzPackManifest;
  } catch (err) {
    return { valid: false, errors: [(err as Error).message] };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { valid: false, errors: ["Invalid .plugin/plugin.json: expected JSON object"] };
  }

  if (!manifest.id?.trim()) errors.push("plugin.json missing id");
  if (!manifest.name?.trim()) errors.push("plugin.json missing name");
  if (!manifest.version?.trim()) errors.push("plugin.json missing version");

  if (manifest.pack_instructions !== undefined && manifest.pack_instructions !== null) {
    if (typeof manifest.pack_instructions !== "string" || !manifest.pack_instructions.trim()) {
      errors.push("plugin.json pack_instructions must be a non-empty string");
    } else {
      const normInstr = normalizePackRelativePath(manifest.pack_instructions);
      if (isUnsafeRelativePath(normInstr)) {
        errors.push(`Unsafe pack_instructions path: ${manifest.pack_instructions}`);
      } else {
        try {
          const absInstr = assertPathInsideRoot(root, normInstr);
          if (!existsSync(absInstr) || !statSync(absInstr).isFile()) {
            errors.push(`Declared pack_instructions file not found: ${manifest.pack_instructions}`);
          }
        } catch (err) {
          errors.push(`Invalid pack_instructions path: ${(err as Error).message}`);
        }
      }
    }
  }

  if (manifest.mcp_config !== undefined && manifest.mcp_config !== null) {
    if (typeof manifest.mcp_config !== "string" || !manifest.mcp_config.trim()) {
      errors.push("plugin.json mcp_config must be a non-empty string");
    } else {
      const normMcp = normalizePackRelativePath(manifest.mcp_config);
      if (isUnsafeRelativePath(normMcp)) {
        errors.push(`Unsafe mcp_config path: ${manifest.mcp_config}`);
      } else {
        try {
          const absMcp = assertPathInsideRoot(root, normMcp);
          if (!existsSync(absMcp) || !statSync(absMcp).isFile()) {
            errors.push(`Declared mcp_config file not found: ${manifest.mcp_config}`);
          } else {
            parseJsonSafe(readFileSync(absMcp, "utf8"), `MCP config (${manifest.mcp_config})`);
          }
        } catch (err) {
          errors.push(`Invalid mcp_config: ${(err as Error).message}`);
        }
      }
    }
  }

  if (!Array.isArray(manifest.personas) || manifest.personas.length === 0) {
    errors.push("plugin.json must declare at least one persona");
  } else {
    const seenPersonaNames = new Set<string>();
    for (const rel of manifest.personas) {
      const normRel = typeof rel === "string" ? normalizePackRelativePath(rel) : "";
      if (!normRel || isUnsafeRelativePath(normRel)) {
        errors.push(`Unsafe persona path: ${String(rel)}`);
        continue;
      }
      const abs = assertPathInsideRoot(root, normRel);
      if (!existsSync(abs)) {
        errors.push(`Declared persona file missing: ${rel}`);
        continue;
      }
      try {
        const { frontmatter } = parseBuzzPersonaMd(readFileSync(abs, "utf8"));
        if (!BUZZ_PERSONA_NAME_RE.test(frontmatter.name)) {
          errors.push(
            `Persona name "${frontmatter.name}" contains invalid characters or exceeds ${BUZZ_MAX_PERSONA_NAME_BYTES} chars (allowed: [a-zA-Z0-9_-])`,
          );
        }
        if (seenPersonaNames.has(frontmatter.name)) {
          errors.push(`Duplicate persona name "${frontmatter.name}"`);
        } else {
          seenPersonaNames.add(frontmatter.name);
        }
      } catch (err) {
        errors.push(`Persona ${rel} failed validation: ${(err as Error).message}`);
      }
    }
  }

  let engramsPath: string | null = null;
  try {
    engramsPath = assertPathInsideRoot(root, "buzz-nip-ae-engrams.jsonl");
  } catch (err) {
    errors.push((err as Error).message);
  }
  if (engramsPath && existsSync(engramsPath)) {
    const raw = readFileSync(engramsPath, "utf8");
    for (const [idx, line] of raw.split(/\r?\n/).entries()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (Buffer.byteLength(trimmed, "utf8") > NIP_AE_MAX_BODY_BYTES) {
        errors.push(`NIP-AE line ${idx + 1} exceeds ${NIP_AE_MAX_BODY_BYTES}-byte NIP-44 ceiling`);
      }
      try {
        const obj = parseJsonSafe(trimmed, `NIP-AE line ${idx + 1}`) as Record<string, unknown>;
        if (!obj || typeof obj !== "object" || Array.isArray(obj) || typeof obj.slug !== "string") {
          errors.push(`NIP-AE line ${idx + 1} is missing valid slug`);
        } else if (obj.slug === "core") {
          if (typeof obj.profile !== "string") {
            errors.push(`NIP-AE line ${idx + 1} core record must have string profile`);
          }
        } else if (!isValidNipAeMemSlug(obj.slug)) {
          errors.push(`NIP-AE line ${idx + 1} has invalid slug "${obj.slug}"`);
        } else if (obj.value !== null && typeof obj.value !== "string") {
          errors.push(`NIP-AE line ${idx + 1} memory record must have string or null value`);
        }
      } catch {
        errors.push(`NIP-AE line ${idx + 1} is invalid JSON`);
      }
    }
  }

  let nipApPath: string | null = null;
  try {
    nipApPath = assertPathInsideRoot(root, "buzz-nip-ap.json");
  } catch (err) {
    errors.push((err as Error).message);
  }
  if (nipApPath && existsSync(nipApPath)) {
    let ev: NipApUnsignedEvent;
    try {
      ev = parseJsonSafe(readFileSync(nipApPath, "utf8"), "buzz-nip-ap.json") as NipApUnsignedEvent;
    } catch (err) {
      errors.push((err as Error).message);
      return { valid: errors.length === 0, errors };
    }
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      errors.push("Invalid buzz-nip-ap.json: expected JSON object");
    } else {
      if (ev.kind !== NIP_AP_KIND) errors.push(`NIP-AP event kind must be ${NIP_AP_KIND}`);
      if (!Array.isArray(ev.tags)) {
        errors.push("Invalid buzz-nip-ap.json: tags must be an array");
      } else {
        const dTags = ev.tags.filter((t) => Array.isArray(t) && t[0] === "d");
        const pTags = ev.tags.filter((t) => Array.isArray(t) && t[0] === "p");
        if (dTags.length !== 1 || typeof dTags[0]?.[1] !== "string" || !NIP_AP_SLUG_RE.test(dTags[0][1])) {
          errors.push("Invalid buzz-nip-ap.json: must have exactly one valid NIP-AP d tag slug");
        }
        if (pTags.length > 0) {
          errors.push("Invalid buzz-nip-ap.json: public NIP-AP event must not have p tags");
        }
      }
      if (typeof ev.content !== "string") {
        errors.push("Invalid buzz-nip-ap.json: content must be a JSON string");
      } else {
        if (Buffer.byteLength(ev.content, "utf8") > NIP_AP_MAX_BODY_BYTES) {
          errors.push(`NIP-AP event content exceeds ${NIP_AP_MAX_BODY_BYTES}-byte limit`);
        }
        try {
          const parsedContent = parseJsonSafe(ev.content, "buzz-nip-ap.json content");
          validateNipApContentObject(parsedContent, "buzz-nip-ap.json content");
        } catch (err) {
          errors.push((err as Error).message);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export {
  deriveNipAeDTag,
  exportFromBuzzRelay,
  publishToBuzzRelay,
  type BuzzRelayPublishResult,
  type ExportFromBuzzRelayParams,
  type PublishToBuzzRelayParams,
} from "./relay.js";
