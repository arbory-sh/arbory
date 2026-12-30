/**
 * Names that a disk treats as one.
 *
 * A disk can hold `MEMORY.md` and `memory.md` as one file (the default on macOS and Windows, and a
 * choice on Linux), and can hold `é` written as one code point and as two code points as one name. A
 * writer that puts several named files in a folder must find these names BEFORE it writes, or the
 * second file silently replaces the first.
 *
 * The check has two steps, so that a disk that tells the names apart pays nothing:
 * 1. Names are grouped by a folded key (case and Unicode form removed). Only a group with more than one
 *    name is a candidate. Without such a group nothing is asked of the disk.
 * 2. The disk itself is asked about a candidate group, with a probe in a new temporary folder inside the
 *    target (or its nearest existing parent). The probe folder is always removed. When the probe cannot
 *    run, the names in the group are treated as colliding.
 *
 * The operating system is never used to guess: a Mac can have a disk that tells case apart, and Linux
 * can mount one that does not.
 */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/**
 * Tells which of `names` (relative paths with `/`, all in one candidate group) the disk treats as one.
 * Returns a partition of `names`: each inner list is a set of names that are one name for the disk.
 * `dir` is the folder that the files are going to be written into. `within` is the folder that must
 * hold every file the check makes: the target of the whole write. Only tests pass their own check.
 */
export type DiskNameCheck = (dir: string, names: readonly string[], within?: string) => readonly (readonly string[])[];

export interface NameClash {
  /** Names that are one name for the disk, in the order that they were given. */
  names: string[];
  /** Why they are one name, as a short phrase: "differ only in upper and lower case", and so on. */
  why: string;
}

const segmentKey = (segment: string): string => segment.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");

/** A key that is equal for names that a disk MAY treat as one. Wider than any real disk on purpose. */
export function foldPath(path: string): string {
  return path.split("/").map(segmentKey).join("/");
}

function whyOneName(names: readonly string[], fileAgainstFolder: boolean): string {
  if (fileAgainstFolder) return "one is a file and the other is a folder with the same name";
  const nfc = new Set(names.map((n) => n.normalize("NFC")));
  if (nfc.size === 1) return "are the same characters in two Unicode forms";
  const lower = new Set(names.map((n) => n.normalize("NFC").toLowerCase()));
  if (lower.size === 1) return "differ only in upper and lower case";
  return "are one name for this disk (case or Unicode form)";
}

/** The nearest folder at or above `dir` that exists. */
function nearestExisting(dir: string): string {
  let current = resolve(dir);
  for (;;) {
    try {
      lstatSync(current);
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * The check that asks the disk. Each name is written, in a new temporary folder, with an exclusive
 * create. A name that finds a file or folder that another name made is one name with it. The
 * temporary folder is removed whatever happens. When the probe fails for any other reason, this
 * function throws, and the caller treats the names as colliding.
 */
export const probeDiskNames: DiskNameCheck = (dir, names, within = dir) => {
  const base = nearestExisting(dir);
  // The probe place is checked before it is made: a link that leads out of the target must not
  // carry the probe, and the probe writes nothing there.
  const realBase = realpathSync(base);
  const realWithin = realpathSync(nearestExisting(within));
  if (realBase !== realWithin && !realBase.startsWith(realWithin + sep)) {
    throw Object.assign(new Error(`The place for the name check is outside the target: ${dir}`), { code: "EOUTSIDE" });
  }
  const probe = mkdtempSync(join(base, ".arbory-probe-"));
  try {
    const parent = names.map((_, i) => i);
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
    const union = (a: number, b: number): void => {
      parent[find(a)] = find(b);
    };
    names.forEach((name, i) => {
      const abs = join(probe, ...name.split("/"));
      try {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, String(i), { flag: "wx" });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          // A file that another name made: its content says which.
          try {
            const owner = Number(readFileSync(abs, "utf8"));
            if (Number.isInteger(owner) && owner >= 0 && owner < i) return void union(i, owner);
          } catch {
            // It is a folder, or it cannot be read: it collides with the names before it.
          }
        } else if (code !== "ENOTDIR" && code !== "EISDIR") {
          throw err;
        }
        for (let j = 0; j < i; j++) union(i, j);
      }
    });
    const classes = new Map<number, string[]>();
    names.forEach((name, i) => {
      const root = find(i);
      classes.set(root, [...(classes.get(root) ?? []), name]);
    });
    return [...classes.values()];
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
};

/**
 * The groups of `names` that the disk at `dir` treats as one name. Names are relative paths with `/`.
 * An empty list means that no two names collide. `check` is for tests.
 */
export function findNameClashes(
  names: readonly string[],
  dir: string,
  check: DiskNameCheck = probeDiskNames,
  within: string = dir,
  /**
   * Whether names that meet in a link or a hard link inside `dir` count as one. A writer that writes
   * several files in place needs that: a second write through a link would replace the first text. A
   * pass that decides only what the DISK treats as one name (case, Unicode form, file against folder)
   * passes `false`: links between two names are no clash for it.
   */
  linksCount: boolean = true,
): NameClash[] {
  const unique = [...new Set(names)];
  if (unique.length < 2) return [];

  // Step 1: candidates, by the folded key, and by a folded name that is the folder of another name.
  const parent = unique.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const union = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };
  const byKey = new Map<string, number>();
  const folded = unique.map(foldPath);
  folded.forEach((key, i) => {
    const seen = byKey.get(key);
    if (seen === undefined) byKey.set(key, i);
    else union(i, seen);
  });
  const exactFolder = new Set<number>();
  unique.forEach((name, i) => {
    const segments = folded[i]!.split("/");
    for (let cut = 1; cut < segments.length; cut++) {
      const owner = byKey.get(segments.slice(0, cut).join("/"));
      if (owner === undefined) continue;
      union(i, owner);
      // The same name as a file and as a folder fails on every disk, so no probe is needed for it.
      if (unique[owner] === name.split("/").slice(0, cut).join("/")) {
        exactFolder.add(i);
        exactFolder.add(owner);
      }
    }
  });
  const groups = new Map<number, number[]>();
  for (let i = 0; i < unique.length; i++) {
    const root = find(i);
    let group = groups.get(root);
    if (!group) {
      group = [];
      groups.set(root, group);
    }
    group.push(i);
  }

  const clashes: NameClash[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const groupNames = members.map((i) => unique[i]!);
    const definite = members.some((i) => exactFolder.has(i));
    let partition: readonly (readonly string[])[];
    let failure: string | null = null;
    if (definite) {
      partition = [groupNames];
    } else {
      try {
        partition = check(dir, groupNames, within);
      } catch (err) {
        // The probe could not run (a read-only or full disk, a link out of the target, and so on): the
        // names are treated as colliding, and the reason is not guessed.
        partition = [groupNames];
        failure = String((err as NodeJS.ErrnoException).code ?? "error");
      }
    }
    for (const part of partition) {
      if (part.length < 2) continue;
      const partSet = new Set(part);
      const ordered = groupNames.filter((n) => partSet.has(n));
      clashes.push({
        names: ordered,
        why:
          failure !== null
            ? `this disk could not be asked (${failure}), so the names are treated as one file to be safe`
            : whyOneName(ordered, definite),
      });
    }
  }
  return linksCount ? mergeLinkedNames(clashes, unique, dir) : clashes;
}

const LINK_WHY = "reach the same file through a link";

/**
 * The file that a write to `rel` under `root` reaches: the file itself when it is there (a link and a
 * hard link lead to it), and the real folder plus the rest of the name when it is not there yet.
 */
function reachOf(root: string, rel: string, realRoot: string): string {
  let real = realRoot;
  const segments = rel.split("/");
  for (let i = 0; i < segments.length; i++) {
    const next = join(real, segments[i]!);
    let st;
    try {
      st = lstatSync(next);
    } catch {
      return `path:${join(real, ...segments.slice(i))}`;
    }
    if (st.isSymbolicLink()) {
      try {
        real = realpathSync(next);
      } catch {
        return `path:${join(next, ...segments.slice(i + 1))}`;
      }
    } else {
      real = next;
    }
  }
  try {
    const st = statSync(real, { bigint: true });
    if (st.ino !== 0n && st.isFile()) return `file:${st.dev}:${st.ino}`;
  } catch {
    // Not a readable file: the real path is the identity.
  }
  return `path:${real}`;
}

/**
 * Adds the names that meet in a link or a hard link inside `dir`. Nothing is read when `dir` is not
 * there yet: a new folder holds no link.
 */
function mergeLinkedNames(clashes: NameClash[], names: readonly string[], dir: string): NameClash[] {
  let realRoot: string;
  try {
    realRoot = realpathSync(dir);
  } catch {
    return clashes;
  }
  const byReach = new Map<string, string[]>();
  for (const name of names) {
    const key = reachOf(dir, name, realRoot);
    byReach.set(key, [...(byReach.get(key) ?? []), name]);
  }
  const linked = [...byReach.values()].filter((group) => group.length > 1);
  if (linked.length === 0) return clashes;

  const all = [...clashes.map((c) => c.names), ...linked];
  const parent = names.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const index = new Map(names.map((n, i) => [n, i] as const));
  for (const group of all) for (const n of group.slice(1)) parent[find(index.get(n)!)] = find(index.get(group[0]!)!);
  const merged = new Map<number, { names: string[]; whys: string[] }>();
  const add = (group: readonly string[], why: string) => {
    const root = find(index.get(group[0]!)!);
    const entry = merged.get(root) ?? { names: [], whys: [] };
    for (const n of group) if (!entry.names.includes(n)) entry.names.push(n);
    if (!entry.whys.includes(why)) entry.whys.push(why);
    merged.set(root, entry);
  };
  for (const c of clashes) add(c.names, c.why);
  for (const group of linked) {
    // Names that one clash holds already (the disk treats them as one file) are not told twice.
    if (clashes.some((c) => group.every((n) => c.names.includes(n)))) continue;
    add(group, LINK_WHY);
  }
  return [...merged.values()].map((m) => ({
    names: names.filter((n) => m.names.includes(n)),
    why: m.whys.join("; "),
  }));
}

/** The lines that tell a person which names collide. */
export function describeNameClashes(clashes: readonly NameClash[]): string[] {
  return clashes.map((c) => `${c.names.map((n) => `"${n}"`).join(", ")}: ${c.why}`);
}

/**
 * Thrown by a writer that has found names that the disk treats as one, before it wrote anything.
 */
export class NameClashError extends Error {
  constructor(
    readonly clashes: readonly NameClash[],
    message: string,
  ) {
    super(message);
    this.name = "NameClashError";
  }
}

// ---------------------------------------------------------------- what is on the disk now

/** Lists of folders, kept for one run so that a folder is read once. */
export type DirectoryListings = Map<string, string[] | null>;

function listing(dir: string, cache: DirectoryListings): string[] | null {
  if (cache.has(dir)) return cache.get(dir)!;
  let names: string[] | null;
  try {
    names = readdirSync(dir);
  } catch {
    names = null;
  }
  cache.set(dir, names);
  return names;
}

const sameName = (a: string, b: string): boolean => a.normalize("NFC") === b.normalize("NFC");

/**
 * The path under `root` as the disk lists it now. `null` when nothing is there. For a path that is
 * there under the name that was asked for, the answer is that path. For a path that is only there
 * under another case (a disk that ignores case), the answer has the names that the disk holds.
 * A Unicode form that differs is not another name: the asked name is kept for it.
 */
export function nameOnDisk(root: string, relPath: string, cache: DirectoryListings = new Map()): string | null {
  let dir = resolve(root);
  const found: string[] = [];
  for (const segment of relPath.split("/")) {
    const names = listing(dir, cache);
    if (!names) return null;
    const exact = names.find((n) => sameName(n, segment));
    if (exact !== undefined) {
      found.push(segment);
      dir = join(dir, exact);
      continue;
    }
    const key = segmentKey(segment);
    const other = names.find((n) => segmentKey(n) === key);
    if (other === undefined) return null;
    found.push(other);
    dir = join(dir, other);
  }
  return found.join("/");
}

/** The record of files that one run has written: a planned file must not land on one of them. */
export class WriteLedger {
  private readonly written = new Map<string, string>();

  /**
   * `followLinks` is true for a writer that writes in place, which a link leads to the file behind it.
   * A writer that replaces the file by name (a temporary file, then a rename) replaces the link itself:
   * it passes `false`, and a link is its own file.
   */
  constructor(private readonly followLinks: boolean = true) {}

  /** The file that a write to `abs` reaches: a link is followed, as the write follows it. */
  private identity(abs: string): string | null {
    try {
      const st = this.followLinks ? statSync(abs, { bigint: true }) : lstatSync(abs, { bigint: true });
      return st.ino === 0n ? null : `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  }

  /** The name under which this run wrote the file that `abs` is now, or null when it is another file. */
  earlierName(abs: string): string | null {
    const id = this.identity(abs);
    return id === null ? null : (this.written.get(id) ?? null);
  }

  /** Records a file that was just written. */
  record(abs: string, name: string): void {
    const id = this.identity(abs);
    if (id !== null) this.written.set(id, name);
  }
}
