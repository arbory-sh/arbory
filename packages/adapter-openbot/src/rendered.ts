/**
 * The Markdown that Arbory generates from an OpenBot agent record, and what an edit of it means.
 * People can edit these files in the web app, so restore compares each one with what the record
 * would generate and never drops a difference without saying so.
 */
import type { RawTransferAgent, RawTransferMemory } from "./transfer.js";

const MAX_NAME = 80;
const MAX_TITLE = 120;
const MAX_DESCRIPTION = 2_000;
const MAX_MEMORY_TEXT = 500;
const MEMORY_TAG_RE = /^\[(essential|searchable)\] /;

export const RENDERED_PATHS = {
  identity: "openbot/IDENTITY.md",
  instructions: "openbot/INSTRUCTIONS.md",
  memory: "openbot/MEMORY.md",
} as const;

export type RenderedKind = keyof typeof RENDERED_PATHS;

export function renderIdentityMarkdown(agent: RawTransferAgent): string {
  return ["# Identity", "", `- Name: ${agent.name}`, ...(agent.title ? [`- Theme: ${agent.title}`] : [])].join("\n") + "\n";
}

export function renderInstructionsMarkdown(agent: RawTransferAgent): string | null {
  const description = agent.description?.trim();
  return description ? `${description}\n` : null;
}

interface MemoryLine {
  index: number;
  text: string;
  inclusion?: RawTransferMemory["inclusion"];
}

function memoryLines(agent: RawTransferAgent): MemoryLine[] {
  return (agent.memories ?? []).flatMap((memory, index) => {
    const text = (typeof memory === "string" ? memory : memory.text ?? "").trim();
    if (!text) return [];
    const inclusion = typeof memory === "object" ? memory.inclusion : undefined;
    return [{ index, text, ...(inclusion ? { inclusion } : {}) }];
  });
}

const formatMemoryLine = (line: MemoryLine): string => `- ${line.inclusion ? `[${line.inclusion}] ` : ""}${line.text}`;

/** Memories by their line in the rendered file, without those that span several lines. */
function memoryByLineNumber(agent: RawTransferAgent): Map<number, MemoryLine> {
  const byLine = new Map<number, MemoryLine>();
  let at = 2; // The heading and the blank line come first.
  for (const line of memoryLines(agent)) {
    const height = normalizeText(formatMemoryLine(line)).split("\n").length;
    if (height === 1) byLine.set(at, line);
    at += height;
  }
  return byLine;
}

export function buildExportMemoriesMarkdown(agent: RawTransferAgent): string | null {
  const lines = memoryLines(agent).map(formatMemoryLine);
  if (lines.length === 0) return null;
  return `# Curated Memories (Exported from OpenBot)\n\n${lines.join("\n")}\n`;
}

/** Line endings, a byte order mark and trailing blank space are not edits. */
function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}

export type EditOutcome = "unchanged" | "applied" | "partly" | "rejected";

export interface RenderedEdits {
  record: RawTransferAgent;
  outcomes: Partial<Record<RenderedKind, EditOutcome>>;
  warnings: string[];
}

function applyIdentity(record: RawTransferAgent, text: string, warnings: string[]): EditOutcome {
  if (normalizeText(text) === normalizeText(renderIdentityMarkdown(record))) return "unchanged";
  const names = new Set<string>();
  const titles = new Set<string>();
  let unheld = 0;
  for (const line of normalizeText(text).split("\n")) {
    const name = /^- Name:(.*)$/.exec(line);
    const title = /^- Theme:(.*)$/.exec(line);
    if (name) names.add(name[1]!.trim());
    else if (title) titles.add(title[1]!.trim());
    else if (line.trim() && line.trim() !== "# Identity") unheld += 1;
  }

  const [name] = names;
  const [title = ""] = titles;
  if (names.size !== 1 || !name || name.length > MAX_NAME || titles.size > 1 || title.length > MAX_TITLE) {
    warnings.push(
      `${RENDERED_PATHS.identity} was edited, but it does not give one name of 1 to ${MAX_NAME} characters and at most one theme of ${MAX_TITLE} characters. The original name and title were kept.`,
    );
    return "rejected";
  }
  record.name = name;
  if (title !== (record.title ?? "")) record.title = title;
  if (unheld === 0) return "applied";
  warnings.push(
    `${RENDERED_PATHS.identity} has ${unheld} line${unheld === 1 ? "" : "s"} that an OpenBot name and title cannot hold; ${unheld === 1 ? "it was" : "they were"} not restored.`,
  );
  return "partly";
}

function applyInstructions(record: RawTransferAgent, text: string, warnings: string[]): EditOutcome {
  const edited = normalizeText(text).trim();
  if (edited === normalizeText(renderInstructionsMarkdown(record) ?? "").trim()) return "unchanged";
  if (edited.length > MAX_DESCRIPTION) {
    warnings.push(
      `The edited ${RENDERED_PATHS.instructions} is ${edited.length} characters and OpenBot holds at most ${MAX_DESCRIPTION}. The original instructions were kept.`,
    );
    return "rejected";
  }
  record.description = edited;
  return "applied";
}

/** Applies a memory edit only when exactly one line changed and it is the line of one memory. */
function applyMemory(record: RawTransferAgent, text: string, warnings: string[]): EditOutcome {
  const original = buildExportMemoriesMarkdown(record) ?? "";
  const before = normalizeText(original).split("\n");
  const after = normalizeText(text).split("\n");
  if (before.join("\n") === after.join("\n")) return "unchanged";

  const reject = (): EditOutcome => {
    warnings.push(
      `${RENDERED_PATHS.memory} was edited, but the change does not belong to exactly one memory. The original memories were kept; make the change in OpenBot after the import.`,
    );
    return "rejected";
  };
  if (before.length !== after.length) return reject();
  const changed = before.flatMap((line, i) => (line === after[i] ? [] : [i]));
  if (changed.length !== 1) return reject();
  const at = changed[0]!;
  const target = memoryByLineNumber(record).get(at);
  const edited = /^- (.*)$/.exec(after[at]!)?.[1]?.trim();
  if (!target || !edited) return reject();

  // A memory without inclusion whose own text starts like a tag keeps that text as text.
  const literalTag = !target.inclusion && MEMORY_TAG_RE.test(target.text);
  const tag = literalTag ? null : MEMORY_TAG_RE.exec(edited);
  const nextText = (tag ? edited.slice(tag[0].length) : edited).trim();
  if (!nextText || nextText.length > MAX_MEMORY_TEXT) return reject();

  const memories = [...(record.memories ?? [])];
  const current = memories[target.index]!;
  const next: RawTransferMemory = { ...(typeof current === "string" ? {} : current), text: nextText };
  if (tag) next.inclusion = tag[1] as RawTransferMemory["inclusion"];
  else delete next.inclusion;
  memories[target.index] = next;
  record.memories = memories;
  return "applied";
}

/**
 * `files` holds the generated files still in the bundle. `profileFilesExpected` is true for a bundle
 * built from an export, which has the identity and instructions files; a folder scan makes neither.
 * `memoryFilePresent` is true when the bundle has any `openbot/MEMORY.md`, also one from the folder.
 */
export function applyRenderedEdits(
  original: RawTransferAgent,
  files: Partial<Record<RenderedKind, string>>,
  { profileFilesExpected, memoryFilePresent }: { profileFilesExpected: boolean; memoryFilePresent: boolean },
): RenderedEdits {
  const record: RawTransferAgent = { ...original };
  const outcomes: RenderedEdits["outcomes"] = {};
  const warnings: string[] = [];
  const hasProfileFiles =
    profileFilesExpected || files.identity !== undefined || files.instructions !== undefined;
  const removed = (path: string, kept: string) =>
    warnings.push(`${path} was removed from the bundle. The original ${kept} kept.`);

  if (files.identity !== undefined) outcomes.identity = applyIdentity(record, files.identity, warnings);
  else if (hasProfileFiles) removed(RENDERED_PATHS.identity, "name and title were");

  if (files.instructions !== undefined) {
    outcomes.instructions = applyInstructions(record, files.instructions, warnings);
  } else if (hasProfileFiles && renderInstructionsMarkdown(original)) {
    removed(RENDERED_PATHS.instructions, "instructions were");
  }

  if (files.memory !== undefined) outcomes.memory = applyMemory(record, files.memory, warnings);
  else if (!memoryFilePresent && buildExportMemoriesMarkdown(original)) {
    removed(RENDERED_PATHS.memory, "memories were");
  }

  return { record, outcomes, warnings };
}
