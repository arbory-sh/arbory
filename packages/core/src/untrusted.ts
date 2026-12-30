import { verifyBundleManifest } from "./bundle.js";
import type { BundleFileEntry, BundleManifest, MigrationMappingItem } from "./types.js";

export type UntrustedLeftOutReason = "untrusted" | "tied_to_untrusted";

export interface LeftOutEntry {
  entry: BundleFileEntry;
  reason: UntrustedLeftOutReason;
}

export interface ConvertibleManifest {
  /** The manifest that a converter may use: no quarantined file, and no detail taken from one. */
  manifest: BundleManifest;
  /** Runtime paths, in manifest order. */
  leftOut: string[];
  /** Left-out entries with reason code, in the same order as `mappings`. */
  leftOutEntries: LeftOutEntry[];
  /** Whether agent metadata (name, model, etc.) was replaced because it can come from an untrusted file. */
  droppedAgentDetails: boolean;
  /** Files that come along, but whose source OpenClaw does not know. */
  unknown: string[];
  /** One `omitted` mapping for each file that was left out. */
  mappings: MigrationMappingItem[];
  /** Notes for the report: manifest warnings of what is kept, files left out, unknown files. */
  warnings: string[];
}

const OPENBOT_RECORD_BUNDLE_PATH = "openbot/agent.json";
const OPENBOT_RENDERED_BUNDLE_PATHS = new Set([
  "openbot/IDENTITY.md",
  "openbot/INSTRUCTIONS.md",
  "openbot/MEMORY.md",
]);
const OPENBOT_RENDERED_RUNTIME_RE = /^agents\/[^/]+\/(?:identity|instructions|memories)\.md$/;
const OPENBOT_CONNECTION_PREFIX = "openbot-connection/";

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const NON_OPENCLAW_IDENTITY_SLOTS = new Set(["identity", "persona", "instructions", "user_model"]);

function hasNonEmptyQuarantinedHash(
  entry: BundleFileEntry,
  quarantinedSha256s: ReadonlySet<string>,
): boolean {
  return entry.bytes > 0 && entry.sha256 !== EMPTY_SHA256 && quarantinedSha256s.has(entry.sha256);
}

function isOpenBotRecord(entry: BundleFileEntry): boolean {
  return entry.bundle_path === OPENBOT_RECORD_BUNDLE_PATH;
}

function isOpenBotRendering(entry: BundleFileEntry): boolean {
  if (isOpenBotRecord(entry)) return false;
  return (
    OPENBOT_RENDERED_BUNDLE_PATHS.has(entry.bundle_path) ||
    OPENBOT_RENDERED_RUNTIME_RE.test(entry.runtime_path) ||
    entry.runtime_path.startsWith(OPENBOT_CONNECTION_PREFIX)
  );
}

function formatPathList(paths: readonly string[]): string {
  return paths.map((p) => JSON.stringify(p)).join(", ");
}

/** Refusal message for restoring or importing untrusted (quarantined) files without confirmation. */
export function quarantinedFilesRefusalMessage(
  verb: "restore" | "import",
  paths: readonly string[],
): string {
  const gerund = verb === "restore" ? "Restoring" : "Importing";
  return `Refusing to ${verb} untrusted (quarantined) file(s) (${paths.join(", ")}) without explicit --allow-quarantined confirmation. ${gerund} externally clears OpenClaw's hash-bound quarantine record.`;
}

/**
 * Removes untrusted (`trust_state: "quarantined"`) files, non-empty copies with the same sha256
 * as an untrusted file, and metadata derived from them before converting a bundle to another
 * runtime. Empty files (size 0 / empty sha256) are not treated as copies. Pure and linear; never
 * mutates the input manifest.
 */
export function withoutUntrustedFiles(manifest: BundleManifest): ConvertibleManifest {
  let hasQuarantined = false;
  let hasUnknown = false;
  for (const entry of manifest.files) {
    if (entry.trust_state === "quarantined") hasQuarantined = true;
    else if (entry.trust_state === "unknown") hasUnknown = true;
  }
  if (!hasQuarantined && !hasUnknown) {
    return {
      manifest,
      leftOut: [],
      leftOutEntries: [],
      droppedAgentDetails: false,
      unknown: [],
      mappings: [],
      warnings: verifyBundleManifest(manifest).warnings,
    };
  }

  let recordQuarantined = false;
  let renderingQuarantined = false;
  let dropAgentDetails = false;
  const quarantinedSha256s = new Set<string>();
  const isOpenClaw = manifest.source.runtime === "openclaw";

  if (hasQuarantined) {
    for (const entry of manifest.files) {
      if (entry.trust_state !== "quarantined") continue;
      if (entry.bytes > 0 && entry.sha256 && entry.sha256 !== EMPTY_SHA256) {
        quarantinedSha256s.add(entry.sha256);
      }
    }
    for (const entry of manifest.files) {
      const sameContentAsUntrusted =
        entry.trust_state !== "quarantined" && hasNonEmptyQuarantinedHash(entry, quarantinedSha256s);
      if (entry.trust_state !== "quarantined" && !sameContentAsUntrusted) continue;
      if (isOpenBotRecord(entry)) recordQuarantined = true;
      if (isOpenBotRendering(entry)) renderingQuarantined = true;
      if (isOpenClaw) {
        // The OpenClaw reader takes agent details only from IDENTITY.md and openclaw.json, never from another file.
        if (entry.slot === "identity") dropAgentDetails = true;
      } else if (NON_OPENCLAW_IDENTITY_SLOTS.has(entry.slot) || isOpenBotRecord(entry)) {
        dropAgentDetails = true;
      }
    }
  }

  const keptFiles: BundleFileEntry[] = [];
  const leftOut: string[] = [];
  const leftOutEntries: LeftOutEntry[] = [];
  const unknown: string[] = [];
  const mappings: MigrationMappingItem[] = [];

  for (const entry of manifest.files) {
    let omitNote: string | null = null;
    let omitReason: UntrustedLeftOutReason = "tied_to_untrusted";
    if (entry.trust_state === "quarantined") {
      omitNote = "Marked as untrusted; its text is not in this copy";
      omitReason = "untrusted";
    } else if (entry.slot === "avatar" && dropAgentDetails) {
      // A stored manifest does not say whether IDENTITY.md or openclaw.json named the avatar, so be careful.
      omitNote = "Named as the avatar by a file that can be untrusted; it is not in this copy";
    } else if (hasNonEmptyQuarantinedHash(entry, quarantinedSha256s)) {
      omitNote = "Holds the same content as an untrusted file; it is not in this copy";
    } else if (recordQuarantined && isOpenBotRendering(entry)) {
      omitNote = "Holds the same text as an untrusted OpenBot agent record; its text is not in this copy";
    } else if (renderingQuarantined && isOpenBotRecord(entry)) {
      omitNote = "Holds the same text as an untrusted OpenBot file; its text is not in this copy";
    }

    if (omitNote !== null) {
      leftOut.push(entry.runtime_path);
      leftOutEntries.push({ entry, reason: omitReason });
      mappings.push({
        slot: entry.slot,
        source_path: entry.runtime_path,
        target_path: null,
        fidelity: "omitted",
        note: omitNote,
      });
      continue;
    }

    keptFiles.push(entry);
    if (entry.trust_state === "unknown") {
      unknown.push(entry.runtime_path);
    }
  }

  const nextAgent = dropAgentDetails
    ? { name: "imported-agent", display_name: "Imported agent" }
    : manifest.agent;

  const keptManifest: BundleManifest =
    hasQuarantined
      ? { ...manifest, agent: nextAgent, files: keptFiles }
      : manifest;

  const warnings = verifyBundleManifest(keptManifest).warnings;
  if (dropAgentDetails) {
    warnings.push(
      "The agent name, model and other details were not used because they can come from an untrusted file. Set them after the import.",
    );
  }
  if (leftOut.length > 0) {
    warnings.push(
      `Left out ${leftOut.length} file(s) because they are untrusted or tied to an untrusted file (their text is not in this copy): ${formatPathList(leftOut)}.`,
    );
  }
  if (unknown.length > 0) {
    warnings.push(
      `OpenClaw does not know where the text of these file(s) came from, so read them before you use the agent: ${formatPathList(unknown)}.`,
    );
  }

  return {
    manifest: keptManifest,
    leftOut,
    leftOutEntries,
    droppedAgentDetails: dropAgentDetails,
    unknown,
    mappings,
    warnings,
  };
}
