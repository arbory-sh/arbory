import { randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeflateRaw, crc32 } from "node:zlib";

export interface ZipStreamEntry {
  name: string;
  executable?: boolean;
  /** Whole bytes, or pieces for an entry that is made up while it is written. */
  data: Uint8Array | AsyncIterable<Uint8Array>;
}

export interface StreamZipOptions {
  mtime?: Date;
  signal?: AbortSignal;
  /**
   * Maximum compressed bytes of a single entry kept in memory before spooling to a private
   * temporary file in `os.tmpdir()`. Defaults to 2 MiB. Must be finite and >= 0.
   */
  maxBufferedEntryBytes?: number;
}

const UNIX_ZIP_OS = 3;
const UNIX_EXECUTABLE_ATTRS = (0o100755 << 16) >>> 0;
const ZIP_VERSION = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_DEFLATE = 8;
const MAX_ZIP_UINT16 = 0xffff;
const MAX_ZIP_ENTRIES = MAX_ZIP_UINT16;
const MAX_ZIP_NAME_BYTES = MAX_ZIP_UINT16;
const MAX_ZIP_UINT32 = 0xffffffff;
const FEED_CHUNK_BYTES = 256 * 1024;
const YIELD_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_BUFFERED_ENTRY_BYTES = 2 * 1024 * 1024;

interface SpoolFile {
  path: string;
  handle: fsp.FileHandle;
}

interface CentralDirRecord {
  nameBytes: Uint8Array;
  flag: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  os: number;
  externalAttrs: number;
  localOffset: number;
}

function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted.");
  err.name = "AbortError";
  return err;
}

function toDosTimeDate(mtime: Date): { dosTime: number; dosDate: number } {
  // fflate reads Date with local getters; mirror that exactly.
  const year = Math.max(1980, Math.min(2107, mtime.getFullYear()));
  const dosTime = (mtime.getHours() << 11) | (mtime.getMinutes() << 5) | (mtime.getSeconds() >> 1);
  const dosDate = ((year - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate();
  return { dosTime, dosDate };
}

function hasNonAscii(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! > 127) return true;
  }
  return false;
}

function buildLocalHeader(
  nameBytes: Uint8Array,
  flag: number,
  dosTime: number,
  dosDate: number,
  crc: number,
  compressedSize: number,
  uncompressedSize: number,
): Uint8Array {
  const buf = new Uint8Array(30 + nameBytes.length);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, ZIP_VERSION, true);
  view.setUint16(6, flag, true);
  view.setUint16(8, ZIP_METHOD_DEFLATE, true);
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint32(14, crc >>> 0, true);
  view.setUint32(18, compressedSize >>> 0, true);
  view.setUint32(22, uncompressedSize >>> 0, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true);
  buf.set(nameBytes, 30);
  return buf;
}

function buildCentralDirectory(records: readonly CentralDirRecord[], cdOffset: number): Uint8Array {
  let cdSize = 0;
  for (const rec of records) {
    cdSize += 46 + rec.nameBytes.length;
  }
  if (cdSize > MAX_ZIP_UINT32 || cdOffset + cdSize > MAX_ZIP_UINT32) {
    throw new Error("ZIP archive exceeds 4 GiB limit (ZIP64 is not supported).");
  }
  const buf = new Uint8Array(cdSize + 22);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 0;
  for (const rec of records) {
    const versionMadeBy = (rec.os << 8) | ZIP_VERSION;
    view.setUint32(p, 0x02014b50, true);
    view.setUint16(p + 4, versionMadeBy, true);
    view.setUint16(p + 6, ZIP_VERSION, true);
    view.setUint16(p + 8, rec.flag, true);
    view.setUint16(p + 10, ZIP_METHOD_DEFLATE, true);
    view.setUint16(p + 12, rec.dosTime, true);
    view.setUint16(p + 14, rec.dosDate, true);
    view.setUint32(p + 16, rec.crc >>> 0, true);
    view.setUint32(p + 20, rec.compressedSize >>> 0, true);
    view.setUint32(p + 24, rec.uncompressedSize >>> 0, true);
    view.setUint16(p + 28, rec.nameBytes.length, true);
    view.setUint16(p + 30, 0, true); // extra length
    view.setUint16(p + 32, 0, true); // comment length
    view.setUint16(p + 34, 0, true); // disk number start
    view.setUint16(p + 36, 0, true); // internal file attrs
    view.setUint32(p + 38, rec.externalAttrs >>> 0, true);
    view.setUint32(p + 42, rec.localOffset >>> 0, true);
    buf.set(rec.nameBytes, p + 46);
    p += 46 + rec.nameBytes.length;
  }
  view.setUint32(p, 0x06054b50, true);
  view.setUint16(p + 4, 0, true);
  view.setUint16(p + 6, 0, true);
  view.setUint16(p + 8, records.length, true);
  view.setUint16(p + 10, records.length, true);
  view.setUint32(p + 12, cdSize, true);
  view.setUint32(p + 16, cdOffset >>> 0, true);
  view.setUint16(p + 20, 0, true);
  return buf;
}

function isAsyncIterable(value: Uint8Array | AsyncIterable<Uint8Array>): value is AsyncIterable<Uint8Array> {
  return !(value instanceof Uint8Array);
}

async function writeAll(handle: fsp.FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, null);
    if (bytesWritten <= 0) {
      throw new Error("Short write while spooling compressed ZIP entry.");
    }
    offset += bytesWritten;
  }
}

async function closeAndUnlinkSpool(spool: SpoolFile | null): Promise<void> {
  if (!spool) return;
  await spool.handle.close().catch(() => undefined);
  await fsp.unlink(spool.path).catch(() => undefined);
}

async function* readSpoolInPieces(
  handle: fsp.FileHandle,
  totalSize: number,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array, void, void> {
  let pos = 0;
  while (pos < totalSize) {
    if (signal?.aborted) {
      throw abortErrorOf(signal);
    }
    const toRead = Math.min(YIELD_CHUNK_BYTES, totalSize - pos);
    const buf = new Uint8Array(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, pos);
    if (bytesRead === 0) {
      throw new Error(`Unexpected EOF reading spooled ZIP entry (${pos}/${totalSize} bytes).`);
    }
    pos += bytesRead;
    yield bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead);
  }
}

async function compressEntry(
  data: Uint8Array | AsyncIterable<Uint8Array>,
  signal: AbortSignal | undefined,
  maxBufferedEntryBytes: number,
): Promise<{
  crc: number;
  uncompressedSize: number;
  compressedSize: number;
  compressedChunks: Uint8Array[];
  spool: SpoolFile | null;
}> {
  if (signal?.aborted) {
    throw abortErrorOf(signal);
  }

  const deflate = createDeflateRaw({ level: 6 });
  const compressedChunks: Uint8Array[] = [];
  let compressedSize = 0;
  let uncompressedSize = 0;
  let crc = 0;
  let deflateError: unknown = null;
  let settled = false;
  let deflateEnded = false;
  let spooling = false;
  let pendingSpoolWrites = 0;
  let spoolChain: Promise<void> = Promise.resolve();
  let spool: SpoolFile | null = null;

  let finishOk!: () => void;
  let finishErr!: (err: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    finishOk = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      deflateError = err;
      reject(err);
    };
    deflate.on("data", (chunk: Buffer) => {
      if (settled) return;
      compressedSize += chunk.byteLength;
      if (compressedSize > MAX_ZIP_UINT32) {
        deflate.destroy();
        finishErr(new Error("ZIP entry compressed size exceeds 4 GiB limit (ZIP64 is not supported)."));
        return;
      }
      if (!spooling && compressedSize <= maxBufferedEntryBytes) {
        compressedChunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        return;
      }

      spooling = true;
      deflate.pause();
      pendingSpoolWrites++;
      const part = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      spoolChain = spoolChain
        .then(async () => {
          if (settled) return;
          if (!spool) {
            const path = join(tmpdir(), `arbory-zip-${randomBytes(16).toString("hex")}.tmp`);
            const handle = await fsp.open(path, "wx+", 0o600);
            spool = { path, handle };
            for (const buffered of compressedChunks) {
              if (settled) return;
              await writeAll(handle, buffered);
            }
            compressedChunks.length = 0;
          }
          if (settled) return;
          await writeAll(spool.handle, part);
        })
        .then(
          () => {
            pendingSpoolWrites--;
            if (!settled && pendingSpoolWrites === 0) {
              if (deflateEnded) {
                finishOk();
              } else if (!deflate.destroyed) {
                deflate.resume();
              }
            }
          },
          (err) => {
            pendingSpoolWrites--;
            deflate.destroy();
            finishErr(err);
          },
        );
    });
    deflate.on("error", finishErr);
    deflate.on("end", () => {
      deflateEnded = true;
      if (!settled && pendingSpoolWrites === 0) {
        finishOk();
      }
    });
  });
  // Guard against unhandled rejection if feeding throws before awaiting `done`.
  done.catch(() => undefined);

  const onAbort = () => {
    deflate.destroy(abortErrorOf(signal!));
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const writeChunk = async (chunk: Uint8Array): Promise<void> => {
    if (signal?.aborted) throw abortErrorOf(signal);
    if (deflateError !== null) throw deflateError;
    if (chunk.byteLength === 0) return;
    uncompressedSize += chunk.byteLength;
    if (uncompressedSize > MAX_ZIP_UINT32) {
      throw new Error("ZIP entry exceeds 4 GiB limit (ZIP64 is not supported).");
    }
    crc = crc32(chunk, crc);
    const ok = deflate.write(chunk);
    if (!ok && !settled) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          deflate.off("drain", onDrain);
          deflate.off("error", onErr);
          deflate.off("close", onClose);
        };
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onErr = (err: unknown) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          resolve();
        };
        deflate.once("drain", onDrain);
        deflate.once("error", onErr);
        deflate.once("close", onClose);
      });
    }
    if (signal?.aborted) throw abortErrorOf(signal);
    if (deflateError !== null) throw deflateError;
  };

  let dataIter: AsyncIterator<Uint8Array> | null = null;
  let dataDone = false;
  let succeeded = false;
  try {
    if (isAsyncIterable(data)) {
      dataIter = data[Symbol.asyncIterator]();
      for (;;) {
        if (signal?.aborted) throw abortErrorOf(signal);
        const step = await dataIter.next();
        if (step.done) {
          dataDone = true;
          break;
        }
        await writeChunk(step.value);
      }
    } else {
      for (let off = 0; off < data.byteLength; off += FEED_CHUNK_BYTES) {
        await writeChunk(data.subarray(off, Math.min(data.byteLength, off + FEED_CHUNK_BYTES)));
      }
      dataDone = true;
    }
    deflate.end();
    await done;
    if (signal?.aborted) throw abortErrorOf(signal);
    succeeded = true;
    return { crc: crc >>> 0, uncompressedSize, compressedSize, compressedChunks, spool };
  } catch (err) {
    settled = true;
    deflate.destroy();
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!succeeded) {
      settled = true;
      await spoolChain.catch(() => undefined);
      await closeAndUnlinkSpool(spool);
      spool = null;
    }
    if (dataIter && !dataDone) {
      await dataIter.return?.();
    }
  }
}

function* yieldInPieces(chunks: readonly Uint8Array[]): Generator<Uint8Array, void, void> {
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;

  const flush = (): Uint8Array => {
    if (pending.length === 1) {
      const only = pending[0]!;
      pending = [];
      pendingBytes = 0;
      return only;
    }
    const merged = new Uint8Array(pendingBytes);
    let pos = 0;
    for (const part of pending) {
      merged.set(part, pos);
      pos += part.byteLength;
    }
    pending = [];
    pendingBytes = 0;
    return merged;
  };

  for (const chunk of chunks) {
    if (chunk.byteLength === 0) continue;
    let offset = 0;
    while (offset < chunk.byteLength) {
      const room = YIELD_CHUNK_BYTES - pendingBytes;
      const take = Math.min(room, chunk.byteLength - offset);
      const slice =
        take === chunk.byteLength && offset === 0 ? chunk : chunk.subarray(offset, offset + take);
      pending.push(slice);
      pendingBytes += take;
      offset += take;
      if (pendingBytes >= YIELD_CHUNK_BYTES) {
        yield flush();
      }
    }
  }
  if (pendingBytes > 0) {
    yield flush();
  }
}

/**
 * Streams a ZIP archive entry by entry using raw DEFLATE level 6 off the main thread.
 * Sizes and CRC-32 are written into each local header (no data descriptors). Compressed bytes
 * for an entry stay in memory up to `maxBufferedEntryBytes` (default 2 MiB) and spool to a
 * private temp file beyond that.
 */
export async function* streamZip(
  entries: AsyncIterable<ZipStreamEntry>,
  options: StreamZipOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
  const signal = options.signal;
  if (signal?.aborted) {
    throw abortErrorOf(signal);
  }
  const rawMaxBuffered = options.maxBufferedEntryBytes ?? DEFAULT_MAX_BUFFERED_ENTRY_BYTES;
  if (!Number.isFinite(rawMaxBuffered) || rawMaxBuffered < 0) {
    throw new Error("maxBufferedEntryBytes must be a finite number >= 0.");
  }
  const maxBufferedEntryBytes = Math.floor(rawMaxBuffered);

  const encoder = new TextEncoder();
  const { dosTime, dosDate } = toDosTimeDate(options.mtime ?? new Date());
  const seenNames = new Set<string>();
  const records: CentralDirRecord[] = [];
  let offset = 0;

  let activeSpool: SpoolFile | null = null;
  const releaseSpool = async () => {
    const spool = activeSpool;
    activeSpool = null;
    await closeAndUnlinkSpool(spool);
  };

  const iter = entries[Symbol.asyncIterator]();
  let sourceDone = false;
  try {
    for (;;) {
      if (signal?.aborted) {
        throw abortErrorOf(signal);
      }
      const step = await iter.next();
      if (step.done) {
        sourceDone = true;
        break;
      }
      if (signal?.aborted) {
        throw abortErrorOf(signal);
      }

      const entry = step.value;
      if (records.length >= MAX_ZIP_ENTRIES) {
        throw new Error(`ZIP archive exceeds ${MAX_ZIP_ENTRIES}-entry limit (ZIP64 is not supported).`);
      }
      const nameBytes = encoder.encode(entry.name);
      if (nameBytes.byteLength > MAX_ZIP_NAME_BYTES) {
        throw new Error(
          `ZIP entry name exceeds ${MAX_ZIP_NAME_BYTES}-byte limit (${nameBytes.byteLength} UTF-8 bytes).`,
        );
      }
      if (seenNames.has(entry.name)) {
        throw new Error(`Duplicate ZIP entry name: ${entry.name}`);
      }
      seenNames.add(entry.name);

      const flag = hasNonAscii(nameBytes) ? ZIP_FLAG_UTF8 : 0;
      const os = entry.executable ? UNIX_ZIP_OS : 0;
      const externalAttrs = entry.executable ? UNIX_EXECUTABLE_ATTRS : 0;

      const compressed = await compressEntry(entry.data, signal, maxBufferedEntryBytes);
      activeSpool = compressed.spool;
      try {
        const header = buildLocalHeader(
          nameBytes,
          flag,
          dosTime,
          dosDate,
          compressed.crc,
          compressed.compressedSize,
          compressed.uncompressedSize,
        );
        const nextOffset = offset + header.byteLength + compressed.compressedSize;
        if (nextOffset > MAX_ZIP_UINT32) {
          throw new Error("ZIP archive exceeds 4 GiB limit (ZIP64 is not supported).");
        }

        records.push({
          nameBytes,
          flag,
          dosTime,
          dosDate,
          crc: compressed.crc,
          compressedSize: compressed.compressedSize,
          uncompressedSize: compressed.uncompressedSize,
          os,
          externalAttrs,
          localOffset: offset,
        });

        yield header;
        if (compressed.spool) {
          for await (const piece of readSpoolInPieces(compressed.spool.handle, compressed.compressedSize, signal)) {
            if (signal?.aborted) {
              throw abortErrorOf(signal);
            }
            yield piece;
          }
        } else {
          for (const piece of yieldInPieces(compressed.compressedChunks)) {
            if (signal?.aborted) {
              throw abortErrorOf(signal);
            }
            yield piece;
          }
        }
        offset = nextOffset;
      } finally {
        await releaseSpool();
      }
    }

    if (signal?.aborted) {
      throw abortErrorOf(signal);
    }
    const cd = buildCentralDirectory(records, offset);
    yield cd;
  } finally {
    await releaseSpool();
    if (!sourceDone) {
      await iter.return?.();
    }
  }
}
