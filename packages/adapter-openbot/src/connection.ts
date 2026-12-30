/**
 * The optional connection to the OpenBot app on this computer, used only to read active memories.
 *
 * The person makes it in OpenBot (MCP access) under the name `arbory`. Arbory reads two files of it,
 * the port and the key of that one connection, and nothing else in OpenBot's app data. The key can
 * also add, edit and delete memories, so the calls that this client can make are a fixed list:
 * the MCP greeting, the list of tools, and `list_memories`. The key is kept in memory only.
 *
 * While OpenBot is closed, another program of this computer can take its port. So nothing, not one
 * byte of the key, is sent on a new connection before the program at its other end is found to run
 * as the same user as Arbory (see `connection-peer.ts`). The request goes out on that same socket.
 */
import { registerKnownSecret } from "@arbory/scanner";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { Agent, request as httpRequest } from "node:http";
import { connect as tcpConnect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPeerCheck, type PeerCheck, type PeerVerdict } from "./connection-peer.js";

export type { PeerCheck, PeerQuery, PeerVerdict } from "./connection-peer.js";

export const OPENBOT_CONNECTION_NAME = "arbory";

/** The tools of OpenBot's `Memory` permission. */
const MEMORY_TOOLS = new Set(["list_memories", "create_memory", "update_memory", "delete_memory"]);

const TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const PROTOCOL_VERSION = "2025-06-18";

/** The only requests that exist. */
export type OpenBotRequest =
  | { method: "initialize" }
  | { method: "notifications/initialized" }
  | { method: "tools/list" }
  | { method: "tools/call"; tool: "list_memories"; agentId: string };

/**
 * The message for a request. Anything outside the list is refused here, before anything is sent. The
 * message is built anew, so that nothing else of the value that was given reaches OpenBot.
 */
export function openBotMessage(request: OpenBotRequest, id: number): Record<string, unknown> {
  const call = (method: string, params: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method, params });
  switch (request.method) {
    case "initialize":
      return call("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "arbory", version: "1" },
      });
    case "notifications/initialized":
      return { jsonrpc: "2.0", method: "notifications/initialized" };
    case "tools/list":
      return call("tools/list", {});
    case "tools/call":
      if (request.tool === "list_memories" && typeof request.agentId === "string") {
        return call("tools/call", { name: "list_memories", arguments: { agentId: request.agentId } });
      }
  }
  throw new Error("Arbory does not make this request to OpenBot.");
}

/** Where OpenBot keeps its connections, as in its own `openbot-mcp.mjs`. */
export function resolveOpenBotMcpDir(options: {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  platform?: NodeJS.Platform;
} = {}): string {
  const env = options.env ?? process.env;
  if (env.OPENBOT_MCP_DIR) return env.OPENBOT_MCP_DIR;
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") return join(home, "Library", "Application Support", "OpenBot", "mcp");
  if (platform === "win32") return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "OpenBot", "mcp");
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "OpenBot", "mcp");
}

type FileRead =
  | { found: false }
  | { found: true; text: string }
  /** `text` is there when the file was opened safely and read, and then refused. */
  | { found: true; refused: string; text?: string };

/**
 * The most that is read of a file. A key file that is bigger is refused ("is too large"), and what
 * lies past this bound is not read: a key there is not made known to the secret filter. OpenBot's own
 * key file is 44 bytes; the bound only limits what a refused file can make Arbory read.
 */
const FILE_BYTES = 64 * 1024;

/** Reads a small file that is a plain file and not a link. `mine`: the user's own, closed to others. */
function readSmallFile(path: string, mine: boolean): FileRead {
  const refused = (why: string, text?: string): FileRead => ({ found: true, refused: why, ...(text === undefined ? {} : { text }) });
  let fd: number;
  try {
    // Windows has no O_NOFOLLOW, so a link is looked for first.
    if (lstatSync(path).isSymbolicLink()) return refused("is a link");
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { found: false };
    return refused(code === "ELOOP" ? "is a link" : "cannot be read");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return refused("is not a regular file");
    // One byte more than the bound, to tell a file that fits from one that does not. A read can give
    // less than asked, so it goes on until the end of the file or the bound; never without a bound.
    const bytes = Buffer.alloc(FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const got = readSync(fd, bytes, length, bytes.length - length, length);
      if (got === 0) break;
      length += got;
    }
    const tooLarge = length > FILE_BYTES;
    const text = bytes.toString("utf8", 0, Math.min(length, FILE_BYTES));
    const uid = process.getuid?.();
    // The text goes with a refusal: a key in a file that is refused must still be a secret.
    if (tooLarge) return refused("is too large", text);
    if (mine && uid !== undefined) {
      if (stat.uid !== uid) return refused("belongs to another user", text);
      if ((stat.mode & 0o077) !== 0) return refused("can be read by other users", text);
    }
    return { found: true, text };
  } catch {
    return refused("cannot be read");
  } finally {
    closeSync(fd);
  }
}

type KeyRead = { found: false } | { found: true; key: string } | { found: true; refused: string };

/** What has the shape of a key of OpenBot: 43 characters of base64url, on their own. */
const KEY_SHAPE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

/**
 * A string from a refused file is made a secret only if it can be a real key: OpenBot's key is 32
 * random bytes as base64url, that is 43 characters, each one of 64 at random. A string of fewer than
 * 16 different characters (43 hyphens, a line of "a", a repeated word) is no random key. The chance
 * that a real key has fewer than 16 different characters is below 6e-14 (exact count of the ways to
 * draw 43 characters from 64 so that at most 15 differ, divided by 64^43), so a real key is
 * practically never missed. Without this rule, 43 hyphens in a refused file would hold back every
 * note with a Markdown separator.
 */
const MIN_DIFFERENT_CHARACTERS = 16;

/**
 * At most this many strings of a refused file are made secrets, counted after the rule above, so
 * that strings that cannot be keys do not use up the places. The limit keeps the filter fast; a
 * file of 64 KiB could hold about 1,400 strings of the shape.
 */
const MAX_KEYS_KNOWN = 64;

const couldBeRandomKey = (text: string) => new Set(text).size >= MIN_DIFFERENT_CHARACTERS;

/**
 * Note: the filter finds a known secret anywhere in a text, also with text directly beside it, not
 * only as a whole word. That is stronger, and it is kept: a real key next to other characters is held
 * back, and a string that passes the rule above does not occur by chance inside other text.
 */
function makeShapedKeysKnown(text: string): void {
  const seen = new Set<string>();
  for (const match of text.matchAll(KEY_SHAPE)) {
    if (seen.size >= MAX_KEYS_KNOWN) break;
    if (couldBeRandomKey(match[0])) seen.add(match[0]);
  }
  for (const candidate of seen) registerKnownSecret(candidate);
}

/**
 * The key of the `arbory` connection. Reading it also tells the secret filter about it, so that it
 * cannot leave this computer in a file. That holds also when the file is refused, as long as it could
 * be read without following a link: everything in it that has the shape of a key is made known.
 */
export function readOpenBotConnectionKey(dir: string): KeyRead {
  const file = readSmallFile(join(dir, "clients", OPENBOT_CONNECTION_NAME), true);
  if (!file.found) return file;
  if ("text" in file && file.text !== undefined) makeShapedKeysKnown(file.text);
  if ("refused" in file) return { found: true, refused: file.refused };
  const key = /^([A-Za-z0-9_-]{43})(?:\r?\n)?$/.exec(file.text)?.[1];
  if (!key) return { found: true, refused: "does not hold a key of OpenBot" };
  // The key of a file that can be used is always a secret, whatever it looks like.
  registerKnownSecret(key);
  return { found: true, key };
}

export type OpenBotConnectionState =
  | "connected"
  | "not_set_up"
  | "not_running"
  | "revoked"
  | "disconnected"
  /** This version has no connection on this system (Windows). Not an error: nothing is asked or lost. */
  | "not_available";

export type OpenBotMemoryList =
  | { kind: "memories"; texts: string[] }
  /** Not shared with the connection, hidden or deleted. Never the same as an agent without memories. */
  | { kind: "not_shared" }
  | { kind: "unavailable" };

export interface OpenBotConnection {
  state: OpenBotConnectionState;
  /** Why it is not connected, in plain words that hold nothing of the key or of an answer. */
  reason?: string;
  /** Tools of the connection beyond the memory ones. */
  otherTools: number;
  /** False when the connection has no `Memory` permission. */
  canListMemories: boolean;
  listMemories(agentId: string): Promise<OpenBotMemoryList>;
  /** Asks for the tools list again on the same connection, updating permissions. */
  check(): Promise<void>;
  /** Ends the kept socket. Safe to call twice. After it, no request is sent. */
  close(): void;
}

interface Failure {
  state: Exclude<OpenBotConnectionState, "connected">;
  reason: string;
}

class ConnectionError extends Error {
  constructor(readonly failure: Failure) {
    super(failure.reason);
  }
}

const fail = (state: Failure["state"], reason: string) => new ConnectionError({ state, reason });
const badAnswer = () => fail("disconnected", "OpenBot gave an answer that Arbory cannot read");

interface Answer {
  status: number;
  type: string;
  body: string;
}

const PEER_REASONS: Record<Exclude<PeerVerdict, "same_user">, string> = {
  other_user: "another program uses OpenBot's port",
  unknown: "Arbory could not check which program uses OpenBot's port",
};

/** A connection that was not used, because the program at its other end is not known to be OpenBot. */
class PeerError extends Error {
  constructor(readonly verdict: Exclude<PeerVerdict, "same_user">) {
    super(PEER_REASONS[verdict]);
  }
}

/**
 * The connection to OpenBot on this computer: no proxy, no redirect, a time limit and a size limit.
 *
 * Every new socket is opened to 127.0.0.1 and left silent. The program at its other end is looked up
 * by the two ports of that very socket, and only if it runs as the same user as Arbory does the HTTP
 * request go out on it. A socket that stays open between requests was checked when it was opened; a
 * socket that OpenBot closed is replaced by a new one, which is checked again.
 */
class OpenBotTransport {
  // An agent of its own, so that no proxy setting of the environment applies. One socket at a time.
  private readonly agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  private readonly opening = new Set<Socket>();
  private closed = false;

  constructor(
    private readonly port: number,
    private readonly checkPeer: PeerCheck,
  ) {
    (this.agent as unknown as { createConnection: (options: unknown, done: (err: Error | null, socket?: Socket) => void) => void }).createConnection = (
      _options,
      done,
    ) => this.open(done);
  }

  private open(done: (err: Error | null, socket?: Socket) => void): void {
    if (this.closed) {
      done(new Error("closed"));
      return;
    }
    const socket = tcpConnect({ host: "127.0.0.1", port: this.port });
    this.opening.add(socket);
    let settled = false;
    const settle = (err: Error | null) => {
      if (settled) return;
      settled = true;
      this.opening.delete(socket);
      const failure = err ?? (this.closed ? new Error("closed") : null);
      if (failure) {
        socket.destroy();
        done(failure);
      } else {
        done(null, socket);
      }
    };
    socket.once("error", (err) => settle(err));
    socket.once("close", () => settle(new Error("closed")));
    socket.once("connect", () => {
      if (this.closed) return settle(new Error("closed"));
      const { remotePort, localPort } = socket;
      if (remotePort === undefined || localPort === undefined) return settle(new PeerError("unknown"));
      this.checkPeer({ serverPort: remotePort, clientPort: localPort }).then(
        (verdict) => settle(verdict === "same_user" ? null : new PeerError(verdict === "other_user" ? "other_user" : "unknown")),
        () => settle(new PeerError("unknown")),
      );
    });
  }

  /** Ends the connection that is open and the ones that are being checked. */
  close(): void {
    this.closed = true;
    for (const socket of this.opening) socket.destroy();
    this.opening.clear();
    this.agent.destroy();
  }

  post(key: string, message: Record<string, unknown>, timeoutMs: number, again = true): Promise<Answer> {
    if (this.closed) return Promise.reject(fail("disconnected", "the connection to OpenBot broke off"));
    return new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify(message));
      const sent = httpRequest({
        agent: this.agent,
        host: "127.0.0.1",
        port: this.port,
        path: "/mcp",
        method: "POST",
        headers: {
          host: `127.0.0.1:${this.port}`,
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": PROTOCOL_VERSION,
          "content-length": body.length,
        },
      });
      let done = false;
      let answered = false;
      const finish = (settle: () => void, keepSocket = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!keepSocket || this.closed) {
          sent.destroy();
          // A socket that is still being checked is not used for this request any more.
          for (const socket of this.opening) socket.destroy();
          this.opening.clear();
        }
        settle();
      };
      const timer = setTimeout(
        () => finish(() => reject(fail("disconnected", "OpenBot did not answer in time"))),
        timeoutMs,
      );
      // Only the code of an error is used: its text is not ours.
      const broken = (err: NodeJS.ErrnoException) => {
        if (err instanceof PeerError) return finish(() => reject(fail("disconnected", err.message)));
        // A socket that OpenBot closed while it was idle fails on its first use: that is no answer yet.
        if (again && !this.closed && sent.reusedSocket && !answered) {
          return finish(() => resolve(this.post(key, message, timeoutMs, false)));
        }
        finish(() =>
          reject(
            err.code === "ECONNREFUSED"
              ? fail("not_running", "OpenBot is not running")
              : fail("disconnected", "the connection to OpenBot broke off"),
          ),
        );
      };
      sent.on("error", broken);
      sent.on("response", (response) => {
        answered = true;
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("error", broken);
        response.on("aborted", () => broken(new Error()));
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) finish(() => reject(fail("disconnected", "OpenBot's answer is too large")));
          else chunks.push(chunk);
        });
        response.on("end", () =>
          finish(
            () =>
              resolve({
                status: response.statusCode ?? 0,
                type: String(response.headers["content-type"] ?? ""),
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            true,
          ),
        );
      });
      sent.end(body);
    });
  }
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;

/** The `result` of the answer to the request `id`, from JSON or from an event stream. */
function resultOf(answer: Answer, id: number): Json {
  const texts = answer.type.startsWith("text/event-stream")
    ? answer.body
        .split(/\r?\n\r?\n/)
        .map((event) =>
          event
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5))
            .join("\n"),
        )
        .filter(Boolean)
    : [answer.body];
  for (const text of texts) {
    let message: Json | null;
    try {
      message = record(JSON.parse(text));
    } catch {
      throw badAnswer();
    }
    if (message?.id !== id) continue;
    const result = record(message.result);
    if (!result) throw fail("disconnected", "OpenBot refused the request");
    return result;
  }
  throw badAnswer();
}

function memoriesOf(result: Json): OpenBotMemoryList {
  const content = Array.isArray(result.content) ? record(result.content[0]) : null;
  const text = typeof content?.text === "string" ? content.text : null;
  if (result.isError === true) return text === "not_found" ? { kind: "not_shared" } : { kind: "unavailable" };
  let value = record(result.structuredContent);
  if (!value && text !== null) {
    try {
      value = record(JSON.parse(text));
    } catch {
      value = null;
    }
  }
  if (!value || !Array.isArray(value.memories)) return { kind: "unavailable" };
  const texts: string[] = [];
  for (const memory of value.memories) {
    const entry = record(memory)?.text;
    // A list with an entry that cannot be read is not used in part.
    if (typeof entry !== "string") return { kind: "unavailable" };
    texts.push(entry);
  }
  return { kind: "memories", texts };
}

function unusable(failure: Failure): OpenBotConnection {
  return {
    ...failure,
    otherTools: 0,
    canListMemories: false,
    listMemories: async () => ({ kind: "unavailable" }),
    check: async () => {},
    close: () => {},
  };
}

export interface ConnectOpenBotOptions {
  /** OpenBot's `mcp` folder, see {@link resolveOpenBotMcpDir}. */
  dir: string;
  /** Whether this machine has used the connection before, which tells a revoked key from none. */
  seenBefore?: boolean;
  timeoutMs?: number;
  /**
   * Tells who runs the program at the other end of a socket. For tests: the commands never give one,
   * and nothing in the environment or on the command line turns the check off.
   */
  peerCheck?: PeerCheck;
  /** For tests. The system that Arbory runs on. */
  platform?: NodeJS.Platform;
}

/**
 * Greets OpenBot and asks which tools the connection has. It never throws: what is wrong is in
 * `state`. Nothing is sent when there is no usable key.
 */
export async function connectOpenBot(options: ConnectOpenBotOptions): Promise<OpenBotConnection> {
  const { dir, timeoutMs = TIMEOUT_MS } = options;
  const checkPeer = options.peerCheck ?? createPeerCheck();
  const revoked: Failure = { state: "revoked", reason: "the key was revoked" };
  // Read first, also on Windows, so that the key is a secret for the filter in every case.
  const key = readOpenBotConnectionKey(dir);
  // Windows has no way here to find out who is at the other end of OpenBot's port, so in this version
  // the connection is not made there: no socket, nothing sent. The export is the way to use there.
  if ((options.platform ?? process.platform) === "win32") {
    return unusable({ state: "not_available", reason: "the connection is not available on Windows yet" });
  }
  if (!key.found) {
    return unusable(options.seenBefore ? revoked : { state: "not_set_up", reason: "there is no connection" });
  }
  if ("refused" in key) {
    return unusable({ state: "disconnected", reason: `the key file of the connection ${key.refused}` });
  }
  const file = readSmallFile(join(dir, "port"), false);
  if (!file.found) return unusable({ state: "not_running", reason: "OpenBot is not running" });
  const port = !("refused" in file) ? Number(/^\s*(\d{1,5})\s*$/.exec(file.text)?.[1]) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return unusable({ state: "disconnected", reason: "OpenBot's port file cannot be used" });
  }

  const transport = new OpenBotTransport(port, checkPeer);
  let id = 0;
  const send = async (request: OpenBotRequest): Promise<Json | null> => {
    const at = ++id;
    const message = openBotMessage(request, at);
    const answer = await transport.post(key.key, message, timeoutMs);
    if (answer.status === 401) throw new ConnectionError(revoked);
    if (answer.status < 200 || answer.status >= 300) {
      throw fail("disconnected", `OpenBot answered with status ${answer.status}`);
    }
    return request.method === "notifications/initialized" ? null : resultOf(answer, at);
  };

  const readTools = async (): Promise<{ otherTools: number; canListMemories: boolean }> => {
    const listed = (await send({ method: "tools/list" }))!;
    if (!Array.isArray(listed.tools)) throw badAnswer();
    const names = listed.tools.map((tool) => String(record(tool)?.name ?? ""));
    return {
      otherTools: names.filter((name) => !MEMORY_TOOLS.has(name)).length,
      canListMemories: names.includes("list_memories"),
    };
  };

  try {
    await send({ method: "initialize" });
    await send({ method: "notifications/initialized" });
    const tools = await readTools();
    let closed = false;
    const connection: OpenBotConnection = {
      state: "connected",
      ...tools,
      async listMemories(agentId) {
        if (closed || !connection.canListMemories || connection.state !== "connected") return { kind: "unavailable" };
        try {
          return memoriesOf((await send({ method: "tools/call", tool: "list_memories", agentId }))!);
        } catch (err) {
          if (closed || !(err instanceof ConnectionError)) return { kind: "unavailable" };
          // The connection is gone for every agent after this one.
          Object.assign(connection, err.failure);
          closed = true;
          transport.close();
          return { kind: "unavailable" };
        }
      },
      async check() {
        if (closed || connection.state !== "connected") return;
        try {
          const next = await readTools();
          if (closed || connection.state !== "connected") return;
          Object.assign(connection, next);
        } catch (err) {
          if (closed || connection.state !== "connected") return;
          Object.assign(
            connection,
            err instanceof ConnectionError ? err.failure : { state: "disconnected", reason: "the connection failed" },
          );
          closed = true;
          transport.close();
        }
      },
      close() {
        if (closed) return;
        closed = true;
        transport.close();
      },
    };
    return connection;
  } catch (err) {
    transport.close();
    return unusable(
      err instanceof ConnectionError ? err.failure : { state: "disconnected", reason: "the connection failed" },
    );
  }
}
