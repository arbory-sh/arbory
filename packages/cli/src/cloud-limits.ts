/** What the Cloud API takes in one request, and how long the CLI waits for it. */

import { fetchSafeRead } from "./safe-reads.js";

/** The most digests in one blob check. */
export const BLOB_CHECK_BATCH = 1000;
/** The most paths in one list of a host status report, and the longest of them. */
const HOST_STATUS_MAX_PATHS = 500;
const HOST_STATUS_MAX_PATH_LENGTH = 512;

/** 1 Mbit/s: an upload that is at least this fast has time to finish. */
const SLOWEST_UPLOAD_BYTES_PER_MS = 125;
/** A download has no total limit. It is given up when nothing arrives for this long. */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 120_000;

export function uploadTimeoutMs(bytes: number): number {
  return 30_000 + Math.ceil(bytes / SLOWEST_UPLOAD_BYTES_PER_MS);
}

/** The API reads every file of a snapshot before it commits it. */
export function commitTimeoutMs(files: number): number {
  return 30_000 + files * 20;
}

export function hostStatusPaths(paths: readonly string[]): string[] {
  return paths.filter((path) => path.length <= HOST_STATUS_MAX_PATH_LENGTH).slice(0, HOST_STATUS_MAX_PATHS);
}

/** A GET whose answer may be large and slow. Rejects when the server stops sending. */
export async function fetchWhileMoving(
  url: string,
  headers: Record<string, string>,
  idleMs = DOWNLOAD_IDLE_TIMEOUT_MS,
): Promise<{ response: Response; text: string }> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => abort.abort(new DOMException("The server stopped sending the answer.", "TimeoutError")),
      idleMs,
    );
  };
  wait();
  try {
    // A second attempt shares this signal, so the idle timer keeps running from the first one.
    const response = await fetchSafeRead(url, { headers, signal: abort.signal });
    const chunks: Uint8Array[] = [];
    // A reader, not `for await`: a caller may compile this file against the DOM types.
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      wait();
      chunks.push(value);
    }
    return { response, text: Buffer.concat(chunks).toString("utf8") };
  } finally {
    clearTimeout(timer);
  }
}
