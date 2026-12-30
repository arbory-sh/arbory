import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { hardLinkWarnings, writeFileInsideRoot } from "./atomic-write.js";
import { generateUuidV7, sha256Hex } from "./hash.js";
import {
  describeNameClashes,
  findNameClashes,
  NameClashError,
  WriteLedger,
  type DiskNameCheck,
} from "./name-collisions.js";
import { assertPathInsideRoot, isUnsafeRelativePath, normalizeBundleRelativePath } from "./path-safety.js";
import {
  BUNDLE_FORMAT,
  BUNDLE_MANIFEST_FILENAME,
  BUNDLE_VERSION,
  type BundleFileEntry,
  type BundleManifest,
  type BundlePayload,
  type CollectionResult,
  type SnapshotActor,
  type SnapshotStatus,
  type VerificationResult,
} from "./types.js";

function getDeterministicZipMtime(): Date {
  // fflate converts Date mtime via local getters (getFullYear, getHours, etc.).
  // Creating the local calendar date per call keeps DOS timestamp bits identical across all host timezones.
  return new Date(2026, 0, 1, 0, 0, 0);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function optionalNullableStringRank(value: string | null | undefined): number {
  if (value === undefined) return 0;
  if (value === null) return 1;
  return 2;
}

function compareOptionalNullableStrings(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const rankDiff = optionalNullableStringRank(a) - optionalNullableStringRank(b);
  if (rankDiff !== 0) {
    return rankDiff;
  }
  if (typeof a === "string" && typeof b === "string") {
    return compareStrings(a, b);
  }
  return 0;
}

export interface BuildBundleInput {
  agent_uid: string;
  parent_snapshot_id?: string | null;
  snapshot_id?: string;
  created_at?: string;
  status?: SnapshotStatus;
  message?: string | null;
  actor: SnapshotActor;
  collection: CollectionResult;
}

export function buildBundle(input: BuildBundleInput): BundlePayload {
  const blobs = new Map<string, Uint8Array>();
  const files: BundleFileEntry[] = [];

  const normalizedCandidates = input.collection.candidates
    .map((candidate) => ({
      candidate,
      bundlePath: normalizeBundleRelativePath(candidate.bundle_path),
    }))
    .sort((a, b) => compareStrings(a.bundlePath, b.bundlePath));

  const seenPaths = new Set<string>();
  for (const { candidate, bundlePath } of normalizedCandidates) {
    if (seenPaths.has(bundlePath)) {
      throw new Error(`Duplicate bundle_path in collection: ${bundlePath}`);
    }
    seenPaths.add(bundlePath);

    const bytes = candidate.bytes instanceof Uint8Array
      ? new Uint8Array(candidate.bytes)
      : new Uint8Array(Buffer.from(candidate.bytes));
    const digest = sha256Hex(bytes);

    blobs.set(bundlePath, bytes);
    files.push({
      bundle_path: bundlePath,
      runtime_path: candidate.runtime_path,
      slot: candidate.slot,
      sha256: digest,
      bytes: bytes.byteLength,
      executable: candidate.executable,
      mime_type: candidate.mime_type ?? null,
      trust_state: candidate.trust_state,
      skill_name: candidate.skill_name ?? null,
      engram_slug: candidate.engram_slug ?? null,
    });
  }

  const skipped = [...input.collection.skipped].sort(
    (a, b) =>
      compareStrings(a.path, b.path) ||
      compareStrings(a.reason, b.reason) ||
      compareOptionalNullableStrings(a.detail, b.detail),
  );

  const unrestorable = [...input.collection.unrestorable].sort(
    (a, b) => compareStrings(a.category, b.category) || compareStrings(a.summary, b.summary),
  );

  const manifest: BundleManifest = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    snapshot_id: input.snapshot_id ?? generateUuidV7(),
    parent_snapshot_id: input.parent_snapshot_id ?? null,
    agent_uid: input.agent_uid,
    created_at: input.created_at ?? new Date().toISOString(),
    status: input.status ?? "complete",
    message: input.message ?? null,
    actor: input.actor,
    source: input.collection.source,
    agent: input.collection.agent,
    files,
    skipped,
    unrestorable,
  };

  return { manifest, blobs };
}

export function serializeManifest(manifest: BundleManifest): string {
  return stringifyYaml(manifest, { lineWidth: 120 });
}

const VALID_RUNTIMES = new Set(["openclaw", "openbot", "buzz", "generic"]);
const VALID_STATUSES = new Set(["complete", "incomplete_secret_blocked"]);
const VALID_ACTOR_KINDS = new Set(["cli", "daemon", "web", "migration"]);
const VALID_SLOTS = new Set([
  "identity",
  "instructions",
  "persona",
  "user_model",
  "memory_curated",
  "memory_daily",
  "memory_engram",
  "skill",
  "skill_learned",
  "avatar",
  "runtime_asset",
]);
const VALID_TRUST_STATES = new Set(["trusted", "quarantined", "unknown"]);
const SHA256_RE = /^[0-9a-f]{64}$/;

export function parseManifest(yamlText: string): BundleManifest {
  let parsed: Partial<BundleManifest> | null;
  try {
    parsed = parseYaml(yamlText) as Partial<BundleManifest> | null;
  } catch {
    throw new Error("Invalid arbory.yaml: malformed YAML syntax.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid arbory.yaml: expected YAML object.");
  }
  if (parsed.format !== BUNDLE_FORMAT) {
    throw new Error(`Invalid bundle format: expected "${BUNDLE_FORMAT}", got "${String(parsed.format)}".`);
  }
  if (parsed.version !== BUNDLE_VERSION) {
    throw new Error(`Unsupported bundle version: expected "${BUNDLE_VERSION}", got "${String(parsed.version)}".`);
  }
  if (
    typeof parsed.snapshot_id !== "string" ||
    parsed.snapshot_id.length < 8 ||
    typeof parsed.agent_uid !== "string" ||
    parsed.agent_uid.length < 8 ||
    typeof parsed.created_at !== "string" ||
    !parsed.created_at
  ) {
    throw new Error("Invalid arbory.yaml: invalid or missing snapshot_id, agent_uid, or created_at.");
  }
  const status = parsed.status ?? "complete";
  if (!VALID_STATUSES.has(status)) {
    throw new Error(`Invalid arbory.yaml: unsupported status "${String(parsed.status)}".`);
  }
  const actor = parsed.actor ?? { kind: "cli" };
  if (!actor || typeof actor !== "object" || !VALID_ACTOR_KINDS.has(actor.kind)) {
    throw new Error(`Invalid arbory.yaml: invalid actor.kind "${String(actor?.kind)}".`);
  }
  if (
    !parsed.source ||
    typeof parsed.source !== "object" ||
    !VALID_RUNTIMES.has(parsed.source.runtime) ||
    !parsed.agent ||
    typeof parsed.agent !== "object" ||
    typeof parsed.agent.name !== "string" ||
    parsed.agent.name.length < 1 ||
    typeof parsed.agent.display_name !== "string" ||
    parsed.agent.display_name.length < 1
  ) {
    throw new Error("Invalid arbory.yaml: missing or invalid source.runtime or agent identity fields.");
  }
  if (!Array.isArray(parsed.files)) {
    throw new Error("Invalid arbory.yaml: files must be an array.");
  }
  for (const entry of parsed.files) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.bundle_path !== "string" ||
      entry.bundle_path.length < 1 ||
      typeof entry.runtime_path !== "string" ||
      entry.runtime_path.length < 1 ||
      !VALID_SLOTS.has(entry.slot) ||
      typeof entry.sha256 !== "string" ||
      !SHA256_RE.test(entry.sha256) ||
      typeof entry.bytes !== "number" ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.executable !== "boolean" ||
      !VALID_TRUST_STATES.has(entry.trust_state)
    ) {
      throw new Error(`Invalid arbory.yaml: malformed file entry for "${String(entry?.bundle_path)}".`);
    }
  }
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    snapshot_id: parsed.snapshot_id,
    parent_snapshot_id: parsed.parent_snapshot_id ?? null,
    agent_uid: parsed.agent_uid,
    created_at: parsed.created_at,
    status,
    message: parsed.message ?? null,
    actor,
    source: parsed.source,
    agent: parsed.agent,
    files: parsed.files,
    skipped: Array.isArray(parsed.skipped) ? parsed.skipped : [],
    unrestorable: Array.isArray(parsed.unrestorable) ? parsed.unrestorable : [],
  };
}

function validateBundle(
  manifest: BundleManifest,
  blobs?: ReadonlyMap<string, Uint8Array>,
): VerificationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const quarantinedFiles: string[] = [];

  if (manifest.format !== BUNDLE_FORMAT || manifest.version !== BUNDLE_VERSION) {
    errors.push(`Unsupported bundle format/version: ${manifest.format}@${manifest.version}`);
  }

  const declaredPaths = new Set<string>();
  for (const entry of manifest.files) {
    if (isUnsafeRelativePath(entry.bundle_path)) {
      errors.push(`Unsafe bundle_path in manifest: ${entry.bundle_path}`);
      continue;
    }
    if (declaredPaths.has(entry.bundle_path)) {
      errors.push(`Duplicate bundle_path in manifest: ${entry.bundle_path}`);
      continue;
    }
    declaredPaths.add(entry.bundle_path);

    if (blobs) {
      const bytes = blobs.get(entry.bundle_path);
      if (!bytes) {
        errors.push(`Missing blob for declared file: ${entry.bundle_path}`);
        continue;
      }
      if (bytes.byteLength !== entry.bytes) {
        errors.push(
          `Byte size mismatch for ${entry.bundle_path}: manifest=${entry.bytes}, actual=${bytes.byteLength}`,
        );
      }
      const actualSha = sha256Hex(bytes);
      if (actualSha !== entry.sha256) {
        errors.push(
          `SHA-256 mismatch for ${entry.bundle_path}: manifest=${entry.sha256}, actual=${actualSha}`,
        );
      }
    }

    if (entry.trust_state === "quarantined") {
      quarantinedFiles.push(entry.bundle_path);
      warnings.push(
        `Quarantined file in bundle (${entry.bundle_path}): restoring externally may bypass runtime provenance checks.`,
      );
    }
  }

  if (blobs) {
    for (const blobPath of blobs.keys()) {
      if (!declaredPaths.has(blobPath)) {
        errors.push(`Undeclared extra blob present in bundle: ${blobPath}`);
      }
    }
  }

  if (manifest.status === "incomplete_secret_blocked") {
    warnings.push("Snapshot is marked incomplete_secret_blocked: one or more files were withheld by secret scanning.");
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    checked_files: manifest.files.length,
    quarantined_files: quarantinedFiles,
  };
}

/** Validates manifest fields that require no file content (format, path safety, duplicates, warnings). */
export function verifyBundleManifest(manifest: BundleManifest): VerificationResult {
  return validateBundle(manifest);
}

export function verifyBundlePayload(bundle: BundlePayload): VerificationResult {
  return validateBundle(bundle.manifest, bundle.blobs);
}

/**
 * Writes a arbory-bundle v0.1 directory to disk.
 *
 * The names in a bundle are part of its format, so they are never changed. When the disk treats two of
 * them as one file (other case, or another Unicode form), nothing is written and an error names them:
 * a .zip file holds them all. `nameCheck` is for tests: the released CLI never passes it.
 */
export function writeBundleDirectory(
  bundle: BundlePayload,
  outDir: string,
  options: { nameCheck?: DiskNameCheck; onWarning?: (message: string) => void } = {},
): void {
  const root = resolve(outDir);
  // Before the first write, and before the folder is made: a refusal leaves nothing behind.
  const bundlePaths = bundle.manifest.files.map((entry) => normalizeBundleRelativePath(entry.bundle_path));
  // A target that is there already: its files folder must lead into the target and not out of it.
  if (existsSync(root)) assertPathInsideRoot(root, "files");
  const clashes = findNameClashes(bundlePaths, join(root, "files"), options.nameCheck, root);
  if (clashes.length > 0) {
    throw new NameClashError(
      clashes,
      `Cannot write the bundle as a folder: this disk treats these names as one file (${describeNameClashes(clashes).join("; ")}). ` +
        `Nothing was written. The names in a bundle are not changed. Save the bundle as a .zip file (give an output name that ends in .zip). ` +
        `For names that differ only in case, you can also write the folder on a disk that tells upper and lower case apart. For names that meet in a link, you can also write the bundle to a new, empty folder.`,
    );
  }
  if (options.onWarning) {
    for (const warning of hardLinkWarnings(root, [
      BUNDLE_MANIFEST_FILENAME,
      ...bundlePaths.map((p) => `files/${p}`),
    ])) {
      options.onWarning(warning);
    }
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // The place of the manifest is checked before the first write, as the place of every file is.
  const manifestPath = assertPathInsideRoot(root, BUNDLE_MANIFEST_FILENAME);
  writeFileInsideRoot(root, manifestPath, serializeManifest(bundle.manifest), { mode: 0o600 });

  const ledger = new WriteLedger();
  for (const entry of bundle.manifest.files) {
    const safeRel = normalizeBundleRelativePath(entry.bundle_path);
    const dest = assertPathInsideRoot(root, join("files", safeRel));
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    const bytes = bundle.blobs.get(entry.bundle_path);
    if (!bytes) {
      throw new Error(`Missing bytes for ${entry.bundle_path}`);
    }
    // A second guard: a file must never land on one that this run wrote a moment ago.
    const earlier = ledger.earlierName(dest);
    if (earlier !== null) {
      throw new NameClashError(
        [{ names: [earlier, safeRel], why: "one file on this disk" }],
        `Refusing to write "${safeRel}": it is the same file on this disk as "${earlier}", which was written a moment ago. The files before it are already in the folder. Save the bundle as a .zip file instead, or write it to a new, empty folder.`,
      );
    }
    writeFileInsideRoot(root, dest, bytes, { mode: entry.executable ? 0o700 : 0o600 });
    ledger.record(dest, safeRel);
  }
}

/**
 * Reads a arbory-bundle v0.1 directory from disk.
 */
export function readBundleDirectory(bundleDir: string): BundlePayload {
  const root = resolve(bundleDir);
  const manifestPath = join(root, BUNDLE_MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new Error(`Bundle manifest not found: ${manifestPath}`);
  }
  const manifest = parseManifest(readFileSync(manifestPath, "utf8"));
  const blobs = new Map<string, Uint8Array>();

  for (const entry of manifest.files) {
    const safeRel = normalizeBundleRelativePath(entry.bundle_path);
    const filePath = assertPathInsideRoot(root, join("files", safeRel));
    if (existsSync(filePath)) {
      blobs.set(entry.bundle_path, new Uint8Array(readFileSync(filePath)));
    }
  }
  return { manifest, blobs };
}

/**
 * Encodes a bundle into a standalone, portable, deterministic ZIP archive (.zip).
 */
export function encodeBundleZip(bundle: BundlePayload): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  entries[BUNDLE_MANIFEST_FILENAME] = new TextEncoder().encode(serializeManifest(bundle.manifest));

  const sortedFiles = [...bundle.manifest.files]
    .map((entry) => ({
      entry,
      safeRel: normalizeBundleRelativePath(entry.bundle_path),
    }))
    .sort((a, b) => compareStrings(a.safeRel, b.safeRel));

  for (const { entry, safeRel } of sortedFiles) {
    const bytes = bundle.blobs.get(entry.bundle_path);
    if (!bytes) {
      throw new Error(`Missing bytes for ${entry.bundle_path}`);
    }
    entries[`files/${safeRel}`] = bytes;
  }
  return zipSync(entries, { level: 6, mtime: getDeterministicZipMtime() });
}

/** Every file of an agent is one entry. The size limit below bounds what an archive can expand to. */
export const MAX_BUNDLE_ZIP_ENTRIES = 20_000;
export const MAX_BUNDLE_ZIP_BYTES = 50 * 1024 * 1024;

/**
 * Decodes a portable ZIP archive back into a BundlePayload (rejecting unsafe paths and zip bombs).
 */
export function decodeBundleZip(zipBytes: Uint8Array): BundlePayload {
  let entryCount = 0;
  let declaredExpandedBytes = 0;

  const raw = unzipSync(zipBytes, {
    filter: (file) => {
      entryCount++;
      if (entryCount > MAX_BUNDLE_ZIP_ENTRIES) {
        throw new Error(`Archive exceeds maximum entry limit (${MAX_BUNDLE_ZIP_ENTRIES})`);
      }
      if (!Number.isFinite(file.originalSize) || file.originalSize < 0) {
        throw new Error(`Archive contains invalid entry size for ${file.name}`);
      }
      declaredExpandedBytes += file.originalSize;
      if (declaredExpandedBytes > MAX_BUNDLE_ZIP_BYTES) {
        throw new Error(`Archive exceeds maximum expanded size limit (${MAX_BUNDLE_ZIP_BYTES} bytes)`);
      }
      return true;
    },
  });

  let actualExpandedBytes = 0;
  for (const bytes of Object.values(raw)) {
    actualExpandedBytes += bytes.byteLength;
    if (actualExpandedBytes > MAX_BUNDLE_ZIP_BYTES) {
      throw new Error(`Archive exceeds maximum expanded size limit (${MAX_BUNDLE_ZIP_BYTES} bytes)`);
    }
  }

  const manifestBytes = raw[BUNDLE_MANIFEST_FILENAME];
  if (!manifestBytes) {
    throw new Error(`Archive is missing ${BUNDLE_MANIFEST_FILENAME}`);
  }
  const manifest = parseManifest(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  const blobs = new Map<string, Uint8Array>();

  for (const [entryPath, bytes] of Object.entries(raw)) {
    if (entryPath === BUNDLE_MANIFEST_FILENAME) {
      continue;
    }
    const withoutTrailing = entryPath.replace(/\/+$/, "");
    if (!withoutTrailing || isUnsafeRelativePath(withoutTrailing)) {
      throw new Error(`Unsafe archive entry rejected: ${entryPath}`);
    }
    if (entryPath.endsWith("/")) {
      if (withoutTrailing !== "files" && !withoutTrailing.startsWith("files/")) {
        throw new Error(`Unexpected archive directory outside files/: ${entryPath}`);
      }
      continue;
    }
    if (!entryPath.startsWith("files/")) {
      throw new Error(`Unexpected archive entry outside files/: ${entryPath}`);
    }
    const rawRel = entryPath.slice("files/".length);
    if (isUnsafeRelativePath(rawRel)) {
      throw new Error(`Unsafe archive entry rejected: ${entryPath}`);
    }
    const rel = normalizeBundleRelativePath(rawRel);
    blobs.set(rel, bytes);
  }

  return { manifest, blobs };
}
