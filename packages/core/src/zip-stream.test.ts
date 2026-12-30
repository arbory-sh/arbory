import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { streamZip, type ZipStreamEntry } from "./index.js";

const enc = new TextEncoder();

interface ParsedEntryHeader {
  name: string;
  localVersion: number;
  localFlag: number;
  localMethod: number;
  localDosTime: number;
  localDosDate: number;
  localCrc: number;
  localUncompressedSize: number;
  cdVersionMadeBy: number;
  cdVersionNeeded: number;
  cdFlag: number;
  cdMethod: number;
  cdDosTime: number;
  cdDosDate: number;
  cdCrc: number;
  cdUncompressedSize: number;
  cdDisk: number;
  cdInternalAttrs: number;
  cdExternalAttrs: number;
  cdOs: number;
}

function parseHeaders(zip: Uint8Array): ParsedEntryHeader[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  expect(eocd).toBeGreaterThanOrEqual(0);
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const out: ParsedEntryHeader[] = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(p, true)).toBe(0x02014b50);
    const nlen = view.getUint16(p + 28, true);
    const xlen = view.getUint16(p + 30, true);
    const clen = view.getUint16(p + 32, true);
    const relOff = view.getUint32(p + 42, true);
    expect(view.getUint32(relOff, true)).toBe(0x04034b50);
    out.push({
      name: new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nlen)),
      localVersion: view.getUint16(relOff + 4, true),
      localFlag: view.getUint16(relOff + 6, true),
      localMethod: view.getUint16(relOff + 8, true),
      localDosTime: view.getUint16(relOff + 10, true),
      localDosDate: view.getUint16(relOff + 12, true),
      localCrc: view.getUint32(relOff + 14, true),
      localUncompressedSize: view.getUint32(relOff + 22, true),
      cdVersionMadeBy: view.getUint16(p + 4, true),
      cdVersionNeeded: view.getUint16(p + 6, true),
      cdFlag: view.getUint16(p + 8, true),
      cdMethod: view.getUint16(p + 10, true),
      cdDosTime: view.getUint16(p + 12, true),
      cdDosDate: view.getUint16(p + 14, true),
      cdCrc: view.getUint32(p + 16, true),
      cdUncompressedSize: view.getUint32(p + 24, true),
      cdDisk: view.getUint16(p + 34, true),
      cdInternalAttrs: view.getUint16(p + 36, true),
      cdExternalAttrs: view.getUint32(p + 38, true),
      cdOs: view.getUint8(p + 5),
    });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

function makeIncompressible(length: number, seed: number): Uint8Array {
  const buf = new Uint8Array(length);
  let x = (seed >>> 0) || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    buf[i] = x & 0xff;
  }
  return buf;
}

function listZipTempFiles(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("arbory-zip-") && name.endsWith(".tmp"));
}

async function collect(iter: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const part of iter) {
    parts.push(part);
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

describe("streamZip", () => {
  it("matches fflate zipSync headers and contents (ASCII, UTF-8, empty, executable, async chunks)", async () => {
    const mtime = new Date(2026, 5, 15, 9, 30, 42);
    const big = enc.encode("Streaming line with UTF-8 🚀.\n".repeat(4_000));
    const expectedZip = zipSync(
      {
        "plain.txt": enc.encode("hello world"),
        "café/notes.md": enc.encode("unicode name"),
        "empty.txt": new Uint8Array(0),
        "scripts/run.sh": [enc.encode("#!/bin/sh\necho ok\n"), { os: 3, attrs: 0o100755 << 16 }],
        "chunked.txt": big,
      },
      { level: 6, mtime },
    );

    async function* entries(): AsyncGenerator<ZipStreamEntry> {
      yield { name: "plain.txt", data: enc.encode("hello world") };
      yield { name: "café/notes.md", data: enc.encode("unicode name") };
      yield { name: "empty.txt", data: new Uint8Array(0) };
      yield { name: "scripts/run.sh", executable: true, data: enc.encode("#!/bin/sh\necho ok\n") };
      yield {
        name: "chunked.txt",
        data: (async function* () {
          for (let i = 0; i < big.length; i += 1024) {
            yield big.subarray(i, Math.min(big.length, i + 1024));
          }
        })(),
      };
    }

    const streamedZip = await collect(streamZip(entries(), { mtime }));
    expect(parseHeaders(streamedZip)).toEqual(parseHeaders(expectedZip));

    const expectedFiles = unzipSync(expectedZip);
    const streamedFiles = unzipSync(streamedZip);
    expect(Object.keys(streamedFiles)).toEqual(Object.keys(expectedFiles));
    for (const key of Object.keys(expectedFiles)) {
      expect(streamedFiles[key]).toEqual(expectedFiles[key]);
    }
  });

  it("rejects duplicate entry names", async () => {
    async function* dup(): AsyncGenerator<ZipStreamEntry> {
      yield { name: "a.txt", data: enc.encode("1") };
      yield { name: "a.txt", data: enc.encode("2") };
    }
    await expect(collect(streamZip(dup()))).rejects.toThrow(/Duplicate ZIP entry name: a\.txt/);
  });

  it("closes source and data iterators without writing central directory on return() or abort", async () => {
    let sourceFinally = false;
    let dataFinally = false;

    async function* entries(): AsyncGenerator<ZipStreamEntry> {
      try {
        yield { name: "first.txt", data: enc.encode("one") };
        yield {
          name: "second.txt",
          data: (async function* () {
            try {
              yield enc.encode("two");
              await new Promise(() => undefined);
            } finally {
              dataFinally = true;
            }
          })(),
        };
      } finally {
        sourceFinally = true;
      }
    }

    const gen = streamZip(entries());
    const first = await gen.next();
    expect(first.done).toBe(false);
    await gen.return();
    expect(sourceFinally).toBe(true);

    // Now test abort inside an async data iterator
    sourceFinally = false;
    dataFinally = false;
    const ac = new AbortController();
    const received: Uint8Array[] = [];
    async function* abortingEntries(): AsyncGenerator<ZipStreamEntry> {
      try {
        yield { name: "first.txt", data: enc.encode("one") };
        yield {
          name: "second.txt",
          data: (async function* () {
            try {
              yield enc.encode("part");
              ac.abort(new Error("stop zip"));
              yield enc.encode("after");
            } finally {
              dataFinally = true;
            }
          })(),
        };
      } finally {
        sourceFinally = true;
      }
    }

    await expect(
      (async () => {
        for await (const chunk of streamZip(abortingEntries(), { signal: ac.signal })) {
          received.push(chunk);
        }
      })(),
    ).rejects.toThrow("stop zip");

    expect(sourceFinally).toBe(true);
    expect(dataFinally).toBe(true);
    // No EOCD signature written in the aborted output
    const combined = Buffer.concat(received);
    expect(combined.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(false);
  });

  it("spools large compressed entries bit-identically and cleans up temp files on success, abort, error, and return()", async () => {
    const mtime = new Date(2026, 6, 1, 12, 0, 0);
    const payload = makeIncompressible(256 * 1024, 7);
    const before = new Set(listZipTempFiles());
    const leaked = () => listZipTempFiles().filter((name) => !before.has(name));

    const makeEntries = () =>
      (async function* (): AsyncGenerator<ZipStreamEntry> {
        yield { name: "small.txt", data: enc.encode("hi") };
        yield {
          name: "large.bin",
          data: (async function* () {
            for (let i = 0; i < payload.length; i += 32 * 1024) {
              yield payload.subarray(i, Math.min(payload.length, i + 32 * 1024));
            }
          })(),
        };
        yield { name: "zero.txt", data: new Uint8Array(0) };
      })();

    // 1. Success: bit-for-bit identical between spooled and in-memory
    const inMem = await collect(streamZip(makeEntries(), { mtime }));
    const spooled = await collect(streamZip(makeEntries(), { mtime, maxBufferedEntryBytes: 16 * 1024 }));
    expect(Buffer.from(spooled).equals(inMem)).toBe(true);
    expect(leaked()).toEqual([]);

    // 2. maxBufferedEntryBytes: 0 works and leaves no temp files
    const zeroBuf = await collect(streamZip(makeEntries(), { mtime, maxBufferedEntryBytes: 0 }));
    expect(Buffer.from(zeroBuf).equals(inMem)).toBe(true);
    expect(leaked()).toEqual([]);

    // 3. Invalid maxBufferedEntryBytes rejected
    await expect(collect(streamZip(makeEntries(), { maxBufferedEntryBytes: -1 }))).rejects.toThrow(
      /maxBufferedEntryBytes/,
    );
    await expect(collect(streamZip(makeEntries(), { maxBufferedEntryBytes: Number.NaN }))).rejects.toThrow(
      /maxBufferedEntryBytes/,
    );

    // 4. Abort after spooling has started
    const ac = new AbortController();
    await expect(
      collect(
        streamZip(
          (async function* () {
            yield {
              name: "abort.bin",
              data: (async function* () {
                yield payload.subarray(0, 128 * 1024);
                await new Promise((r) => setTimeout(r, 10));
                ac.abort(new Error("abort spooled"));
                yield payload.subarray(128 * 1024);
              })(),
            };
          })(),
          { maxBufferedEntryBytes: 16 * 1024, signal: ac.signal },
        ),
      ),
    ).rejects.toThrow("abort spooled");
    expect(leaked()).toEqual([]);

    // 5. Mid-stream error after spooling has started
    await expect(
      collect(
        streamZip(
          (async function* () {
            yield {
              name: "error.bin",
              data: (async function* () {
                yield payload.subarray(0, 128 * 1024);
                await new Promise((r) => setTimeout(r, 10));
                throw new Error("source boom");
              })(),
            };
          })(),
          { maxBufferedEntryBytes: 16 * 1024 },
        ),
      ),
    ).rejects.toThrow("source boom");
    expect(leaked()).toEqual([]);

    // 6. Early consumer return() while reading slices out from the spool file
    const gen = streamZip(makeEntries(), { mtime, maxBufferedEntryBytes: 16 * 1024 });
    // Consume small.txt header + data, then large.bin header + first spooled slice
    for (let i = 0; i < 4; i++) {
      const step = await gen.next();
      expect(step.done).toBe(false);
    }
    await gen.return();
    expect(leaked()).toEqual([]);
  });

  it("rejects entry names exceeding 65,535 UTF-8 bytes without echoing the name, and accepts 65,535 bytes", async () => {
    const tooLongAscii = "a".repeat(65_536);
    let errAscii: unknown;
    try {
      await collect(
        streamZip(
          (async function* () {
            yield { name: tooLongAscii, data: enc.encode("x") };
          })(),
        ),
      );
    } catch (e) {
      errAscii = e;
    }
    expect(errAscii).toBeInstanceOf(Error);
    expect(String(errAscii)).toContain("65536");
    expect(String(errAscii)).not.toContain(tooLongAscii.slice(0, 200));

    // Multi-byte UTF-8: 21,846 × 3-byte char = 65,538 bytes (char length < 65,535!)
    const tooLongUtf8 = "中".repeat(21_846);
    expect(tooLongUtf8.length).toBeLessThan(65_535);
    await expect(
      collect(
        streamZip(
          (async function* () {
            yield { name: tooLongUtf8, data: enc.encode("x") };
          })(),
        ),
      ),
    ).rejects.toThrow(/65538/);

    // Exact boundary: 65,535 UTF-8 bytes succeeds and round-trips
    const exactName = "a".repeat(65_535);
    const zip = await collect(
      streamZip(
        (async function* () {
          yield { name: exactName, data: enc.encode("ok") };
        })(),
      ),
    );
    const headers = parseHeaders(zip);
    expect(headers).toHaveLength(1);
    expect(headers[0]!.name).toBe(exactName);
    expect(unzipSync(zip)[exactName]).toEqual(enc.encode("ok"));
  });
});
