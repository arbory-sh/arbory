/**
 * Which user runs the program at the other end of a connection to OpenBot's port.
 *
 * The key of the connection can read, edit and delete memories. While OpenBot is closed, any
 * program on this computer can listen on its port. So Arbory sends nothing, not one byte of the key,
 * until it knows that the program at the other end of THIS connection runs as the same user as
 * Arbory. A program of the same user can read the key file anyway, so that case is not covered.
 *
 * The answer is `same_user` only on a positive finding. An empty answer, a table that cannot be
 * read, a program that has not accepted the connection yet and a user that cannot be seen are all
 * `unknown`, and `unknown` is handled like `other_user`: nothing is sent. There is no lookup for
 * Windows: the connection is not made there in this version.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

export type PeerVerdict = "same_user" | "other_user" | "unknown";

/** The two ends of one connection, as the ports that the sockets show. */
export interface PeerQuery {
  /** The port of OpenBot, the local port of the program at the other end. */
  serverPort: number;
  /** The port of our own end of the connection. */
  clientPort: number;
}

export type PeerCheck = (query: PeerQuery) => Promise<PeerVerdict>;

/** How long a connection that the program has not accepted yet is looked for: about 1.3 s in all. */
const RETRY_DELAYS_MS = [0, 5, 10, 20, 40, 80, 160, 320, 640];
const MAX_TABLE_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_OUTPUT_BYTES = 4 * 1024 * 1024;
const TOOL_TIMEOUT_MS = 4_000;

// ---------------------------------------------------------------- Linux: /proc/net/tcp

interface ProcRow {
  uid: number;
  inode: number;
}

const LOOPBACK_V4 = "0100007F";
const LOOPBACK_V4_MAPPED = "0000000000000000FFFF00000100007F";

const hexPort = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");

function isLoopbackEnd(end: string, port: number): boolean {
  const at = end.indexOf(":");
  if (at < 0 || end.slice(at + 1).toUpperCase() !== hexPort(port)) return false;
  const address = end.slice(0, at).toUpperCase();
  return address === LOOPBACK_V4 || address === LOOPBACK_V4_MAPPED;
}

/**
 * The rows of OpenBot's end of this connection in `/proc/net/tcp` or `tcp6`: local address and port
 * are OpenBot's, the remote ones are ours. A connection to 127.0.0.1 shows in `tcp6` too, as an
 * IPv4-mapped address, when OpenBot listens on a dual-stack socket.
 */
export function parseProcNetTcp(text: string, query: PeerQuery): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    // sl local rem st tx:rx tr:tm retrnsmt uid timeout inode
    if (fields.length < 10 || !fields[0]!.endsWith(":")) continue;
    if (fields[3] !== "01") continue;
    if (!isLoopbackEnd(fields[1]!, query.serverPort) || !isLoopbackEnd(fields[2]!, query.clientPort)) continue;
    if (!/^\d{1,10}$/.test(fields[7]!) || !/^\d{1,15}$/.test(fields[9]!)) continue;
    rows.push({ uid: Number(fields[7]), inode: Number(fields[9]) });
  }
  return rows;
}

/**
 * The kernel shows uid 0 and no inode for a connection that no program has accepted yet. That is no
 * owner: it is not looked at as root, and it is looked at again a moment later.
 */
export function judgeProcRows(rows: readonly ProcRow[], myUid: number | undefined): PeerVerdict {
  if (myUid === undefined) return "unknown";
  const owned = rows.filter((row) => row.inode !== 0);
  if (owned.some((row) => row.uid !== myUid)) return "other_user";
  if (owned.length === 0 || owned.length < rows.length) return "unknown";
  return "same_user";
}

// ---------------------------------------------------------------- macOS: lsof

/**
 * The users of the processes that hold OpenBot's end of this connection, from `lsof -F` output
 * (`p<pid>`, `u<uid>`, then one `n<name>` for each socket of that process).
 */
export function parseLsofOwners(text: string, query: PeerQuery): string[] {
  const name = `127.0.0.1:${query.serverPort}->127.0.0.1:${query.clientPort}`;
  const owners: string[] = [];
  let user: string | undefined;
  let inProcess = false;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("p")) {
      inProcess = /^p\d{1,10}$/.test(line);
      user = undefined;
    } else if (line.startsWith("u")) {
      user = inProcess && /^u\d{1,10}$/.test(line) ? line.slice(1) : undefined;
    } else if (line === `n${name}` && user !== undefined) {
      owners.push(user);
    }
  }
  return owners;
}

/** Same user only when every holder is us. No holder seen is not "nobody else": see `unknown`. */
export function judgeUids(uids: readonly string[], myUid: number | undefined): PeerVerdict {
  if (myUid === undefined || uids.length === 0) return "unknown";
  return uids.every((uid) => Number(uid) === myUid) ? "same_user" : "other_user";
}

// ---------------------------------------------------------------- the check

export interface PeerCheckDeps {
  platform?: NodeJS.Platform;
  /** The user that Arbory runs as. Not set where the system has no numeric user. */
  uid?: number;
  /** Reads a file of `/proc`, as text. */
  readFile?: (path: string) => Promise<string>;
  /** Runs a program by its absolute path with fixed arguments, and gives what it printed or "". */
  run?: (file: string, args: string[]) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

async function readTable(path: string): Promise<string> {
  const text = await readFile(path, "utf8");
  if (text.length > MAX_TABLE_BYTES) throw new Error("table too large");
  return text;
}

/** What a program printed. Output that was cut off, or a program that did not end, gives "". */
function runTool(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        {
          timeout: TOOL_TIMEOUT_MS,
          maxBuffer: MAX_TOOL_OUTPUT_BYTES,
          shell: false,
          env: { PATH: "", LC_ALL: "C" },
          encoding: "utf8",
        },
        (error, stdout) => {
          // A program may end with a code other than 0 and still have printed what was asked for. What
          // is parsed is the positive finding in it, never the code. A kill or a cut is not used.
          const code = (error as NodeJS.ErrnoException | null)?.code;
          resolve(error && typeof code !== "number" ? "" : stdout);
        },
      );
    } catch {
      resolve("");
    }
  });
}

/**
 * The check for this system. Each call looks at one connection, once or, where the program has not
 * accepted it yet, a few times in a short while. Nothing is cached: a new connection is checked anew.
 */
export function createPeerCheck(deps: PeerCheckDeps = {}): PeerCheck {
  const platform = deps.platform ?? process.platform;
  const uid = "uid" in deps ? deps.uid : (process.geteuid?.() ?? process.getuid?.());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const read = deps.readFile ?? readTable;
  const run = deps.run ?? runTool;

  const once = async (query: PeerQuery): Promise<PeerVerdict> => {
    if (platform === "linux") {
      const rows: ProcRow[] = [];
      for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
        // A connection is in one table only.
        if (rows.length > 0) break;
        try {
          const text = await read(table);
          if (text.length > MAX_TABLE_BYTES) return "unknown";
          rows.push(...parseProcNetTcp(text, query));
        } catch {
          // A table that cannot be read shows nothing, and nothing is not "the same user".
        }
      }
      return judgeProcRows(rows, uid);
    }
    if (platform === "darwin") {
      const out = await run("/usr/sbin/lsof", ["-nP", "-w", "-Fpun", `-iTCP:${query.serverPort}`]);
      return judgeUids(parseLsofOwners(out, query), uid);
    }
    // Windows has no lookup here: the connection is not opened there at all (see `connectOpenBot`).
    // Any other system without a lookup is `unknown`, and `unknown` sends nothing.
    return "unknown";
  };

  return async (query) => {
    for (const delay of RETRY_DELAYS_MS) {
      if (delay > 0) await sleep(delay);
      let verdict: PeerVerdict;
      try {
        verdict = await once(query);
      } catch {
        verdict = "unknown";
      }
      if (verdict !== "unknown") return verdict;
    }
    return "unknown";
  };
}
