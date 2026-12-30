/** Rules for text that leaves this machine, and for redacting text that stays on it. */
import type { DiscoveredAgent } from "@arbory/core";
import { scanTextForSecrets } from "@arbory/scanner";

// ASCII C0 (0x00-0x1F), DEL (0x7F), C1 (0x80-0x9F), and Unicode bidi/directional formatting chars
export const UNSAFE_DISPLAY_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

// Short terminal sequences: CSI, then charset and other two- or three-character escapes.
const SHORT_SEQ = String.raw`(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|\u001B[ -/]+[0-~]|\u001B[0-OQ-WYZ\\\u0060-~]`;
// Sequences with a text inside: OSC, DCS, SOS, PM and APC. No class holds an introducer, so that
// matching stays linear.
const STRING_SEQ = String.raw`(?:\u001B[\]PX^_]|[\u0090\u0098\u009D-\u009F])[^\u0007\u001B\u0090\u0098\u009C-\u009F]*(?:\u0007|\u001B\\|\u009C)`;
const SHORT_SEQ_RE = new RegExp(SHORT_SEQ, "g");
const ALL_SEQ_RE = new RegExp(`${STRING_SEQ}|${SHORT_SEQ}`, "g");

const TEXTUAL_ESCAPE_RE = /\\(?:u([0-9a-fA-F]{4})|([nrtbf"\\/]))/g;
const TEXTUAL_ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
/** A server error can hold JSON inside JSON, so escapes are decoded more than once. */
const MAX_DECODE_DEPTH = 3;

function decodeTextualEscapes(text: string): string {
  return text.replace(TEXTUAL_ESCAPE_RE, (_match, hex: string | undefined, esc: string) =>
    hex === undefined ? (TEXTUAL_ESCAPES[esc] ?? esc) : String.fromCharCode(parseInt(hex, 16)),
  );
}

export interface ControlVariantOptions {
  unsafeRe?: RegExp;
  includeSpaced?: boolean;
  includeDecoded?: boolean;
}

/**
 * Ordered transforms shared by `containsSecret`, `printableName`, and
 * `display.ts` so controls cannot split a token.
 */
export function controlVariantTransforms(
  options?: ControlVariantOptions,
): ReadonlyArray<(value: string) => string> {
  const unsafeRe = options?.unsafeRe ?? UNSAFE_DISPLAY_CHARS_RE;
  const transforms: Array<(value: string) => string> = [];
  // The text inside a sequence can hold a credential, or can split one, so both views are needed.
  const maxDepth = options?.includeDecoded ? MAX_DECODE_DEPTH : 0;
  for (let depth = 0; depth <= maxDepth; depth++) {
    for (const sequences of [ALL_SEQ_RE, SHORT_SEQ_RE, null]) {
      transforms.push((value) => {
        let view = value;
        for (let i = 0; i < depth; i++) view = decodeTextualEscapes(view);
        return (sequences ? view.replace(sequences, "") : view).replace(unsafeRe, "");
      });
    }
  }
  if (options?.includeSpaced) {
    transforms.push((value) => value.replace(unsafeRe, " "));
  }
  return transforms;
}

/** Returns `value` followed by its deduplicated control-stripped variants. */
export function controlStrippedVariants(
  value: string,
  options?: ControlVariantOptions,
): string[] {
  const seen = new Set<string>([value]);
  for (const transform of controlVariantTransforms(options)) {
    seen.add(transform(value));
  }
  return [...seen];
}

export const NEUTRAL_HOST_LABEL = "This machine";
export const SECRET_NAME_NOTICE = "The name of this agent looks like it contains a secret.";

export function containsSecret(value: string): boolean {
  // Removing or spacing control characters must not hide a token from the scanner.
  return controlStrippedVariants(value, { includeSpaced: true }).some(
    (variant) => scanTextForSecrets("outbound-label", variant).length > 0,
  );
}

export function safeHostLabel(label: string): string {
  return containsSecret(label) ? NEUTRAL_HOST_LABEL : label;
}

export function neutralAgentLabel(agent: Pick<DiscoveredAgent, "runtime" | "runtime_agent_id" | "agent_uid">): string {
  // The end of a UUIDv7 is random; its start is a timestamp that many agents share.
  const shortUid = agent.agent_uid.slice(-8);
  if (agent.runtime !== "openbot") return `OpenClaw agent ${shortUid}`;
  const folderUuid = /^(?:agent-)?([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(
    agent.runtime_agent_id,
  );
  return `OpenBot agent ${folderUuid ? folderUuid[1]!.toLowerCase() : shortUid}`;
}

/** Where the user renames an agent of this runtime. */
export function whereToRename(agent: Pick<DiscoveredAgent, "runtime">): string {
  return agent.runtime === "openbot"
    ? "in OpenBot and then export again"
    : "in the OpenClaw configuration (openclaw.json, or IDENTITY.md in the workspace)";
}

/** Replaces a secret-bearing display name, in the agent and in its warnings, before anything uses it. */
export function withSafeDisplayName(agent: DiscoveredAgent): DiscoveredAgent {
  if (!containsSecret(agent.display_name)) return agent;
  const label = neutralAgentLabel(agent);
  return {
    ...agent,
    display_name: label,
    warnings: [
      ...agent.warnings.map((w) => w.split(agent.display_name).join(label)),
      `${SECRET_NAME_NOTICE} Arbory uses "${label}" and does not send the name. To fix this, rename it ${whereToRename(agent)}.`,
    ],
  };
}

export const REMOVED_LINE = "[line removed: possible secret]";

/** Removes credentials from text printed locally (error messages from the system or a server). */
export function redactCredentials(text: string): string {
  const redacted = text
    .replace(/nsec1[0-9a-z]{20,}/gi, "[REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, "[REDACTED]")
    .replace(/ek_mach_[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g, "[REDACTED]")
    .replace(/xox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED]")
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/(:\/\/)[^\s/@]+:[^\s/@]+@/g, "$1[REDACTED]@")
    .replace(/((?:password|passwd|secret|token|api[_-]?key)(?:=|["']\s*:\s*["']))(?!\[REDACTED)[^\s"',;&]+/gi, "$1[REDACTED]")
    .replace(/(?<==)[0-9a-fA-F]{64}(?=\s|'|"|$)/g, "[REDACTED]");
  return redacted
    .split("\n")
    .map((line) => (scanTextForSecrets("local-output", line).length > 0 ? REMOVED_LINE : line))
    .join("\n");
}
