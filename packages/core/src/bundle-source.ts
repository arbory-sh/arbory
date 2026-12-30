import { setImmediate } from "node:timers/promises";
import { sha256Hex } from "./hash.js";
import type { BundleFileEntry, BundleManifest, BundlePayload } from "./types.js";

export const DEFAULT_READ_AHEAD_BYTES = 8 * 1024 * 1024;

/** A bundle whose files are read when they are needed. The same file can be asked for twice. */
export interface BundleSource {
  manifest: BundleManifest;
  read(file: BundleFileEntry, signal?: AbortSignal): Promise<Uint8Array> | Uint8Array;
}

export interface BundleReadOptions {
  signal?: AbortSignal;
  /** Reads that run at once (default 1). For a source with latency, such as object storage. */
  concurrency?: number;
  /** The most bytes that are read ahead (default 8 MiB). One larger file passes alone. */
  readAheadBytes?: number;
}

export type FileRequest =
  | { read: BundleFileEntry }
  | { expect: readonly BundleFileEntry[] }
  /** The planner did a piece of long work; an asynchronous runner lets other work of the process run. */
  | { pause: true };
export type FilePlanner<T> = Generator<FileRequest, T, Uint8Array | undefined>;

/** Adapts an in-memory BundlePayload into a BundleSource. */
export function bundleSourceOf(bundle: BundlePayload): BundleSource {
  return {
    manifest: bundle.manifest,
    read(file, signal) {
      if (signal?.aborted) {
        return Promise.reject(abortErrorOf(signal));
      }
      const bytes = bundle.blobs.get(file.bundle_path);
      if (!bytes) {
        return Promise.reject(new Error(`Missing blob for declared file: ${file.bundle_path}`));
      }
      return bytes;
    },
  };
}

function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted.");
  err.name = "AbortError";
  return err;
}

type ReadOutcome = { ok: true; bytes: Uint8Array } | { ok: false; error: unknown };

interface PendingRead {
  entry: BundleFileEntry;
  promise: Promise<ReadOutcome>;
  /** Whether a caller is already consuming this slot (so reserved bytes were released). */
  released: boolean;
}

/**
 * Reads files from a BundleSource with bounded read-ahead, byte length + SHA-256 verification
 * on every read, and clean abort/close handling.
 */
export class BundleReader {
  readonly manifest: BundleManifest;
  private readonly source: BundleSource;
  private readonly concurrency: number;
  private readonly readAheadBytes: number;
  private readonly controller = new AbortController();
  private readonly externalSignal?: AbortSignal;
  private readonly onExternalAbort: () => void;

  private readonly pending = new Map<string, PendingRead>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private expectedQueue: BundleFileEntry[] = [];
  private expectedHead = 0;
  private expectedIndex = new Map<string, number>();
  private expectedRemoved = new Set<number>();
  private reservedBytes = 0;
  private closed = false;

  constructor(source: BundleSource, options: BundleReadOptions = {}) {
    this.source = source;
    this.manifest = source.manifest;
    const rawConcurrency = options.concurrency ?? 1;
    this.concurrency = Number.isFinite(rawConcurrency) && rawConcurrency >= 1 ? Math.floor(rawConcurrency) : 1;
    const rawAhead = options.readAheadBytes ?? DEFAULT_READ_AHEAD_BYTES;
    this.readAheadBytes = Number.isFinite(rawAhead) && rawAhead >= 0 ? Math.floor(rawAhead) : DEFAULT_READ_AHEAD_BYTES;
    this.externalSignal = options.signal;

    this.onExternalAbort = () => {
      this.abortInternal(this.externalSignal?.reason);
    };
    if (this.externalSignal) {
      if (this.externalSignal.aborted) {
        this.abortInternal(this.externalSignal.reason);
      } else {
        this.externalSignal.addEventListener("abort", this.onExternalAbort, { once: true });
      }
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * Declares the files that will be asked for next, in order. Starts read-ahead within
   * `concurrency` and `readAheadBytes`. Files larger than `readAheadBytes` are not prefetched
   * so they pass alone when requested.
   */
  expect(entries: readonly BundleFileEntry[]): void {
    if (this.closed || this.controller.signal.aborted) return;

    const wanted = new Set<string>();
    const deduped: BundleFileEntry[] = [];
    for (const entry of entries) {
      if (wanted.has(entry.bundle_path)) continue;
      wanted.add(entry.bundle_path);
      deduped.push(entry);
    }

    // Drop any prefetched slots that are no longer wanted (their promises are already guarded).
    for (const [path, slot] of this.pending) {
      if (!wanted.has(path)) {
        this.releaseSlot(path, slot);
      }
    }

    this.expectedQueue = deduped.filter((entry) => !this.pending.has(entry.bundle_path));
    this.expectedHead = 0;
    this.expectedIndex = new Map();
    this.expectedRemoved = new Set();
    for (let i = 0; i < this.expectedQueue.length; i++) {
      this.expectedIndex.set(this.expectedQueue[i]!.bundle_path, i);
    }
    this.pump();
  }

  /** Reads and verifies one bundle entry against its manifest byte length and SHA-256. */
  async read(entry: BundleFileEntry): Promise<Uint8Array> {
    if (this.closed || this.controller.signal.aborted) {
      throw abortErrorOf(this.controller.signal);
    }

    let slot = this.pending.get(entry.bundle_path);
    if (!slot) {
      const qIdx = this.expectedIndex.get(entry.bundle_path);
      if (qIdx !== undefined) {
        this.expectedIndex.delete(entry.bundle_path);
        this.expectedRemoved.add(qIdx);
      }
      slot = this.startSlot(entry);
    }

    const outcome = await slot.promise;
    this.releaseSlot(entry.bundle_path, slot);

    if (this.closed || this.controller.signal.aborted) {
      throw abortErrorOf(this.controller.signal);
    }
    if (!outcome.ok) {
      throw outcome.error;
    }

    this.pump();
    return outcome.bytes;
  }

  /** Waits one full turn of the event loop, then throws the abort error if closed or aborted. */
  async pause(): Promise<void> {
    if (this.closed || this.controller.signal.aborted) {
      throw abortErrorOf(this.controller.signal);
    }
    await setImmediate();
    if (this.closed || this.controller.signal.aborted) {
      throw abortErrorOf(this.controller.signal);
    }
  }

  /** Aborts any reads in flight and waits for them to settle. */
  async close(): Promise<void> {
    this.abortInternal(new Error("BundleReader closed."));
    if (this.externalSignal) {
      this.externalSignal.removeEventListener("abort", this.onExternalAbort);
    }
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private abortInternal(reason: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.expectedQueue = [];
    this.expectedHead = 0;
    this.expectedIndex.clear();
    this.expectedRemoved.clear();
    this.pending.clear();
    this.reservedBytes = 0;
    if (!this.controller.signal.aborted) {
      this.controller.abort(reason);
    }
  }

  private releaseSlot(path: string, slot: PendingRead): void {
    if (!slot.released) {
      slot.released = true;
      this.reservedBytes = Math.max(0, this.reservedBytes - slot.entry.bytes);
    }
    if (this.pending.get(path) === slot) {
      this.pending.delete(path);
    }
  }

  private pump(): void {
    if (this.closed || this.controller.signal.aborted) return;
    while (this.inFlight.size < this.concurrency && this.expectedHead < this.expectedQueue.length) {
      if (this.expectedRemoved.has(this.expectedHead)) {
        this.expectedRemoved.delete(this.expectedHead);
        this.expectedHead++;
        continue;
      }
      const next = this.expectedQueue[this.expectedHead]!;
      // Do not prefetch files larger than readAheadBytes: they pass alone when requested.
      if (next.bytes > this.readAheadBytes || this.reservedBytes + next.bytes > this.readAheadBytes) {
        break;
      }
      this.expectedHead++;
      this.expectedIndex.delete(next.bundle_path);
      if (!this.pending.has(next.bundle_path)) {
        this.startSlot(next);
      }
    }
  }

  private startSlot(entry: BundleFileEntry): PendingRead {
    const slot: PendingRead = {
      entry,
      released: false,
      promise: Promise.resolve({ ok: false, error: new Error("Unstarted read.") }),
    };
    this.reservedBytes += entry.bytes;
    this.pending.set(entry.bundle_path, slot);

    const run = async (): Promise<ReadOutcome> => {
      try {
        const raw = await this.source.read(entry, this.controller.signal);
        if (this.controller.signal.aborted) {
          return { ok: false, error: abortErrorOf(this.controller.signal) };
        }
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        if (bytes.byteLength !== entry.bytes) {
          return {
            ok: false,
            error: new Error(
              `Byte size mismatch for ${entry.bundle_path}: manifest=${entry.bytes}, actual=${bytes.byteLength}`,
            ),
          };
        }
        const actualSha = sha256Hex(bytes);
        if (actualSha !== entry.sha256) {
          return {
            ok: false,
            error: new Error(
              `SHA-256 mismatch for ${entry.bundle_path}: manifest=${entry.sha256}, actual=${actualSha}`,
            ),
          };
        }
        return { ok: true, bytes };
      } catch (error) {
        return { ok: false, error };
      }
    };

    const promise = run();
    // Attach tracking and prevent unhandled rejections even if a prefetched slot is dropped.
    const tracked = promise.finally(() => {
      this.inFlight.delete(tracked);
    });
    this.inFlight.add(tracked);
    slot.promise = tracked;
    return slot;
  }
}

/** Runs a synchronous FilePlanner generator against an in-memory BundlePayload. */
export function runPlannerSync<T>(planner: FilePlanner<T>, bundle: BundlePayload): T {
  let step = planner.next();
  try {
    while (!step.done) {
      const req = step.value;
      if ("read" in req) {
        const bytes = bundle.blobs.get(req.read.bundle_path);
        if (!bytes) {
          throw new Error(`Missing blob for declared file: ${req.read.bundle_path}`);
        }
        step = planner.next(bytes);
      } else {
        step = planner.next(undefined);
      }
    }
    return step.value;
  } finally {
    if (!step.done) {
      planner.return?.(undefined as T);
    }
  }
}

/** Runs a FilePlanner generator asynchronously against a BundleReader. */
export async function runPlanner<T>(planner: FilePlanner<T>, reader: BundleReader): Promise<T> {
  let step = planner.next();
  try {
    while (!step.done) {
      const req = step.value;
      if ("read" in req) {
        const bytes = await reader.read(req.read);
        step = planner.next(bytes);
      } else if ("expect" in req) {
        reader.expect(req.expect);
        step = planner.next(undefined);
      } else {
        await reader.pause();
        step = planner.next(undefined);
      }
    }
    return step.value;
  } finally {
    if (!step.done) {
      planner.return?.(undefined as T);
    }
  }
}
