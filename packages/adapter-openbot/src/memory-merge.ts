/**
 * Merges the memories of an OpenBot export, the live list of the OpenBot connection and the last
 * stored result of one agent. Pure: the same input gives the same output, and nothing here has a
 * time of its own.
 *
 * OpenBot masks emails and secrets in the live list, so a masked text never replaces an exact one.
 * The list cannot say whether a missing memory was edited, archived or deleted, so nothing is ever
 * removed because of it: the text is kept as an archived memory.
 */

export type MemoryInclusion = "essential" | "searchable";

export interface StoredMemory {
  text: string;
  inclusion?: MemoryInclusion;
  /** The text came from the connection with a part that OpenBot masked. */
  hidden_by_openbot?: true;
}

export interface MemorySet {
  memories: StoredMemory[];
  archived: string[];
}

export interface ExportMemorySet extends MemorySet {
  exportedAt: string | null;
}

export interface PreviousMemorySet extends MemorySet {
  /** When the export that the stored result was built on was made. */
  exportedAt: string | null;
  /** When the live list was last read into the stored result, or when that result was made. */
  readAt: string | null;
}

/** Counted against the export, or against the stored result when there is no export. */
export interface MemoryMergeReport {
  /** Active memories that the reference does not have. */
  added: number;
  /** Active memories that are only known with a part masked by OpenBot. */
  hidden: number;
  /** Active memories of the reference that are kept as archived ones. */
  missing: number;
  /** Archived memories of the reference that are active again. */
  revived: number;
}

export interface MemoryMergeResult extends MemorySet {
  report: MemoryMergeReport;
}

const MARK = /\[redacted(?:-email|-unscanned)?\]|\[too deep\]/g;

export const hasOpenBotMask = (text: string): boolean => new RegExp(MARK.source).test(text);

const stripSpace = (text: string): string => text.replace(/\s+/g, "");

/** A JSON text as OpenBot writes it again when it masks a part of it. */
function compactJson(text: string): string | null {
  if (!/^\s*[{[]/.test(text)) return null;
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Whether `text` is `masked` with something in place of every mark. Spaces are not compared, because
 * OpenBot writes a JSON text without them. A plain walk, so that no text can make it slow.
 */
function fitsAround(masked: string, text: string): boolean {
  const marks = masked.match(MARK) ?? [];
  if (marks.length === 0) return false;
  const parts = masked.split(MARK).map(stripSpace);
  const whole = stripSpace(text);
  // What OpenBot could not read begins a JSON value, and nothing else.
  const mayStart = (mark: number, at: number) =>
    marks[mark] !== "[redacted-unscanned]" || whole[at] === "{" || whole[at] === "[";

  if (!whole.startsWith(parts[0]!) || !mayStart(0, parts[0]!.length)) return false;
  let at = parts[0]!.length;
  for (let i = 1; i < parts.length - 1; i++) {
    let found = whole.indexOf(parts[i]!, at + 1);
    while (found >= 0 && !mayStart(i, found + parts[i]!.length)) found = whole.indexOf(parts[i]!, found + 1);
    if (found < 0) return false;
    at = found + parts[i]!.length;
  }
  const last = parts.at(-1)!;
  return whole.length - last.length >= at + 1 && whole.endsWith(last);
}

function couldBeMasked(masked: string, text: string): boolean {
  if (fitsAround(masked, text)) return true;
  const compact = compactJson(text);
  return compact !== null && fitsAround(masked, compact);
}

interface Item {
  text: string;
  inclusion?: MemoryInclusion;
  hidden: boolean;
  archived: boolean;
}

/** The entries of `items` that are not among `others`, counting repeats. */
function notIn(items: readonly Item[], others: readonly Item[]): Item[] {
  const left = new Map<string, number>();
  for (const { text } of others) left.set(text, (left.get(text) ?? 0) + 1);
  return items.filter(({ text }) => {
    const count = left.get(text) ?? 0;
    if (count > 0) left.set(text, count - 1);
    return count === 0;
  });
}

function itemsOf(set: MemorySet): Item[] {
  return [
    ...set.memories.map((memory) => ({
      text: memory.text,
      ...(memory.inclusion ? { inclusion: memory.inclusion } : {}),
      hidden: memory.hidden_by_openbot === true,
      archived: false,
    })),
    ...set.archived.map((text) => ({ text, hidden: false, archived: true })),
  ];
}

/** Whether the export was made after the stored result was read. Without a time it cannot say. */
function isNewer(exported: ExportMemorySet, previous: PreviousMemorySet): boolean {
  if (exported.exportedAt === null || exported.exportedAt === previous.exportedAt) return false;
  const stored = previous.readAt ?? previous.exportedAt;
  return stored === null || Date.parse(exported.exportedAt) > Date.parse(stored);
}

/** What is known before the live list is applied, in an order that does not depend on that list. */
function knownItems(exported: ExportMemorySet | null, previous: PreviousMemorySet | null): Item[] {
  if (!previous || (exported && isNewer(exported, previous))) return exported ? itemsOf(exported) : [];
  const fromExport = exported ? itemsOf(exported) : [];
  const inExport = new Map(fromExport.map((item) => [item.text, item]));
  let stored = itemsOf(previous).map((item) => {
    const inclusion = inExport.get(item.text)?.inclusion ?? item.inclusion;
    // An archived memory keeps no flag, so a mask that the export does not have says it.
    const hidden = item.hidden || (item.archived && !inExport.has(item.text) && hasOpenBotMask(item.text));
    return { ...item, hidden, ...(inclusion ? { inclusion } : {}) };
  });
  if (!exported) return stored;

  if (exported.exportedAt === previous.exportedAt) {
    // In the export's order, so that a memory which the stored result lacks, because it was held back
    // as a secret, keeps its place and the next pass gives the same copy.
    const left = [...stored];
    const ordered = fromExport.map((item) => {
      const at = left.findIndex((other) => other.text === item.text);
      return at < 0 ? item : left.splice(at, 1)[0]!;
    });
    return [...ordered, ...left];
  }

  // From an export that the stored result never had. An older export makes nothing active again.
  const extra = notIn(fromExport, stored).map((item) => ({ ...item, archived: true }));
  // The exact text takes the place of a masked one, when it is clear which one it is.
  for (const masked of stored.filter((item) => item.hidden)) {
    const exact = extra.filter((item) => couldBeMasked(masked.text, item.text));
    if (exact.length !== 1) continue;
    if (stored.filter((item) => item.hidden && couldBeMasked(item.text, exact[0]!.text)).length !== 1) continue;
    exact[0]!.archived = masked.archived;
    stored = stored.filter((item) => item !== masked);
  }
  return [...stored, ...extra];
}

/** A largest matching of live texts to stored items, by `fits[live]`. Returns the live one per item. */
function largestMatching(lives: readonly number[], fits: ReadonlyMap<number, readonly number[]>): Map<number, number> {
  const taken = new Map<number, number>();
  const place = (live: number, seen: Set<number>): boolean => {
    for (const item of fits.get(live)!) {
      if (seen.has(item)) continue;
      seen.add(item);
      if (!taken.has(item) || place(taken.get(item)!, seen)) {
        taken.set(item, live);
        return true;
      }
    }
    return false;
  };
  for (const live of lives) place(live, new Set());
  return taken;
}

/** Sets which items are active by the live list, and returns the live texts that are new. */
function applyLiveList(items: Item[], live: readonly string[]): string[] {
  const texts = live.map((text) => text.trim()).filter(Boolean).sort();
  const active = new Set<number>();
  const used = new Set<number>();
  const left: string[] = [];
  // Items that were active are taken first, so that a repeated text changes as little as possible.
  const order = items.map((_, i) => i).sort((a, b) => Number(items[a]!.archived) - Number(items[b]!.archived) || a - b);

  const takeFirst = (fits: (item: Item) => boolean): boolean => {
    const found = order.find((i) => !used.has(i) && fits(items[i]!));
    if (found === undefined) return false;
    used.add(found);
    active.add(found);
    return true;
  };

  const inexact = texts.filter((text) => !takeFirst((item) => item.text === text));
  for (const text of inexact) {
    if (hasOpenBotMask(text) || !takeFirst((item) => compactJson(item.text) === text)) left.push(text);
  }

  const fits = new Map<number, number[]>();
  left.forEach((text, at) => {
    if (!hasOpenBotMask(text)) return;
    const found = order.filter((i) => !used.has(i) && couldBeMasked(text, items[i]!.text));
    if (found.length > 0) fits.set(at, found);
  });

  // Groups of live texts and items that could belong to each other.
  const undecided = new Set<number>();
  const covered = new Set<number>();
  const grouped = new Set<number>();
  for (const first of fits.keys()) {
    if (grouped.has(first)) continue;
    const lives = [first];
    const candidates = new Set<number>();
    grouped.add(first);
    for (const liveAt of lives) {
      for (const item of fits.get(liveAt)!) {
        if (candidates.has(item)) continue;
        candidates.add(item);
        for (const [other, its] of fits) {
          if (!grouped.has(other) && its.includes(item)) {
            grouped.add(other);
            lives.push(other);
          }
        }
      }
    }
    const matching = largestMatching(lives, fits);
    for (const at of matching.values()) covered.add(at);
    // All of them are there, or it is not clear which are: then nothing changes for them.
    for (const item of candidates) (matching.size === candidates.size ? active : undecided).add(item);
  }

  items.forEach((item, i) => {
    if (!undecided.has(i)) item.archived = !active.has(i);
  });
  return left.filter((_, at) => !covered.has(at));
}

export function mergeOpenBotMemories(input: {
  exported: ExportMemorySet | null;
  /** The active memory texts of one agent, or null when the connection gave none. */
  live: readonly string[] | null;
  previous: PreviousMemorySet | null;
}): MemoryMergeResult {
  const { exported, live, previous } = input;
  const items = knownItems(exported, previous);
  const added: Item[] =
    live === null
      ? []
      : applyLiveList(items, live).map((text) => ({ text, hidden: hasOpenBotMask(text), archived: false }));

  const active = [...items.filter((item) => !item.archived), ...added];
  const archived = items.filter((item) => item.archived);
  const memories = active.map((item) => ({
    text: item.text,
    ...(item.inclusion ? { inclusion: item.inclusion } : {}),
    ...(item.hidden ? { hidden_by_openbot: true as const } : {}),
  }));

  const reference: MemorySet | null = exported ?? previous;
  const referenceItems = reference ? itemsOf(reference) : [];
  const among = (list: readonly Item[], archivedOnes: boolean) =>
    list.length - notIn(list, referenceItems.filter((item) => item.archived === archivedOnes)).length;
  return {
    memories,
    archived: archived.map((item) => item.text),
    report: {
      added: notIn(active, referenceItems).length,
      hidden: active.filter((item) => item.hidden).length,
      missing: among(archived, false),
      revived: among(notIn(active, referenceItems.filter((item) => !item.archived)), true),
    },
  };
}
