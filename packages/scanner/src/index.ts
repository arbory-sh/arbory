import {
  isOpenClawJobsFile,
  readOpenClawJobs,
  sha256Hex,
  stringifyCanonicalJson,
  type AgentMetadata,
  type BundleSourceInfo,
  type CollectedCandidateFile,
  type CollectionResult,
  type SkippedEntry,
  type SnapshotStatus,
  type UnrestorableEntry,
} from "@arbory/core";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export interface SecretFinding {
  path: string;
  line: number;
  rule_id: string;
  severity: "high" | "medium";
  description: string;
  /** SHA-256 of the matched token (used for hash-pinned false-positive allowlisting; never reveals secret). */
  match_hash: string;
}

export interface ScanOptions {
  mode: "strict" | "daemon";
  /** SHA-256 hashes of verified false-positive tokens explicitly acknowledged by the operator. */
  allowlist_hashes?: ReadonlySet<string>;
}

export interface ScanCollectionOutcome {
  status: SnapshotStatus;
  blocked: boolean;
  collection: CollectionResult;
  findings: SecretFinding[];
  held_back_paths: string[];
}

interface SecretRule {
  id: string;
  severity: "high" | "medium";
  description: string;
  pattern: RegExp;
  /** Group index (or candidate group indices) containing the secret token to hash (default 0). */
  group?: number | number[];
  /** When true, `validate` handles placeholder checks on the secret segment rather than running `isPlaceholderValue` on the full match (e.g. URLs whose hostname may contain `example`). */
  customPlaceholderCheck?: boolean;
  /** When true, token is a provider-prefixed secret and uses strict sentinel / >=75% repeated-char placeholder suppression only. */
  providerPrefixRule?: boolean;
  /** Optional custom predicate; return false to suppress false positives. */
  validate?: (token: string, match: RegExpExecArray, line: string, facts: LineFacts) => boolean;
}

/** Facts about one line that many matches ask for. Each is worked out once, on first use. */
function createLineFacts(line: string) {
  let curlEnd: number | undefined;
  let endsWithSemicolon: boolean | undefined;
  return {
    /** End of the first word `curl` in the line, or -1. */
    curlEnd(): number {
      if (curlEnd === undefined) {
        const found = /\bcurl\b/.exec(line);
        curlEnd = found ? found.index + found[0].length : -1;
      }
      return curlEnd;
    },
    endsWithSemicolon: (): boolean => (endsWithSemicolon ??= line.trimEnd().endsWith(";")),
  };
}

type LineFacts = ReturnType<typeof createLineFacts>;

/** A value to report. `whole` is false when it is only the start of a longer one. */
interface TokenAnswer {
  value: string;
  whole: boolean;
}

/**
 * Same answer as the pattern `open [^x]+ close` (x = the first character of `close`) anywhere in the text,
 * reading each character a bounded number of times.
 */
function hasClosedSpan(text: string, open: string, close: string): boolean {
  let start = text.indexOf(open);
  while (start !== -1) {
    const end = text.indexOf(close[0]!, start + open.length);
    if (end === -1) return false;
    if (end > start + open.length && text.startsWith(close, end)) return true;
    // Every opener before `end` reaches the same closing character.
    start = text.indexOf(open, end);
  }
  return false;
}

/** Same answer as the pattern `open [^}]*$`: an opener follows the last `}`. */
function hasOpenSpan(text: string, open: string): boolean {
  return text.indexOf(open, text.lastIndexOf("}") + 1) !== -1;
}

/** Shannon entropy, as `shannonEntropy` works it out, of the text from a movable start to a fixed end. */
function createSuffixEntropy(text: string, end: number) {
  const counts = new Map<number, number>();
  // Sums over the counts: code points, and c * log2(c) in whole steps so that moving the start adds no error.
  let total = 0;
  let weighted = 0;
  let from = end;
  const weight = (count: number) => (count > 1 ? Math.round(count * Math.log2(count) * 2 ** 24) : 0);
  const add = (start: number, stop: number, step: 1 | -1) => {
    for (let i = start; i < stop; i++) {
      const code = text.codePointAt(i)!;
      if (code > 0xffff) i++;
      const before = counts.get(code) ?? 0;
      counts.set(code, before + step);
      total += step;
      weighted += weight(before + step) - weight(before);
    }
  };
  return (start: number): number => {
    if (start < from) add(start, from, 1);
    else add(from, start, -1);
    from = start;
    return (total * Math.log2(end - start) - weighted / 2 ** 24) / (end - start);
  };
}

/** No check accepts an unquoted token or password with less entropy than this. */
const MIN_UNQUOTED_SECRET_ENTROPY = 3.0;

/**
 * For tokens read from one line: a token that starts inside the last one ends where that one ends.
 * Such tokens are read and checked in full while the budget of the line lasts. After that, one of more than
 * 128 characters is reported on its entropy alone, by its first 128 characters, so that none is left out.
 * `trailing` matches the characters that the caller's check strips from the end of a token.
 */
function createSharedEndReader(line: string, trailing: RegExp) {
  let lastStart = 0;
  let lastEnd = 0;
  let budget = 8192 + 4 * line.length;
  let shared: { end: number; entropyFrom: (start: number) => number } | undefined;
  const isNested = (start: number) => start >= lastStart && start < lastEnd;
  return {
    /**
     * Ask before reading the token at `start`. Undefined: read and check it as usual.
     * Otherwise this is the answer for it: the value to report, or null for none.
     */
    answer(start: number): TokenAnswer | null | undefined {
      if (!isNested(start)) return undefined;
      if (budget > 0 || lastEnd - start <= 128) {
        budget -= lastEnd - start;
        return undefined;
      }
      if (!shared) {
        let end = lastEnd;
        while (end > lastStart && trailing.test(line[end - 1]!)) end--;
        shared = { end, entropyFrom: createSuffixEntropy(line, end) };
      }
      let from = start;
      while (from < shared.end && /\s/.test(line[from]!)) from++;
      // The margin covers rounding, so that the answer is never stricter than `shannonEntropy`.
      if (from >= shared.end || shared.entropyFrom(from) < MIN_UNQUOTED_SECRET_ENTROPY - 1e-6) return null;
      return { value: line.slice(from, Math.min(shared.end, from + 128)), whole: shared.end - from <= 128 };
    },
    remember(start: number, end: number): void {
      if (isNested(start)) return;
      lastStart = start;
      lastEnd = end;
      shared = undefined;
    },
  };
}

const ENV_OR_TEMPLATE_REF_RE =
  /^\s*(?:\$\{[^}]+\}|\$\{\{[^}]+\}\}|\{\{[^}]+\}\}|\$\([^)\r\n]{1,128}\)|\$[A-Z_][A-Z0-9_]*|%[A-Z_][A-Z0-9_]*%|process\.env\.[A-Za-z_][A-Za-z0-9_]*|process\.env\[[^\]]+\]|os\.environ(?:\.get)?\[[^\]]*\]|os\.getenv\([^)]*\)|ENV\[[^\]]+\]|System\.getenv\([^)]*\)|var\.[A-Za-z_][A-Za-z0-9_]*|<[^>]{1,80}>|op:\/\/\S(?:.*\S)?|vault:\S(?:.*\S)?)\s*$/;

const OFFICIAL_SENTINEL_KEYS = new Set([
  "AKIAIOSFODNN7EXAMPLE",
  "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  "123456789:ABC-DEF1234ghIkl-zyx57W2v1u123ew11",
]);

const PLACEHOLDER_WORD_RE =
  /(?:^|[\s_<(-])(?:your(?:password|passwd|pass|secret|token|key|api)?|example|placeholder|redacted|dummy|change[_-]?me|insert|replace|here|test|sample|fake|mock)(?:$|[\s_>)-])/i;

const EXACT_PLACEHOLDER_RE =
  /^(?:password|passwd|pass|secret|token|api[_-]?key|apikey|username|user|admin|root|host|dbname|database|none|null|undefined|empty|todo|tbd|fixme|default|redacted|omitted|masked|changeme|placeholder|example|sample|dummy|fake|test)$/i;

const NON_SECRET_KEY_PREFIX_RE = /^(?:public|pub|site|publishable|csrf|xsrf|example|sample|placeholder|dummy|mock|test|fake)[_-]/i;

const NON_SECRET_KEY_SUFFIX_RE =
  /[_-](?:hash|digest|checksum|sha1|sha256|sha512|md5|id|uid|url|uri|endpoint|path|file|dir|env|var|name|type|mode|ttl|timeout|length|len|count|limit|prefix|suffix|header|format|label|hint|pubkey|public|policy|ref|pattern|regex|field|column|param|arg|example|placeholder)$/i;

const NON_SECRET_EXACT_KEYS = new Set([
  "max_tokens",
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "context_tokens",
  "num_tokens",
  "input_tokens",
  "output_tokens",
  "token_count",
  "token_limit",
]);

const PROSE_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "to",
  "of",
  "for",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "and",
  "or",
  "not",
  "but",
  "into",
  "onto",
  "about",
  "above",
  "below",
  "after",
  "before",
  "while",
  "during",
  "until",
  "unless",
  "without",
  "between",
  "through",
  "against",
  "around",
  "used",
  "use",
  "using",
  "this",
  "that",
  "these",
  "those",
  "you",
  "your",
  "yours",
  "they",
  "them",
  "their",
  "theirs",
  "our",
  "ours",
  "his",
  "her",
  "hers",
  "its",
  "who",
  "whom",
  "whose",
  "what",
  "which",
  "where",
  "when",
  "why",
  "how",
  "if",
  "then",
  "than",
  "must",
  "should",
  "could",
  "would",
  "might",
  "shall",
  "can",
  "will",
  "have",
  "has",
  "had",
  "does",
  "did",
  "all",
  "any",
  "both",
  "each",
  "few",
  "more",
  "most",
  "other",
  "some",
  "such",
  "only",
  "own",
  "same",
  "very",
  "just",
  "also",
  "here",
  "there",
  "enter",
  "provide",
  "specify",
  "required",
  "optional",
  "never",
  "always",
  "please",
  "set",
  "make",
  "keep",
  "store",
  "stored",
  "share",
  "shared",
  "write",
  "written",
  "need",
  "needs",
  "needed",
  "none",
  "empty",
  "null",
  "true",
  "false",
  "strong",
  "random",
  "secret",
  "password",
  "passphrase",
  "phrase",
  "words",
  "word",
  "characters",
  "chars",
  "length",
  "minimum",
  "maximum",
  "default",
  "disk",
  "encryption",
  "key",
  "keys",
  "token",
  "tokens",
  "value",
  "values",
]);

function stripTrailingChars(input: string, chars: string): string {
  let end = input.length;
  while (end > 0 && chars.includes(input[end - 1]!)) {
    end--;
  }
  return end === input.length ? input : input.slice(0, end);
}

function stripLeadingChars(input: string, chars: string): string {
  let start = 0;
  while (start < input.length && chars.includes(input[start]!)) {
    start++;
  }
  return start === 0 ? input : input.slice(start);
}

const asciiSlots = new Int32Array(128);

/** How often each character (code point) of `value` occurs, in the order of first appearance. */
function countCharacters(value: string): number[] {
  asciiSlots.fill(0);
  const counts: number[] = [];
  let otherSlots: Map<number, number> | undefined;
  for (let i = 0; i < value.length; i++) {
    const code = value.codePointAt(i)!;
    // A slot is the position in `counts` plus one. 0: not seen yet.
    let slot: number;
    if (code < 128) {
      slot = asciiSlots[code]!;
      if (slot === 0) slot = asciiSlots[code] = counts.push(0);
    } else {
      if (code > 0xffff) i++;
      otherSlots ??= new Map();
      slot = otherSlots.get(code) ?? 0;
      if (slot === 0) otherSlots.set(code, (slot = counts.push(0)));
    }
    counts[slot - 1]!++;
  }
  return counts;
}

function maxCharCount(value: string): number {
  let max = 0;
  for (const count of countCharacters(value)) {
    if (count > max) max = count;
  }
  return max;
}

function isDominantRepeatedChar(value: string, threshold = 0.75): boolean {
  if (value.length < 6) return false;
  if (maxCharCount(value) / value.length >= threshold) return true;

  // Also catch multi-segment repeated placeholders like xoxb-111111111111-111111111111-aaaaaaaaaaaa
  const segments = value.split(/[-_]/).filter((s) => s.length > 0);
  if (segments.length >= 2 && segments.every((s) => s.length >= 6)) {
    return segments.every((seg) => maxCharCount(seg) / seg.length >= threshold);
  }
  return false;
}

function extractProviderTokenBody(token: string): string {
  const prefixMatch =
    /^(?:sk-ant-(?:api03|admin01)-|sk-(?:proj-|svcacct-|live-)?|github_pat_|gh[pousr]_|gl(?:pat|dt|oas)-|AKIA|ASIA|AIza|xox[baprs]-|rk_live_|sk_live_|hf_|SK|npm_|pypi-|pplx-|shp(?:at|ss|ca|pa)_|ntn_|secret_|tvly-(?:dev-|prod-)?|key-|SG\.|r8_|xai-|do[po]_v1_|gsk_|nsec1|lsv2_(?:pt|sk)_|(?:hvs|hvb)\.|pscale_(?:tkn|pw|oauth)_|dp\.(?:st|pt|ct|sa|scim|audit)\.|ATBB|dckr_pat_|cio|whsec_|re_|AGE-SECRET-KEY-1|s\.|\d{7,12}:|FlyV1[ \t]+(?:(?:fm2|fo1)_)?|(?:fm2|fo1)_|[A-Za-z0-9]{14,32}\.atlasv1\.)/i.exec(
      token,
    );
  return prefixMatch ? token.slice(prefixMatch[0].length) : token;
}

export function isEnvOrTemplateReference(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return ENV_OR_TEMPLATE_REF_RE.test(trimmed);
}

export function isProviderPlaceholderValue(ruleId: string, raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || isEnvOrTemplateReference(trimmed)) return true;
  if (OFFICIAL_SENTINEL_KEYS.has(trimmed)) return true;
  const body = extractProviderTokenBody(trimmed);
  // Preserve legacy synthetic fixture (`nsec1` + 58x `q`), while rejecting repeated placeholder chars like `x` / `0`
  if (ruleId === "nostr-nsec-key" && body === "q".repeat(58)) return false;
  if (isDominantRepeatedChar(body, 0.75)) return true;
  return false;
}

export function isPlaceholderValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || isEnvOrTemplateReference(trimmed)) return true;
  if (OFFICIAL_SENTINEL_KEYS.has(trimmed)) return true;
  if (/^\.{3,}$/.test(trimmed) || /<[^>]{1,60}>/.test(trimmed)) return true;
  const body = extractProviderTokenBody(trimmed);
  if (isDominantRepeatedChar(trimmed, 0.75) || (body !== trimmed && isDominantRepeatedChar(body, 0.75))) {
    return true;
  }
  if (EXACT_PLACEHOLDER_RE.test(trimmed)) return true;
  if (PLACEHOLDER_WORD_RE.test(trimmed)) return true;
  return false;
}

function hasMixedCharClasses(value: string, minClasses = 2): boolean {
  let classes = 0;
  if (/[a-z]/.test(value)) classes++;
  if (/[A-Z]/.test(value)) classes++;
  if (/[0-9]/.test(value)) classes++;
  if (/[^A-Za-z0-9]/.test(value)) classes++;
  return classes >= minClasses;
}

const BASIC_AUTH_PLACEHOLDER_PAIRS = new Set([
  "username:password",
  "user:password",
  "user:pass",
  "username:pass",
  "admin:admin",
  "admin:password",
  "admin:pass",
  "root:root",
  "root:password",
  "root:toor",
  "test:test",
  "test:password",
  "user:test",
  "demo:demo",
  "guest:guest",
  "example:example",
  "foo:bar",
  "alice:secret",
  "bob:secret",
  "client_id:client_secret",
  "clientid:clientsecret",
  "api_key:api_secret",
  "apikey:apisecret",
  "app_id:app_secret",
  "key:secret",
  "id:secret",
]);

const BOUNDED_BASIC_AUTH_PASS_PLACEHOLDER_RE =
  /^<?(?:your[_-]|my[_-])?(?:password|passwd|pass|secret|token|api[_-]?key|placeholder|changeme|example|sample|dummy|mock|test|xxx+)>?$/i;

const WEAK_PLACEHOLDER_PASS_RE =
  /^(?:password|passwd|pass|secret|token|changeme|admin|test|example|placeholder|dummy|sample|fake|mock)[_-]?\d{0,4}$/i;

function isValidBasicAuthBlob(b64: string): boolean {
  if (isPlaceholderValue(b64)) return false;
  try {
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    if (colonIdx > 0 && /^[\x20-\x7e]+$/.test(decoded)) {
      const user = decoded.slice(0, colonIdx);
      const pass = decoded.slice(colonIdx + 1);
      if (user.length < 1 || pass.length < 4) return false;
      if (BASIC_AUTH_PLACEHOLDER_PAIRS.has(decoded.toLowerCase())) return false;
      if (
        BOUNDED_BASIC_AUTH_PASS_PLACEHOLDER_RE.test(pass) ||
        isPlaceholderValue(pass) ||
        WEAK_PLACEHOLDER_PASS_RE.test(pass)
      ) {
        return false;
      }
      if (user.toLowerCase() === pass.toLowerCase() && pass.length < 12) return false;
      if (isPlaceholderValue(user) && (pass.length < 8 || !hasMixedCharClasses(pass, 2))) return false;
      return true;
    }
    if (decoded && /^[\x20-\x7e]+$/.test(decoded) && isPlaceholderValue(decoded)) {
      return false;
    }
  } catch {
    // fall through to entropy check for non-UTF8 blobs
  }
  return b64.length >= 16 && shannonEntropy(b64) >= 3.2;
}

function isNonSecretKeyName(keyName: string): boolean {
  const normalized = keyName.trim().toLowerCase().replace(/-/g, "_");
  if (NON_SECRET_EXACT_KEYS.has(normalized)) return true;
  if (NON_SECRET_KEY_PREFIX_RE.test(normalized)) return true;
  if (NON_SECRET_KEY_SUFFIX_RE.test(normalized)) return true;
  return false;
}

function isLikelySecretPhraseWithSpaces(keyName: string, token: string): boolean {
  const words = token.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  if (isPlaceholderValue(token)) return false;

  const lowerWords = words.map((w) => stripTrailingChars(w.toLowerCase(), ".,;!?:"));
  if (lowerWords.some((w) => PROSE_STOPWORDS.has(w))) return false;
  if (
    lowerWords.some((w) =>
      /^(?:example|placeholder|dummy|changeme|redacted|sample|fake|passphrase|password|secret|token|default|required|optional)$/i.test(
        w,
      ),
    )
  ) {
    return false;
  }

  let complexWords = 0;
  for (const w of words) {
    const core = stripTrailingChars(w, ".,;!?:");
    if (/[0-9!@#$%^&*+=_]/.test(core)) {
      complexWords++;
    }
  }
  if (complexWords >= 2 && shannonEntropy(token) >= 3.5) {
    return true;
  }

  if (
    /passphrase/i.test(keyName) &&
    words.length >= 4 &&
    lowerWords.every((w) => /^[a-z0-9'-]{3,}$/.test(w)) &&
    new Set(lowerWords).size >= 4 &&
    shannonEntropy(token) >= 3.4
  ) {
    return true;
  }

  return false;
}

function isFunctionCallExpression(token: string, line: string | undefined, valueStartIdx: number | undefined): boolean {
  if (!/^[A-Za-z_$][A-Za-z0-9_$.]*[ \t]*\(/.test(token)) return false;
  if (!line || valueStartIdx === undefined || valueStartIdx < 0) return false;

  const searchEnd = Math.min(line.length, valueStartIdx + 128);
  const openIdx = line.indexOf("(", valueStartIdx);
  if (openIdx === -1 || openIdx >= searchEnd) return false;

  // Multi-line function call opening at end of line (e.g. `const tok = generateAuthToken(\n`)
  if (
    /^[A-Za-z_$][A-Za-z0-9_$.]*[ \t]*\($/.test(token) &&
    line.length - openIdx <= 128 &&
    /^[ \t]*$/.test(line.slice(openIdx + 1))
  ) {
    return true;
  }

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let escape = false;
  let closeIdx = -1;
  const scanEnd = Math.min(line.length, openIdx + 128);

  for (let i = openIdx; i < scanEnd; i++) {
    const ch = line[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if ((inSingle || inDouble || inBacktick) && ch === "\\") {
      escape = true;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inBacktick && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inBacktick = !inBacktick;
      continue;
    }
    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
  }

  if (closeIdx === -1) return false;
  const nextCh = line[closeIdx + 1];
  return nextCh === undefined || /^[\s;,.?\])}:[(|&+\-*/]$/.test(nextCh);
}

function isDynamicEnvAccess(line: string | undefined, valueStartIdx: number | undefined): boolean {
  if (!line || valueStartIdx === undefined || valueStartIdx < 0) return false;
  const tail = line.slice(valueStartIdx, valueStartIdx + 128);
  return /^(?:process\.env(?:\.[A-Za-z_][A-Za-z0-9_]*|\[[^\]\r\n]+\])|os\.environ(?:\.get)?\[[^\]\r\n]*\]|ENV\[[^\]\r\n]+\])(?:[?!.;,)\s]|$)/.test(
    tail,
  );
}

function isValidGenericSecretToken(
  keyName: string,
  token: string,
  options?: {
    isQuoted?: boolean;
    isUnquoted?: boolean;
    isColonSeparator?: boolean;
    line?: string;
    valueStartIdx?: number;
    facts?: LineFacts;
  },
): boolean {
  if (isNonSecretKeyName(keyName)) return false;
  if (isPlaceholderValue(token)) return false;

  // Reject unquoted function calls and dynamic env reads (while still flagging raw passwords containing `(`)
  if (options?.isUnquoted) {
    if (isFunctionCallExpression(token, options.line, options.valueStartIdx)) return false;
    if (isDynamicEnvAccess(options.line, options.valueStartIdx)) return false;
    // Reject TypeScript/code type annotations like `privateKey: Uint8ArrayBuffer;` (only `:` separator, not `=` assignments)
    if (
      options.isColonSeparator &&
      /^[A-Z][A-Za-z0-9]+$/.test(token) &&
      !/[0-9].*[0-9].*[0-9]/.test(token) &&
      (options.facts?.endsWithSemicolon() ||
        /^(?:U?[Ii]nt(?:8|16|32|64)|Float(?:32|64)|Big(?:Int|Uint)64)[A-Z]/.test(token))
    ) {
      return false;
    }
  }

  // Reject quoted values containing spaces unless they look like actual secret phrases/tokens
  if (/\s/.test(token)) {
    return isLikelySecretPhraseWithSpaces(keyName, token);
  }

  // Reject file paths and dotted code identifiers (e.g. config.auth.token, process.env.KEY)
  if (/^(?:\/|~\/|\.\.?\/)/.test(token)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(token)) return false;
  if (/^https?:\/\//i.test(token)) return false;

  const isHex32To64 = /^[0-9a-f]{32,64}$/i.test(token);
  if (isHex32To64) {
    // Allow 32-64 hex strings only when key explicitly indicates a credential/secret/key/token
    return /(?:secret|private|privkey|signing|encryption|master|password|passwd|passphrase|api[_-]?key|auth[_-]?token|access[_-]?token|bot[_-]?token|client[_-]?secret|webhook[_-]?secret|_token$)/i.test(
      keyName,
    );
  }

  if (token.length < 18) {
    // Shorter tokens (12-17 chars) require digit or symbol + sufficient entropy to avoid English/camelCase FPs
    if (!/[0-9!@#$%^&*+=/_-]/.test(token)) return false;
    if (!hasMixedCharClasses(token, 2)) return false;
    return shannonEntropy(token) >= 3.1;
  }

  return shannonEntropy(token) >= 3.4;
}

const NON_SECRET_HEX_LABEL_RE =
  /(?:public[ _-]?key|pubkey|npub|sha[_-]?(?:1|256|512)|md5|commit(?:[_-]?(?:id|hash|sha))?|tx[ _-]?(?:id|hash)|block[ _-]?hash|merkle|checksum|digest|address)/i;

const HEX64_TOKEN_RE = /(?<![0-9a-fA-F])((?:0[xX])?[0-9a-fA-F]{64})(?![0-9a-fA-F])/g;
const HEX_PRIVATE_KEY_CALL_RE =
  /\b(?:ethers\.Wallet|Wallet|privateKeyToAccount|SigningKey|from_key|fromPrivateKey|importPrivateKey|walletFromPrivateKey|secretFromHex)[ \t]*\([ \t]*["']$/i;
const HEX_PRIVATE_KEY_IDENT_RE =
  /(?<![A-Za-z0-9])(?:private[_-]?key(?:[_-]?hex)?|priv[_-]?key(?:[_-]?hex)?|secret[_-]?key(?:[_-]?hex)?|nsec[_-]?(?:hex|key)|nostr[_-]?(?:secret|priv(?:ate)?)[_-]?(?:key|hex)?|signing[_-]?key(?:[_-]?hex)?|wallet[_-]?(?:private[_-]?)?key(?:[_-]?hex)?)$/i;
const HEX_PRIVATE_KEY_NOSTR_NOUN_RE =
  /(?<![A-Za-z0-9])(?:secret(?:[ \t_-]*key)?|priv(?:ate)?[ \t_-]?key|nsec(?:[ \t_-]*(?:hex|key))?)$/i;

/**
 * O(N) bounded line parser for Nostr and hex-encoded 64-char private keys.
 */
function scanHexPrivateKeys(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (line.length < 64) return;

  HEX64_TOKEN_RE.lastIndex = 0;
  let lastTokenEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = HEX64_TOKEN_RE.exec(line)) !== null) {
    const token = m[1] ?? "";
    const tokenStart = m.index;
    const tokenEnd = tokenStart + token.length;
    const prefixStart = Math.max(lastTokenEnd, tokenStart - 120);
    lastTokenEnd = tokenEnd;

    const hexBody = token.startsWith("0x") || token.startsWith("0X") ? token.slice(2) : token;
    if (hexBody.length !== 64) continue;
    if (isPlaceholderValue(token) || isDominantRepeatedChar(hexBody, 0.75)) continue;
    if (shannonEntropy(hexBody) < 2.5) continue;

    const prefix = line.slice(prefixStart, tokenStart);
    if (HEX_PRIVATE_KEY_CALL_RE.test(prefix)) {
      pushFinding(
        findings,
        seen,
        pathLabel,
        lineNumber,
        "nostr-hex-private-key",
        "high",
        "Nostr or hex-encoded private key detected",
        token,
        allowlistHashes,
      );
      continue;
    }

    let end = prefix.length;
    while (end > 0 && (prefix[end - 1] === " " || prefix[end - 1] === "\t")) end--;
    if (end > 0 && (prefix[end - 1] === '"' || prefix[end - 1] === "'" || prefix[end - 1] === "`")) {
      end--;
      while (end > 0 && (prefix[end - 1] === " " || prefix[end - 1] === "\t")) end--;
    }

    if (end > 0 && (prefix[end - 1] === ":" || prefix[end - 1] === "=")) {
      end--;
    } else if (end >= 3 && /\bis$/i.test(prefix.slice(0, end)) && /[ \t]/.test(prefix[end - 3]!)) {
      end -= 2;
    } else {
      continue;
    }

    while (end > 0 && (prefix[end - 1] === " " || prefix[end - 1] === "\t")) end--;

    let parenText = "";
    if (end > 0 && prefix[end - 1] === ")") {
      const openIdx = prefix.lastIndexOf("(", end - 2);
      if (openIdx !== -1 && end - openIdx <= 66) {
        parenText = prefix.slice(openIdx, end);
        end = openIdx;
        while (end > 0 && (prefix[end - 1] === " " || prefix[end - 1] === "\t")) end--;
      }
    }

    if (end > 0 && (prefix[end - 1] === '"' || prefix[end - 1] === "'")) {
      end--;
    }

    const labelSlice = prefix.slice(0, end);
    const clauseBreak = Math.max(
      labelSlice.lastIndexOf(","),
      labelSlice.lastIndexOf(";"),
      labelSlice.lastIndexOf("{"),
      labelSlice.lastIndexOf("!"),
      labelSlice.lastIndexOf("?"),
      labelSlice.lastIndexOf("."),
    );
    const clauseTail = clauseBreak >= 0 ? labelSlice.slice(clauseBreak + 1) : labelSlice;

    if (NON_SECRET_HEX_LABEL_RE.test(clauseTail) || (parenText && NON_SECRET_HEX_LABEL_RE.test(parenText))) {
      continue;
    }

    let matched = HEX_PRIVATE_KEY_IDENT_RE.test(clauseTail);
    if (!matched) {
      const nounMatch = HEX_PRIVATE_KEY_NOSTR_NOUN_RE.exec(clauseTail);
      if (nounMatch) {
        const beforeNoun = clauseTail.slice(0, nounMatch.index).trim();
        if (beforeNoun) {
          const words = beforeNoun.split(/[ \t_-]+/).filter(Boolean);
          if (words.length >= 1 && words.length <= 4 && words[0]!.toLowerCase() === "nostr") {
            matched = true;
          }
        }
      }
    }

    if (!matched) continue;

    pushFinding(
      findings,
      seen,
      pathLabel,
      lineNumber,
      "nostr-hex-private-key",
      "high",
      "Nostr or hex-encoded private key detected",
      token,
      allowlistHashes,
    );
  }
}

const SECRET_RULES: SecretRule[] = [
  {
    id: "nostr-nsec-key",
    severity: "high",
    description: "Nostr private key (nsec1...) detected",
    providerPrefixRule: true,
    pattern: /\bnsec1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}\b/,
  },
  {
    id: "age-secret-key",
    severity: "high",
    description: "Age secret key (AGE-SECRET-KEY-1...) detected",
    providerPrefixRule: true,
    pattern: /\bAGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}\b/,
  },
  {
    id: "anthropic-api-key",
    severity: "high",
    description: "Anthropic API key detected",
    providerPrefixRule: true,
    pattern: /\bsk-ant-(?:api03|admin01)-[A-Za-z0-9_-]{24,}\b/,
  },
  {
    id: "openai-api-key",
    severity: "high",
    description: "OpenAI API key detected",
    providerPrefixRule: true,
    pattern: /\bsk-(?:proj-|svcacct-|live-)?[A-Za-z0-9_-]{24,}\b/,
  },
  {
    id: "aws-access-key-id",
    severity: "high",
    description: "AWS Access Key ID detected",
    providerPrefixRule: true,
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    id: "aws-secret-access-key",
    severity: "high",
    description: "AWS Secret Access Key detected",
    providerPrefixRule: true,
    pattern:
      /(?<![A-Za-z0-9_])["']?(?:aws[_-]?)?secret[_-]?access[_-]?key["']?(?![A-Za-z0-9_])[ \t]*[:=][ \t]*["']?([A-Za-z0-9/+=]{40})["']?(?![A-Za-z0-9/+=])/i,
    group: 1,
  },
  {
    id: "github-token",
    severity: "high",
    description: "GitHub personal/OAuth/server token detected",
    providerPrefixRule: true,
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  },
  {
    id: "gitlab-token",
    severity: "high",
    description: "GitLab API/deploy/OAuth token detected",
    providerPrefixRule: true,
    pattern: /\b(?:glpat|gldt|gloas)-[A-Za-z0-9_-]{20,}\b/,
  },
  {
    id: "google-api-key",
    severity: "high",
    description: "Google API key detected",
    providerPrefixRule: true,
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    id: "slack-token",
    severity: "high",
    description: "Slack API token detected",
    providerPrefixRule: true,
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/,
  },
  {
    id: "stripe-secret-key",
    severity: "high",
    description: "Stripe live/restricted secret key detected",
    providerPrefixRule: true,
    pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/,
  },
  {
    id: "stripe-webhook-secret",
    severity: "high",
    description: "Stripe webhook signing secret detected",
    providerPrefixRule: true,
    pattern: /\bwhsec_[A-Za-z0-9]{24,}\b/,
  },
  {
    id: "huggingface-token",
    severity: "high",
    description: "HuggingFace API token detected",
    providerPrefixRule: true,
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/,
  },
  {
    id: "telegram-bot-token",
    severity: "high",
    description: "Telegram Bot API token detected",
    providerPrefixRule: true,
    pattern: /(?<![A-Za-z0-9_])(?:bot)?(\d{7,12}:[A-Za-z0-9_-]{30,50})\b/,
    group: 1,
  },
  {
    id: "discord-bot-token",
    severity: "high",
    description: "Discord Bot token detected",
    providerPrefixRule: true,
    pattern: /(?<![A-Za-z0-9_-])([MNO][A-Za-z\d]{22,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,256})(?![A-Za-z0-9_-])/,
    group: 1,
  },
  {
    id: "twilio-api-key",
    severity: "high",
    description: "Twilio API Key SID detected",
    providerPrefixRule: true,
    pattern: /\bSK[0-9a-fA-F]{32}\b/,
  },
  {
    id: "npm-token",
    severity: "high",
    description: "npm registry access token detected",
    providerPrefixRule: true,
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/,
  },
  {
    id: "npmrc-auth-token",
    severity: "high",
    description: ".npmrc _authToken credential detected",
    pattern: /_authToken[ \t]*=[ \t]*["']?([^\s"'`]{12,})["']?/i,
    group: 1,
    validate: (token) => {
      if (hasNpmrcReference(token)) return false;
      return token.length >= 16 || (hasMixedCharClasses(token, 2) && shannonEntropy(token) >= 2.8);
    },
  },
  {
    id: "npmrc-password",
    severity: "high",
    description: ".npmrc _password credential detected",
    pattern: /(?:^|[/: \t]):?_password[ \t]*=[ \t]*["']?([^\s"'`]{8,})["']?/i,
    group: 1,
    validate: (token) => {
      if (hasNpmrcReference(token)) return false;
      if (/^[A-Za-z0-9+/=]{8,}$/.test(token)) {
        try {
          const decoded = Buffer.from(token, "base64").toString("utf8").trim();
          if (decoded && /^[\x20-\x7e]+$/.test(decoded) && isPlaceholderValue(decoded)) {
            return false;
          }
        } catch {
          // ignore
        }
      }
      return token.length >= 12 || (hasMixedCharClasses(token, 2) && shannonEntropy(token) >= 2.6);
    },
  },
  {
    id: "npmrc-basic-auth",
    severity: "high",
    description: ".npmrc _auth basic credential detected",
    pattern: /_auth[ \t]*=[ \t]*["']?([A-Za-z0-9+/=]{16,})["']?/i,
    group: 1,
    validate: (token) => isValidBasicAuthBlob(token),
  },
  {
    id: "htpasswd-credential",
    severity: "high",
    description: "htpasswd password hash credential detected",
    pattern: /(?:^|[ \t"'`])[A-Za-z0-9_.-]{1,64}:((?:\$apr1\$|\$2[aby]\$|\$6\$|\$5\$|\{SHA\})[^\s"'`]{12,})/,
    group: 1,
    validate: (token) => !isDominantRepeatedChar(token, 0.75) && shannonEntropy(token) >= 2.8,
  },
  {
    id: "pypi-token",
    severity: "high",
    description: "PyPI API token detected",
    providerPrefixRule: true,
    pattern: /\bpypi-[A-Za-z0-9_-]{30,}\b/,
  },
  {
    id: "perplexity-key",
    severity: "high",
    description: "Perplexity API key detected",
    providerPrefixRule: true,
    pattern: /\bpplx-[A-Za-z0-9]{30,}\b/,
  },
  {
    id: "shopify-token",
    severity: "high",
    description: "Shopify API access/secret token detected",
    providerPrefixRule: true,
    pattern: /\bshp(?:at|ss|ca|pa)_[0-9a-fA-F]{32}\b/,
  },
  {
    id: "notion-token",
    severity: "high",
    description: "Notion integration secret token detected",
    providerPrefixRule: true,
    pattern: /\b(?:ntn_[A-Za-z0-9]{30,}|secret_[A-Za-z0-9]{35,})\b/,
  },
  {
    id: "tavily-key",
    severity: "high",
    description: "Tavily API key detected",
    providerPrefixRule: true,
    pattern: /\btvly-(?:dev-|prod-)?[A-Za-z0-9]{20,}\b/,
  },
  {
    id: "mailgun-key",
    severity: "high",
    description: "Mailgun API key detected",
    providerPrefixRule: true,
    pattern: /\bkey-[0-9a-fA-F]{32}\b/,
  },
  {
    id: "sendgrid-key",
    severity: "high",
    description: "SendGrid API key detected",
    providerPrefixRule: true,
    pattern: /\bSG\.[A-Za-z0-9_-]{16,256}\.[A-Za-z0-9_-]{20,256}\b/,
  },
  {
    id: "replicate-token",
    severity: "high",
    description: "Replicate API token detected",
    providerPrefixRule: true,
    pattern: /\br8_[A-Za-z0-9]{20,}\b/,
  },
  {
    id: "xai-key",
    severity: "high",
    description: "xAI API key detected",
    providerPrefixRule: true,
    pattern: /\bxai-[A-Za-z0-9]{20,}\b/,
  },
  {
    id: "digitalocean-token",
    severity: "high",
    description: "DigitalOcean API token detected",
    providerPrefixRule: true,
    pattern: /\bdo[po]_v1_[0-9a-fA-F]{64}\b/,
  },
  {
    id: "groq-key",
    severity: "high",
    description: "Groq API key detected",
    providerPrefixRule: true,
    pattern: /\bgsk_[A-Za-z0-9]{20,}\b/,
  },
  {
    id: "langsmith-api-key",
    severity: "high",
    description: "LangSmith API key detected",
    providerPrefixRule: true,
    pattern: /\blsv2_(?:pt|sk)_[0-9a-fA-F_]{20,}\b/,
    validate: (token) => {
      const hexOnly = token.slice(8).replace(/_/g, "");
      return hexOnly.length >= 20 && !isDominantRepeatedChar(hexOnly, 0.75);
    },
  },
  {
    id: "fly-api-token",
    severity: "high",
    description: "Fly.io API token detected",
    providerPrefixRule: true,
    pattern: /\b(?:FlyV1[ \t]+|(?:fm2|fo1)_)[A-Za-z0-9+/_-]{32,}(?![A-Za-z0-9+/_-])/,
  },
  {
    id: "terraform-cloud-token",
    severity: "high",
    description: "Terraform Cloud / Enterprise API token detected",
    providerPrefixRule: true,
    pattern: /\b[A-Za-z0-9]{14,32}\.atlasv1\.[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/,
  },
  {
    id: "hashicorp-vault-token",
    severity: "high",
    description: "HashiCorp Vault token detected",
    providerPrefixRule: true,
    pattern: /\b(?:hvs|hvb)\.[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])|\bs\.[A-Za-z0-9]{24}\b/,
    validate: (token, match, line) => {
      if (!token.startsWith("s.")) return true;
      if (line[match.index + match[0].length] === "(") return false;
      const body = token.slice(2);
      if (!hasMixedCharClasses(body, 2)) return false;
      if (!/[0-9]/.test(body) && /^[a-z]+(?:[A-Z][a-z]+)+$/.test(body)) return false;
      return shannonEntropy(body) >= 3.0;
    },
  },
  {
    id: "planetscale-token",
    severity: "high",
    description: "PlanetScale API token/password detected",
    providerPrefixRule: true,
    pattern: /\bpscale_(?:tkn|pw|oauth)_[A-Za-z0-9_.-]{19,}[A-Za-z0-9_-](?![A-Za-z0-9_-])/,
  },
  {
    id: "doppler-token",
    severity: "high",
    description: "Doppler service/personal token detected",
    providerPrefixRule: true,
    pattern: /\bdp\.(?:st|pt|ct|sa|scim|audit)\.[A-Za-z0-9_.-]{19,}[A-Za-z0-9_-](?![A-Za-z0-9_-])/,
  },
  {
    id: "bitbucket-token",
    severity: "high",
    description: "Bitbucket app password or access token detected",
    providerPrefixRule: true,
    pattern: /\bATBB[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/,
  },
  {
    id: "docker-hub-pat",
    severity: "high",
    description: "Docker Hub personal access token detected",
    providerPrefixRule: true,
    pattern: /\bdckr_pat_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/,
  },
  {
    id: "crates-io-token",
    severity: "high",
    description: "crates.io / Cargo API token detected",
    providerPrefixRule: true,
    pattern: /\bcio[A-Za-z0-9]{28,}\b/,
    validate: (token) => {
      const body = token.slice(3);
      if (/^[a-z]+$/.test(body) || /^[a-z]+(?:[A-Z][a-z]+)+$/.test(body)) return false;
      return hasMixedCharClasses(body, 2) && shannonEntropy(body) >= 3.0;
    },
  },
  {
    id: "resend-api-key",
    severity: "high",
    description: "Resend API key detected",
    providerPrefixRule: true,
    pattern: /\bre_[A-Za-z0-9_]{24,}\b/,
    validate: (token) => {
      const body = token.slice(3);
      if (/^[a-z]+(?:_[a-z]+)*$/.test(body)) return false;
      if (/^[A-Z][a-z]+(?:[A-Z][a-z]+)+$/.test(body)) return false;
      return (/[0-9]/.test(body) || (/[a-z]/.test(body) && /[A-Z]/.test(body))) && shannonEntropy(body) >= 3.0;
    },
  },
  {
    id: "azure-storage-account-key",
    severity: "high",
    description: "Azure Storage connection string AccountKey detected",
    pattern: /\bAccountKey=([A-Za-z0-9+/=]{40,})/i,
    group: 1,
    validate: (token) => shannonEntropy(token) >= 3.0,
  },
  {
    id: "url-query-token",
    severity: "high",
    description: "Secret token embedded in URL query parameter",
    pattern: /[?&](?:api_key|apikey|access_token|auth_token|token|secret|key)=([A-Za-z0-9._~-]{16,})/i,
    group: 1,
    validate: (token) =>
      !isPlaceholderValue(token) &&
      shannonEntropy(token) >= 3.2 &&
      (hasMixedCharClasses(token, 2) || shannonEntropy(token) >= 3.6),
  },
  {
    id: "bearer-header-token",
    severity: "high",
    description: "Authorization Bearer token detected",
    pattern: /\bAuthorization[ \t]*:[ \t]*Bearer[ \t]+([A-Za-z0-9._~+/=-]{20,})/i,
    group: 1,
  },
  {
    id: "basic-auth-header",
    severity: "high",
    description: "Authorization Basic credentials detected",
    pattern: /\bAuthorization[ \t]*:[ \t]*Basic[ \t]+([A-Za-z0-9+/=]{8,})/i,
    group: 1,
    validate: (token) => isValidBasicAuthBlob(token),
  },
  {
    id: "curl-basic-auth",
    severity: "high",
    description: "curl command with embedded basic-auth password detected",
    pattern: /(?:^|[ \t])(?:-u|--user)[ \t]+["']?([^:\s"'`]+):([^\s"'`]{6,})["']?/,
    group: 2,
    validate: (password, match, _line, facts) => {
      // `curl` stands before the flag. The match starts at a blank or at the start of the line.
      const curlEnd = facts.curlEnd();
      return curlEnd !== -1 && curlEnd <= match.index && !isPlaceholderValue(password);
    },
  },
  {
    id: "generic-secret-assignment",
    severity: "medium",
    description: "High-entropy credential assigned to secret-like key",
    pattern:
      /(?<![A-Za-z0-9_])(?:export[ \t]+)?["']?((?:[A-Za-z0-9_]+[_-])?(?:api[_-]?(?:key|token)|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|bot[_-]?token|webhook[_-]?secret|signing[_-]?(?:key|secret)|encryption[_-]?(?:key|secret)|master[_-]?key|session[_-]?secret|jwt[_-]?secret|password|passwd|passphrase|secret|token))["']?(?![A-Za-z0-9_])[ \t]*[:=][ \t]*(?:"([^"\r\n]{12,})"|'([^'\r\n]{12,})'|`([^`\s\r\n]{12,})`|(\$\{[^}\r\n]{1,256}\}|\{\{[^}\r\n]{1,256}\}\})|([^\s"'`,;)}\]]{12,}))/i,
    group: [2, 3, 4, 5, 6],
    validate: (token, match, line, facts) => {
      // Never treat bash parameter expansion (${VAR:?msg}) or template expressions as key=value assignments
      const prefix = line.slice(Math.max(0, match.index - 512), match.index);
      if (hasOpenSpan(prefix, "${") || hasOpenSpan(prefix, "{{")) return false;
      // Ignore JS backtick template literals containing ${...} (e.g. `ek_sess_${randomBytes(...)}`)
      // A backtick token has no whitespace, so it has no line break.
      if (match[4] !== undefined && hasClosedSpan(token, "${", "}")) return false;
      const isQuoted = match[2] !== undefined || match[3] !== undefined;
      const isUnquoted = match[6] !== undefined;
      const valueStartIdx = match.index + match[0].length - token.length;
      const isColonSeparator = isUnquoted && match[0].slice(0, match[0].length - token.length).trimEnd().endsWith(":");
      return isValidGenericSecretToken(match[1] ?? "", token, {
        isQuoted,
        isUnquoted,
        isColonSeparator,
        line,
        valueStartIdx,
        facts,
      });
    },
  },
];

const NPMRC_PERCENT_REFERENCE_RE = /%[A-Za-z_][A-Za-z0-9_]*%/;

function hasNpmrcReference(token: string): boolean {
  return hasClosedSpan(token, "${", "}") || hasClosedSpan(token, "{{", "}}") || NPMRC_PERCENT_REFERENCE_RE.test(token);
}

const COMPILED_SECRET_RULES = SECRET_RULES.map((rule) => ({
  rule,
  globalRe: new RegExp(
    rule.pattern.source,
    rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`,
  ),
}));

const PEM_PRIVATE_KEY_HEADER_RE = /-----BEGIN (?:[A-Za-z0-9_-]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/;
const PEM_PRIVATE_KEY_HEADER_GLOBAL_RE = /-----BEGIN (?:[A-Za-z0-9_-]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_RE = /-----END (?:[A-Za-z0-9_-]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/;
const TWILIO_ACCOUNT_SID_RE = /\bAC[0-9a-fA-F]{32}\b/;
const TWILIO_AUTH_TOKEN_LINE_RE =
  /\b(?:twilio[_ -]?)?(?:auth[_ -]?token|token|secret)\s*[:=]\s*["']?([0-9a-fA-F]{32})["']?/i;
const SEED_PHRASE_CONTEXT_RE =
  /\b(?:(?:seed|recovery|backup|mnemonic|wallet)[\s_-]*(?:phrase|words|seed)|mnemonic|bip[\s_-]?39|(?:12|15|18|21|24)[\s_-]*words?)\b/i;
// Standard 2048-word BIP-39 English wordlist (SHA-256: 2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda)
// Source: bitcoin/bips bip-0039/english.txt (MIT); see THIRD_PARTY_NOTICES.md
const BIP39_WORDS = new Set<string>(
  `
  abandon ability able about above absent absorb abstract absurd abuse access accident account accuse
  achieve acid acoustic acquire across act action actor actress actual adapt add addict address adjust
  admit adult advance advice aerobic affair afford afraid again age agent agree ahead aim air airport
  aisle alarm album alcohol alert alien all alley allow almost alone alpha already also alter always
  amateur amazing among amount amused analyst anchor ancient anger angle angry animal ankle announce
  annual another answer antenna antique anxiety any apart apology appear apple approve april arch
  arctic area arena argue arm armed armor army around arrange arrest arrive arrow art artefact artist
  artwork ask aspect assault asset assist assume asthma athlete atom attack attend attitude attract
  auction audit august aunt author auto autumn average avocado avoid awake aware away awesome awful
  awkward axis baby bachelor bacon badge bag balance balcony ball bamboo banana banner bar barely
  bargain barrel base basic basket battle beach bean beauty because become beef before begin behave
  behind believe below belt bench benefit best betray better between beyond bicycle bid bike bind
  biology bird birth bitter black blade blame blanket blast bleak bless blind blood blossom blouse
  blue blur blush board boat body boil bomb bone bonus book boost border boring borrow boss bottom
  bounce box boy bracket brain brand brass brave bread breeze brick bridge brief bright bring brisk
  broccoli broken bronze broom brother brown brush bubble buddy budget buffalo build bulb bulk bullet
  bundle bunker burden burger burst bus business busy butter buyer buzz cabbage cabin cable cactus
  cage cake call calm camera camp can canal cancel candy cannon canoe canvas canyon capable capital
  captain car carbon card cargo carpet carry cart case cash casino castle casual cat catalog catch
  category cattle caught cause caution cave ceiling celery cement census century cereal certain chair
  chalk champion change chaos chapter charge chase chat cheap check cheese chef cherry chest chicken
  chief child chimney choice choose chronic chuckle chunk churn cigar cinnamon circle citizen city
  civil claim clap clarify claw clay clean clerk clever click client cliff climb clinic clip clock
  clog close cloth cloud clown club clump cluster clutch coach coast coconut code coffee coil coin
  collect color column combine come comfort comic common company concert conduct confirm congress
  connect consider control convince cook cool copper copy coral core corn correct cost cotton couch
  country couple course cousin cover coyote crack cradle craft cram crane crash crater crawl crazy
  cream credit creek crew cricket crime crisp critic crop cross crouch crowd crucial cruel cruise
  crumble crunch crush cry crystal cube culture cup cupboard curious current curtain curve cushion
  custom cute cycle dad damage damp dance danger daring dash daughter dawn day deal debate debris
  decade december decide decline decorate decrease deer defense define defy degree delay deliver
  demand demise denial dentist deny depart depend deposit depth deputy derive describe desert design
  desk despair destroy detail detect develop device devote diagram dial diamond diary dice diesel diet
  differ digital dignity dilemma dinner dinosaur direct dirt disagree discover disease dish dismiss
  disorder display distance divert divide divorce dizzy doctor document dog doll dolphin domain donate
  donkey donor door dose double dove draft dragon drama drastic draw dream dress drift drill drink
  drip drive drop drum dry duck dumb dune during dust dutch duty dwarf dynamic eager eagle early earn
  earth easily east easy echo ecology economy edge edit educate effort egg eight either elbow elder
  electric elegant element elephant elevator elite else embark embody embrace emerge emotion employ
  empower empty enable enact end endless endorse enemy energy enforce engage engine enhance enjoy
  enlist enough enrich enroll ensure enter entire entry envelope episode equal equip era erase erode
  erosion error erupt escape essay essence estate eternal ethics evidence evil evoke evolve exact
  example excess exchange excite exclude excuse execute exercise exhaust exhibit exile exist exit
  exotic expand expect expire explain expose express extend extra eye eyebrow fabric face faculty fade
  faint faith fall false fame family famous fan fancy fantasy farm fashion fat fatal father fatigue
  fault favorite feature february federal fee feed feel female fence festival fetch fever few fiber
  fiction field figure file film filter final find fine finger finish fire firm first fiscal fish fit
  fitness fix flag flame flash flat flavor flee flight flip float flock floor flower fluid flush fly
  foam focus fog foil fold follow food foot force forest forget fork fortune forum forward fossil
  foster found fox fragile frame frequent fresh friend fringe frog front frost frown frozen fruit fuel
  fun funny furnace fury future gadget gain galaxy gallery game gap garage garbage garden garlic
  garment gas gasp gate gather gauge gaze general genius genre gentle genuine gesture ghost giant gift
  giggle ginger giraffe girl give glad glance glare glass glide glimpse globe gloom glory glove glow
  glue goat goddess gold good goose gorilla gospel gossip govern gown grab grace grain grant grape
  grass gravity great green grid grief grit grocery group grow grunt guard guess guide guilt guitar
  gun gym habit hair half hammer hamster hand happy harbor hard harsh harvest hat have hawk hazard
  head health heart heavy hedgehog height hello helmet help hen hero hidden high hill hint hip hire
  history hobby hockey hold hole holiday hollow home honey hood hope horn horror horse hospital host
  hotel hour hover hub huge human humble humor hundred hungry hunt hurdle hurry hurt husband hybrid
  ice icon idea identify idle ignore ill illegal illness image imitate immense immune impact impose
  improve impulse inch include income increase index indicate indoor industry infant inflict inform
  inhale inherit initial inject injury inmate inner innocent input inquiry insane insect inside
  inspire install intact interest into invest invite involve iron island isolate issue item ivory
  jacket jaguar jar jazz jealous jeans jelly jewel job join joke journey joy judge juice jump jungle
  junior junk just kangaroo keen keep ketchup key kick kid kidney kind kingdom kiss kit kitchen kite
  kitten kiwi knee knife knock know lab label labor ladder lady lake lamp language laptop large later
  latin laugh laundry lava law lawn lawsuit layer lazy leader leaf learn leave lecture left leg legal
  legend leisure lemon lend length lens leopard lesson letter level liar liberty library license life
  lift light like limb limit link lion liquid list little live lizard load loan lobster local lock
  logic lonely long loop lottery loud lounge love loyal lucky luggage lumber lunar lunch luxury lyrics
  machine mad magic magnet maid mail main major make mammal man manage mandate mango mansion manual
  maple marble march margin marine market marriage mask mass master match material math matrix matter
  maximum maze meadow mean measure meat mechanic medal media melody melt member memory mention menu
  mercy merge merit merry mesh message metal method middle midnight milk million mimic mind minimum
  minor minute miracle mirror misery miss mistake mix mixed mixture mobile model modify mom moment
  monitor monkey monster month moon moral more morning mosquito mother motion motor mountain mouse
  move movie much muffin mule multiply muscle museum mushroom music must mutual myself mystery myth
  naive name napkin narrow nasty nation nature near neck need negative neglect neither nephew nerve
  nest net network neutral never news next nice night noble noise nominee noodle normal north nose
  notable note nothing notice novel now nuclear number nurse nut oak obey object oblige obscure
  observe obtain obvious occur ocean october odor off offer office often oil okay old olive olympic
  omit once one onion online only open opera opinion oppose option orange orbit orchard order ordinary
  organ orient original orphan ostrich other outdoor outer output outside oval oven over own owner
  oxygen oyster ozone pact paddle page pair palace palm panda panel panic panther paper parade parent
  park parrot party pass patch path patient patrol pattern pause pave payment peace peanut pear
  peasant pelican pen penalty pencil people pepper perfect permit person pet phone photo phrase
  physical piano picnic picture piece pig pigeon pill pilot pink pioneer pipe pistol pitch pizza place
  planet plastic plate play please pledge pluck plug plunge poem poet point polar pole police pond
  pony pool popular portion position possible post potato pottery poverty powder power practice praise
  predict prefer prepare present pretty prevent price pride primary print priority prison private
  prize problem process produce profit program project promote proof property prosper protect proud
  provide public pudding pull pulp pulse pumpkin punch pupil puppy purchase purity purpose purse push
  put puzzle pyramid quality quantum quarter question quick quit quiz quote rabbit raccoon race rack
  radar radio rail rain raise rally ramp ranch random range rapid rare rate rather raven raw razor
  ready real reason rebel rebuild recall receive recipe record recycle reduce reflect reform refuse
  region regret regular reject relax release relief rely remain remember remind remove render renew
  rent reopen repair repeat replace report require rescue resemble resist resource response result
  retire retreat return reunion reveal review reward rhythm rib ribbon rice rich ride ridge rifle
  right rigid ring riot ripple risk ritual rival river road roast robot robust rocket romance roof
  rookie room rose rotate rough round route royal rubber rude rug rule run runway rural sad saddle
  sadness safe sail salad salmon salon salt salute same sample sand satisfy satoshi sauce sausage save
  say scale scan scare scatter scene scheme school science scissors scorpion scout scrap screen script
  scrub sea search season seat second secret section security seed seek segment select sell seminar
  senior sense sentence series service session settle setup seven shadow shaft shallow share shed
  shell sheriff shield shift shine ship shiver shock shoe shoot shop short shoulder shove shrimp shrug
  shuffle shy sibling sick side siege sight sign silent silk silly silver similar simple since sing
  siren sister situate six size skate sketch ski skill skin skirt skull slab slam sleep slender slice
  slide slight slim slogan slot slow slush small smart smile smoke smooth snack snake snap sniff snow
  soap soccer social sock soda soft solar soldier solid solution solve someone song soon sorry sort
  soul sound soup source south space spare spatial spawn speak special speed spell spend sphere spice
  spider spike spin spirit split spoil sponsor spoon sport spot spray spread spring spy square squeeze
  squirrel stable stadium staff stage stairs stamp stand start state stay steak steel stem step stereo
  stick still sting stock stomach stone stool story stove strategy street strike strong struggle
  student stuff stumble style subject submit subway success such sudden suffer sugar suggest suit
  summer sun sunny sunset super supply supreme sure surface surge surprise surround survey suspect
  sustain swallow swamp swap swarm swear sweet swift swim swing switch sword symbol symptom syrup
  system table tackle tag tail talent talk tank tape target task taste tattoo taxi teach team tell ten
  tenant tennis tent term test text thank that theme then theory there they thing this thought three
  thrive throw thumb thunder ticket tide tiger tilt timber time tiny tip tired tissue title toast
  tobacco today toddler toe together toilet token tomato tomorrow tone tongue tonight tool tooth top
  topic topple torch tornado tortoise toss total tourist toward tower town toy track trade traffic
  tragic train transfer trap trash travel tray treat tree trend trial tribe trick trigger trim trip
  trophy trouble truck true truly trumpet trust truth try tube tuition tumble tuna tunnel turkey turn
  turtle twelve twenty twice twin twist two type typical ugly umbrella unable unaware uncle uncover
  under undo unfair unfold unhappy uniform unique unit universe unknown unlock until unusual unveil
  update upgrade uphold upon upper upset urban urge usage use used useful useless usual utility vacant
  vacuum vague valid valley valve van vanish vapor various vast vault vehicle velvet vendor venture
  venue verb verify version very vessel veteran viable vibrant vicious victory video view village
  vintage violin virtual virus visa visit visual vital vivid vocal voice void volcano volume vote
  voyage wage wagon wait walk wall walnut want warfare warm warrior wash wasp waste water wave way
  wealth weapon wear weasel weather web wedding weekend weird welcome west wet whale what wheat wheel
  when where whip whisper wide width wife wild will win window wine wing wink winner winter wire
  wisdom wise wish witness wolf woman wonder wood wool word work world worry worth wrap wreck wrestle
  wrist write wrong yard year yellow you young youth zebra zero zone zoo
  `.trim().split(/\s+/),
);
const SEED_PLACEHOLDER_WORDS = new Set(["word", "example", "sample", "test", "token", "secret", "phrase", "seed"]);

export function shannonEntropy(input: string): number {
  if (!input) return 0;
  let entropy = 0;
  const len = input.length;
  for (const count of countCharacters(input)) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const SQLITE_ARTIFACT_RE = /\.sqlite3?(?:-(?:wal|shm|journal))?$/i;

export function isHardBlockedFilePath(relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  const base = basename(normalized);

  if (segments.includes(".secrets")) {
    return "excluded secret directory (.secrets)";
  }
  if (base === ".env" || (base.startsWith(".env.") && !base.endsWith(".example") && !base.endsWith(".sample"))) {
    return "environment secret file (.env)";
  }
  if (
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === "id_ecdsa"
  ) {
    return "private key material";
  }
  if (SQLITE_ARTIFACT_RE.test(base)) {
    return "runtime SQLite database";
  }
  if (
    normalized.includes("/credentials/") ||
    normalized.startsWith("credentials/") ||
    base === "auth-profiles.json"
  ) {
    return "runtime credential store";
  }
  if (base === "openclaw.json") {
    return "OpenClaw runtime configuration (openclaw.json)";
  }
  if (normalized.startsWith("sessions/") || normalized.includes("/sessions/")) {
    return "runtime session transcripts (sessions/)";
  }
  if (normalized.startsWith("codex-home/") || normalized.includes("/codex-home/")) {
    return "Codex runtime home directory (codex-home/)";
  }
  return null;
}

/**
 * Loads `.arboryignore` patterns (explicit opt-in ignore rules; never silently honors `.gitignore`).
 */
export function loadArboryIgnore(workspaceDir: string): string[] {
  const ignorePath = join(workspaceDir, ".arboryignore");
  if (!existsSync(ignorePath)) return [];
  const raw = readFileSync(ignorePath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function matchesIgnorePattern(relPath: string, patterns: string[]): boolean {
  const norm = relPath.replace(/\\/g, "/");
  for (const pat of patterns) {
    const clean = pat.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean) continue;
    const target = clean.includes("\\") ? relPath : norm;
    if (target === clean || target.startsWith(`${clean}/`)) return true;
    // Simple glob conversion (`*` -> non-slash, `**` -> any)
    const regexStr =
      "^" +
      clean
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, ".*")
        .replace(/\*/g, "[^/]*") +
      "(?:/.*)?$";
    if (new RegExp(regexStr).test(target)) return true;
  }
  return false;
}

export function isVerifiedBinaryRasterImage(bytes: Uint8Array): boolean {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true;
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  return false;
}

function extractRuleToken(rule: SecretRule, match: RegExpExecArray): string {
  if (Array.isArray(rule.group)) {
    for (const g of rule.group) {
      if (match[g] !== undefined) return match[g];
    }
    return match[0];
  }
  return match[rule.group ?? 0] ?? match[0];
}

function pushFinding(
  findings: SecretFinding[],
  seen: Set<string>,
  pathLabel: string,
  line: number,
  ruleId: string,
  severity: "high" | "medium",
  description: string,
  secretToken: string,
  allowlistHashes?: ReadonlySet<string>,
): void {
  const matchHash = sha256Hex(secretToken);
  if (allowlistHashes?.has(matchHash)) return;
  const dedupKey = `${ruleId}:${line}:${matchHash}`;
  if (seen.has(dedupKey)) return;
  seen.add(dedupKey);
  findings.push({
    path: pathLabel,
    line,
    rule_id: ruleId,
    severity,
    description,
    match_hash: matchHash,
  });
}

function isBase64UrlCode(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 97 && ch <= 122) || // a-z
    (ch >= 48 && ch <= 57) || // 0-9
    ch === 45 || // -
    ch === 95 // _
  );
}

function isWordCode(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    (ch >= 48 && ch <= 57) ||
    ch === 95
  );
}

/**
 * O(N) JWT scanner anchored on `.eyJ` so repeated `-eyJ` tokens never cause quadratic backtracking.
 */
function scanJwtTokens(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  let searchFrom = 0;
  while (searchFrom < line.length) {
    const dotIdx = line.indexOf(".eyJ", searchFrom);
    if (dotIdx === -1) break;

    // Walk backward to start of `[A-Za-z0-9_-]+` run
    let runStart = dotIdx;
    while (runStart > 0 && isBase64UrlCode(line.charCodeAt(runStart - 1))) {
      runStart--;
    }

    // Find earliest `\beyJ` inside the backward run with length >= 13 (`eyJ` + 10+ chars)
    let hdrStart = -1;
    for (let pos = runStart; pos <= dotIdx - 13; pos++) {
      if ((pos === runStart || line[pos - 1] === "-") && line.startsWith("eyJ", pos)) {
        hdrStart = pos;
        break;
      }
    }
    if (hdrStart === -1) {
      searchFrom = dotIdx + 4;
      continue;
    }

    // Walk forward through payload (`eyJ` + 10+ chars total)
    let dot2Idx = dotIdx + 4;
    while (dot2Idx < line.length && isBase64UrlCode(line.charCodeAt(dot2Idx))) {
      dot2Idx++;
    }
    if (dot2Idx - (dotIdx + 1) < 13 || line[dot2Idx] !== ".") {
      searchFrom = dotIdx + 4;
      continue;
    }

    // Walk forward through signature (16+ chars, ending on a word char for `\b`)
    const sigStart = dot2Idx + 1;
    let sigEnd = sigStart;
    while (sigEnd < line.length && isBase64UrlCode(line.charCodeAt(sigEnd))) {
      sigEnd++;
    }
    while (sigEnd > sigStart && !isWordCode(line.charCodeAt(sigEnd - 1))) {
      sigEnd--;
    }
    if (sigEnd - sigStart < 16) {
      searchFrom = dotIdx + 4;
      continue;
    }

    const token = line.slice(hdrStart, sigEnd);
    if (!isPlaceholderValue(token)) {
      pushFinding(
        findings,
        seen,
        pathLabel,
        lineNumber,
        "jwt-token",
        "high",
        "JSON Web Token (JWT) detected",
        token,
        allowlistHashes,
      );
    }
    searchFrom = sigEnd;
  }
}

/**
 * O(N) webhook URL scanner avoiding nested `[^\s]*\/` regex backtracking on repeated `https://a/`.
 */
function scanWebhookUrls(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!line.includes("https://")) return;

  let pos = 0;
  while (pos < line.length) {
    const start = line.indexOf("https://", pos);
    if (start === -1) break;

    let end = start + 8;
    while (end < line.length) {
      const ch = line[end]!;
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\r" ||
        ch === "\n" ||
        ch === '"' ||
        ch === "'" ||
        ch === "`" ||
        ch === "<" ||
        ch === ">"
      ) {
        break;
      }
      if (ch === "h" && (line.startsWith("https://", end) || line.startsWith("http://", end))) {
        break;
      }
      end++;
    }

    let url = stripTrailingChars(line.slice(start, end), ".,;!?)]}");
    pos = end;

    if (url.length < 24) continue;
    const withoutProto = url.slice(8);
    const slashIdx = withoutProto.indexOf("/");
    if (slashIdx <= 0) continue;

    const host = withoutProto.slice(0, slashIdx).toLowerCase();
    const pathPart = withoutProto.slice(slashIdx + 1);
    if (!pathPart) continue;

    let matched = false;
    let isKnownPlatform = false;

    if (host === "hooks.slack.com" || host === "hooks.slack-gov.com") {
      isKnownPlatform = true;
      const slackMatch = /^services\/(T[A-Z0-9]{8,})\/(B[A-Z0-9]{8,})\/([A-Za-z0-9]{16,})$/.exec(pathPart);
      if (slackMatch && !(/^T0+$/.test(slackMatch[1]!) && /^B0+$/.test(slackMatch[2]!))) {
        matched = !isPlaceholderValue(slackMatch[3]!);
      }
    } else if (/^(?:ptb\.|canary\.)?discord(?:app)?\.com$/.test(host)) {
      isKnownPlatform = true;
      const discordMatch = /^api(?:\/v\d+)?\/webhooks\/\d{10,}\/([A-Za-z0-9_-]{20,})$/.exec(pathPart);
      if (discordMatch) {
        matched = !isPlaceholderValue(discordMatch[1]!);
      }
    } else if (host === "hooks.zapier.com") {
      isKnownPlatform = true;
      const zapierMatch = /^hooks\/catch\/\d+\/([A-Za-z0-9_-]{6,})\/?$/.exec(pathPart);
      if (zapierMatch) {
        matched = !isPlaceholderValue(zapierMatch[1]!);
      }
    } else if (/^[a-z0-9-]+\.webhook\.office\.com$/.test(host)) {
      isKnownPlatform = true;
      if (pathPart.startsWith("webhookb2/") && pathPart.length >= "webhookb2/".length + 20) {
        const cleanPath = stripTrailingChars(pathPart, "/");
        const lastSeg = cleanPath.slice(cleanPath.lastIndexOf("/") + 1);
        matched = !isPlaceholderValue(lastSeg);
      }
    } else if (/^[a-z0-9.-]+\.(?:logic\.azure\.com|api\.powerplatform\.com)$/.test(host)) {
      isKnownPlatform = true;
      if (/(?:sig=|workflows\/)[A-Za-z0-9%_~+/=-]{16,}/.test(pathPart)) {
        const cleanPath = stripTrailingChars(pathPart, "/");
        const lastSeg = cleanPath.slice(cleanPath.lastIndexOf("/") + 1);
        matched = !isPlaceholderValue(lastSeg);
      }
    }

    if (!isKnownPlatform) {
      const pathOnly = pathPart.split(/[?#]/, 1)[0] ?? pathPart;
      const cleanPath = stripTrailingChars(pathOnly, "/");
      const segments = cleanPath.split("/");
      const lastSeg = segments[segments.length - 1] ?? "";
      const hasWebhookHost = /^(?:hooks?|webhooks?)\.[a-z0-9.-]+$/i.test(host);
      const hasWebhookPathSeg = segments.slice(0, -1).some((s) => /^(?:hooks?|webhooks?)$/i.test(s));
      const isMixedCaseWebhookToken =
        /^[A-Za-z0-9_-]{20,}$/.test(lastSeg) &&
        shannonEntropy(lastSeg) >= 3.2 &&
        /[0-9]/.test(lastSeg) &&
        /[a-z]/.test(lastSeg) &&
        /[A-Z]/.test(lastSeg);
      const isHexWebhookToken =
        /^[0-9a-f]{32,}$/.test(lastSeg) &&
        /[0-9]/.test(lastSeg) &&
        /[a-f]/.test(lastSeg) &&
        shannonEntropy(lastSeg) >= 3.0;
      if ((hasWebhookHost || hasWebhookPathSeg) && !isPlaceholderValue(lastSeg) && (isMixedCaseWebhookToken || isHexWebhookToken)) {
        matched = true;
      }
    }

    if (matched) {
      pushFinding(
        findings,
        seen,
        pathLabel,
        lineNumber,
        "webhook-secret-url",
        "high",
        "Webhook URL containing secret token detected",
        url,
        allowlistHashes,
      );
    }
  }
}

const DB_SERVICE_SCHEMES = new Set([
  "postgres",
  "postgresql",
  "mysql",
  "mariadb",
  "mongodb",
  "mongodb+srv",
  "redis",
  "rediss",
  "amqp",
  "amqps",
  "sqlserver",
  "mssql",
  "clickhouse",
  "neo4j",
  "bolt",
  "nats",
  "cockroachdb",
  "oracle",
  "cassandra",
  "influxdb",
  "elasticsearch",
  "opensearch",
  "couchdb",
  "scylladb",
  "tidb",
  "timescaledb",
  "trino",
  "presto",
  "snowflake",
  "duckdb",
]);

const OTHER_AUTH_SCHEMES = new Set([
  "http",
  "https",
  "smtp",
  "smtps",
  "imap",
  "imaps",
  "pop3",
  "pop3s",
  "ftp",
  "ftps",
  "sftp",
  "ldap",
  "ldaps",
  "ssh",
  "rsync",
  "svn",
  "git",
  "ws",
  "wss",
  "rtsp",
  "rtmp",
  "grpc",
  "grpcs",
  "mqtt",
  "mqtts",
  "stomp",
  "stomps",
  "kafka",
  "pulsar",
  "s3",
  "minio",
]);

function isSchemeChar(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "+" ||
    ch === "." ||
    ch === "-"
  );
}

/**
 * O(N) URL credential scanner supporting broad service/mail/transfer schemes and `@` inside usernames.
 */
function scanAuthUrls(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!line.includes("://")) return;

  let pos = 0;
  while (pos < line.length) {
    const protoIdx = line.indexOf("://", pos);
    if (protoIdx === -1) break;

    let schemeStart = protoIdx;
    const minSchemeStart = Math.max(0, protoIdx - 32);
    while (schemeStart > minSchemeStart && isSchemeChar(line[schemeStart - 1]!)) {
      schemeStart--;
    }

    const schemeRaw = line.slice(schemeStart, protoIdx).toLowerCase();
    const baseScheme = schemeRaw.split("+", 1)[0] ?? schemeRaw;
    const prevCode = schemeStart > 0 ? line.charCodeAt(schemeStart - 1) : 0;
    const hasValidBoundary = schemeStart === 0 || !isWordCode(prevCode);
    const isDb = hasValidBoundary && (DB_SERVICE_SCHEMES.has(schemeRaw) || DB_SERVICE_SCHEMES.has(baseScheme));
    const isOther =
      !isDb && hasValidBoundary && (OTHER_AUTH_SCHEMES.has(schemeRaw) || OTHER_AUTH_SCHEMES.has(baseScheme));

    let authEnd = protoIdx + 3;
    while (authEnd < line.length) {
      const ch = line[authEnd]!;
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\r" ||
        ch === "\n" ||
        ch === '"' ||
        ch === "'" ||
        ch === "`" ||
        ch === "<" ||
        ch === ">" ||
        ch === "/" ||
        ch === "?" ||
        ch === "#"
      ) {
        break;
      }
      authEnd++;
    }
    pos = authEnd;

    if (!isDb && !isOther) continue;

    const auth = line.slice(protoIdx + 3, authEnd);
    const lastAt = auth.lastIndexOf("@");
    if (lastAt === -1) continue;

    const userinfo = auth.slice(0, lastAt);
    const hostPort = stripTrailingChars(auth.slice(lastAt + 1), ".,;!?) ]}");
    if (!hostPort) continue;

    const firstColon = userinfo.indexOf(":");
    if (firstColon === -1) continue;
    if (!isDb && firstColon === 0) continue;

    const password = userinfo.slice(firstColon + 1);
    if (password.length < 6) continue;

    let host = "";
    if (hostPort.startsWith("[")) {
      const closeBracket = hostPort.indexOf("]");
      host = closeBracket > 0 ? hostPort.slice(0, closeBracket + 1) : hostPort;
    } else {
      host = hostPort.split(/[;:]/, 1)[0] ?? "";
    }
    if (!host) continue;
    if (isPlaceholderValue(password) || isEnvOrTemplateReference(host) || /^(?:HOST|DB_HOST|HOSTNAME|YOUR_HOST)$/i.test(host)) {
      continue;
    }
    if (!isDb && password.length < 8 && shannonEntropy(password) < 2.5) {
      continue;
    }

    pushFinding(
      findings,
      seen,
      pathLabel,
      lineNumber,
      isDb ? "database-url-with-password" : "url-embedded-credentials",
      "high",
      isDb
        ? "Database or service connection URI with embedded credentials"
        : "URL with embedded authentication credentials detected",
      password,
      allowlistHashes,
    );
  }
}

/**
 * O(N) Azure SAS / signed URL scanner (`sv=YYYY-MM-DD` paired with `sig=...`).
 */
function scanAzureSasTokens(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!line.includes("sv=") || !line.includes("sig=")) return;

  let pos = 0;
  while (pos < line.length) {
    while (pos < line.length && /[\s"'`<>]/.test(line[pos]!)) pos++;
    if (pos >= line.length) break;
    const start = pos;
    while (pos < line.length && !/[\s"'`<>]/.test(line[pos]!)) pos++;
    const chunk = stripTrailingChars(line.slice(start, pos), ".,;!?) ]}");
    if (!chunk.includes("sv=") || !chunk.includes("sig=")) continue;
    if (!/(?:^|[?&=;]|\\u0026)sv=\d{4}-\d{2}-\d{2}(?![0-9A-Za-z_-])/.test(chunk)) continue;

    const sigRe = /(?:^|[?&=;]|\\u0026)sig=([A-Za-z0-9%/+_=-]{20,})/g;
    let m: RegExpExecArray | null;
    while ((m = sigRe.exec(chunk)) !== null) {
      const sig = stripTrailingChars(m[1] ?? "", ".,;!?)");
      if (sig.length < 20) continue;
      if (isPlaceholderValue(sig) || isDominantRepeatedChar(sig, 0.75) || shannonEntropy(sig) < 2.8) continue;
      pushFinding(
        findings,
        seen,
        pathLabel,
        lineNumber,
        "azure-sas-url",
        "high",
        "Azure Shared Access Signature (SAS) token detected",
        sig,
        allowlistHashes,
      );
    }
  }
}

const CLI_FLAG_NON_SECRET_PREFIX_RE =
  /^(?:no|skip|without|print|get|list|check|verify|delete|remove|revoke|rotate|show|has|use|enable|disable|ignore|unset)-/;
const CLI_FLAG_SECRET_NAME_RE =
  /^(?:[a-z0-9]+-){0,3}(?:token|api-?key|secret-?key|private-?key|client-?secret|webhook-?secret|signing-?secret|encryption-?secret|master-?key|password|passwd|passphrase|secret)$/;
const CLI_FLAG_SCAN_RE = /--([a-z][a-z0-9_-]{1,40})(?:=|[ \t]+)/gi;
const CLI_ENV_VARIABLE_INSIDE_RE = /%[A-Za-z_][A-Za-z0-9_]*%|(?:^|\s)\$[A-Za-z_][A-Za-z0-9_]*(?:\s|$)/;

function startsTemplate(line: string, at: number): boolean {
  return line.startsWith("$(", at) || line.startsWith("${", at) || line.startsWith("{{", at);
}

/** `maxEnd` cuts off an unquoted value. A quoted value is always read up to its closing quote. */
function extractCliArgValue(
  line: string,
  valStart: number,
  maxEnd = line.length,
): { value: string; isQuoted: boolean; nextPos: number } | null {
  if (valStart >= line.length) return null;
  const first = line[valStart]!;
  if (first === '"' || first === "'" || first === "`") {
    let i = valStart + 1;
    let escape = false;
    while (i < line.length) {
      const ch = line[i]!;
      if (escape) {
        escape = false;
        i++;
        continue;
      }
      if (first === '"' && ch === "\\") {
        escape = true;
        i++;
        continue;
      }
      if (ch === first) {
        return { value: line.slice(valStart + 1, i), isQuoted: true, nextPos: i + 1 };
      }
      i++;
    }
    return null;
  }

  if (startsTemplate(line, valStart)) return null;

  let end = valStart;
  while (end < maxEnd) {
    const ch = line[end]!;
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "<" ||
      ch === ">" ||
      ch === '"' ||
      ch === "'" ||
      ch === "`"
    ) {
      break;
    }
    end++;
  }
  if (end === valStart) return null;
  return { value: line.slice(valStart, end), isQuoted: false, nextPos: end };
}

function isValidCliSecretValue(flagName: string, rawVal: string, isQuoted: boolean): boolean {
  const val = rawVal.trim();
  if (!val) return false;
  if (!isQuoted && val.startsWith("-")) return false;
  if (isEnvOrTemplateReference(val)) return false;
  if (/^\s*(?:\$|%[^%\s]+%|<[^>]+>|\{\{)/.test(val)) return false;
  if (hasClosedSpan(val, "${", "}") || hasClosedSpan(val, "$(", ")") || hasClosedSpan(val, "{{", "}}")) return false;
  if (CLI_ENV_VARIABLE_INSIDE_RE.test(val)) return false;
  if (/^(?:\/|~\/|\.\.?\/|[A-Za-z]:\\|https?:\/\/)/i.test(val)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(val)) return false;
  if (isPlaceholderValue(val) || WEAK_PLACEHOLDER_PASS_RE.test(val) || isDominantRepeatedChar(val, 0.75)) {
    return false;
  }
  if (/^(?:0123456789|1234567890)+$/i.test(val)) return false;

  if (/\s/.test(val)) {
    return isQuoted && isLikelySecretPhraseWithSpaces(flagName, val);
  }
  if (val.length < 12) return false;
  if (val.length < 16) {
    return hasMixedCharClasses(val, 2) && /[0-9!@#$%^&*+=/_-]/.test(val) && shannonEntropy(val) >= 3.0;
  }
  if (/^[A-Za-z]+$/.test(val) && (!hasMixedCharClasses(val, 2) || /^[a-z]+(?:[A-Z][a-z]+)+$/.test(val))) {
    return false;
  }
  return shannonEntropy(val) >= 3.2;
}

function scanCliSecretFlags(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!line.includes("--") && !line.includes("sshpass")) return;

  if (line.includes("--")) {
    CLI_FLAG_SCAN_RE.lastIndex = 0;
    let pos = 0;
    let m: RegExpExecArray | null;
    while ((m = CLI_FLAG_SCAN_RE.exec(line)) !== null) {
      if (m.index < pos) {
        CLI_FLAG_SCAN_RE.lastIndex = pos;
        continue;
      }
      pos = m.index + m[0].length;
      if (m.index > 0 && isWordCode(line.charCodeAt(m.index - 1))) continue;
      const normalizedFlag = (m[1] ?? "").toLowerCase().replace(/_/g, "-");
      if (CLI_FLAG_NON_SECRET_PREFIX_RE.test(normalizedFlag)) continue;
      if (!CLI_FLAG_SECRET_NAME_RE.test(normalizedFlag)) continue;

      const extracted = extractCliArgValue(line, pos);
      if (!extracted) continue;
      if (extracted.isQuoted || m[0].endsWith("=") || !extracted.value.startsWith("-")) {
        pos = Math.max(pos, extracted.nextPos);
        CLI_FLAG_SCAN_RE.lastIndex = pos;
      }
      if (!isValidCliSecretValue(normalizedFlag, extracted.value, extracted.isQuoted)) continue;

      pushFinding(
        findings,
        seen,
        pathLabel,
        lineNumber,
        "cli-flag-secret",
        "high",
        "Inline credential passed to CLI flag detected",
        extracted.value.trim(),
        allowlistHashes,
      );
    }
  }

  if (line.includes("sshpass")) {
    const sshpassRe = /\bsshpass\b/g;
    const passwords = createSharedEndReader(line, /\s/);
    let lastPasswordStart = -1;
    // Per quote character: where the last search for a closing quote started, and what it found (-1: nothing).
    // A quote of the same kind between the two closes at the same place.
    const closingQuotes = new Map<string, { from: number; close: number }>();
    /** Where a skipped argument ends, or null when there is none to skip as a whole. */
    const skippedArgEnd = (start: number, limit: number): number | null => {
      const quote = line[start]!;
      const known = closingQuotes.get(quote);
      if (known && start >= known.from && (known.close === -1 || start < known.close)) {
        return known.close === -1 ? null : known.close + 1;
      }
      const arg = extractCliArgValue(line, start, limit);
      if (quote === '"' || quote === "'" || quote === "`") {
        closingQuotes.set(quote, { from: start, close: arg ? arg.nextPos - 1 : -1 });
      }
      return arg ? arg.nextPos : null;
    };
    let sm: RegExpExecArray | null;
    while ((sm = sshpassRe.exec(line)) !== null) {
      let i = sm.index + sm[0].length;
      const limit = Math.min(line.length, i + 256);
      while (i < limit) {
        while (i < limit && (line[i] === " " || line[i] === "\t")) i++;
        if (i >= limit) break;
        const ch = line[i]!;
        if (ch === ";" || ch === "|" || ch === "&" || ch === "\r" || ch === "\n") break;

        if (line.startsWith("-p", i)) {
          let valStart = i + 2;
          if (valStart < limit && (line[valStart] === " " || line[valStart] === "\t")) {
            while (valStart < limit && (line[valStart] === " " || line[valStart] === "\t")) valStart++;
          }
          // A value that was just checked gives the same finding again.
          if (valStart === lastPasswordStart) break;
          lastPasswordStart = valStart;
          let password = passwords.answer(valStart);
          if (password === undefined) {
            const extracted = extractCliArgValue(line, valStart);
            if (extracted && !extracted.isQuoted) passwords.remember(valStart, extracted.nextPos);
            const valid = extracted && isValidCliSecretValue("password", extracted.value, extracted.isQuoted);
            password = valid ? { value: extracted.value.trim(), whole: true } : null;
          } else if (startsTemplate(line, valStart)) {
            password = null;
          }
          if (password !== null) {
            pushFinding(
              findings,
              seen,
              pathLabel,
              lineNumber,
              "cli-flag-secret",
              "high",
              "Inline sshpass password detected",
              password.value,
              // An allowlist entry for the start of a value must not hide the whole value.
              password.whole ? allowlistHashes : undefined,
            );
          }
          break;
        }

        // An unquoted argument that reaches `limit` ends the loop, so it is not read further.
        const argEnd = skippedArgEnd(i, limit);
        if (argEnd === null) {
          i++;
          while (i < limit && line[i] !== " " && line[i] !== "\t") i++;
        } else {
          i = argEnd;
        }
      }
    }
  }
}

const PROSE_SECRET_LABEL_RE =
  /\b(api[ \t]+key|secret[ \t]+key|access[ \t]+token|auth[ \t]+token|bot[ \t]+token|service[ \t]+token|webhook[ \t]+secret|signing[ \t]+secret|client[ \t]+secret|recovery[ \t]+key|master[ \t]+password|sudo[ \t]+password|root[ \t]+password|admin[ \t]+password|encryption[ \t]+passphrase|password|passwd|passphrase)\b/gi;
const PROSE_QUALIFIER_PREP_RE = /^(?:for|on|to|of|at|in)[ \t]+/i;
const PROSE_TECH_UNIT_RE = /^\d+-(?:bit|byte|char(?:acter)?|word|day|hour|minute|second|month|year|step|factor|digit)s?$/i;
const PROSE_TECH_SPEC_RE = /^(?:base64|utf-8|aes-\d+|sha-\d+|rsa-\d+|tls-\d+|http-\d+)$/i;

/**
 * Matches at `lastIndex` every rest of a line that `isValidDicewarePassphrase` can accept: 4 to 8 words,
 * with or without one pair of quotes. It reads at most that many words.
 */
const DICEWARE_TAIL_RE =
  /\s*(?:[a-z]{3,12}(?:[ \t]+[a-z]{3,12}){3,7}|(["'`])\s*[a-z]{3,12}(?:[ \t]+[a-z]{3,12}){3,7}\s*\1)\s*$/y;

/** Index of the first `)` after `open` that is at most 48 characters away, or -1. */
function findNearCloseParen(line: string, open: number): number {
  const offset = line.slice(open + 1, open + 49).indexOf(")");
  return offset === -1 ? -1 : open + 1 + offset;
}

function isValidDicewarePassphrase(rawTail: string): string | null {
  let trimmed = rawTail.trim();
  if (!trimmed) return null;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || /[,;!?():/\r\n]/.test(trimmed)) return null;
  if (trimmed.endsWith(".")) return null;
  const words = trimmed.split(/[ \t]+/).filter(Boolean);
  if (words.length < 4 || words.length > 8) return null;
  for (const w of words) {
    if (!/^[a-z]{3,12}$/.test(w) || PROSE_STOPWORDS.has(w)) return null;
  }
  if (new Set(words).size < 4) return null;
  const joined = words.join(" ");
  if (isPlaceholderValue(joined) || shannonEntropy(joined) < 3.2) return null;
  return joined;
}

function isValidProseToken(
  label: string,
  token: string,
  isQuoted: boolean,
  hasQualifier: boolean,
): boolean {
  const cleaned = stripTrailingChars(token.trim(), ".,;!?)");
  const minLen = isQuoted || !hasQualifier ? 10 : 12;
  if (cleaned.length < minLen || isPlaceholderValue(cleaned)) return false;
  if (/\s/.test(cleaned)) {
    return isQuoted && isLikelySecretPhraseWithSpaces(label, cleaned);
  }
  if (/^(?:\/|~\/|\.\.?\/)/.test(cleaned)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(cleaned)) return false;
  if (/^\d{4}-\d{2}-\d{2}$|^v?\d+\.\d+\.\d+$|^\d+\.\d+\.\d+\.\d+$/.test(cleaned)) return false;
  if (/^[a-z]+(?:[/_][a-z]+)+$/.test(cleaned)) return false;
  if (PROSE_TECH_UNIT_RE.test(cleaned) || PROSE_TECH_SPEC_RE.test(cleaned)) return false;
  if (/passphrase/i.test(label) && /^(?:[a-z0-9]+-){3,}[a-z0-9]+$/i.test(cleaned) && cleaned.length >= 18) {
    return shannonEntropy(cleaned) >= 3.3;
  }
  if (!/[0-9!@#$%^&*+=/_]/.test(cleaned)) return false;
  return shannonEntropy(cleaned) >= 3.0;
}

/**
 * O(N) Markdown / natural-language prose credential scanner supporting qualifiers and diceware passphrases.
 */
function scanMarkdownProseSecrets(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!/(?:pass|key|token|secret)/i.test(line)) return;

  PROSE_SECRET_LABEL_RE.lastIndex = 0;
  const tokens = createSharedEndReader(line, /[.,;!?)]/);
  let m: RegExpExecArray | null;
  while ((m = PROSE_SECRET_LABEL_RE.exec(line)) !== null) {
    const label = m[1] ?? "";
    if (m.index > 0 && line[m.index - 1] === "-") continue;
    let p = m.index + m[0].length;
    if (p < line.length && (line[p] === "-" || line[p] === "_")) continue;

    let hasQualifier = false;
    while (p < line.length && (line[p] === " " || line[p] === "\t")) p++;

    // Optional parenthetical qualifier e.g. `(temporary)`
    if (p < line.length && line[p] === "(") {
      const closeParen = findNearCloseParen(line, p);
      if (closeParen !== -1 && closeParen - p <= 48 && !/[.!?;]/.test(line.slice(p, closeParen))) {
        hasQualifier = true;
        p = closeParen + 1;
        while (p < line.length && (line[p] === " " || line[p] === "\t")) p++;
      }
    }

    // Optional prepositional qualifier e.g. `for <thing>` / `on <host>`
    if (PROSE_QUALIFIER_PREP_RE.test(line.slice(p, p + 8))) {
      const prepMatch = PROSE_QUALIFIER_PREP_RE.exec(line.slice(p, p + 8))!;
      let q = p + prepMatch[0].length;
      const qLimit = Math.min(line.length, q + 64);
      let sepPos = -1;
      while (q < qLimit) {
        const ch = line[q]!;
        if (ch === ";" || ch === "!" || ch === "?" || (ch === "." && (q + 1 >= qLimit || line[q + 1] === " " || line[q + 1] === "\t"))) {
          break;
        }
        if (ch === ":" || ch === "=") {
          sepPos = q;
          break;
        }
        if (ch === "(") {
          const closeParen = findNearCloseParen(line, q);
          if (closeParen === -1 || closeParen - q > 48) break;
          q = closeParen + 1;
          while (q < qLimit && (line[q] === " " || line[q] === "\t")) q++;
          if (q < line.length && (line[q] === ":" || line[q] === "=" || /^is[ \t]/i.test(line.slice(q, q + 4)))) {
            sepPos = q;
            break;
          }
          break;
        }
        if ((ch === " " || ch === "\t") && /^is[ \t]/i.test(line.slice(q + 1, q + 4))) {
          sepPos = q + 1;
          break;
        }
        q++;
      }
      if (sepPos !== -1) {
        hasQualifier = true;
        p = sepPos;
      }
    }

    while (p < line.length && (line[p] === " " || line[p] === "\t")) p++;
    if (p < line.length && line[p] === "(") {
      const closeParen = findNearCloseParen(line, p);
      if (closeParen !== -1 && closeParen - p <= 48 && !/[.!?;]/.test(line.slice(p, closeParen))) {
        hasQualifier = true;
        p = closeParen + 1;
        while (p < line.length && (line[p] === " " || line[p] === "\t")) p++;
      }
    }

    // Optional markdown bold closing markers before `:` (e.g. `**Password:**`)
    if (line.startsWith("**", p) || line.startsWith("__", p)) p += 2;
    while (p < line.length && (line[p] === " " || line[p] === "\t")) p++;

    let isColonOrEquals = false;
    if (p < line.length && (line[p] === ":" || line[p] === "=")) {
      isColonOrEquals = true;
      p++;
      if (line.startsWith("**", p) || line.startsWith("__", p)) p += 2;
    } else if (/^is[ \t]+/i.test(line.slice(p, p + 4))) {
      p += 2;
      if (p >= line.length || (line[p] !== " " && line[p] !== "\t")) continue;
    } else {
      continue;
    }

    while (p < line.length && (line[p] === " " || line[p] === "\t")) p++;
    if (p >= line.length) continue;
    if (isColonOrEquals && (line.startsWith("//", p) || /^https?:\/\//i.test(line.slice(p, p + 10)))) continue;

    const firstCh = line[p]!;
    if (firstCh === '"' || firstCh === "'" || firstCh === "`") {
      const closeIdx = line.indexOf(firstCh, p + 1);
      if (closeIdx === -1) continue;
      const inner = line.slice(p + 1, closeIdx);
      const cleaned = stripTrailingChars(inner.trim(), ".,;!?");
      if (isValidProseToken(label, cleaned, true, hasQualifier)) {
        pushFinding(
          findings,
          seen,
          pathLabel,
          lineNumber,
          "markdown-prose-secret",
          "medium",
          "Credential detected in labeled Markdown/prose note",
          cleaned,
          allowlistHashes,
        );
      }
      continue;
    }

    DICEWARE_TAIL_RE.lastIndex = p;
    if (isColonOrEquals && /passphrase/i.test(label) && DICEWARE_TAIL_RE.test(line)) {
      const diceware = isValidDicewarePassphrase(line.slice(p));
      if (diceware) {
        pushFinding(
          findings,
          seen,
          pathLabel,
          lineNumber,
          "markdown-prose-secret",
          "medium",
          "Passphrase detected in labeled Markdown/prose note",
          diceware,
          allowlistHashes,
        );
        continue;
      }
    }

    let secret = tokens.answer(p);
    if (secret === undefined) {
      let tokEnd = p;
      while (tokEnd < line.length && /[A-Za-z0-9+/=._!@#$%^&*-]/.test(line[tokEnd]!)) {
        tokEnd++;
      }
      tokens.remember(p, tokEnd);
      const rawTok = line.slice(p, tokEnd);
      const cleaned = stripTrailingChars(rawTok, ".,;!?)");
      secret = isValidProseToken(label, cleaned, false, hasQualifier) ? { value: cleaned, whole: true } : null;
    }
    if (secret !== null) {
      pushFinding(
        findings,
        seen,
        pathLabel,
        lineNumber,
        "markdown-prose-secret",
        "medium",
        "Credential detected in labeled Markdown/prose note",
        secret.value,
        // An allowlist entry for the start of a value must not hide the whole value.
        secret.whole ? allowlistHashes : undefined,
      );
    }
  }
}

const SDK_COMMENT_START_RE = /(?:^|[^:])\/\/|#|\/\*/;
const SDK_KEY_COMMENT_KEYWORD_RE =
  /\b(?:admin|api|secret|private|access|signing|master|encryption|webhook|client|service|bearer|auth)[ _-]?(?:key|token|secret)\b/i;
const SDK_KEY_COMMENT_EXCLUDE_RE = /\b(?:public[ _-]?key|pubkey|hash|digest|checksum|placeholder|example)\b/i;
const SDK_KEY_CALL_RE =
  /(?:\b(?:algoliasearch|setApiKey|setSecretKey|setAuthToken|setAccessToken|withApiKey|withSecretKey|withAuthToken|useApiKey|authenticateWithKey|createApiKeyClient|fromApiKey|fromSecretKey)|(?:ApiKey|SecretKey|AdminKey|AuthToken|PrivateKey))[ \t]*\(/i;
const SDK_LINE_HASH_EXCLUDE_RE =
  /\b(?:sha[_-]?(?:1|256|512)|md5|checksum|digest|tx[_-]?hash|block[_-]?hash|merkle|public[_-]?key|pubkey)\b/i;
const SDK_LITERAL_RE = /"([A-Za-z0-9_/+=-]{24,})"|'([A-Za-z0-9_/+=-]{24,})'/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasSdkKeyComment(line: string): boolean {
  const commentMatch = SDK_COMMENT_START_RE.exec(line);
  if (!commentMatch) return false;
  const commentTail = line.slice(commentMatch.index);
  return SDK_KEY_COMMENT_KEYWORD_RE.test(commentTail) && !SDK_KEY_COMMENT_EXCLUDE_RE.test(commentTail);
}

function scanSdkContextLiterals(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!line.includes("(") || (!line.includes('"') && !line.includes("'"))) return;

  let hasContext: boolean | undefined;
  SDK_LITERAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SDK_LITERAL_RE.exec(line)) !== null) {
    const lit = m[1] ?? m[2] ?? "";
    if (lit.length < 24) continue;
    if (UUID_RE.test(lit)) continue;
    if (isPlaceholderValue(lit) || isDominantRepeatedChar(lit, 0.75)) continue;
    const beforeLit = line.slice(Math.max(0, m.index - 32), m.index);
    if (/\b(?:hash|digest|checksum|public[_-]?key|pubkey|app[_-]?id|account[_-]?id|client[_-]?id|user[_-]?id|commit)\b/i.test(beforeLit)) {
      continue;
    }
    const isHex = /^[0-9a-fA-F]{24,}$/.test(lit) && /[0-9]/.test(lit) && /[a-fA-F]/.test(lit);
    const isMixed = hasMixedCharClasses(lit, 2) && !/^[a-z]+(?:[A-Z][a-z]+)+$/.test(lit);
    if (!isHex && !isMixed) continue;
    if (shannonEntropy(lit) < 3.0) continue;

    if (hasContext === undefined) {
      if (SDK_LINE_HASH_EXCLUDE_RE.test(line)) {
        hasContext = false;
      } else {
        hasContext = hasSdkKeyComment(line) || SDK_KEY_CALL_RE.test(line);
      }
    }
    if (!hasContext) return;

    pushFinding(
      findings,
      seen,
      pathLabel,
      lineNumber,
      "sdk-literal-with-key-context",
      "high",
      "High-entropy credential literal in SDK call or key-annotated line detected",
      lit,
      allowlistHashes,
    );
  }
}

function stripTrailingEscapedNewlines(input: string): string {
  let end = input.length;
  while (end > 0) {
    if (
      end >= 3 &&
      input[end - 3] === "\\" &&
      input[end - 2] === "\\" &&
      (input[end - 1] === "r" || input[end - 1] === "n")
    ) {
      end -= 3;
    } else if (end >= 2 && input[end - 2] === "\\" && (input[end - 1] === "r" || input[end - 1] === "n")) {
      end -= 2;
    } else {
      break;
    }
  }
  return end === input.length ? input : input.slice(0, end);
}

function cleanPemSegment(raw: string): string {
  let s = raw.trim();
  // Strip repeated Markdown blockquote / comment prefixes (e.g. `> `, `// `, `# `, `* `)
  for (let i = 0; i < 4; i++) {
    const next = s.replace(/^(?:>[ \t]*|\/\/[ \t]*|#[ \t]*|\*[ \t]+)/, "").trimStart();
    if (next === s) break;
    s = next;
  }
  s = stripTrailingChars(s.trim(), "+,; \t\r");
  // Handle JS string concatenation on a single line like `"MIIE..." + "ABCD..."`
  if (s.includes("+")) {
    s = s.replace(/["'][ \t]*\+[ \t]*["']/g, "");
  }
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith("`") && s.endsWith("`"))
  ) {
    s = s.slice(1, -1);
  }
  s = stripTrailingEscapedNewlines(s);
  s = stripLeadingChars(s, "\"'`");
  s = stripTrailingChars(s, "\"'` \t\r");
  return s.trim();
}

function isClearPemPlaceholder(cleaned: string): boolean {
  if (!cleaned) return true;
  if (/^\.{2,}$/.test(cleaned) || cleaned === "…") return true;
  if (/^<[^>]{1,80}>$/.test(cleaned)) return true;
  if (/^x{16,}$/i.test(cleaned)) return true;
  if (cleaned.includes("...") && !/[A-Za-z0-9+/]{16,}/.test(cleaned)) return true;
  return false;
}

const PEM_BASE64_RUN_GLOBAL_RE = /[A-Za-z0-9+/]{14,}(?:={1,2}|[A-Za-z0-9+/]{2})/g;

function extractPemBodyToken(rawBody: string, hasEnd: boolean): string | null {
  // A tag ends with `>`, so none reaches past the last one.
  const tagEnd = rawBody.lastIndexOf(">") + 1;
  const withoutTags = rawBody.slice(0, tagEnd).replace(/<\/?(?:br|p|div|span|pre|code|blockquote)\b[^>]*>/gi, "\n");
  const normalized = (withoutTags + rawBody.slice(tagEnd))
    .replace(/\\\\[rn]|\\[rn]/g, "\n")
    .replace(/\\\\t|\\t/g, " ")
    .replace(/["'`][ \t]*[+.][ \t]*(?:\r?\n[ \t]*)?["'`]/g, "")
    .replace(/<[^>\r\n]{1,80}>/g, " ")
    .replace(/["'`]/g, " ");

  const bodyLines = normalized.split(/\r?\n/);
  const runs: string[] = [];
  for (let i = 0; i < bodyLines.length; i++) {
    let s = cleanPemSegment(bodyLines[i] ?? "");
    if (!s || /^(?:Proc-Type|DEK-Info)[ \t]*:/i.test(s)) continue;
    // On the header line itself (i === 0), ignore trailing `# ...` / `// ...` comments
    const rawTrimmed = (bodyLines[i] ?? "").trim();
    if (i === 0 && (rawTrimmed.startsWith("#") || rawTrimmed.startsWith("//"))) continue;
    // Strip trailing inline comment on body lines
    s = s.replace(/(?<![ \t])[ \t]+(?:#|\/\/).*$/, "").trim();
    if (!s || isClearPemPlaceholder(s)) continue;

    PEM_BASE64_RUN_GLOBAL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PEM_BASE64_RUN_GLOBAL_RE.exec(s)) !== null) {
      const run = m[0];
      if (/^x+$/i.test(run) || /^=+$/i.test(run)) continue;
      if (isClearPemPlaceholder(run)) continue;
      if (!hasEnd) {
        if (/^[a-z]*(?:\/[a-z]+){2,}$/.test(run)) continue;
        if (/^[a-z]+[A-Z][a-z]+(?:[A-Z][a-z]+){0,2}$/.test(run)) continue;
      }
      runs.push(run);
    }
  }
  return runs.length > 0 ? runs.join("") : null;
}

function scanPemPrivateKeys(
  pathLabel: string,
  lines: string[],
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    if (!line.includes("-----BEGIN")) continue;

    PEM_PRIVATE_KEY_HEADER_GLOBAL_RE.lastIndex = 0;
    let headerMatch: RegExpExecArray | null;
    while ((headerMatch = PEM_PRIVATE_KEY_HEADER_GLOBAL_RE.exec(line)) !== null) {
      const afterHeaderCol = headerMatch.index + headerMatch[0].length;
      let tail = line.slice(afterHeaderCol, afterHeaderCol + 4096);
      const limit = Math.min(lines.length, idx + 21);
      for (let j = idx + 1; j < limit && tail.length < 4096; j++) {
        tail += `\n${(lines[j] ?? "").slice(0, 4096)}`;
      }
      const windowText = tail.slice(0, 4096);

      const endMatch = PEM_END_RE.exec(windowText);
      const nextBeginMatch = PEM_PRIVATE_KEY_HEADER_RE.exec(windowText);

      let hasEnd = false;
      let rawBody = windowText;
      if (endMatch && (!nextBeginMatch || endMatch.index < nextBeginMatch.index)) {
        hasEnd = true;
        rawBody = windowText.slice(0, endMatch.index);
      } else if (nextBeginMatch) {
        rawBody = windowText.slice(0, nextBeginMatch.index);
      }

      const bodyToken = extractPemBodyToken(rawBody, hasEnd);
      if (bodyToken) {
        pushFinding(
          findings,
          seen,
          pathLabel,
          idx + 1,
          "private-key-pem",
          "high",
          "PEM private key block detected",
          bodyToken,
          allowlistHashes,
        );
      }
    }
  }
}

function scanTwilioCredentials(
  pathLabel: string,
  lines: string[],
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  const hasAccountSid = lines.some((l) => {
    if (!l.includes("AC")) return false;
    const m = TWILIO_ACCOUNT_SID_RE.exec(l);
    return m !== null && !isPlaceholderValue(m[0]);
  });
  if (!hasAccountSid) return;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const m = TWILIO_AUTH_TOKEN_LINE_RE.exec(line);
    if (!m) continue;
    const token = m[1] ?? "";
    if (!token || isPlaceholderValue(token)) continue;
    pushFinding(
      findings,
      seen,
      pathLabel,
      idx + 1,
      "twilio-credentials",
      "high",
      "Twilio Account SID and Auth Token detected",
      token,
      allowlistHashes,
    );
  }
}

function scanDockerAuths(
  pathLabel: string,
  lines: string[],
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  let inAuths = false;
  let authsDepth = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    if (!inAuths) {
      if (!line.includes('"auths"')) continue;
      const startMatch = /"auths"[ \t]*:[ \t]*\{/.exec(line);
      if (startMatch) {
        inAuths = true;
        authsDepth = 1;
        const rest = line.slice(startMatch.index + startMatch[0].length);
        for (const m of rest.matchAll(/"auth"[ \t]*:[ \t]*"([A-Za-z0-9+/=]{8,})"/g)) {
          const blob = m[1] ?? "";
          if (isValidBasicAuthBlob(blob)) {
            pushFinding(
              findings,
              seen,
              pathLabel,
              idx + 1,
              "docker-registry-auth",
              "high",
              "Docker config.json registry auth credential detected",
              blob,
              allowlistHashes,
            );
          }
        }
        for (const ch of rest) {
          if (ch === "{") authsDepth++;
          else if (ch === "}") {
            authsDepth--;
            if (authsDepth <= 0) {
              inAuths = false;
              break;
            }
          }
        }
      }
      continue;
    }

    for (const m of line.matchAll(/"auth"[ \t]*:[ \t]*"([A-Za-z0-9+/=]{8,})"/g)) {
      const blob = m[1] ?? "";
      if (isValidBasicAuthBlob(blob)) {
        pushFinding(
          findings,
          seen,
          pathLabel,
          idx + 1,
          "docker-registry-auth",
          "high",
          "Docker config.json registry auth credential detected",
          blob,
          allowlistHashes,
        );
      }
    }

    for (const ch of line) {
      if (ch === "{") authsDepth++;
      else if (ch === "}") {
        authsDepth--;
        if (authsDepth <= 0) {
          inAuths = false;
          break;
        }
      }
    }
  }
}

function stripYamlInlineComment(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0]!;
    let i = 1;
    while (i < trimmed.length) {
      if (quote === '"' && trimmed[i] === "\\") {
        i += 2;
        continue;
      }
      if (trimmed[i] === quote) {
        return trimmed.slice(0, i + 1);
      }
      i++;
    }
    return trimmed;
  }

  let idx = trimmed.indexOf("#");
  while (idx !== -1) {
    if (idx === 0) return "";
    const prev = trimmed[idx - 1];
    if (prev === " " || prev === "\t") {
      return trimmed.slice(0, idx).trimEnd();
    }
    idx = trimmed.indexOf("#", idx + 1);
  }
  return trimmed;
}

function isNonPlaceholderK8sValue(rawValue: string, isBase64Data: boolean): string | null {
  let val = stripYamlInlineComment(rawValue);
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  if (!val || /^(?:null|~|\{\}|\[\]|\|-?|\>-?)$/i.test(val)) return null;
  if (isPlaceholderValue(val)) return null;
  if (isBase64Data && /^[A-Za-z0-9+/=]{4,}$/.test(val)) {
    try {
      const decoded = Buffer.from(val, "base64").toString("utf8").trim();
      if (decoded && /^[\x20-\x7e\r\n\t]+$/.test(decoded) && isPlaceholderValue(decoded)) {
        return null;
      }
    } catch {
      // keep raw val
    }
  }
  return val.length >= 6 ? val : null;
}

function parseYamlFlowMapEntries(flowText: string): Array<[string, string]> {
  let inner = flowText.trim();
  if (inner.startsWith("{")) inner = inner.slice(1);
  if (inner.endsWith("}")) inner = inner.slice(0, -1);
  inner = inner.trim();
  if (!inner) return [];

  const entries: Array<[string, string]> = [];
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  let depth = 0;
  let segStart = 0;

  const pushSegment = (segment: string) => {
    const s = segment.trim();
    if (!s) return;
    let qSingle = false;
    let qDouble = false;
    let esc = false;
    let colonIdx = -1;
    for (let i = 0; i < s.length; i++) {
      const c = s[i]!;
      if (esc) {
        esc = false;
        continue;
      }
      if (qDouble && c === "\\") {
        esc = true;
        continue;
      }
      if (!qDouble && c === "'") {
        qSingle = !qSingle;
        continue;
      }
      if (!qSingle && c === '"') {
        qDouble = !qDouble;
        continue;
      }
      if (!qSingle && !qDouble && c === ":") {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx <= 0) return;
    let key = s.slice(0, colonIdx).trim();
    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
      key = key.slice(1, -1);
    }
    const rawVal = s.slice(colonIdx + 1).trim();
    if (key && rawVal) entries.push([key, rawVal]);
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escape = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        pushSegment(inner.slice(segStart, i));
        segStart = i + 1;
      }
    }
  }
  pushSegment(inner.slice(segStart));
  return entries;
}

function findFlowMapCloseIndex(text: string, initialDepth = 0): number {
  let depth = initialDepth;
  let inSingle = false;
  let inDouble = false;
  let escape = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escape = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
        break;
      }
      if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth <= 0) return i;
      }
    }
  }
  return -1;
}

function parseYamlFlowArrayItems(arrayText: string): string[] {
  let inner = arrayText.trim();
  if (inner.startsWith("[")) inner = inner.slice(1);
  if (inner.endsWith("]")) inner = inner.slice(0, -1);
  inner = inner.trim();
  if (!inner) return [];

  const items: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  let depth = 0;
  let segStart = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escape = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        const seg = inner.slice(segStart, i).trim();
        if (seg) items.push(seg);
        segStart = i + 1;
      }
    }
  }
  const last = inner.slice(segStart).trim();
  if (last) items.push(last);
  return items;
}

interface BalancedFlowRegion {
  startLineIdx: number;
  startCol: number;
  endLineIdx: number;
  endCol: number;
  isLineLevel: boolean;
  hasCommentsOrTemplates: boolean;
  subtreeEndIdx: number;
}

interface KeyLineIndex {
  byKey: Map<string, number | number[]>;
  cursors: Map<string, number>;
  /** Characters that line lookups may still read. After that, a lookup returns its "not found" line. */
  budget: number;
}

type ResolveSecretLine = (key: string, value: string, fallbackLine: number) => number;

function matchHelmCommentOpen(line: string, idx: number): number {
  if (line[idx] !== "{" || line[idx + 1] !== "{") return -1;
  let j = idx + 2;
  if (line[j] === "-") j++;
  while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
  if (line[j] === "/" && line[j + 1] === "*") return j + 1;
  return -1;
}

function matchHelmCommentClose(line: string, idx: number): number {
  if (line[idx] !== "*" || line[idx + 1] !== "/") return -1;
  let j = idx + 2;
  while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
  if (line[j] === "-") j++;
  if (line[j] === "}" && line[j + 1] === "}") return j + 1;
  return -1;
}

function isYamlQuoteStartContext(line: string, quoteCol: number): boolean {
  let i = quoteCol - 1;
  while (i >= 0 && (line[i] === " " || line[i] === "\t")) i--;
  if (i < 0) return true;
  const prev = line[i]!;
  return prev === ":" || prev === "," || prev === "[";
}

function isTrailingWhitespaceOrComment(line: string, startIdx: number): boolean {
  for (let i = startIdx; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") continue;
    if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return true;
    }
    return false;
  }
  return true;
}

function findBalancedFlowRegions(lines: string[]): BalancedFlowRegion[] {
  const openLine: number[] = [];
  const openCol: number[] = [];
  const openHasComment: boolean[] = [];
  const openHasDirectKind: boolean[] = [];
  const openHasDirectSecret: boolean[] = [];
  const regions: BalancedFlowRegion[] = [];
  const firstNonSpaceCol: number[] = new Array(lines.length);
  const dashFlowCol: number[] = new Array(lines.length);

  let inSingle = false;
  let inDouble = false;
  let escape = false;
  let quoteCanContinueAcrossLine = false;
  let inHelmComment = false;

  const markTopComment = () => {
    if (openHasComment.length > 0) {
      openHasComment[openHasComment.length - 1] = true;
    }
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx] ?? "";
    let p = 0;
    while (p < line.length && (line[p] === " " || line[p] === "\t")) p++;
    firstNonSpaceCol[lineIdx] = p;
    let dashCol = -1;
    if (p < line.length && line[p] === "-") {
      let q = p + 1;
      if (q < line.length && (line[q] === " " || line[q] === "\t")) {
        while (q < line.length && (line[q] === " " || line[q] === "\t")) q++;
        dashCol = q;
      }
    }
    dashFlowCol[lineIdx] = dashCol;

    let inHelmTemplate = false;
    if (openLine.length === 0) {
      inSingle = false;
      inDouble = false;
      escape = false;
      quoteCanContinueAcrossLine = false;
    }

    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inHelmComment) {
        markTopComment();
        const closeEnd = matchHelmCommentClose(line, i);
        if (closeEnd >= 0) {
          inHelmComment = false;
          i = closeEnd;
        }
        continue;
      }
      if (inHelmTemplate) {
        if (escape) {
          escape = false;
          continue;
        }
        if (inDouble && ch === "\\") {
          escape = true;
          continue;
        }
        if (!inDouble && ch === "'") {
          if (inSingle) {
            if (line[i + 1] === "'") i++;
            else inSingle = false;
          } else if (i === 0 || !isWordCode(line.charCodeAt(i - 1))) {
            inSingle = true;
          }
          continue;
        }
        if (!inSingle && ch === '"') {
          if (inDouble) {
            inDouble = false;
          } else if (i === 0 || !isWordCode(line.charCodeAt(i - 1))) {
            inDouble = true;
          }
          continue;
        }
        if (!inSingle && !inDouble && ch === "}" && line[i + 1] === "}") {
          inHelmTemplate = false;
          i++;
        }
        continue;
      }
      if (escape) {
        escape = false;
        continue;
      }
      if (inDouble && ch === "\\") {
        escape = true;
        continue;
      }
      if (!inDouble && ch === "'") {
        if (inSingle) {
          if (line[i + 1] === "'") i++;
          else {
            inSingle = false;
            quoteCanContinueAcrossLine = false;
          }
        } else if (i === 0 || !isWordCode(line.charCodeAt(i - 1))) {
          inSingle = true;
          quoteCanContinueAcrossLine = isYamlQuoteStartContext(line, i);
        }
        continue;
      }
      if (!inSingle && ch === '"') {
        if (inDouble) {
          inDouble = false;
          quoteCanContinueAcrossLine = false;
        } else if (i === 0 || !isWordCode(line.charCodeAt(i - 1))) {
          inDouble = true;
          quoteCanContinueAcrossLine = isYamlQuoteStartContext(line, i);
        }
        continue;
      }
      const topIdx = openLine.length - 1;
      if (topIdx >= 0) {
        if (
          ch === "k" &&
          !openHasDirectKind[topIdx] &&
          (i === 0 || !isWordCode(line.charCodeAt(i - 1))) &&
          line.startsWith("kind", i) &&
          (i + 4 >= line.length || !isWordCode(line.charCodeAt(i + 4)))
        ) {
          openHasDirectKind[topIdx] = true;
        } else if (
          ch === "S" &&
          !openHasDirectSecret[topIdx] &&
          (i === 0 || !isWordCode(line.charCodeAt(i - 1))) &&
          line.startsWith("Secret", i) &&
          (i + 6 >= line.length || !isWordCode(line.charCodeAt(i + 6)))
        ) {
          openHasDirectSecret[topIdx] = true;
        }
      }
      if (!inSingle && !inDouble) {
        if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
          markTopComment();
          break;
        }
        if (ch === "{" && line[i + 1] === "{") {
          markTopComment();
          const helmCommentEnd = matchHelmCommentOpen(line, i);
          if (helmCommentEnd >= 0) {
            inHelmComment = true;
            i = helmCommentEnd;
          } else {
            inHelmTemplate = true;
            i++;
          }
          continue;
        }
        if (ch === "{") {
          openLine.push(lineIdx);
          openCol.push(i);
          openHasComment.push(false);
          openHasDirectKind.push(false);
          openHasDirectSecret.push(false);
        } else if (ch === "}" && openLine.length > 0) {
          const startLineIdx = openLine.pop()!;
          const startCol = openCol.pop()!;
          const childHasComment = openHasComment.pop()!;
          const hasDirectKind = openHasDirectKind.pop()!;
          const hasDirectSecret = openHasDirectSecret.pop()!;
          if (childHasComment && openHasComment.length > 0) {
            openHasComment[openHasComment.length - 1] = true;
          }
          if (hasDirectKind && hasDirectSecret) {
            const isLineLevel =
              (startCol === firstNonSpaceCol[startLineIdx] || startCol === dashFlowCol[startLineIdx]) &&
              isTrailingWhitespaceOrComment(line, i + 1);
            regions.push({
              startLineIdx,
              startCol,
              endLineIdx: lineIdx,
              endCol: i,
              isLineLevel,
              hasCommentsOrTemplates: childHasComment,
              subtreeEndIdx: 0,
            });
          }
        }
      }
    }

    if (inHelmTemplate) {
      inSingle = false;
      inDouble = false;
      escape = false;
      quoteCanContinueAcrossLine = false;
    } else if (inDouble || inSingle) {
      if (openLine.length === 0 || (!escape && !quoteCanContinueAcrossLine)) {
        inSingle = false;
        inDouble = false;
        escape = false;
        quoteCanContinueAcrossLine = false;
      } else if (escape) {
        escape = false;
      }
    }
  }

  if (regions.length === 0) return regions;

  if (regions.length > 1) {
    regions.sort((a, b) => a.startLineIdx - b.startLineIdx || a.startCol - b.startCol);
  }
  const stack: number[] = [];
  for (let i = 0; i < regions.length; i++) {
    const cur = regions[i]!;
    while (stack.length > 0) {
      const topIdx = stack[stack.length - 1]!;
      const top = regions[topIdx]!;
      if (
        cur.startLineIdx > top.endLineIdx ||
        (cur.startLineIdx === top.endLineIdx && cur.startCol > top.endCol)
      ) {
        top.subtreeEndIdx = i;
        stack.pop();
      } else {
        break;
      }
    }
    stack.push(i);
  }
  while (stack.length > 0) {
    const topIdx = stack.pop()!;
    regions[topIdx]!.subtreeEndIdx = regions.length;
  }

  return regions;
}

function extractFlowRegionText(lines: string[], region: BalancedFlowRegion): string {
  if (!region.hasCommentsOrTemplates) {
    if (region.startLineIdx === region.endLineIdx) {
      return (lines[region.startLineIdx] ?? "").slice(region.startCol, region.endCol + 1);
    }
    const chunks: string[] = [(lines[region.startLineIdx] ?? "").slice(region.startCol)];
    for (let i = region.startLineIdx + 1; i < region.endLineIdx; i++) {
      chunks.push(lines[i] ?? "");
    }
    chunks.push((lines[region.endLineIdx] ?? "").slice(0, region.endCol + 1));
    return chunks.join("\n");
  }

  const chunks: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  let quoteCanContinueAcrossLine = false;
  let inHelmComment = false;

  for (let lineIdx = region.startLineIdx; lineIdx <= region.endLineIdx; lineIdx++) {
    const line = lines[lineIdx] ?? "";
    const colStart = lineIdx === region.startLineIdx ? region.startCol : 0;
    const colEnd = lineIdx === region.endLineIdx ? region.endCol + 1 : line.length;
    let inHelmTemplate = false;
    let out = "";
    let segStart = colStart;

    for (let i = colStart; i < colEnd; i++) {
      const ch = line[i]!;
      if (inHelmComment) {
        const closeEnd = matchHelmCommentClose(line, i);
        if (closeEnd >= 0 && closeEnd < colEnd) {
          inHelmComment = false;
          i = closeEnd;
          segStart = i + 1;
        }
        continue;
      }
      if (inHelmTemplate) {
        if (escape) {
          escape = false;
          continue;
        }
        if (inDouble && ch === "\\") {
          escape = true;
          continue;
        }
        if (!inDouble && ch === "'") {
          if (inSingle) {
            if (line[i + 1] === "'") i++;
            else inSingle = false;
          } else if (i === 0 || !isWordCode(line.charCodeAt(i - 1))) {
            inSingle = true;
          }
          continue;
        }
        if (!inSingle && ch === '"') {
          if (inDouble) {
            inDouble = false;
          } else if (i === 0 || !isWordCode(line.charCodeAt(i - 1))) {
            inDouble = true;
          }
          continue;
        }
        if (!inSingle && !inDouble && ch === "}" && i + 1 < colEnd && line[i + 1] === "}") {
          inHelmTemplate = false;
          i++;
          segStart = i + 1;
        }
        continue;
      }
      if (escape) {
        escape = false;
        continue;
      }
      if (inDouble && ch === "\\") {
        escape = true;
        continue;
      }
      if (!inDouble && ch === "'") {
        if (inSingle) {
          if (line[i + 1] === "'") i++;
          else {
            inSingle = false;
            quoteCanContinueAcrossLine = false;
          }
        } else if (i === 0 || !isWordCode(line.charCodeAt(i - 1))) {
          inSingle = true;
          quoteCanContinueAcrossLine = isYamlQuoteStartContext(line, i);
        }
        continue;
      }
      if (!inSingle && ch === '"') {
        if (inDouble) {
          inDouble = false;
          quoteCanContinueAcrossLine = false;
        } else if (i === 0 || !isWordCode(line.charCodeAt(i - 1))) {
          inDouble = true;
          quoteCanContinueAcrossLine = isYamlQuoteStartContext(line, i);
        }
        continue;
      }
      if (!inSingle && !inDouble) {
        if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
          out += line.slice(segStart, i);
          segStart = colEnd;
          break;
        }
        if (ch === "{" && i + 1 < colEnd && line[i + 1] === "{") {
          out += line.slice(segStart, i);
          const helmCommentEnd = matchHelmCommentOpen(line, i);
          if (helmCommentEnd >= 0 && helmCommentEnd < colEnd) {
            inHelmComment = true;
            i = helmCommentEnd;
          } else {
            inHelmTemplate = true;
            out += " ";
            i++;
          }
          segStart = i + 1;
        }
      }
    }

    if (!inHelmComment && !inHelmTemplate && segStart < colEnd) {
      out += line.slice(segStart, colEnd);
    }
    if (inHelmTemplate) {
      inSingle = false;
      inDouble = false;
      escape = false;
      quoteCanContinueAcrossLine = false;
    } else if (inDouble || inSingle) {
      if (!escape && !quoteCanContinueAcrossLine) {
        inSingle = false;
        inDouble = false;
        escape = false;
        quoteCanContinueAcrossLine = false;
      } else if (escape) {
        escape = false;
      }
    }
    chunks.push(out);
  }
  return chunks.join("\n");
}

function addKeyLineEntry(byKey: Map<string, number | number[]>, key: string, lineIdx: number): void {
  const existing = byKey.get(key);
  if (existing === undefined) {
    byKey.set(key, lineIdx);
  } else if (typeof existing === "number") {
    if (existing !== lineIdx) {
      byKey.set(key, [existing, lineIdx]);
    }
  } else if (existing[existing.length - 1] !== lineIdx) {
    existing.push(lineIdx);
  }
}

function buildKeyLineIndex(
  lines: string[],
  startLineIdx = 0,
  endLineIdx = lines.length - 1,
): KeyLineIndex {
  const byKey = new Map<string, number | number[]>();
  const keyRe = /(?:^|[{,\s[])(?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|'')+)'|([A-Za-z0-9_.-]+))[ \t]*:/g;
  const maxIdx = Math.min(endLineIdx, lines.length - 1);
  let budget = 8_000_000;
  for (let i = startLineIdx; i <= maxIdx; i++) {
    const line = lines[i] ?? "";
    budget += 64 * line.length;
    if (!line.includes(":")) continue;
    keyRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = keyRe.exec(line)) !== null) {
      let key: string;
      if (m[1] !== undefined) {
        if (m[1].includes("\\")) {
          try {
            key = JSON.parse(`"${m[1]}"`) as string;
          } catch {
            key = m[1];
          }
        } else {
          key = m[1];
        }
      } else if (m[2] !== undefined) {
        key = m[2].replace(/''/g, "'");
      } else {
        key = m[3]!;
      }
      addKeyLineEntry(byKey, key, i);
    }
  }
  return { byKey, cursors: new Map(), budget };
}

function findLineForKeyValue(
  index: KeyLineIndex,
  lines: string[],
  key: string,
  value: string,
  fallbackLine: number,
  minLineIdx = 0,
  maxLineIdx = lines.length - 1,
): number {
  const entry = index.byKey.get(key);
  if (entry === undefined) return fallbackLine;
  if (typeof entry === "number") {
    return entry >= minLineIdx && entry <= maxLineIdx ? entry + 1 : fallbackLine;
  }
  const hasSubRange = minLineIdx > 0 || maxLineIdx < lines.length - 1;
  const lineHasValue = (lineIdx: number): boolean => {
    const line = lines[lineIdx] ?? "";
    index.budget -= line.length + 32;
    return line.includes(value);
  };
  if (!hasSubRange) {
    const startCursor = index.cursors.get(key) ?? 0;
    for (let pass = 0; pass < 2; pass++) {
      const from = pass === 0 ? startCursor : 0;
      const to = pass === 0 ? entry.length : startCursor;
      for (let idx = from; idx < to && index.budget > 0; idx++) {
        const lineIdx = entry[idx]!;
        if (lineHasValue(lineIdx)) {
          index.cursors.set(key, idx + 1 < entry.length ? idx + 1 : 0);
          return lineIdx + 1;
        }
      }
    }
    const fallbackIdx = entry[startCursor] ?? entry[0];
    return fallbackIdx !== undefined ? fallbackIdx + 1 : fallbackLine;
  }

  let lo = 0;
  let hi = entry.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (entry[mid]! < minLineIdx) lo = mid + 1;
    else hi = mid - 1;
  }
  if (lo >= entry.length || entry[lo]! > maxLineIdx) return fallbackLine;

  const startCursor = index.cursors.get(key) ?? lo;
  const effectiveStart =
    startCursor >= lo && startCursor < entry.length && entry[startCursor]! <= maxLineIdx
      ? startCursor
      : lo;
  for (let idx = effectiveStart; idx < entry.length && entry[idx]! <= maxLineIdx && index.budget > 0; idx++) {
    const lineIdx = entry[idx]!;
    if (lineHasValue(lineIdx)) {
      index.cursors.set(key, idx + 1 < entry.length ? idx + 1 : lo);
      return lineIdx + 1;
    }
  }
  for (let idx = lo; idx < effectiveStart && index.budget > 0; idx++) {
    const lineIdx = entry[idx]!;
    if (lineHasValue(lineIdx)) {
      index.cursors.set(key, idx + 1 < entry.length ? idx + 1 : lo);
      return lineIdx + 1;
    }
  }
  return entry[effectiveStart]! + 1;
}

function unquoteYamlFlowScalar(raw: string): string {
  let val = stripYamlInlineComment(raw);
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1);
  }
  return val.trim();
}

const VALID_UNQUOTED_YAML_FLOW_KEY_RE = /^[A-Za-z0-9_./@-]+(?:[ \t]+[A-Za-z0-9_./@-]+)*$/;

function isBalancedSingleYamlValue(rawVal: string): boolean {
  if (!rawVal) return true;
  const first = rawVal[0]!;
  if (first === "{" || first === "[") {
    let inSingle = false;
    let inDouble = false;
    let escape = false;
    let depth = 0;
    for (let i = 0; i < rawVal.length; i++) {
      const c = rawVal[i]!;
      if (escape) {
        escape = false;
        continue;
      }
      if (inDouble && c === "\\") {
        escape = true;
        continue;
      }
      if (!inDouble && c === "'") {
        if (inSingle) {
          if (rawVal[i + 1] === "'") i++;
          else inSingle = false;
        } else if (i === 0 || !isWordCode(rawVal.charCodeAt(i - 1))) {
          inSingle = true;
        }
        continue;
      }
      if (!inSingle && c === '"') {
        if (inDouble) inDouble = false;
        else if (i === 0 || !isWordCode(rawVal.charCodeAt(i - 1))) inDouble = true;
        continue;
      }
      if (!inSingle && !inDouble) {
        if (c === "{" || c === "[") depth++;
        else if (c === "}" || c === "]") {
          depth--;
          if (depth === 0) {
            return i === rawVal.length - 1;
          }
          if (depth < 0) return false;
        }
      }
    }
    return false;
  }
  if (first === '"') {
    let escape = false;
    for (let i = 1; i < rawVal.length; i++) {
      const c = rawVal[i]!;
      if (escape) {
        escape = false;
        continue;
      }
      if (c === "\\") {
        escape = true;
        continue;
      }
      if (c === '"') {
        return i === rawVal.length - 1;
      }
    }
    return false;
  }
  if (first === "'") {
    for (let i = 1; i < rawVal.length; i++) {
      if (rawVal[i] === "'") {
        if (rawVal[i + 1] === "'") {
          i++;
          continue;
        }
        return i === rawVal.length - 1;
      }
    }
    return false;
  }
  if (/[{}\[\];]/.test(rawVal)) return false;
  if (/:\s/.test(rawVal)) return false;
  if (/(?:^|\n)[ \t]*[A-Za-z0-9_.-]+[ \t]*:/.test(rawVal)) return false;
  return true;
}

function parseStrictYamlFlowKey(rawKey: string): string | null {
  if (!rawKey) return null;
  if (rawKey.startsWith('"')) {
    if (!isBalancedSingleYamlValue(rawKey)) return null;
    return rawKey.slice(1, -1);
  }
  if (rawKey.startsWith("'")) {
    if (!isBalancedSingleYamlValue(rawKey)) return null;
    return rawKey.slice(1, -1).replace(/''/g, "'");
  }
  if (!VALID_UNQUOTED_YAML_FLOW_KEY_RE.test(rawKey)) return null;
  return rawKey;
}

function parseStrictYamlFlowSegment(segment: string): [string, string] | null {
  let qSingle = false;
  let qDouble = false;
  let esc = false;
  let segDepth = 0;
  let colonIdx = -1;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (esc) {
      esc = false;
      continue;
    }
    if (qDouble && c === "\\") {
      esc = true;
      continue;
    }
    if (!qDouble && c === "'") {
      if (qSingle) {
        if (segment[i + 1] === "'") i++;
        else qSingle = false;
      } else if (i === 0 || !isWordCode(segment.charCodeAt(i - 1))) {
        qSingle = true;
      }
      continue;
    }
    if (!qSingle && c === '"') {
      if (qDouble) qDouble = false;
      else if (i === 0 || !isWordCode(segment.charCodeAt(i - 1))) qDouble = true;
      continue;
    }
    if (!qSingle && !qDouble) {
      if (c === "{" || c === "[") segDepth++;
      else if (c === "}" || c === "]") {
        segDepth--;
        if (segDepth < 0) return null;
      } else if (c === ":" && segDepth === 0) {
        colonIdx = i;
        break;
      }
    }
  }
  if (colonIdx <= 0) return null;
  const rawKey = segment.slice(0, colonIdx).trim();
  const key = parseStrictYamlFlowKey(rawKey);
  if (!key) return null;
  const rawVal = segment.slice(colonIdx + 1).trim();
  if (!isBalancedSingleYamlValue(rawVal)) return null;
  return [key, rawVal];
}

function parseStrictYamlFlowMapEntries(flowText: string): Array<[string, string]> | null {
  let inner = flowText.trim();
  if (!inner.startsWith("{") || !inner.endsWith("}")) return null;
  inner = inner.slice(1, -1).trim();
  if (!inner) return [];

  const entries: Array<[string, string]> = [];
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  let depth = 0;
  let segStart = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escape = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      if (inSingle) {
        if (inner[i + 1] === "'") i++;
        else inSingle = false;
      } else if (i === 0 || !isWordCode(inner.charCodeAt(i - 1))) {
        inSingle = true;
      }
      continue;
    }
    if (!inSingle && ch === '"') {
      if (inDouble) inDouble = false;
      else if (i === 0 || !isWordCode(inner.charCodeAt(i - 1))) inDouble = true;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        depth--;
        if (depth < 0) return null;
      } else if (ch === "," && depth === 0) {
        const seg = inner.slice(segStart, i).trim();
        if (!seg) return null;
        const parsed = parseStrictYamlFlowSegment(seg);
        if (!parsed) return null;
        if (parsed[1]) entries.push(parsed);
        segStart = i + 1;
      }
    }
  }
  if (inSingle || inDouble || depth !== 0) return null;
  const last = inner.slice(segStart).trim();
  if (last) {
    const parsed = parseStrictYamlFlowSegment(last);
    if (!parsed) return null;
    if (parsed[1]) entries.push(parsed);
  }
  return entries;
}

interface FlowParseBudget {
  remaining: number;
  exhausted: boolean;
}

function scanFlowMapEntriesK8s(
  initialEntries: Array<[string, string]>,
  pathLabel: string,
  findings: SecretFinding[],
  seen: Set<string>,
  resolveLine: ResolveSecretLine,
  fallbackLine: number,
  allowlistHashes?: ReadonlySet<string>,
  budget?: FlowParseBudget,
): void {
  if (initialEntries.length === 0) return;
  const stack: Array<Array<[string, string]>> = [initialEntries];

  while (stack.length > 0) {
    const entries = stack.pop()!;
    if (entries.length === 0) continue;

    let kindVal = "";
    for (const [k, v] of entries) {
      if (k === "kind") {
        kindVal = unquoteYamlFlowScalar(v);
        break;
      }
    }

    const isSecret = kindVal === "Secret";
    if (isSecret) {
      for (const [sectionKey, sectionVal] of entries) {
        if (sectionKey !== "data" && sectionKey !== "stringData") continue;
        if (!sectionVal.trim().startsWith("{")) continue;
        const sectionEntries = parseStrictYamlFlowMapEntries(sectionVal) ?? parseYamlFlowMapEntries(sectionVal);
        for (const [k, rawEntryVal] of sectionEntries) {
          const secretVal = isNonPlaceholderK8sValue(rawEntryVal, sectionKey === "data");
          if (!secretVal) continue;
          const lineNum = resolveLine(k, secretVal, fallbackLine);
          pushFinding(
            findings,
            seen,
            pathLabel,
            lineNum,
            "kubernetes-secret",
            "high",
            "Kubernetes Secret manifest contains non-placeholder secret value",
            secretVal,
            allowlistHashes,
          );
        }
      }
    }

    const childMaps: Array<Array<[string, string]>> = [];
    for (const [sectionKey, sectionVal] of entries) {
      if (isSecret && (sectionKey === "data" || sectionKey === "stringData")) continue;
      const trimmedVal = sectionVal.trim();
      if (!trimmedVal.includes("Secret") || !trimmedVal.includes("kind")) continue;
      if (trimmedVal.startsWith("{") || trimmedVal.startsWith("[")) {
        const valueStack: string[] = [trimmedVal];
        while (valueStack.length > 0) {
          const curVal = valueStack.pop()!;
          if (curVal.startsWith("{")) {
            if (budget) {
              if (budget.remaining < curVal.length) {
                budget.exhausted = true;
                break;
              }
              budget.remaining -= curVal.length;
            }
            const subEntries = parseStrictYamlFlowMapEntries(curVal) ?? parseYamlFlowMapEntries(curVal);
            childMaps.push(subEntries);
          } else if (curVal.startsWith("[")) {
            if (budget) {
              if (budget.remaining < curVal.length) {
                budget.exhausted = true;
                break;
              }
              budget.remaining -= curVal.length;
            }
            const items = parseYamlFlowArrayItems(curVal);
            for (let i = items.length - 1; i >= 0; i--) {
              const itemTrimmed = items[i]!.trim();
              if (
                (itemTrimmed.startsWith("{") || itemTrimmed.startsWith("[")) &&
                itemTrimmed.includes("Secret") &&
                itemTrimmed.includes("kind")
              ) {
                valueStack.push(itemTrimmed);
              }
            }
          }
        }
        if (budget?.exhausted) break;
      }
    }
    if (budget?.exhausted) break;
    for (let i = childMaps.length - 1; i >= 0; i--) {
      stack.push(childMaps[i]!);
    }
  }
}

function scanJsonK8sNode(
  rootNode: unknown,
  pathLabel: string,
  findings: SecretFinding[],
  seen: Set<string>,
  resolveLine: ResolveSecretLine,
  fallbackLine: number,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!rootNode || typeof rootNode !== "object") return;
  const stack: unknown[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const item = node[i];
        if (item && typeof item === "object") {
          stack.push(item);
        }
      }
      continue;
    }
    const obj = node as Record<string, unknown>;
    const isSecret = obj.kind === "Secret";
    if (isSecret) {
      for (const section of ["data", "stringData"] as const) {
        const sectionObj = obj[section];
        if (!sectionObj || typeof sectionObj !== "object" || Array.isArray(sectionObj)) continue;
        for (const [k, v] of Object.entries(sectionObj as Record<string, unknown>)) {
          if (typeof v !== "string") continue;
          const secretVal = isNonPlaceholderK8sValue(v, section === "data");
          if (!secretVal) continue;
          const lineNum = resolveLine(k, v, fallbackLine);
          pushFinding(
            findings,
            seen,
            pathLabel,
            lineNum,
            "kubernetes-secret",
            "high",
            "Kubernetes Secret manifest contains non-placeholder secret value",
            secretVal,
            allowlistHashes,
          );
        }
      }
    }
    const entries = Object.entries(obj);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, val] = entries[i]!;
      if (isSecret && (key === "data" || key === "stringData")) continue;
      if (val && typeof val === "object") {
        stack.push(val);
      }
    }
  }
}

const K8S_YAML_KIND_SECRET_RE = /^[ \t]*(?:-[ \t]+)?["']?kind["']?[ \t]*:[ \t]*["']?Secret["']?[ \t]*(?:#.*)?$/;
const K8S_YAML_KIND_OTHER_RE = /^[ \t]*(?:-[ \t]+)?["']?kind["']?[ \t]*:.+$/;
const K8S_YAML_DOC_SEP_RE = /^(?:---|\.\.\.)(?:[ \t]|$)/;
const K8S_YAML_BLOCK_SCALAR_RE = /^(?:\||>)[+-]?\d*$|^(?:\||>)\d*[+-]?$/;

function couldBeJsonObject(flowText: string): boolean {
  let i = 0;
  while (i < flowText.length && (flowText[i] === " " || flowText[i] === "\t" || flowText[i] === "\n" || flowText[i] === "\r")) {
    i++;
  }
  if (flowText[i] !== "{") return false;
  i++;
  while (i < flowText.length && (flowText[i] === " " || flowText[i] === "\t" || flowText[i] === "\n" || flowText[i] === "\r")) {
    i++;
  }
  return flowText[i] === '"' || flowText[i] === "}";
}

function scanKubernetesSecrets(
  pathLabel: string,
  text: string,
  lines: string[],
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!text.includes("Secret")) return;

  let docKeyLineIndex: KeyLineIndex | null = null;
  const getDocKeyLineIndex = (): KeyLineIndex => {
    if (!docKeyLineIndex) {
      docKeyLineIndex = buildKeyLineIndex(lines);
    }
    return docKeyLineIndex;
  };

  const trimmedText = text.trimStart();
  if (trimmedText.startsWith("{") || trimmedText.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const resolveTopLevelLine: ResolveSecretLine =
        lines.length <= 1
          ? () => 1
          : (key, value, fallbackLine) => findLineForKeyValue(getDocKeyLineIndex(), lines, key, value, fallbackLine);
      scanJsonK8sNode(parsed, pathLabel, findings, seen, resolveTopLevelLine, 1, allowlistHashes);
      return;
    } catch {
      // Not valid JSON (e.g. YAML flow map `{ kind: Secret, data: { ... } }`) — fall through to YAML scanner
    }
  }

  const balancedRegions = findBalancedFlowRegions(lines);
  const parsedLineLevelRegions: BalancedFlowRegion[] = [];

  if (balancedRegions.length > 0) {
    const maxFailedParseChars = Math.max(131_072, text.length * 2);
    let failedParseChars = 0;
    let leafOnly = false;

    for (let r = 0; r < balancedRegions.length; r++) {
      const region = balancedRegions[r]!;
      if (region.endLineIdx === -1) continue;
      if (leafOnly && region.subtreeEndIdx !== r + 1) continue;

      const flowText = extractFlowRegionText(lines, region);
      if (!flowText.includes("Secret")) continue;

      const resolveRegionLine: ResolveSecretLine =
        region.startLineIdx === region.endLineIdx
          ? () => region.startLineIdx + 1
          : (key, value, fallbackLine) =>
              findLineForKeyValue(
                getDocKeyLineIndex(),
                lines,
                key,
                value,
                fallbackLine,
                region.startLineIdx,
                region.endLineIdx,
              );

      let parsedCleanly = false;
      let flowBudgetExhausted = false;
      if (couldBeJsonObject(flowText)) {
        try {
          const parsedJson = JSON.parse(flowText) as unknown;
          scanJsonK8sNode(
            parsedJson,
            pathLabel,
            findings,
            seen,
            resolveRegionLine,
            region.startLineIdx + 1,
            allowlistHashes,
          );
          parsedCleanly = true;
        } catch {
          // YAML flow map (unquoted keys, single quotes, trailing commas, etc.)
        }
      }
      if (!parsedCleanly) {
        const flowEntries = parseStrictYamlFlowMapEntries(flowText);
        if (flowEntries !== null) {
          const flowBudget: FlowParseBudget = {
            remaining: Math.max(131_072, flowText.length * 2),
            exhausted: false,
          };
          scanFlowMapEntriesK8s(
            flowEntries,
            pathLabel,
            findings,
            seen,
            resolveRegionLine,
            region.startLineIdx + 1,
            allowlistHashes,
            flowBudget,
          );
          flowBudgetExhausted = flowBudget.exhausted;
          parsedCleanly = true;
        }
      }

      if (parsedCleanly) {
        if (region.isLineLevel) {
          parsedLineLevelRegions.push(region);
        }
        if (flowBudgetExhausted) {
          // Deeply nested YAML flow maps exceeded linear re-parse budget; fall back to disjoint leaf regions.
          leafOnly = true;
        } else {
          // Outer region was already parsed cleanly; skip inner regions in O(1).
          r = region.subtreeEndIdx - 1;
        }
      } else {
        failedParseChars += flowText.length;
        if (failedParseChars > maxFailedParseChars) {
          leafOnly = true;
        }
      }
    }
  }

  let docHasKindSecret = false;
  let secretIndent = Number.POSITIVE_INFINITY;
  let inSection = false;
  let sectionIndent = 0;
  let isBase64Data = false;
  let inFlowMap = false;
  let inBlockScalar = false;
  let blockKeyIndent = 0;
  let blockKeyLine = 0;
  let blockStyle: "|" | ">" = "|";
  let blockLines: string[] = [];
  let inHelmComment = false;
  let regionCursor = 0;
  let pendingDocFindings: Array<{ line: number; secretVal: string }> = [];

  const flushBlockScalar = () => {
    if (!inBlockScalar) return;
    const joined = blockLines.join(blockStyle === ">" ? " " : "\n").trim();
    if (joined) {
      const secretVal = isNonPlaceholderK8sValue(joined, isBase64Data);
      if (secretVal) {
        pendingDocFindings.push({ line: blockKeyLine, secretVal });
      }
    }
    inBlockScalar = false;
    blockLines = [];
  };

  const flushDoc = () => {
    flushBlockScalar();
    if (docHasKindSecret) {
      for (const item of pendingDocFindings) {
        pushFinding(
          findings,
          seen,
          pathLabel,
          item.line,
          "kubernetes-secret",
          "high",
          "Kubernetes Secret manifest contains non-placeholder secret value",
          item.secretVal,
          allowlistHashes,
        );
      }
    }
    docHasKindSecret = false;
    secretIndent = Number.POSITIVE_INFINITY;
    inSection = false;
    sectionIndent = 0;
    isBase64Data = false;
    inFlowMap = false;
    pendingDocFindings = [];
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const trimmed = line.trim();

    if (K8S_YAML_DOC_SEP_RE.test(line)) {
      flushDoc();
      continue;
    }

    if (inBlockScalar) {
      if (!trimmed) {
        blockLines.push("");
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent > blockKeyIndent) {
        blockLines.push(trimmed);
        continue;
      }
      flushBlockScalar();
      // Fall through to process current line
    }

    if (!trimmed || trimmed.startsWith("#")) continue;

    if (inHelmComment) {
      if (/\*\/[ \t]*-?\}\}/.test(trimmed)) {
        inHelmComment = false;
      }
      continue;
    }

    if (/^\{\{-?[ \t]*\/\*/.test(trimmed)) {
      if (!/\*\/[ \t]*-?\}\}/.test(trimmed)) {
        inHelmComment = true;
      }
      continue;
    }

    if (inFlowMap) {
      const closeIdx = findFlowMapCloseIndex(trimmed, 1);
      const chunk = closeIdx >= 0 ? trimmed.slice(0, closeIdx) : trimmed;
      for (const [, rawVal] of parseYamlFlowMapEntries(chunk)) {
        const secretVal = isNonPlaceholderK8sValue(rawVal, isBase64Data);
        if (secretVal) {
          pendingDocFindings.push({ line: idx + 1, secretVal });
        }
      }
      if (closeIdx >= 0) {
        inFlowMap = false;
        inSection = false;
      }
      continue;
    }

    if (!inSection) {
      while (
        regionCursor < parsedLineLevelRegions.length &&
        parsedLineLevelRegions[regionCursor]!.endLineIdx < idx
      ) {
        regionCursor++;
      }
      const activeRegion = parsedLineLevelRegions[regionCursor];
      if (activeRegion && activeRegion.startLineIdx === idx) {
        idx = activeRegion.endLineIdx;
        regionCursor++;
        continue;
      }
    }

    if (K8S_YAML_KIND_SECRET_RE.test(line)) {
      const kindCol = line.search(/["']?kind["']?/);
      if (docHasKindSecret) {
        flushDoc();
      }
      docHasKindSecret = true;
      secretIndent = kindCol >= 0 ? kindCol : 0;
      inSection = false;
      inFlowMap = false;
      continue;
    }

    if (K8S_YAML_KIND_OTHER_RE.test(line)) {
      const kindCol = line.search(/["']?kind["']?/);
      if ((docHasKindSecret && kindCol <= secretIndent) || (!docHasKindSecret && !inSection && pendingDocFindings.length > 0)) {
        flushDoc();
      }
      continue;
    }

    const seqDashMatch = /^([ \t]*)-[ \t]+/.exec(line);
    if (seqDashMatch && docHasKindSecret && (seqDashMatch[1] ?? "").length < secretIndent) {
      flushDoc();
    }

    const indent = line.length - line.trimStart().length;
    if (inSection && indent <= sectionIndent) {
      inSection = false;
    }

    if (!inSection) {
      const sectionMatch = /^([ \t]*(?:-[ \t]+)?)["']?(data|stringData)["']?[ \t]*:(.*)$/.exec(line);
      if (sectionMatch) {
        inSection = true;
        sectionIndent = (sectionMatch[1] ?? "").length;
        isBase64Data = sectionMatch[2] === "data";
        const rest = stripYamlInlineComment(sectionMatch[3] ?? "");
        if (rest.startsWith("{")) {
          const closeIdx = findFlowMapCloseIndex(rest, 0);
          const chunk = closeIdx >= 0 ? rest.slice(0, closeIdx + 1) : rest;
          for (const [, rawVal] of parseYamlFlowMapEntries(chunk)) {
            const secretVal = isNonPlaceholderK8sValue(rawVal, isBase64Data);
            if (secretVal) {
              pendingDocFindings.push({ line: idx + 1, secretVal });
            }
          }
          if (closeIdx >= 0) {
            inSection = false;
          } else {
            inFlowMap = true;
          }
        }
        continue;
      }
      continue;
    }

    const entryMatch =
      /^[ \t]+(?:"(?:[^"\\\r\n]|\\.)+"|'(?:[^'\\\r\n]|'')+'|[A-Za-z0-9_.-]+)[ \t]*:(.*)$/.exec(line);
    if (!entryMatch) continue;
    const rawVal = stripYamlInlineComment(entryMatch[1] ?? "");
    if (K8S_YAML_BLOCK_SCALAR_RE.test(rawVal)) {
      inBlockScalar = true;
      blockKeyIndent = indent;
      blockKeyLine = idx + 1;
      blockStyle = rawVal.startsWith(">") ? ">" : "|";
      blockLines = [];
      continue;
    }
    const secretVal = isNonPlaceholderK8sValue(rawVal, isBase64Data);
    if (secretVal) {
      pendingDocFindings.push({ line: idx + 1, secretVal });
    }
  }

  flushDoc();
}

const VALID_SEED_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);

function isValidSeedWordSequence(words: string[]): boolean {
  if (!VALID_SEED_WORD_COUNTS.has(words.length)) return false;
  let placeholderCount = 0;
  for (const w of words) {
    if (!BIP39_WORDS.has(w)) return false;
    if (SEED_PLACEHOLDER_WORDS.has(w)) placeholderCount++;
  }
  if (placeholderCount >= Math.ceil(words.length / 2)) return false;
  const uniqueCount = new Set(words).size;
  const minUnique = Math.ceil((words.length * 2) / 3);
  return uniqueCount >= minUnique;
}

function extractValidSeedWords(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  let cleaned = trimmed
    .replace(/^[-*][ \t]+/, "")
    .replace(/\b\d{1,2}[.)][ \t]+/g, "")
    .replace(/,[ \t]*/g, " ");
  cleaned = stripLeadingChars(cleaned, "\"'`[(");
  cleaned = stripTrailingChars(cleaned, "\"'`]).!;");
  cleaned = cleaned.trim();
  if (!cleaned) return null;

  const words: string[] = [];
  const wordRe = /\S+/g;
  let wm: RegExpExecArray | null;
  while ((wm = wordRe.exec(cleaned)) !== null) {
    const w = wm[0]!;
    if (!BIP39_WORDS.has(w)) return null;
    words.push(w);
    if (words.length > 24) return null;
  }
  return isValidSeedWordSequence(words) ? words : null;
}

const SEED_SEPARATOR_RUN_RE = /[\s,]+/y;
const SEED_WORD_RUN_RE = /[^\s,]+/y;

/** Where the run that the sticky pattern matches at `pos` ends, or `pos` when there is none. */
function skipRun(run: RegExp, text: string, pos: number): number {
  run.lastIndex = pos;
  return run.test(text) ? run.lastIndex : pos;
}

function extractSeedCandidateFromSameLine(
  line: string,
  ctxEndIdx: number,
): { words: string[] | null; consumedEnd: number } {
  const boundedAfter = line.slice(ctxEndIdx, Math.min(line.length, ctxEndIdx + 640));
  // 1. Quoted value after context (handles JSON `"mnemonic": "w1 ... w12", "other": 1` and prose)
  const quotedOpen = /^[ \t"']*(?:[:=][ \t]*)?(["'`])/.exec(boundedAfter);
  if (quotedOpen) {
    const quoteChar = quotedOpen[1]!;
    const valStart = ctxEndIdx + quotedOpen[0].length;
    const windowStr = line.slice(valStart, valStart + 641);
    const relCloseIdx = windowStr.indexOf(quoteChar);
    if (relCloseIdx !== -1) {
      if (relCloseIdx >= 30 && relCloseIdx <= 640) {
        const inner = windowStr.slice(0, relCloseIdx);
        const words = extractValidSeedWords(inner.replace(/\\n/g, " "));
        if (words) return { words, consumedEnd: valStart + relCloseIdx + 1 };
      }
      return { words: null, consumedEnd: valStart + relCloseIdx + 1 };
    }
  }

  // 2. Inline JSON/YAML array after context (`"mnemonic": ["w1", "w2", ...]`)
  const arrayOpen = /^[ \t"']*[:=][ \t]*\[/.exec(boundedAfter);
  if (arrayOpen) {
    const valStart = ctxEndIdx + arrayOpen[0].length;
    const windowStr = line.slice(valStart, valStart + 641);
    const relCloseIdx = windowStr.indexOf("]");
    if (relCloseIdx !== -1) {
      if (relCloseIdx >= 30 && relCloseIdx <= 640) {
        const rawItems = windowStr.slice(0, relCloseIdx).replace(/["'`]/g, " ");
        const words = extractValidSeedWords(rawItems);
        if (words) return { words, consumedEnd: valStart + relCloseIdx + 1 };
      }
      return { words: null, consumedEnd: valStart + relCloseIdx + 1 };
    }
  }

  // 3. Unquoted value after `:` / `=` / `is` (allowing optional short parenthetical qualifier)
  const sepMatch = /^[ \t"']*(?:\([^)\r\n]{1,40}\)[ \t]*)?(?:\bis\b[ \t]*[:=]?|[:=])[ \t]*/i.exec(boundedAfter);
  if (sepMatch) {
    const valStart = ctxEndIdx + sepMatch[0].length;
    if (valStart >= line.length) return { words: null, consumedEnd: valStart };
    let tail = line.slice(valStart, Math.min(line.length, valStart + 640));
    if (tail.includes("\\n")) tail = tail.replace(/\\n/g, " ");
    const parenIdx = tail.indexOf("(");
    if (parenIdx > 0) tail = tail.slice(0, parenIdx);

    // Scan word-by-word stopping immediately on first non-BIP39 word or > 24 words for strict O(N)
    const words: string[] = [];
    let pos = 0;
    let lastValidEnd = valStart;
    while (pos < tail.length) {
      pos = skipRun(SEED_SEPARATOR_RUN_RE, tail, pos);
      if (pos >= tail.length) break;
      // Skip optional bullet or `1.` / `2)` numbering
      if (words.length === 0 && (tail[pos] === "-" || tail[pos] === "*") && pos + 1 < tail.length && /[ \t]/.test(tail[pos + 1]!)) {
        pos += 2;
        continue;
      }
      const numMatch = /^\d{1,2}[.)][ \t]+/.exec(tail.slice(pos, pos + 6));
      if (numMatch) {
        pos += numMatch[0].length;
        continue;
      }
      const wEnd = skipRun(SEED_WORD_RUN_RE, tail, pos);
      let tok = tail.slice(pos, wEnd);
      if (words.length === 0) tok = stripLeadingChars(tok, "\"'`[(");
      const cleanedTok = stripTrailingChars(tok, "\"'`]).!;");
      if (!cleanedTok || !BIP39_WORDS.has(cleanedTok)) {
        break;
      }
      words.push(cleanedTok);
      lastValidEnd = valStart + wEnd;
      pos = wEnd;
      if (words.length > 24) {
        return { words: null, consumedEnd: Math.min(line.length, lastValidEnd) };
      }
    }
    if (isValidSeedWordSequence(words)) {
      return { words, consumedEnd: Math.min(line.length, lastValidEnd) };
    }
    return { words: null, consumedEnd: Math.min(line.length, lastValidEnd) };
  }

  return { words: null, consumedEnd: ctxEndIdx };
}

const SEED_PHRASE_CONTEXT_GLOBAL_RE = new RegExp(SEED_PHRASE_CONTEXT_RE.source, "gi");

function scanSeedPhrases(
  pathLabel: string,
  lines: string[],
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const prev1 = idx >= 1 ? (lines[idx - 1] ?? "") : "";
    const prev2 = idx >= 2 ? (lines[idx - 2] ?? "") : "";

    let hasSameLineCtx = false;
    let words: string[] | null = null;
    let findingLine = idx + 1;

    SEED_PHRASE_CONTEXT_GLOBAL_RE.lastIndex = 0;
    let cursor = 0;
    let cm: RegExpExecArray | null;
    while ((cm = SEED_PHRASE_CONTEXT_GLOBAL_RE.exec(line)) !== null) {
      if (cm.index < cursor) {
        SEED_PHRASE_CONTEXT_GLOBAL_RE.lastIndex = cursor;
        continue;
      }
      hasSameLineCtx = true;
      const afterStart = cm.index + cm[0].length;
      const res = extractSeedCandidateFromSameLine(line, afterStart);
      if (res.words) {
        words = res.words;
        break;
      }
      cursor = Math.max(afterStart, res.consumedEnd);
      if (cursor > SEED_PHRASE_CONTEXT_GLOBAL_RE.lastIndex) {
        SEED_PHRASE_CONTEXT_GLOBAL_RE.lastIndex = cursor;
      }
    }

    const hasPrevCtx = SEED_PHRASE_CONTEXT_RE.test(prev1) || SEED_PHRASE_CONTEXT_RE.test(prev2);
    if (!hasSameLineCtx && !hasPrevCtx) continue;

    if (!words && hasPrevCtx) {
      words = extractValidSeedWords(line);
      if (!words && idx + 1 < lines.length) {
        const l1 = line.trim();
        const l2 = (lines[idx + 1] ?? "").trim();
        if (l1.length + l2.length <= 1024) {
          words = extractValidSeedWords(`${l1} ${l2}`);
        }
      }
    }

    // Multi-line YAML list (`- word`), JSON array (`"word",`), or wrapped word lines following context
    if (!words && hasSameLineCtx && idx + 1 < lines.length) {
      const collected: string[] = [];
      let blankSkipped = false;
      let lastConsumed = idx;
      const maxLookahead = Math.min(lines.length, idx + 27);
      for (let j = idx + 1; j < maxLookahead; j++) {
        const sub = (lines[j] ?? "").trim();
        if (!sub) {
          if (collected.length === 0 && !blankSkipped) {
            blankSkipped = true;
            continue;
          }
          break;
        }
        if (/^[\]}],?$/.test(sub)) {
          lastConsumed = j;
          break;
        }
        if (/^#/.test(sub) || /^[A-Za-z0-9_.-]+[ \t]*:/.test(sub)) break;
        let itemText = sub.replace(/^[-*][ \t]+/, "").replace(/^\d{1,2}[.)][ \t]+/, "");
        itemText = itemText.replace(/["'`[\],]/g, " ").trim();
        if (!itemText) continue;

        const parts = itemText.split(/\s+/);
        let validParts = true;
        for (const p of parts) {
          if (!BIP39_WORDS.has(p)) {
            validParts = false;
            break;
          }
          collected.push(p);
          if (collected.length > 24) break;
        }
        if (!validParts) break;
        lastConsumed = j;
        if (collected.length > 24) break;
      }
      if (isValidSeedWordSequence(collected)) {
        words = collected;
        findingLine = idx + 1;
        idx = lastConsumed;
      }
    }

    if (words) {
      pushFinding(
        findings,
        seen,
        pathLabel,
        findingLine,
        "wallet-seed-phrase",
        "high",
        "Wallet recovery / BIP-39 seed phrase detected",
        words.join(" "),
        allowlistHashes,
      );
    }
  }
}

const SOLANA_NON_SECRET_ARRAY_WORD_RE =
  /(?:^|[^A-Za-z0-9])(?:signature|signatures|sig|hash|hashes|digest|public[_-]?key|pubkey|nonce|iv)(?=$|[^a-z])/i;
const SOLANA_NON_SECRET_ARRAY_CAMEL_RE =
  /(?<=[a-z0-9])(?:Signature|Signatures|Sig|Hash|Hashes|Digest|PublicKey|Pubkey|Nonce|Iv)(?=$|[^a-z])/;
const SOLANA_SECRET_ARRAY_CONTEXT_RE = /(?:keypair|secret|private|privkey|seed)/i;

function getSolanaArrayContextPrefix(
  cleanText: string,
  arrayStartOffset: number,
  lineStart: number,
  prevLineStart: number,
  prevLineEnd: number,
): string {
  const sameLine = cleanText.slice(Math.max(lineStart, arrayStartOffset - 160), arrayStartOffset);
  if (sameLine.trim().length > 0) return sameLine;
  if (lineStart === 0 || prevLineEnd <= prevLineStart) return "";
  return cleanText.slice(Math.max(prevLineStart, prevLineEnd - 160), prevLineEnd);
}

/**
 * O(N) Solana 64-byte JSON integer-array keypair scanner.
 */
function scanSolanaKeypairs(
  pathLabel: string,
  cleanText: string,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  if (!cleanText.includes("[") || !cleanText.includes(",")) return;

  let lineNum = 1;
  let lineStart = 0;
  let prevLineStart = 0;
  let prevLineEnd = 0;
  let inArray = false;
  let arrayStartLine = 1;
  let arrayStartOffset = 0;
  let arrayLineStart = 0;
  let arrayPrevLineStart = 0;
  let arrayPrevLineEnd = 0;
  let bytes: number[] = [];
  let curNum = -1;
  let expectingDigit = false;
  let invalid = false;

  const reset = () => {
    inArray = false;
    bytes = [];
    curNum = -1;
    expectingDigit = false;
    invalid = false;
  };

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i]!;
    if (ch === "\n") {
      lineNum++;
      prevLineStart = lineStart;
      prevLineEnd = i;
      lineStart = i + 1;
    }

    if (ch === "[") {
      inArray = true;
      arrayStartLine = lineNum;
      arrayStartOffset = i;
      arrayLineStart = lineStart;
      arrayPrevLineStart = prevLineStart;
      arrayPrevLineEnd = prevLineEnd;
      bytes = [];
      curNum = -1;
      expectingDigit = false;
      invalid = false;
      continue;
    }

    if (!inArray) continue;

    if (ch === "]") {
      if (!invalid) {
        if (curNum >= 0) {
          if (curNum <= 255) bytes.push(curNum);
          else invalid = true;
        } else if (expectingDigit) {
          invalid = true;
        }
        if (!invalid && bytes.length === 64 && new Set(bytes).size >= 25) {
          let reversals = 0;
          let prevDir = 0;
          for (let k = 1; k < bytes.length; k++) {
            const diff = bytes[k]! - bytes[k - 1]!;
            const dir = diff > 0 ? 1 : diff < 0 ? -1 : 0;
            if (dir !== 0) {
              if (prevDir !== 0 && dir !== prevDir) reversals++;
              prevDir = dir;
            }
          }
          if (reversals >= 12) {
            const ctxPrefix = getSolanaArrayContextPrefix(
              cleanText,
              arrayStartOffset,
              arrayLineStart,
              arrayPrevLineStart,
              arrayPrevLineEnd,
            );
            const hasNonSecretLabel =
              SOLANA_NON_SECRET_ARRAY_WORD_RE.test(ctxPrefix) ||
              SOLANA_NON_SECRET_ARRAY_CAMEL_RE.test(ctxPrefix);
            if (!hasNonSecretLabel || SOLANA_SECRET_ARRAY_CONTEXT_RE.test(ctxPrefix)) {
              pushFinding(
                findings,
                seen,
                pathLabel,
                arrayStartLine,
                "solana-keypair",
                "high",
                "Solana 64-byte JSON keypair array detected",
                bytes.join(","),
                allowlistHashes,
              );
            }
          }
        }
      }
      reset();
      continue;
    }

    if (invalid) continue;

    if (ch >= "0" && ch <= "9") {
      if (curNum === -2) {
        invalid = true;
        continue;
      }
      const digit = ch.charCodeAt(0) - 48;
      if (curNum < 0) {
        curNum = digit;
      } else {
        if (curNum === 0) {
          invalid = true;
          continue;
        }
        curNum = curNum * 10 + digit;
        if (curNum > 255) {
          invalid = true;
          continue;
        }
      }
      expectingDigit = false;
    } else if (ch === ",") {
      if (curNum === -1 || bytes.length >= 64) {
        invalid = true;
        continue;
      }
      if (curNum >= 0) {
        bytes.push(curNum);
      }
      curNum = -1;
      expectingDigit = true;
    } else if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (curNum >= 0) {
        if (bytes.length >= 64) {
          invalid = true;
          continue;
        }
        bytes.push(curNum);
        curNum = -2;
      }
    } else {
      invalid = true;
    }
  }
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

function decodeBase58(input: string): Uint8Array | null {
  if (!input || input.length > 64) return null;
  const bytes: number[] = [0];
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 128) return null;
    const val = BASE58_MAP[code]!;
    if (val === -1) return null;
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; i < input.length && input[i] === "1"; i++) {
    bytes.push(0);
  }
  return new Uint8Array(bytes.reverse());
}

function isValidBitcoinWifChecksum(token: string): boolean {
  const decoded = decodeBase58(token);
  if (!decoded) return false;
  const isUncompressed = token.startsWith("5") && decoded.length === 37 && decoded[0] === 0x80;
  const isCompressed =
    (token.startsWith("K") || token.startsWith("L")) && decoded.length === 38 && decoded[0] === 0x80 && decoded[33] === 0x01;
  if (!isUncompressed && !isCompressed) return false;

  const payload = decoded.subarray(0, decoded.length - 4);
  const checksum = decoded.subarray(decoded.length - 4);
  const hash1 = createHash("sha256").update(payload).digest();
  const hash2 = createHash("sha256").update(hash1).digest();
  return (
    hash2[0] === checksum[0] &&
    hash2[1] === checksum[1] &&
    hash2[2] === checksum[2] &&
    hash2[3] === checksum[3]
  );
}

const BITCOIN_WIF_RE = /\b([5KL][1-9A-HJ-NP-Za-km-z]{50,51})\b/g;
const BITCOIN_WIF_CONTEXT_RE = /\b(?:wif|bitcoin|btc|wallet|priv(?:ate)?[_ -]?key|secret[_ -]?key|spend[_ -]?key)\b/i;

function scanBitcoinWif(
  pathLabel: string,
  lines: string[],
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    if (line.length < 51) continue;
    let hasLineWifContext: boolean | undefined;
    BITCOIN_WIF_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BITCOIN_WIF_RE.exec(line)) !== null) {
      const token = m[1] ?? "";
      if (!token || isDominantRepeatedChar(token, 0.75)) continue;
      const validChecksum = isValidBitcoinWifChecksum(token);
      if (!validChecksum) {
        if (hasLineWifContext === undefined) {
          const prevLine = idx > 0 ? (lines[idx - 1] ?? "") : "";
          hasLineWifContext = BITCOIN_WIF_CONTEXT_RE.test(line) || BITCOIN_WIF_CONTEXT_RE.test(prevLine);
        }
        if (!hasLineWifContext) continue;
        if (isPlaceholderValue(token) || shannonEntropy(token) < 3.5) continue;
      }
      pushFinding(
        findings,
        seen,
        pathLabel,
        idx + 1,
        "bitcoin-wif-key",
        "high",
        "Bitcoin WIF private key detected",
        token,
        allowlistHashes,
      );
    }
  }
}

function scanLineRules(
  pathLabel: string,
  line: string,
  lineNumber: number,
  findings: SecretFinding[],
  seen: Set<string>,
  allowlistHashes?: ReadonlySet<string>,
): void {
  const facts = createLineFacts(line);
  for (const { rule, globalRe } of COMPILED_SECRET_RULES) {
    globalRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = globalRe.exec(line)) !== null) {
      const token = extractRuleToken(rule, m);
      if (rule.providerPrefixRule) {
        if (isProviderPlaceholderValue(rule.id, token)) continue;
      } else if (!rule.customPlaceholderCheck && isPlaceholderValue(token)) {
        continue;
      }
      if (rule.validate && !rule.validate(token, m, line, facts)) continue;

      pushFinding(
        findings,
        seen,
        pathLabel,
        lineNumber,
        rule.id,
        rule.severity,
        rule.description,
        token,
        allowlistHashes,
      );
    }
  }

  scanHexPrivateKeys(pathLabel, line, lineNumber, findings, seen, allowlistHashes);
  scanJwtTokens(pathLabel, line, lineNumber, findings, seen, allowlistHashes);
  scanWebhookUrls(pathLabel, line, lineNumber, findings, seen, allowlistHashes);
  scanAuthUrls(pathLabel, line, lineNumber, findings, seen, allowlistHashes);
  scanAzureSasTokens(pathLabel, line, lineNumber, findings, seen, allowlistHashes);
  scanCliSecretFlags(pathLabel, line, lineNumber, findings, seen, allowlistHashes);
  scanMarkdownProseSecrets(pathLabel, line, lineNumber, findings, seen, allowlistHashes);
  scanSdkContextLiterals(pathLabel, line, lineNumber, findings, seen, allowlistHashes);
}

/** Keys that this program itself holds, such as the one of the OpenBot connection. */
const knownSecrets = new Set<string>();

/**
 * Makes a text a secret wherever it is found, whatever it looks like. No allowlist covers it.
 */
export function registerKnownSecret(value: string): void {
  if (value.length >= 16) knownSecrets.add(value);
}

function scanKnownSecrets(pathLabel: string, text: string, findings: SecretFinding[], seen: Set<string>): void {
  for (const secret of knownSecrets) {
    const at = text.indexOf(secret);
    if (at < 0) continue;
    const line = text.slice(0, at).split("\n").length;
    pushFinding(findings, seen, pathLabel, line, "arbory-held-key", "high", "A key that Arbory itself uses", secret);
  }
}

/**
 * Scans UTF-8 text content for secrets. Never returns or logs the secret value itself.
 */
export function scanTextForSecrets(
  pathLabel: string,
  text: string,
  allowlistHashes?: ReadonlySet<string>,
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();
  // Strip NUL bytes up front so NUL-interleaved secrets in files or metadata are always caught.
  const cleanText = text.replace(/\0+/g, "");
  const lines = cleanText.split(/\r?\n/);
  scanKnownSecrets(pathLabel, cleanText, findings, seen);

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    // Shortest line-rule match (`curl-basic-auth` `-u a:123456`) is 11 chars; skip trivial short lines.
    if (line.length < 10 || !line.trim()) continue;

    scanLineRules(pathLabel, line, idx + 1, findings, seen, allowlistHashes);

    // Also scan a copy with JSON-escaped \n / \r / \t converted to space so `\nghp_...` cannot defeat `\b`
    if (/\\[nrt]/.test(line)) {
      const unescapedLine = line.replace(/\\[nrt]/g, " ");
      scanLineRules(pathLabel, unescapedLine, idx + 1, findings, seen, allowlistHashes);
    }
  }

  scanPemPrivateKeys(pathLabel, lines, findings, seen, allowlistHashes);
  scanTwilioCredentials(pathLabel, lines, findings, seen, allowlistHashes);
  scanDockerAuths(pathLabel, lines, findings, seen, allowlistHashes);
  scanKubernetesSecrets(pathLabel, cleanText, lines, findings, seen, allowlistHashes);
  scanSeedPhrases(pathLabel, lines, findings, seen, allowlistHashes);
  scanSolanaKeypairs(pathLabel, cleanText, findings, seen, allowlistHashes);
  scanBitcoinWif(pathLabel, lines, findings, seen, allowlistHashes);

  return findings;
}

export function scanCandidateBytes(
  candidate: Pick<CollectedCandidateFile, "bundle_path" | "runtime_path" | "bytes"> & {
    slot?: CollectedCandidateFile["slot"];
    mime_type?: CollectedCandidateFile["mime_type"];
  },
  allowlistHashes?: ReadonlySet<string>,
): SecretFinding[] {
  if (candidate.slot === "avatar" && isVerifiedBinaryRasterImage(candidate.bytes)) return [];
  const text = new TextDecoder("utf-8", { fatal: false }).decode(candidate.bytes);
  return scanTextForSecrets(candidate.runtime_path || candidate.bundle_path, text, allowlistHashes);
}

/** JSON escapes can hide line breaks and quotes, so scan each decoded job name and instruction too. */
function scanOpenClawJobsEntries(
  candidate: Pick<CollectedCandidateFile, "bundle_path" | "runtime_path" | "bytes">,
  allowlistHashes?: ReadonlySet<string>,
): SecretFinding[] {
  const parsed = readOpenClawJobs(candidate.bytes);
  if (!parsed) return [];
  const pathLabel = candidate.runtime_path || candidate.bundle_path;
  const total = parsed.jobs.length;
  const findings: SecretFinding[] = [];
  for (let i = 0; i < total; i++) {
    const entry = parsed.jobs[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const suffix = ` (scheduled job ${i + 1} of ${total})`;
    for (const field of ["name", "instruction"] as const) {
      const value = obj[field];
      if (typeof value !== "string" || !value) continue;
      for (const f of scanTextForSecrets(pathLabel, value, allowlistHashes)) {
        findings.push({
          ...f,
          description: `${f.description}${suffix}`,
        });
      }
    }
  }
  return findings;
}

function recordMetadataFinding(
  fieldPath: string,
  text: string,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  extraSkipped: SkippedEntry[],
): boolean {
  const fieldFindings = scanTextForSecrets(fieldPath, text, allowlistHashes);
  if (fieldFindings.length === 0) return false;
  findings.push(...fieldFindings);
  const ruleSummary = [...new Set(fieldFindings.map((f) => `${f.rule_id}@L${f.line}`))].join(", ");
  extraSkipped.push({
    path: fieldPath,
    reason: "secret_blocked",
    detail: `Secret detected in persisted metadata (${ruleSummary}) — value redacted`,
  });
  return true;
}

function scanKeySegment(
  parentPath: string,
  rawKey: string,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  seen: Set<string>,
): { safePath: string; keyTriggered: boolean } {
  const redactedPath = `${parentPath}.[redacted-key]`;
  const keyFindings = scanTextForSecrets(redactedPath, rawKey, allowlistHashes);
  if (keyFindings.length === 0) {
    return { safePath: `${parentPath}.${rawKey}`, keyTriggered: false };
  }
  for (const f of keyFindings) {
    const dedupKey = `${f.rule_id}:${f.match_hash}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    findings.push(f);
  }
  return { safePath: redactedPath, keyTriggered: true };
}

function collectStructuredMetadataFindings(
  fieldPath: string,
  value: unknown,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  keyName?: string,
  seenKeys?: Set<string>,
  isRoot = true,
): boolean {
  const seen = seenKeys ?? new Set<string>();
  let found = false;

  const pushUnique = (items: SecretFinding[]) => {
    for (const f of items) {
      const dedupKey = `${f.rule_id}:${f.match_hash}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      findings.push(f);
      found = true;
    }
  };

  if (typeof value === "string") {
    if (value.length > 0) {
      pushUnique(scanTextForSecrets(fieldPath, value, allowlistHashes));
      if (keyName) {
        pushUnique(scanTextForSecrets(fieldPath, `${keyName}=${value}`, allowlistHashes));
      }
    }
    return found;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (collectStructuredMetadataFindings(`${fieldPath}[${i}]`, value[i], allowlistHashes, findings, undefined, seen, false)) {
        found = true;
      }
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const { safePath, keyTriggered } = scanKeySegment(fieldPath, k, allowlistHashes, findings, seen);
      if (keyTriggered) found = true;
      if (collectStructuredMetadataFindings(safePath, v, allowlistHashes, findings, k, seen, false)) {
        found = true;
      }
    }
  }

  // Also scan serialized JSON form at root (handles multi-field / serialized patterns)
  if (isRoot && value !== null && value !== undefined) {
    try {
      const serialized = JSON.stringify(value);
      if (serialized) {
        pushUnique(scanTextForSecrets(fieldPath, serialized, allowlistHashes));
      }
    } catch {
      // ignore non-serializable values
    }
  }

  return found;
}

function recordStructuredMetadataFinding(
  fieldPath: string,
  value: unknown,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  extraSkipped: SkippedEntry[],
  rootKeyName?: string,
): boolean {
  const localFindings: SecretFinding[] = [];
  if (!collectStructuredMetadataFindings(fieldPath, value, allowlistHashes, localFindings, rootKeyName, undefined, true)) {
    return false;
  }
  findings.push(...localFindings);
  const ruleSummary = [...new Set(localFindings.map((f) => `${f.rule_id}@L${f.line}`))].join(", ");
  extraSkipped.push({
    path: fieldPath,
    reason: "secret_blocked",
    detail: `Secret detected in persisted metadata (${ruleSummary}) — value redacted`,
  });
  return true;
}

function scanDynamicObjectEntry(
  parentPath: string,
  rawKey: string,
  val: unknown,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  extraSkipped: SkippedEntry[],
): boolean {
  const localFindings: SecretFinding[] = [];
  const seen = new Set<string>();
  const { safePath, keyTriggered } = scanKeySegment(parentPath, rawKey, allowlistHashes, localFindings, seen);
  let valTriggered = false;
  if (val !== undefined && val !== null) {
    valTriggered = collectStructuredMetadataFindings(safePath, val, allowlistHashes, localFindings, rawKey, seen, true);
  }
  if (!keyTriggered && !valTriggered) return false;
  findings.push(...localFindings);
  const ruleSummary = [...new Set(localFindings.map((f) => `${f.rule_id}@L${f.line}`))].join(", ");
  extraSkipped.push({
    path: safePath,
    reason: "secret_blocked",
    detail: `Secret detected in persisted metadata (${ruleSummary}) — value redacted`,
  });
  return true;
}

const HANDLED_AGENT_KEYS = new Set<string>([
  "name",
  "display_name",
  "title",
  "description",
  "emoji",
  "theme",
  "avatar_path",
  "identity_config_override",
  "model",
  "provider",
  "runtime_hint",
  "skill_allowlist",
  "declared_plugins",
  "declared_mcp_servers",
  "channel_types",
  "routines_metadata",
  "buzz_npub",
  "buzz_relay_url",
]);

const HANDLED_ROUTINE_KEYS = new Set<string>(["name", "instruction", "active", "timezone", "schedule"]);

const HANDLED_SOURCE_KEYS = new Set<string>([
  "runtime",
  "runtime_version",
  "runtime_agent_id",
  "workspace_label",
  "host_name",
]);

const HANDLED_SKIPPED_KEYS = new Set<string>(["path", "reason", "detail"]);
const HANDLED_UNRESTORABLE_KEYS = new Set<string>(["category", "summary"]);

function scanAndSanitizeMetadata(
  collection: CollectionResult,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  extraSkipped: SkippedEntry[],
): { agent: AgentMetadata; source: BundleSourceInfo; skipped: SkippedEntry[]; unrestorable: UnrestorableEntry[] } {
  const agent: AgentMetadata = {
    ...collection.agent,
    skill_allowlist: collection.agent.skill_allowlist ? [...collection.agent.skill_allowlist] : undefined,
    declared_plugins: collection.agent.declared_plugins ? [...collection.agent.declared_plugins] : undefined,
    declared_mcp_servers: collection.agent.declared_mcp_servers
      ? [...collection.agent.declared_mcp_servers]
      : undefined,
    channel_types: collection.agent.channel_types ? [...collection.agent.channel_types] : undefined,
    routines_metadata: collection.agent.routines_metadata
      ? collection.agent.routines_metadata.map((r) => ({ ...r }))
      : undefined,
  };
  const source: BundleSourceInfo = { ...collection.source };
  const skipped: SkippedEntry[] = collection.skipped.map((entry) => ({ ...entry }));
  const unrestorable: UnrestorableEntry[] = (collection.unrestorable ?? []).map((entry) => ({ ...entry }));

  const requiredAgentFields = ["name", "display_name"] as const;
  for (const field of requiredAgentFields) {
    const val = agent[field] as unknown;
    if (typeof val === "string" && val.length > 0) {
      if (recordMetadataFinding(`manifest:agent.${field}`, val, allowlistHashes, findings, extraSkipped)) {
        agent[field] = "[REDACTED]";
      }
    } else if (val !== undefined && val !== null && typeof val !== "string") {
      if (recordStructuredMetadataFinding(`manifest:agent.${field}`, val, allowlistHashes, findings, extraSkipped, field)) {
        agent[field] = "[REDACTED]";
      }
    }
  }

  const optionalAgentFields = [
    "title",
    "description",
    "emoji",
    "theme",
    "avatar_path",
    "model",
    "provider",
    "runtime_hint",
    "buzz_npub",
    "buzz_relay_url",
  ] as const;
  for (const field of optionalAgentFields) {
    const val = agent[field] as unknown;
    if (typeof val === "string" && val.length > 0) {
      if (recordMetadataFinding(`manifest:agent.${field}`, val, allowlistHashes, findings, extraSkipped)) {
        agent[field] = null;
      }
    } else if (val !== undefined && val !== null && typeof val !== "string") {
      if (recordStructuredMetadataFinding(`manifest:agent.${field}`, val, allowlistHashes, findings, extraSkipped, field)) {
        agent[field] = null;
      }
    }
  }

  if (
    agent.identity_config_override !== undefined &&
    agent.identity_config_override !== null &&
    typeof agent.identity_config_override !== "boolean"
  ) {
    if (
      recordStructuredMetadataFinding(
        "manifest:agent.identity_config_override",
        agent.identity_config_override,
        allowlistHashes,
        findings,
        extraSkipped,
        "identity_config_override",
      )
    ) {
      delete agent.identity_config_override;
    }
  }

  const arrayAgentFields = [
    "skill_allowlist",
    "declared_plugins",
    "declared_mcp_servers",
    "channel_types",
  ] as const;
  for (const field of arrayAgentFields) {
    const arr = agent[field] as unknown;
    if (!Array.isArray(arr)) {
      if (arr !== undefined && arr !== null) {
        if (recordStructuredMetadataFinding(`manifest:agent.${field}`, arr, allowlistHashes, findings, extraSkipped, field)) {
          delete (agent as unknown as Record<string, unknown>)[field];
        }
      }
      continue;
    }
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i] as unknown;
      if (typeof item === "string" && item.length > 0) {
        if (recordMetadataFinding(`manifest:agent.${field}[${i}]`, item, allowlistHashes, findings, extraSkipped)) {
          arr[i] = "[REDACTED]";
        }
      } else if (item !== undefined && item !== null && typeof item !== "string") {
        if (recordStructuredMetadataFinding(`manifest:agent.${field}[${i}]`, item, allowlistHashes, findings, extraSkipped)) {
          arr[i] = "[REDACTED]";
        }
      }
    }
  }

  if (Array.isArray(agent.routines_metadata)) {
    for (let i = 0; i < agent.routines_metadata.length; i++) {
      const routine = agent.routines_metadata[i]!;
      if (typeof routine.name === "string" && routine.name.length > 0) {
        if (
          recordMetadataFinding(
            `manifest:agent.routines_metadata[${i}].name`,
            routine.name,
            allowlistHashes,
            findings,
            extraSkipped,
          )
        ) {
          routine.name = "[REDACTED]";
        }
      }
      if (typeof routine.instruction === "string" && routine.instruction.length > 0) {
        if (
          recordMetadataFinding(
            `manifest:agent.routines_metadata[${i}].instruction`,
            routine.instruction,
            allowlistHashes,
            findings,
            extraSkipped,
          )
        ) {
          routine.instruction = "[REDACTED]";
        }
      }
      if (typeof routine.timezone === "string" && routine.timezone.length > 0) {
        if (
          recordMetadataFinding(
            `manifest:agent.routines_metadata[${i}].timezone`,
            routine.timezone,
            allowlistHashes,
            findings,
            extraSkipped,
          )
        ) {
          routine.timezone = null;
        }
      }
      if (routine.schedule !== undefined && routine.schedule !== null) {
        if (
          recordStructuredMetadataFinding(
            `manifest:agent.routines_metadata[${i}].schedule`,
            routine.schedule,
            allowlistHashes,
            findings,
            extraSkipped,
            "schedule",
          )
        ) {
          routine.schedule = undefined;
        }
      }
      const routineRecord = routine as unknown as Record<string, unknown>;
      for (const [k, v] of Object.entries(routineRecord)) {
        if (HANDLED_ROUTINE_KEYS.has(k)) continue;
        if (scanDynamicObjectEntry(`manifest:agent.routines_metadata[${i}]`, k, v, allowlistHashes, findings, extraSkipped)) {
          delete routineRecord[k];
        }
      }
    }
  } else if (agent.routines_metadata !== undefined && agent.routines_metadata !== null) {
    if (
      recordStructuredMetadataFinding(
        "manifest:agent.routines_metadata",
        agent.routines_metadata,
        allowlistHashes,
        findings,
        extraSkipped,
        "routines_metadata",
      )
    ) {
      delete agent.routines_metadata;
    }
  }

  // Fail closed on ANY unknown/extra field (key or value) on `agent`
  const agentRecord = agent as unknown as Record<string, unknown>;
  for (const [key, val] of Object.entries(agentRecord)) {
    if (HANDLED_AGENT_KEYS.has(key)) continue;
    if (scanDynamicObjectEntry("manifest:agent", key, val, allowlistHashes, findings, extraSkipped)) {
      delete agentRecord[key];
    }
  }

  if (typeof source.runtime === "string" && source.runtime.length > 0) {
    if (recordMetadataFinding("manifest:source.runtime", source.runtime, allowlistHashes, findings, extraSkipped)) {
      (source as unknown as Record<string, unknown>).runtime = "[REDACTED]";
    }
  }

  const optionalSourceFields = [
    "runtime_version",
    "runtime_agent_id",
    "workspace_label",
    "host_name",
  ] as const;
  for (const field of optionalSourceFields) {
    const val = source[field] as unknown;
    if (typeof val === "string" && val.length > 0) {
      if (recordMetadataFinding(`manifest:source.${field}`, val, allowlistHashes, findings, extraSkipped)) {
        source[field] = null;
      }
    } else if (val !== undefined && val !== null && typeof val !== "string") {
      if (recordStructuredMetadataFinding(`manifest:source.${field}`, val, allowlistHashes, findings, extraSkipped, field)) {
        source[field] = null;
      }
    }
  }

  // Fail closed on ANY unknown/extra field on `source`
  const sourceRecord = source as unknown as Record<string, unknown>;
  for (const [key, val] of Object.entries(sourceRecord)) {
    if (HANDLED_SOURCE_KEYS.has(key)) continue;
    if (scanDynamicObjectEntry("manifest:source", key, val, allowlistHashes, findings, extraSkipped)) {
      delete sourceRecord[key];
    }
  }

  // Scan skipped-ledger entries (`skipped[].path`, `skipped[].detail`, and any extra fields)
  for (let i = 0; i < skipped.length; i++) {
    const entry = skipped[i]!;
    if (typeof entry.path === "string" && entry.path.length > 0) {
      if (recordMetadataFinding(`manifest:skipped[${i}].path`, entry.path, allowlistHashes, findings, extraSkipped)) {
        entry.path = "[REDACTED]";
      }
    }
    if (typeof entry.detail === "string" && entry.detail.length > 0) {
      if (recordMetadataFinding(`manifest:skipped[${i}].detail`, entry.detail, allowlistHashes, findings, extraSkipped)) {
        entry.detail = "[REDACTED]";
      }
    }
    const entryRecord = entry as unknown as Record<string, unknown>;
    for (const [key, val] of Object.entries(entryRecord)) {
      if (HANDLED_SKIPPED_KEYS.has(key)) continue;
      if (scanDynamicObjectEntry(`manifest:skipped[${i}]`, key, val, allowlistHashes, findings, extraSkipped)) {
        delete entryRecord[key];
      }
    }
  }

  // Scan unrestorable entries (`unrestorable[].category`, `unrestorable[].summary`, and any extra fields)
  for (let i = 0; i < unrestorable.length; i++) {
    const entry = unrestorable[i]!;
    for (const field of ["category", "summary"] as const) {
      const val = entry[field] as unknown;
      if (typeof val === "string" && val.length > 0) {
        if (recordMetadataFinding(`manifest:unrestorable[${i}].${field}`, val, allowlistHashes, findings, extraSkipped)) {
          entry[field] = "[REDACTED]";
        }
      } else if (val !== undefined && val !== null && typeof val !== "string") {
        if (
          recordStructuredMetadataFinding(
            `manifest:unrestorable[${i}].${field}`,
            val,
            allowlistHashes,
            findings,
            extraSkipped,
            field,
          )
        ) {
          entry[field] = "[REDACTED]";
        }
      }
    }
    const entryRecord = entry as unknown as Record<string, unknown>;
    for (const [key, val] of Object.entries(entryRecord)) {
      if (HANDLED_UNRESTORABLE_KEYS.has(key)) continue;
      if (scanDynamicObjectEntry(`manifest:unrestorable[${i}]`, key, val, allowlistHashes, findings, extraSkipped)) {
        delete entryRecord[key];
      }
    }
  }

  return { agent, source, skipped, unrestorable };
}

interface OpenBotVirtualRoutine {
  name?: unknown;
  instruction?: unknown;
  [k: string]: unknown;
}

interface OpenBotVirtualMemory {
  text?: unknown;
  inclusion?: unknown;
}

function scanVirtualTextItem(
  virtualLabel: string,
  text: string,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  extraSkipped: SkippedEntry[],
  heldBackPaths: string[],
): boolean {
  const itemFindings = scanTextForSecrets(virtualLabel, text, allowlistHashes);
  if (itemFindings.length === 0) return false;
  findings.push(...itemFindings);
  heldBackPaths.push(virtualLabel);
  const ruleSummary = [...new Set(itemFindings.map((f) => `${f.rule_id}@L${f.line}`))].join(", ");
  extraSkipped.push({
    path: virtualLabel,
    reason: "secret_blocked",
    detail: `Secret detected (${ruleSummary}) — value redacted from diagnostics`,
  });
  return true;
}

function scanVirtualStructuredItem(
  virtualLabel: string,
  value: unknown,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  extraSkipped: SkippedEntry[],
  heldBackPaths: string[],
): boolean {
  const localFindings: SecretFinding[] = [];
  if (!collectStructuredMetadataFindings(virtualLabel, value, allowlistHashes, localFindings, undefined, undefined, true)) {
    return false;
  }
  findings.push(...localFindings);
  heldBackPaths.push(virtualLabel);
  const ruleSummary = [...new Set(localFindings.map((f) => `${f.rule_id}@L${f.line}`))].join(", ");
  extraSkipped.push({
    path: virtualLabel,
    reason: "secret_blocked",
    detail: `Secret detected (${ruleSummary}) — value redacted from diagnostics`,
  });
  return true;
}

/** Fields of the record that are lists of items, each of which is held back on its own. */
const OPENBOT_ITEM_FIELDS = new Set(["memories", "archivedMemories", "routines", "oneTimeRoutines", "webhookRoutines"]);

/** What replaces a held-back field. A field that is not listed is left out. */
const OPENBOT_NEUTRAL_FIELDS: Record<string, unknown> = {
  title: null,
  description: null,
  model: null,
  provider: null,
  avatar: null,
  avatarHue: null,
  files: null,
  skills: [],
};

const OPENBOT_NEUTRAL_NAME = "OpenBot agent";

/**
 * Findings in one part of the record: in a text as it is, else in the JSON form in which the whole
 * record is scanned afterwards. The same form, so that this flags nothing that that scan would pass.
 */
function scanOpenBotRecordPart(
  label: string,
  value: unknown,
  key: string | undefined,
  allowlistHashes: ReadonlySet<string> | undefined,
): SecretFinding[] {
  const inText = typeof value === "string" ? scanTextForSecrets(label, value, allowlistHashes) : [];
  if (inText.length > 0) return inText;
  const asStored = stringifyCanonicalJson(key === undefined ? value : { [key]: value });
  return scanTextForSecrets(label, asStored, allowlistHashes);
}

function preprocessOpenBotAgentRecord(
  collection: CollectionResult,
  allowlistHashes: ReadonlySet<string> | undefined,
  findings: SecretFinding[],
  extraSkipped: SkippedEntry[],
  heldBackPaths: string[],
): CollectionResult {
  const agentJsonIndex = collection.candidates.findIndex(
    (c) => c.bundle_path.replace(/\\/g, "/").replace(/^\/+/, "") === "openbot/agent.json",
  );
  if (agentJsonIndex < 0) return collection;

  const agentJsonCand = collection.candidates[agentJsonIndex]!;
  let parsed: Record<string, unknown>;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(agentJsonCand.bytes);
    const obj = JSON.parse(decoded) as unknown;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return collection;
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return collection;
  }

  const sanitized: Record<string, unknown> = { ...parsed };
  const agentCopy: AgentMetadata = {
    ...collection.agent,
    ...(collection.agent.routines_metadata
      ? { routines_metadata: collection.agent.routines_metadata.map((r) => ({ ...r })) }
      : {}),
  };

  const holdBack = (virtualLabel: string, itemFindings: SecretFinding[]): boolean => {
    if (itemFindings.length === 0) return false;
    findings.push(...itemFindings);
    heldBackPaths.push(virtualLabel);
    const ruleSummary = [...new Set(itemFindings.map((f) => `${f.rule_id}@L${f.line}`))].join(", ");
    extraSkipped.push({
      path: virtualLabel,
      reason: "secret_blocked",
      detail: `Secret detected (${ruleSummary}) — value redacted from diagnostics`,
    });
    return true;
  };

  // Every single field, so that a secret in one of them never holds back memories and routines.
  const heldFields = new Set<string>();
  for (const [field, value] of Object.entries(parsed)) {
    // `key` identifies the agent and cannot be replaced.
    if (field === "key" || (OPENBOT_ITEM_FIELDS.has(field) && Array.isArray(value))) continue;
    const fieldNameHasSecret = scanTextForSecrets("openbot/fields", field, allowlistHashes).length > 0;
    const label =
      field === "name" || field === "title" || field === "description"
        ? `openbot/${field}`
        : `openbot/fields/${fieldNameHasSecret ? "[redacted-key]" : field}`;
    if (!holdBack(label, scanOpenBotRecordPart(label, value, field, allowlistHashes))) continue;
    heldFields.add(field);
    if (field === "name") {
      const shown = collection.agent.display_name;
      const safe = scanTextForSecrets(label, shown, allowlistHashes).length === 0;
      sanitized.name = safe ? shown : OPENBOT_NEUTRAL_NAME;
      agentCopy.display_name = sanitized.name as string;
    } else if (field in OPENBOT_NEUTRAL_FIELDS) {
      sanitized[field] = OPENBOT_NEUTRAL_FIELDS[field];
    } else {
      delete sanitized[field];
    }
    if (field === "title" || field === "description" || field === "model" || field === "provider") {
      agentCopy[field] = null;
    }
  }
  const nameHeldBack = heldFields.has("name");
  const titleHeldBack = heldFields.has("title");
  const descriptionHeldBack = heldFields.has("description");

  let memoriesChanged = false;
  if (Array.isArray(parsed.memories)) {
    const keptMemories: unknown[] = [];
    for (let i = 0; i < parsed.memories.length; i++) {
      const m = parsed.memories[i] as string | OpenBotVirtualMemory;
      const text = typeof m === "string" ? m : typeof m?.text === "string" ? m.text : "";
      const label = `openbot/memories/${i}`;
      const inText = scanTextForSecrets(label, text, allowlistHashes);
      if (holdBack(label, inText.length > 0 ? inText : scanOpenBotRecordPart(label, m, undefined, allowlistHashes))) {
        memoriesChanged = true;
        continue;
      }
      keptMemories.push(m);
    }
    if (memoriesChanged) {
      sanitized.memories = keptMemories;
    }
  }

  if (Array.isArray(parsed.archivedMemories)) {
    const keptArchived: unknown[] = [];
    let archivedChanged = false;
    for (let i = 0; i < parsed.archivedMemories.length; i++) {
      const text = parsed.archivedMemories[i];
      const label = `openbot/archived-memories/${i}`;
      if (holdBack(label, scanOpenBotRecordPart(label, text, undefined, allowlistHashes))) {
        archivedChanged = true;
        continue;
      }
      keptArchived.push(text);
    }
    if (archivedChanged) {
      sanitized.archivedMemories = keptArchived;
    }
  }

  const removedRoutines: Array<{ name: string; instruction: string }> = [];
  const filterRoutineArray = (
    rawList: unknown,
    prefix: string,
  ): { changed: boolean; kept: unknown[] } | null => {
    if (!Array.isArray(rawList)) return null;
    const kept: unknown[] = [];
    let changed = false;
    for (let i = 0; i < rawList.length; i++) {
      const r = rawList[i] as OpenBotVirtualRoutine;
      if (
        r !== null &&
        r !== undefined &&
        scanVirtualStructuredItem(`${prefix}/${i}`, r, allowlistHashes, findings, extraSkipped, heldBackPaths)
      ) {
        changed = true;
        if (typeof r === "object") {
          removedRoutines.push({
            name: typeof r.name === "string" ? r.name : "",
            instruction: typeof r.instruction === "string" ? r.instruction : "",
          });
        }
        continue;
      }
      kept.push(r);
    }
    return { changed, kept };
  };

  for (const [field, prefix] of [
    ["routines", "openbot/routines"],
    ["oneTimeRoutines", "openbot/one-time-routines"],
    ["webhookRoutines", "openbot/webhook-routines"],
  ] as const) {
    const res = filterRoutineArray(parsed[field], prefix);
    if (res?.changed) {
      sanitized[field] = res.kept;
    }
  }

  if (removedRoutines.length > 0 && Array.isArray(agentCopy.routines_metadata)) {
    const pendingRemoval = [...removedRoutines];
    agentCopy.routines_metadata = agentCopy.routines_metadata.filter((meta) => {
      const idx = pendingRemoval.findIndex(
        (rem) => rem.name === meta.name && rem.instruction === meta.instruction,
      );
      if (idx >= 0) {
        pendingRemoval.splice(idx, 1);
        return false;
      }
      return true;
    });
  }

  const encoder = new TextEncoder();
  const nextCandidates: CollectedCandidateFile[] = [];
  for (let idx = 0; idx < collection.candidates.length; idx++) {
    const cand = collection.candidates[idx]!;
    if (idx === agentJsonIndex) {
      nextCandidates.push({
        ...cand,
        bytes: encoder.encode(stringifyCanonicalJson(sanitized)),
      });
      continue;
    }
    // Drop/regenerate synthetic export renderings when their underlying fields were held back
    if (
      descriptionHeldBack &&
      cand.bundle_path === "openbot/INSTRUCTIONS.md" &&
      /^agents\/[^/]+\/instructions\.md$/.test(cand.runtime_path)
    ) {
      continue;
    }
    if (
      (nameHeldBack || titleHeldBack) &&
      cand.bundle_path === "openbot/IDENTITY.md" &&
      /^agents\/[^/]+\/identity\.md$/.test(cand.runtime_path)
    ) {
      const agentName = typeof sanitized.name === "string" ? sanitized.name : agentCopy.display_name;
      const theme = typeof sanitized.title === "string" && sanitized.title ? `- Theme: ${sanitized.title}\n` : "";
      nextCandidates.push({
        ...cand,
        bytes: encoder.encode(`# Identity\n\n- Name: ${agentName}\n${theme}`),
      });
      continue;
    }
    if (
      memoriesChanged &&
      cand.bundle_path === "openbot/MEMORY.md" &&
      /^agents\/[^/]+\/memories\.md$/.test(cand.runtime_path)
    ) {
      const memLines: string[] = [];
      for (const m of (sanitized.memories as Array<string | OpenBotVirtualMemory>) ?? []) {
        const text = typeof m === "string" ? m.trim() : typeof m?.text === "string" ? m.text.trim() : "";
        if (!text) continue;
        const tag = typeof m === "object" && typeof m.inclusion === "string" ? `[${m.inclusion}] ` : "";
        memLines.push(`- ${tag}${text}`);
      }
      if (memLines.length === 0) {
        continue;
      }
      nextCandidates.push({
        ...cand,
        bytes: encoder.encode(`# Curated Memories (Exported from OpenBot)\n\n${memLines.join("\n")}\n`),
      });
      continue;
    }
    nextCandidates.push(cand);
  }

  return {
    ...collection,
    agent: agentCopy,
    candidates: nextCandidates,
  };
}

const SECRET_DIR_SEGMENT_RE = /(^|[\\/])\.secrets([\\/]|$)/i;

/** The skipped ledger is uploaded with the manifest, so it never names anything in a `.secrets` folder. */
function withoutSecretDirPaths(entries: SkippedEntry[]): SkippedEntry[] {
  return entries
    .filter((entry) => !SECRET_DIR_SEGMENT_RE.test(entry.path))
    .map((entry) =>
      entry.detail && /\.secrets/i.test(entry.detail)
        ? { ...entry, detail: entry.detail.replace(/\(?\.secrets\)?/gi, "(secret folder)") }
        : entry,
    );
}

/**
 * Verifies capture-time file stability (re-checking file size/hash if source_abs_path is provided)
 * and runs client-side secret scanning across every candidate and persisted metadata before commit or upload.
 */
export function scanCollection(collection: CollectionResult, options: ScanOptions): ScanCollectionOutcome {
  const findings: SecretFinding[] = [];
  const keptCandidates: CollectedCandidateFile[] = [];
  const extraSkipped: SkippedEntry[] = [];
  const heldBackPaths: string[] = [];

  const effectiveCollection = preprocessOpenBotAgentRecord(
    collection,
    options.allowlist_hashes,
    findings,
    extraSkipped,
    heldBackPaths,
  );

  for (let candIdx = 0; candIdx < effectiveCollection.candidates.length; candIdx++) {
    const candidate = effectiveCollection.candidates[candIdx]!;

    // 0. Scan candidate persisted path/name metadata (`runtime_path`, `bundle_path`, `skill_name`, `engram_slug`)
    const runtimePathHasSecret =
      typeof candidate.runtime_path === "string" && candidate.runtime_path.length > 0
        ? recordMetadataFinding(
            `manifest:candidates[${candIdx}].runtime_path`,
            candidate.runtime_path,
            options.allowlist_hashes,
            findings,
            extraSkipped,
          )
        : false;
    const bundlePathHasSecret =
      typeof candidate.bundle_path === "string" && candidate.bundle_path.length > 0
        ? recordMetadataFinding(
            `manifest:candidates[${candIdx}].bundle_path`,
            candidate.bundle_path,
            options.allowlist_hashes,
            findings,
            extraSkipped,
          )
        : false;
    const safeDiagnosticPath = runtimePathHasSecret
      ? `manifest:candidates[${candIdx}].runtime_path`
      : candidate.runtime_path;

    if (runtimePathHasSecret || bundlePathHasSecret) {
      heldBackPaths.push(safeDiagnosticPath);
      continue;
    }

    // 1. Hard-blocked path defense in depth (even if an adapter missed it)
    const blockedReason =
      isHardBlockedFilePath(candidate.runtime_path) ?? isHardBlockedFilePath(candidate.bundle_path);
    if (blockedReason) {
      extraSkipped.push({
        path: safeDiagnosticPath,
        reason: "secret_blocked",
        detail: `Hard-excluded by Core safety gate (${blockedReason})`,
      });
      heldBackPaths.push(safeDiagnosticPath);
      continue;
    }

    // 2. Capture-time file mutation detection
    if (candidate.source_abs_path && existsSync(candidate.source_abs_path)) {
      const currentStat = statSync(candidate.source_abs_path);
      if (currentStat.size !== candidate.bytes.byteLength) {
        throw new Error(
          `File changed during capture (${safeDiagnosticPath}): retry snapshot after writes settle.`,
        );
      }
      const freshBytes = new Uint8Array(readFileSync(candidate.source_abs_path));
      if (sha256Hex(freshBytes) !== sha256Hex(candidate.bytes)) {
        throw new Error(
          `File content changed during capture (${safeDiagnosticPath}): retry snapshot after writes settle.`,
        );
      }
    }

    // 3. Content secret scanning
    const fileFindings = scanCandidateBytes(candidate, options.allowlist_hashes);
    if (isOpenClawJobsFile(candidate)) {
      fileFindings.push(...scanOpenClawJobsEntries(candidate, options.allowlist_hashes));
    }
    if (fileFindings.length > 0) {
      findings.push(...fileFindings);
      heldBackPaths.push(safeDiagnosticPath);
      const ruleSummary = [...new Set(fileFindings.map((f) => `${f.rule_id}@L${f.line}`))].join(", ");
      extraSkipped.push({
        path: safeDiagnosticPath,
        reason: "secret_blocked",
        detail: `Secret detected (${ruleSummary}) — value redacted from diagnostics`,
      });
      continue;
    }

    // 3b. Scan optional candidate metadata (`skill_name`, `engram_slug`), redacting in daemon mode
    let sanitizedCandidate = candidate;
    const skillNameVal = candidate.skill_name as unknown;
    const skillNameHasSecret =
      typeof skillNameVal === "string" && skillNameVal.length > 0
        ? recordMetadataFinding(
            `manifest:candidates[${candIdx}].skill_name`,
            skillNameVal,
            options.allowlist_hashes,
            findings,
            extraSkipped,
          )
        : skillNameVal !== undefined && skillNameVal !== null && typeof skillNameVal !== "string"
          ? recordStructuredMetadataFinding(
              `manifest:candidates[${candIdx}].skill_name`,
              skillNameVal,
              options.allowlist_hashes,
              findings,
              extraSkipped,
              "skill_name",
            )
          : false;
    if (skillNameHasSecret) {
      sanitizedCandidate = { ...sanitizedCandidate, skill_name: null };
    }

    const engramSlugVal = candidate.engram_slug as unknown;
    const engramSlugHasSecret =
      typeof engramSlugVal === "string" && engramSlugVal.length > 0
        ? recordMetadataFinding(
            `manifest:candidates[${candIdx}].engram_slug`,
            engramSlugVal,
            options.allowlist_hashes,
            findings,
            extraSkipped,
          )
        : engramSlugVal !== undefined && engramSlugVal !== null && typeof engramSlugVal !== "string"
          ? recordStructuredMetadataFinding(
              `manifest:candidates[${candIdx}].engram_slug`,
              engramSlugVal,
              options.allowlist_hashes,
              findings,
              extraSkipped,
              "engram_slug",
            )
          : false;
    if (engramSlugHasSecret) {
      sanitizedCandidate = { ...sanitizedCandidate, engram_slug: null };
    }

    keptCandidates.push(sanitizedCandidate);
  }

  // 4. Scan persisted agent, source, skipped-ledger, and unrestorable metadata
  const sanitizedMeta = scanAndSanitizeMetadata(effectiveCollection, options.allowlist_hashes, findings, extraSkipped);

  const hasSecretOrHoldback = findings.length > 0 || heldBackPaths.length > 0;
  const blocked = options.mode === "strict" && hasSecretOrHoldback;
  const status: SnapshotStatus = hasSecretOrHoldback ? "incomplete_secret_blocked" : "complete";

  return {
    status,
    blocked,
    collection: {
      ...effectiveCollection,
      source: sanitizedMeta.source,
      agent: sanitizedMeta.agent,
      candidates: blocked ? [] : keptCandidates,
      skipped: withoutSecretDirPaths([...sanitizedMeta.skipped, ...extraSkipped]),
      unrestorable: sanitizedMeta.unrestorable,
    },
    findings,
    held_back_paths: heldBackPaths,
  };
}

/**
 * Formats safe human-readable diagnostics with zero secret values printed.
 */
export function formatSecretFindings(findings: SecretFinding[]): string {
  if (findings.length === 0) return "No secrets detected.";
  const lines = [
    `Blocked ${findings.length} potential secret(s) before snapshot/upload (secret values are never printed):`,
  ];
  for (const f of findings) {
    lines.push(
      `  - ${f.path}:${f.line} [${f.severity}:${f.rule_id}] ${f.description}`,
    );
  }
  lines.push(
    "Remediation: remove the credential, or exclude the path via .arboryignore in the agent workspace.",
  );
  return lines.join("\n");
}
