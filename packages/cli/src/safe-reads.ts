/**
 * Reads that are safe to send twice.
 * The two /sync/agents reads change nothing beyond the "last seen" time that every signed-in
 * request sets. /machine/decisions also writes the time the machine last listened and deletes
 * pending discoveries that are already expired, which a second call only does again; it returns
 * every decision each time and marks none as read, so a lost first answer loses nothing.
 * A new call is not repeated until it is added here.
 */
const REPEATABLE_READS: readonly RegExp[] = [
  /\/api\/v1\/sync\/agents\/[^/]+\/latest$/,
  /\/api\/v1\/sync\/agents\/[^/]+\/notes$/,
  /\/api\/v1\/machine\/decisions$/,
];

const DROPPED_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);

function mayRepeat(url: string, init: RequestInit): boolean {
  if (init.method !== undefined && init.method !== "GET") return false;
  if (init.body !== undefined && init.body !== null) return false;
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false;
  }
  return REPEATABLE_READS.some((pattern) => pattern.test(pathname));
}

function connectionDropped(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const cause = (err as { cause?: unknown }).cause;
  if (cause === null || typeof cause !== "object") return false;
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" && DROPPED_CODES.has(code);
}

/**
 * Repeats an allowlisted GET exactly once when a connection drops before response headers arrive.
 * Reuses the same url, signal, headers, and method, and disables redirects on the second attempt
 * so an unlisted redirect target is never reached twice.
 */
export async function fetchSafeRead(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (!mayRepeat(url, init) || init.signal?.aborted || !connectionDropped(err)) {
      throw err;
    }
    // The second attempt follows no redirect, so an address not on the list is never reached twice.
    return fetch(url, { ...init, redirect: "error" });
  }
}
