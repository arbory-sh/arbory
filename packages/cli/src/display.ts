/**
 * Safe formatting for local terminal output. Controls are made visible as
 * inert text instead of interpreted, and the default path is always one line.
 */
import { controlVariantTransforms, redactCredentials, REMOVED_LINE, UNSAFE_DISPLAY_CHARS_RE } from "./outbound.js";

// Extends UNSAFE_DISPLAY_CHARS_RE with Unicode line/paragraph separators (U+2028/U+2029).
export const DISPLAY_UNSAFE_RE = new RegExp(`[${UNSAFE_DISPLAY_CHARS_RE.source.slice(1, -1)}\\u2028\\u2029]`, "g");

// Remaining raw unsafe characters after JSON.stringify (newlines are structural).
const JSON_UNSAFE_RE = /[\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

const REDACT_VARIANT_TRANSFORMS = controlVariantTransforms({
  unsafeRe: DISPLAY_UNSAFE_RE,
  includeDecoded: true,
});

export type RedactFn = (text: string) => string;

/** Renders one character as upper-case `\uXXXX`. */
export function escapeUnsafeChar(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  return `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function escapeForLine(ch: string): string {
  if (ch === "\n") return "\\n";
  if (ch === "\r") return "\\r";
  if (ch === "\t") return "\\t";
  return escapeUnsafeChar(ch);
}

function escapeForBlock(ch: string): string {
  if (ch === "\n" || ch === "\t") return ch;
  if (ch === "\r") return "\\r";
  return escapeUnsafeChar(ch);
}

/**
 * Redacts credentials. Controls and textual escapes can split a credential, and one text can hide
 * several in different ways. So when any view of the text shows a credential that the direct
 * redaction did not remove completely, nothing of the text is printed.
 */
function redactWithVariants(text: string, redact: RedactFn): string {
  const direct = redact(text);
  const seen = new Set([text]);
  const hidden = REDACT_VARIANT_TRANSFORMS.some((transform) => {
    const view = transform(text);
    if (seen.has(view)) return false;
    const redacted = redact(view);
    if (redacted !== view) return transform(direct) !== redacted;
    seen.add(view);
    return false;
  });
  return hidden ? REMOVED_LINE : direct;
}

/** Formats untrusted text as a single inert line with credentials redacted. */
export function displayLine(text: string, redact: RedactFn = redactCredentials): string {
  return redactWithVariants(text, redact).replace(DISPLAY_UNSAFE_RE, escapeForLine);
}

/** Formats text with intended newlines and tabs; `\r` and all other controls are escaped. */
export function displayBlock(text: string, redact: RedactFn = redactCredentials): string {
  return text
    .split("\n")
    .map((line) => redactWithVariants(line, redact).replace(DISPLAY_UNSAFE_RE, escapeForBlock))
    .join("\n");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Deep-copies plain objects/arrays with every string passed through `displayLine`. */
export function displayFields<T>(value: T, redact: RedactFn = redactCredentials): T {
  if (typeof value === "string") return displayLine(value, redact) as T;
  if (Array.isArray(value)) return value.map((item) => displayFields(item, redact)) as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = displayFields(v, redact);
    }
    return out as T;
  }
  return value;
}

/** Pretty-printed JSON with raw DEL/C1/bidi/U+2028/U+2029 escaped as `\uXXXX`. Data is unchanged. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(JSON_UNSAFE_RE, escapeUnsafeChar);
}

/** Wraps a print function so every message is formatted as one safe line. */
export function lineSink(
  print: (msg: string) => void,
  redact: RedactFn = redactCredentials,
): (msg: string) => void {
  return (msg: string) => print(displayLine(msg, redact));
}

/** Wraps a print function so intended newlines/tabs stay while all other controls are escaped. */
export function blockSink(
  print: (msg: string) => void,
  redact: RedactFn = redactCredentials,
): (msg: string) => void {
  return (msg: string) => print(displayBlock(msg, redact));
}

/** An error whose message has intended newlines and whose untrusted fields were already escaped. */
export class BlockError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BlockError";
  }
}

/** Formats an error as a block only for `BlockError`; all other errors become one line. */
export function displayError(err: unknown, redact: RedactFn = redactCredentials): string {
  const msg = err instanceof Error ? err.message : String(err);
  return err instanceof BlockError ? displayBlock(msg, redact) : displayLine(msg, redact);
}
