/**
 * What the OpenBot 0.94.0 Transfer import refuses or silently drops, and how a restore avoids it:
 * it skips workspace files in the managed skill folders, imports only listed skills that have a
 * SKILL.md with YAML frontmatter, files each skill under its name, and refuses an agent whose
 * record lacks a required field.
 */
import { NumberedNames, sha256Hex, type BundleFileEntry, type FilePlanner } from "@arbory/core";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { sliceUtf16Safe } from "./split-text.js";
import type { RawTransferAgent, RawTransferMemory } from "./transfer.js";

const MAX_SKILLS = 256;
const MAX_SKILL_FILES = 200;
const MAX_SKILL_BYTES = 10 * 1024 * 1024;
const MAX_SKILL_NAME = 80;
/** OpenBot tells two skill names apart by this many characters of their key. */
const SKILL_KEY_LENGTH = 64;
const MAX_SKILL_DESCRIPTION = 1_024;
const SKILL_FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const MANAGED_SKILL_PATH_RE = /^\.(?:agents|claude)\/skills\/(.+)$/i;
/** Where content that cannot become an OpenBot skill is kept, inside the agent's workspace. */
const KEPT_SKILL_FILES_DIR = "arbory-skills";

/** One file on its way into the archive. `target` null means it is left out. */
export interface ArchiveFile {
  source: string;
  target: string | null;
  bytes: Uint8Array;
  executable: boolean;
  /** Why the file is left out or was changed. */
  note?: string;
  /** Set instead of a target when this file's content is already restored by another. */
  sameAs?: ArchiveFile;
}

/**
 * One planned archive file. Unchanged and lazily rewritten files hold only a bundle entry
 * reference (plus optional lightweight `transform`), `size`, and `sha256`; `bytes` is populated
 * only for inline generated content with no source entry (such as a synthesized SKILL.md) or
 * synchronous `arrangeArchiveFiles` calls.
 */
export interface PlannedArchiveFile {
  source: string;
  target: string | null;
  entry?: BundleFileEntry;
  bytes?: Uint8Array;
  transform?: (rawBytes: Uint8Array) => Uint8Array;
  size: number;
  sha256: string;
  executable: boolean;
  /** Why the file is left out or was changed. */
  note?: string;
  /** Set when a skill file is kept only as a plain workspace file (never written to the report). */
  keptBecause?: string;
  /** Set instead of a target when this file's content is already restored by another. */
  sameAs?: PlannedArchiveFile;
  /** Internal planner flags for the move list (never written to the report). */
  nameShortened?: boolean;
  descShortened?: boolean;
  renamed?: boolean;
}

/** How many bytes OpenBot holds of essential memories per agent, and how it counts them (0.94.0). */
const ESSENTIAL_BUDGET_BYTES = 8192;

function essentialBytes(memories: readonly RawTransferMemory[]): number {
  const entries = memories.map(({ text }) => ({ id: "00000000-0000-0000-0000-000000000000", text, origin: "manual" }));
  return new TextEncoder().encode(`<agent_memories count="${entries.length}">\n${JSON.stringify(entries)}\n</agent_memories>`)
    .length;
}

/**
 * A memory without a kind gets one from OpenBot: essential while there is room. Its import sets the
 * known kinds after that, and when they no longer fit it keeps none of them, without a word. So when
 * the memories without a kind could take that room, they are restored as searchable.
 */
function keepKnownKinds(memories: RawTransferMemory[], warnings: string[]): RawTransferMemory[] {
  const unknown = memories.filter((m) => !m.inclusion);
  if (unknown.length === 0 || unknown.length === memories.length) return memories;
  const essential = memories.filter((m) => m.inclusion === "essential");
  if (essentialBytes([...essential, ...unknown]) <= ESSENTIAL_BUDGET_BYTES) return memories;
  warnings.push(
    `${unknown.length === 1 ? "1 memory" : `${unknown.length} memories`} without a known kind ${unknown.length === 1 ? "is" : "are"} restored as searchable: the essential memories fill OpenBot's limit, and OpenBot would otherwise lose which memories are essential.`,
  );
  return memories.map((m) => (m.inclusion ? m : { ...m, inclusion: "searchable" }));
}

/** Fills the fields OpenBot requires that a record from another archive format does not have. */
export function completeTransferRecord(
  record: RawTransferAgent,
  key: string,
  warnings: string[],
): Record<string, unknown> {
  const agent: Record<string, unknown> = { ...record, key };
  const fill = (field: string, type: string, value: unknown) => {
    if (typeof agent[field] !== type) agent[field] = value;
  };
  fill("title", "string", "");
  fill("description", "string", "");
  fill("avatarSeed", "string", key);
  if (agent.avatarHue === undefined) agent.avatarHue = null;
  if (agent.avatar === undefined) agent.avatar = null;
  if (typeof agent.provider !== "string" || typeof agent.model !== "string" || !agent.model) {
    // OpenBot replaces a model it does not have with its default.
    Object.assign(agent, { provider: "codex", model: "default", reasoningEffort: "medium" });
    warnings.push("The agent record names no model. Choose the model in OpenBot after the import.");
  }
  if (agent.reasoningEffort === undefined) agent.reasoningEffort = "medium";
  fill("notifications", "boolean", true);
  if (!Array.isArray(agent.skills)) agent.skills = [];
  if (agent.files === undefined) agent.files = null;
  agent.memories = keepKnownKinds(
    (record.memories ?? []).map((memory) => (typeof memory === "string" ? { text: memory } : memory)) as RawTransferMemory[],
    warnings,
  );
  // Only an `openbot-import.json` record has none of these; its routines lack fields OpenBot requires.
  const fromImportFormat = !record.oneTimeRoutines && !record.webhookRoutines && !record.archivedMemories;
  agent.routines = (record.routines ?? []).map((routine, i) =>
    fromImportFormat
      ? {
          ...routine,
          key: routine.key || `routine-${i + 1}`,
          timezone: typeof routine.timezone === "string" ? routine.timezone : "",
        }
      : routine,
  );
  // OpenBot writes the on or off state of every routine, so a missing one is unknown.
  const unknown: string[] = [];
  for (const field of ["routines", "oneTimeRoutines", "webhookRoutines"] as const) {
    const routines = agent[field];
    if (!Array.isArray(routines)) continue;
    agent[field] = (routines as Array<Record<string, unknown>>).map((routine) => {
      if (typeof routine.active === "boolean") return routine;
      unknown.push(JSON.stringify(routine.name ?? ""));
      return { ...routine, active: false };
    });
  }
  if (unknown.length > 0) {
    warnings.push(
      `This copy does not say whether these routines were on or off, so they are restored off: ${unknown.join(", ")}.`,
    );
  }
  return agent;
}

interface SkillMeta {
  fields: Record<string, unknown> | null;
  body: string;
  /** Frontmatter that is not YAML, kept so that a rewrite loses nothing. */
  unreadable: string | null;
}

function parseFields(source: string): Record<string, unknown> | null {
  try {
    const value = parseYaml(source) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readSkillMarkdown(text: string): SkillMeta {
  const match = SKILL_FRONTMATTER_RE.exec(text.replace(/^\s+/, ""));
  if (!match) return { fields: null, body: text, unreadable: null };
  const body = text.replace(/^\s+/, "").slice(match[0].length);
  // The usual fault is an unquoted value such as `description: Use when: ...`.
  const quoted = match[1]!.replace(/^([A-Za-z0-9_-]+):[ \t]+([^"'[{|>\n].*)$/gm, (_line, key: string, value: string) =>
    `${key}: ${JSON.stringify(value.trim())}`,
  );
  const fields = parseFields(match[1]!) ?? parseFields(quoted);
  return { fields, body, unreadable: fields ? null : match[1]! };
}

const scalar = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value).trim() : "";

function firstTextLine(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const cleaned = line.trim().replace(/^#+\s*|^[-*]\s+/, "");
    if (cleaned && cleaned !== "---" && !cleaned.startsWith("```")) return cleaned;
  }
  return "";
}

/** The key OpenBot files a skill under: two skills with the same one would replace each other. */
function skillNameKey(name: string): string {
  const plain = name.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "");
  const slug = plain.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SKILL_KEY_LENGTH);
  return slug || createHash("sha256").update(name).digest("hex").slice(0, 12);
}

/** `name`, or the name with a number that no other skill has. The number stays inside the key. */
function freeSkillName(name: string, takenNames: ReadonlySet<string>): string {
  if (!takenNames.has(skillNameKey(name))) return name;
  // Each taken name blocks at most one number, so this many tries are enough.
  for (let n = 2; n <= takenNames.size + 2; n++) {
    const suffix = ` ${n}`;
    const stem = Array.from(name).slice(0, SKILL_KEY_LENGTH - suffix.length);
    // Normalization can make a key longer than its name.
    while (stem.length > 0 && !skillNameKey(`${stem.join("")}${suffix}`).endsWith(String(n))) stem.pop();
    const candidate = `${stem.join("").trimEnd() || "skill"}${suffix}`;
    if (!takenNames.has(skillNameKey(candidate))) return candidate;
  }
  return `skill ${createHash("sha256").update(`${name}\0${takenNames.size}`).digest("hex").slice(0, 12)}`;
}

interface NormalizedSkillFields {
  nameSource: string;
  name: string;
  givenName: string;
  givenDescription: string;
  description: string;
  nameCut: boolean;
  descCut: boolean;
}

function normalizeSkillMdFields(meta: SkillMeta, dirName: string): NormalizedSkillFields {
  const givenName = scalar(meta.fields?.name);
  const givenDescription = scalar(meta.fields?.description);
  const nameSource = givenName || dirName;
  const name = sliceUtf16Safe(nameSource, MAX_SKILL_NAME);
  const description = sliceUtf16Safe(
    givenDescription || firstTextLine(meta.body) || `Imported skill ${name}`,
    MAX_SKILL_DESCRIPTION,
  );
  return {
    nameSource,
    name,
    givenName,
    givenDescription,
    description,
    nameCut: nameSource.length > MAX_SKILL_NAME,
    descCut: givenDescription.length > MAX_SKILL_DESCRIPTION,
  };
}

function hasLeadingParagraph(body: string, paragraph: string): boolean {
  return body === paragraph || body.startsWith(`${paragraph}\n\n`) || body.startsWith(`${paragraph}\r\n\r\n`);
}

function buildRewrittenSkillMd(
  meta: SkillMeta,
  uniqueName: string,
  givenDescription: string,
  description: string,
  descCut: boolean,
): Uint8Array {
  const frontmatter = stringifyYaml({ ...meta.fields, name: uniqueName, description });
  const kept = meta.unreadable ? `Original frontmatter:\n\n\`\`\`yaml\n${meta.unreadable}\n\`\`\`\n\n` : "";
  const bodyTrimmed = meta.body.replace(/^\r?\n+/, "");
  const nextBody =
    descCut && !hasLeadingParagraph(bodyTrimmed, givenDescription)
      ? bodyTrimmed
        ? `${givenDescription}\n\n${bodyTrimmed}`
        : givenDescription
      : bodyTrimmed;
  return new TextEncoder().encode(`---\n${frontmatter}---\n${kept}${nextBody}`);
}

/** Rewrites a SKILL.md buffer using a pre-resolved unique skill name and fallback dir name. */
function rewriteSkillMdBytes(bytes: Uint8Array, dirName: string, uniqueName: string): Uint8Array {
  const text = new TextDecoder("utf-8").decode(bytes);
  const meta = readSkillMarkdown(text);
  const fields = normalizeSkillMdFields(meta, dirName);
  return buildRewrittenSkillMd(meta, uniqueName, fields.givenDescription, fields.description, fields.descCut);
}

/** Top-level factory so the returned closure never captures raw or rewritten body buffers. */
function makeAcceptedSkillMdTransform(
  prev: ((rawBytes: Uint8Array) => Uint8Array) | undefined,
  dirName: string,
  uniqueName: string,
): (rawBytes: Uint8Array) => Uint8Array {
  return prev
    ? (raw) => rewriteSkillMdBytes(prev(raw), dirName, uniqueName)
    : (raw) => rewriteSkillMdBytes(raw, dirName, uniqueName);
}

/** Keeps a SKILL.md OpenBot accepts as it is (returns null); otherwise returns rewritten bytes and its unique name. */
function acceptedSkillMd(
  file: PlannedArchiveFile,
  bytes: Uint8Array,
  dirName: string,
  takenNames: Set<string>,
  warnings: string[],
  limitNotices?: string[],
): { bytes: Uint8Array; uniqueName: string } | null {
  // OpenBot reads from the first character (a byte order mark is removed by the decoder).
  const text = new TextDecoder("utf-8").decode(bytes);
  const strict = SKILL_FRONTMATTER_RE.exec(text);
  const strictFields = strict ? parseFields(strict[1]!) : null;
  const meta = readSkillMarkdown(text);
  const fields = normalizeSkillMdFields(meta, dirName);
  const { nameSource, name, givenName, givenDescription, description, nameCut, descCut } = fields;

  const unique = freeSkillName(name, takenNames);
  takenNames.add(skillNameKey(unique));

  const valid =
    typeof strictFields?.name === "string" &&
    typeof strictFields.description === "string" &&
    givenName === name &&
    givenDescription === description &&
    unique === name;
  if (valid) return null;

  if (nameCut || descCut) {
    if (nameCut) file.nameShortened = true;
    if (descCut) file.descShortened = true;
    if (unique !== name) file.renamed = true;
    const parts: string[] = [];
    if (nameCut) {
      parts.push(
        `Shortened the name of skill "${dirName}" from "${nameSource}" (${nameSource.length} characters) to "${name}".`,
      );
    }
    if (descCut) {
      parts.push(
        `Shortened the description of skill "${dirName}" (${givenDescription.length} characters) to ${MAX_SKILL_DESCRIPTION} characters. The full original description is the first paragraph of the body.`,
      );
    }
    if (unique !== name) {
      parts.push(`Renamed it to "${unique}" so both skills are imported.`);
    }
    const notice = parts.join(" ");
    warnings.push(notice);
    if (limitNotices && !limitNotices.includes(notice)) limitNotices.push(notice);
  } else {
    if (unique !== name) file.renamed = true;
    warnings.push(
      unique === name
        ? `Rewrote the frontmatter of skill "${dirName}" (SKILL.md) so that OpenBot accepts it.`
        : `Skill "${dirName}" has the name "${name}" like another skill; renamed it to "${unique}" so that both are imported.`,
    );
  }
  file.note = "SKILL.md frontmatter rewritten for OpenBot";
  return {
    bytes: buildRewrittenSkillMd(meta, unique, givenDescription, description, descCut),
    uniqueName: unique,
  };
}

const sameBytes = (a: PlannedArchiveFile, b: PlannedArchiveFile): boolean => a.size === b.size && a.sha256 === b.sha256;

/** Small binary min-heap of listed-root positions. */
class MinHeap {
  private readonly items: number[] = [];

  get size(): number {
    return this.items.length;
  }

  peek(): number | undefined {
    return this.items[0];
  }

  push(value: number): void {
    const items = this.items;
    let i = items.length;
    items.push(value);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (items[parent]! <= items[i]!) break;
      const tmp = items[parent]!;
      items[parent] = items[i]!;
      items[i] = tmp;
      i = parent;
    }
  }

  pop(): number | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      let i = 0;
      const n = items.length;
      for (;;) {
        const left = (i << 1) + 1;
        const right = left + 1;
        let smallest = i;
        if (left < n && items[left]! < items[smallest]!) smallest = left;
        if (right < n && items[right]! < items[smallest]!) smallest = right;
        if (smallest === i) break;
        const tmp = items[i]!;
        items[i] = items[smallest]!;
        items[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

interface DirPackBucket {
  counts: Map<number, number>;
  heap: MinHeap;
}

interface MemberBucket {
  set: Set<number>;
  order: number[];
  dirty: boolean;
}

const SKILLS_MARKER = "/skills/";

function forEachAncestor(target: string, cb: (ancestor: string) => void): void {
  for (let i = target.indexOf("/"); i >= 0; i = target.indexOf("/", i + 1)) {
    cb(target.slice(0, i));
  }
}

function hasAncestorIn(target: string, roots: ReadonlySet<string>): boolean {
  for (let i = target.indexOf("/"); i >= 0; i = target.indexOf("/", i + 1)) {
    if (roots.has(target.slice(0, i))) return true;
  }
  return false;
}

function forEachListedSkillDir(
  target: string,
  listedPos: ReadonlyMap<string, number>,
  cb: (dirName: string, pos: number) => void,
): void {
  for (let s = target.indexOf(SKILLS_MARKER); s >= 0; s = target.indexOf(SKILLS_MARKER, s + SKILLS_MARKER.length - 1)) {
    const pos = listedPos.get(target.slice(0, s));
    if (pos === undefined) continue;
    const after = s + SKILLS_MARKER.length;
    const end = target.indexOf("/", after);
    if (end >= 0) cb(target.slice(after, end), pos);
  }
}

function addDirPack(buckets: Map<string, DirPackBucket>, dirName: string, pos: number): void {
  let bucket = buckets.get(dirName);
  if (!bucket) {
    bucket = { counts: new Map(), heap: new MinHeap() };
    buckets.set(dirName, bucket);
  }
  const prev = bucket.counts.get(pos) ?? 0;
  bucket.counts.set(pos, prev + 1);
  if (prev === 0) bucket.heap.push(pos);
}

function removeDirPack(buckets: Map<string, DirPackBucket>, dirName: string, pos: number): void {
  const bucket = buckets.get(dirName);
  if (!bucket) return;
  const next = (bucket.counts.get(pos) ?? 0) - 1;
  if (next <= 0) bucket.counts.delete(pos);
  else bucket.counts.set(pos, next);
}

/**
 * Moving files can bring two of them to one place. Both are kept under different names, and no file
 * takes the name of a folder, so that every archive path is written once.
 */
function keepTargetsApart(files: PlannedArchiveFile[], warnings: string[]): void {
  const used = new Set<string>();
  const folders = new Set<string>();
  for (const { target } of files) {
    if (!target) continue;
    used.add(target);
    for (let at = target.lastIndexOf("/"); at > 0; at = target.lastIndexOf("/", at - 1)) {
      folders.add(target.slice(0, at));
    }
  }
  const numbered = new NumberedNames();
  const written = new Map<string, PlannedArchiveFile>();
  for (const file of files) {
    if (!file.target) continue;
    const first = written.get(file.target);
    if (first && sameBytes(first, file)) {
      file.target = null;
      file.sameAs = first;
      continue;
    }
    if (first || folders.has(file.target)) {
      const ext = posix.extname(file.target);
      const stem = file.target.slice(0, file.target.length - ext.length);
      const n = numbered.firstFree(
        () => `${stem}\0${ext}`,
        (k) => {
          const candidate = `${stem}-${k}${ext}`;
          return !used.has(candidate) && !folders.has(candidate);
        },
      );
      file.target = `${stem}-${n}${ext}`;
      used.add(file.target);
      file.note = "Renamed so that both files are kept";
      file.renamed = true;
      warnings.push(`"${file.source}" would replace another restored file; it is kept as ${posix.basename(file.target)}.`);
    }
    written.set(file.target, file);
  }
}

/**
 * Planner version of `arrangeArchiveFiles`: compares files by size + SHA-256 and reads only
 * candidate `SKILL.md` entries through the planner. Unchanged `SKILL.md` bytes are not retained.
 */
export function* arrangeArchiveFilesPlanner(params: {
  files: PlannedArchiveFile[];
  agentKey: string;
  workspaceDir: string;
  listedSkills: readonly string[];
  warnings: string[];
  limitNotices?: string[];
}): FilePlanner<string[]> {
  const { files, workspaceDir, warnings, limitNotices } = params;
  const agentPrefix = `agents/${params.agentKey}/`;
  const skillsPrefix = `${agentPrefix}skills/`;
  const listed = params.listedSkills.map((root) => root.replace(/\/+$/, ""));
  const keptDir = `${workspaceDir}/${KEPT_SKILL_FILES_DIR}`;
  const listedPos = new Map<string, number>();
  for (let i = 0; i < listed.length; i++) {
    const root = listed[i]!;
    if (!listedPos.has(root)) listedPos.set(root, i);
  }

  let dirPackBuckets: Map<string, DirPackBucket> | null = listedPos.size > 0 ? new Map() : null;
  if (dirPackBuckets) {
    for (const file of files) {
      if (file.target === null) continue;
      forEachListedSkillDir(file.target, listedPos, (dirName, pos) => addDirPack(dirPackBuckets!, dirName, pos));
    }
  }
  let membersByRoot: Map<string, MemberBucket> | null = null;

  // Single mutation point so the pack-lookup and root-member indexes stay exact as files move.
  const setTarget = (idx: number, nextTarget: string | null) => {
    const file = files[idx]!;
    const prevTarget = file.target;
    if (prevTarget === nextTarget) return;
    if (dirPackBuckets) {
      if (prevTarget !== null) {
        forEachListedSkillDir(prevTarget, listedPos, (dirName, pos) => removeDirPack(dirPackBuckets!, dirName, pos));
      }
      if (nextTarget !== null) {
        forEachListedSkillDir(nextTarget, listedPos, (dirName, pos) => addDirPack(dirPackBuckets!, dirName, pos));
      }
    }
    if (membersByRoot) {
      if (prevTarget !== null) {
        forEachAncestor(prevTarget, (ancestor) => {
          const bucket = membersByRoot!.get(ancestor);
          if (bucket && bucket.set.delete(idx)) bucket.dirty = true;
        });
      }
      if (nextTarget !== null) {
        forEachAncestor(nextTarget, (ancestor) => {
          const bucket = membersByRoot!.get(ancestor);
          if (bucket && !bucket.set.has(idx)) {
            bucket.set.add(idx);
            bucket.dirty = true;
          }
        });
      }
    }
    file.target = nextTarget;
  };

  const leaveOut = (idx: number, why: string) => {
    const file = files[idx]!;
    setTarget(idx, null);
    file.note = why;
    warnings.push(`Omitted "${file.source}" from the OpenBot archive (${why}).`);
  };

  const firstPack = (dirName: string): string | undefined => {
    const bucket = dirPackBuckets?.get(dirName);
    if (!bucket) return undefined;
    while (bucket.heap.size > 0) {
      const top = bucket.heap.peek()!;
      if (bucket.counts.has(top)) return listed[top];
      bucket.heap.pop();
    }
    return undefined;
  };

  for (let idx = 0; idx < files.length; idx++) {
    const file = files[idx]!;
    if (!file.target?.startsWith(`${workspaceDir}/`)) continue;
    const rel = file.target.slice(workspaceDir.length + 1);
    if (/^\.openbot(?:\/|$)/i.test(rel)) {
      leaveOut(idx, "OpenBot does not import its .openbot folder");
      continue;
    }
    const inSkills = MANAGED_SKILL_PATH_RE.exec(rel)?.[1];
    if (inSkills === undefined) continue;
    const slash = inSkills.indexOf("/");
    if (slash < 0) {
      setTarget(idx, `${keptDir}/${inSkills}`);
      file.keptBecause = `Not part of a skill; kept in the workspace as ${KEPT_SKILL_FILES_DIR}/${inSkills}.`;
      warnings.push(`"${file.source}" is not part of a skill; it is kept in the workspace as ${KEPT_SKILL_FILES_DIR}/${inSkills}.`);
      continue;
    }
    // A skill that belongs to a skill pack goes back into the pack.
    const dirName = inSkills.slice(0, slash);
    const pack = firstPack(dirName);
    setTarget(idx, pack ? `${pack}/skills/${inSkills}` : `${skillsPrefix}${inSkills}`);
  }
  dirPackBuckets = null;

  const byTarget = new Map<string, number>();
  for (let idx = 0; idx < files.length; idx++) {
    const file = files[idx]!;
    if (!file.target) continue;
    const firstIdx = byTarget.get(file.target);
    if (firstIdx === undefined) byTarget.set(file.target, idx);
    else {
      const first = files[firstIdx]!;
      if (sameBytes(first, file)) {
        setTarget(idx, null);
        file.sameAs = first;
      } else leaveOut(idx, `"${first.source}" is restored to the same place`);
    }
  }

  const nonEmptyListed = new Set<string>();
  if (listedPos.size > 0) {
    for (const file of files) {
      if (!file.target) continue;
      forEachAncestor(file.target, (ancestor) => {
        if (listedPos.has(ancestor)) nonEmptyListed.add(ancestor);
      });
    }
  }
  const found = new Set<string>();
  for (const root of listed) {
    if (nonEmptyListed.has(root)) found.add(root);
  }
  for (const root of listed) {
    if (!found.has(root)) {
      warnings.push(`Skill "${root.slice(root.lastIndexOf("/") + 1)}" is listed by the agent but is not in the bundle.`);
    }
  }
  for (const idx of byTarget.values()) {
    const file = files[idx]!;
    if (!file.target?.startsWith(skillsPrefix)) continue;
    if (hasAncestorIn(file.target, found)) continue;
    const rest = file.target.slice(skillsPrefix.length);
    const slash = rest.indexOf("/");
    if (slash > 0) found.add(`${skillsPrefix}${rest.slice(0, slash)}`);
    else {
      setTarget(idx, `${keptDir}/${rest}`);
      file.keptBecause = `Not part of a skill; kept in the workspace as ${KEPT_SKILL_FILES_DIR}/${rest}.`;
      warnings.push(`"${file.source}" is not part of a skill; it is kept in the workspace as ${KEPT_SKILL_FILES_DIR}/${rest}.`);
    }
  }

  membersByRoot = new Map();
  for (const root of found) {
    membersByRoot.set(root, { set: new Set(), order: [], dirty: false });
  }
  if (membersByRoot.size > 0) {
    for (let idx = 0; idx < files.length; idx++) {
      const target = files[idx]!.target;
      if (!target) continue;
      forEachAncestor(target, (ancestor) => {
        const bucket = membersByRoot!.get(ancestor);
        if (bucket) {
          bucket.set.add(idx);
          bucket.order.push(idx);
        }
      });
    }
  }

  const underIndices = (root: string): number[] => {
    const bucket = membersByRoot!.get(root);
    if (!bucket) return [];
    if (bucket.dirty) {
      bucket.order = [...bucket.set].sort((a, b) => a - b);
      bucket.dirty = false;
    }
    return bucket.order;
  };

  const skillsToExpect: BundleFileEntry[] = [];
  let validCount = 0;
  for (const root of found) {
    const memberIdxs = underIndices(root);
    const skillMdIdx = memberIdxs.find((i) => files[i]!.target === `${root}/SKILL.md`);
    const skillMd = skillMdIdx === undefined ? undefined : files[skillMdIdx]!;
    let size = 0;
    for (const i of memberIdxs) size += files[i]!.size;
    const problem = !skillMd
      ? "it has no SKILL.md"
      : memberIdxs.length > MAX_SKILL_FILES || size > MAX_SKILL_BYTES
        ? `it is larger than OpenBot accepts (${MAX_SKILL_FILES} files, 10 MiB)`
        : validCount >= MAX_SKILLS
          ? `OpenBot gives an agent at most ${MAX_SKILLS} skills`
          : null;
    if (!problem) {
      validCount++;
      if (!skillMd!.bytes && skillMd!.entry) {
        skillsToExpect.push(skillMd!.entry);
      }
    }
  }

  if (skillsToExpect.length > 0) {
    yield { expect: skillsToExpect };
  }

  const skills: string[] = [];
  const takenNames = new Set<string>();
  for (const root of found) {
    const memberIdxs = underIndices(root);
    const dirName = root.slice(root.lastIndexOf("/") + 1);
    const skillMdIdx = memberIdxs.find((i) => files[i]!.target === `${root}/SKILL.md`);
    const skillMd = skillMdIdx === undefined ? undefined : files[skillMdIdx]!;
    let size = 0;
    for (const i of memberIdxs) size += files[i]!.size;
    const problem = !skillMd
      ? "it has no SKILL.md"
      : memberIdxs.length > MAX_SKILL_FILES || size > MAX_SKILL_BYTES
        ? `it is larger than OpenBot accepts (${MAX_SKILL_FILES} files, 10 MiB)`
        : skills.length >= MAX_SKILLS
          ? `OpenBot gives an agent at most ${MAX_SKILLS} skills`
          : null;
    if (!problem) {
      let currentBytes: Uint8Array;
      if (skillMd!.bytes) {
        currentBytes = skillMd!.bytes;
      } else if (skillMd!.entry) {
        const read = yield { read: skillMd!.entry };
        if (!read) throw new Error(`Missing SKILL.md bytes for ${skillMd!.entry.bundle_path}`);
        currentBytes = skillMd!.transform ? skillMd!.transform(read) : read;
      } else {
        throw new Error(`Missing SKILL.md content for ${skillMd!.source}`);
      }
      const rewritten = acceptedSkillMd(skillMd!, currentBytes, dirName, takenNames, warnings, limitNotices);
      if (rewritten) {
        skillMd!.size = rewritten.bytes.byteLength;
        skillMd!.sha256 = sha256Hex(rewritten.bytes);
        if (skillMd!.entry) {
          skillMd!.transform = makeAcceptedSkillMdTransform(skillMd!.transform, dirName, rewritten.uniqueName);
        } else {
          skillMd!.bytes = rewritten.bytes;
        }
      }
      skills.push(root);
      continue;
    }
    for (const i of memberIdxs) {
      setTarget(i, `${keptDir}/${dirName}/${files[i]!.target!.slice(root.length + 1)}`);
      files[i]!.keptBecause = `Not imported as a skill because ${problem}; kept in the workspace under ${KEPT_SKILL_FILES_DIR}/${dirName}.`;
    }
    warnings.push(
      `Skill "${dirName}" is not imported as a skill because ${problem}. Its files are kept in the workspace under ${KEPT_SKILL_FILES_DIR}/${dirName}.`,
    );
  }

  keepTargetsApart(files, warnings);
  return skills;
}

/**
 * Moves skill files of the agent folder to the archive's skill folders, keeps only skills that
 * OpenBot imports, and returns the skill list. `files` are in order of precedence.
 */
export function arrangeArchiveFiles(params: {
  files: ArchiveFile[];
  agentKey: string;
  workspaceDir: string;
  listedSkills: readonly string[];
  warnings: string[];
  limitNotices?: string[];
}): string[] {
  const planned: PlannedArchiveFile[] = params.files.map((file) => ({
    source: file.source,
    target: file.target,
    bytes: file.bytes,
    size: file.bytes.byteLength,
    sha256: sha256Hex(file.bytes),
    executable: file.executable,
    ...(file.note !== undefined ? { note: file.note } : {}),
  }));
  const plannedToOriginal = new Map<PlannedArchiveFile, ArchiveFile>();
  planned.forEach((p, i) => plannedToOriginal.set(p, params.files[i]!));

  const gen = arrangeArchiveFilesPlanner({
    files: planned,
    agentKey: params.agentKey,
    workspaceDir: params.workspaceDir,
    listedSkills: params.listedSkills,
    warnings: params.warnings,
    ...(params.limitNotices ? { limitNotices: params.limitNotices } : {}),
  });
  let step = gen.next();
  while (!step.done) {
    step = gen.next(undefined);
  }

  planned.forEach((p, i) => {
    const orig = params.files[i]!;
    orig.target = p.target;
    if (p.bytes) orig.bytes = p.bytes;
    if (p.note !== undefined) orig.note = p.note;
    if (p.sameAs) orig.sameAs = plannedToOriginal.get(p.sameAs);
  });

  return step.value;
}
