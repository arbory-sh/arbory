/**
 * Which program is at the other end of a connection to OpenBot's port. All outputs here are made up
 * in the form of the real ones; hostile and empty ones are included.
 */
import { describe, expect, it } from "vitest";
import {
  createPeerCheck,
  judgeProcRows,
  judgeUids,
  parseLsofOwners,
  parseProcNetTcp,
  type PeerCheckDeps,
} from "./connection-peer.js";

// OpenBot's port 8080 (1F90), our own port 50000 (C350).
const QUERY = { serverPort: 8080, clientPort: 50_000 };
const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const row = (local: string, remote: string, state: string, uid: number, inode: number) =>
  `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${String(uid).padStart(4)}        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;
const V4 = (port: string) => `0100007F:${port}`;
const V6 = (port: string) => `0000000000000000FFFF00000100007F:${port}`;

const noSleep = async () => {};

describe("the owner of the other end on Linux", () => {
  it("reads the uid of the row of OpenBot's end of this connection", () => {
    const text =
      HEADER +
      row(V4("C350"), V4("1F90"), "01", 1000, 777) + // our own end
      row(V4("1F90"), V4("C350"), "01", 1001, 4242) + // the other end
      row(V4("1F90"), V4("C351"), "01", 1000, 99); // another connection
    expect(parseProcNetTcp(text, QUERY)).toEqual([{ uid: 1001, inode: 4242 }]);
  });

  it("reads an IPv4 connection to a dual-stack socket from the IPv6 table", () => {
    expect(parseProcNetTcp(HEADER + row(V6("1F90"), V6("C350"), "01", 1000, 5), QUERY)).toEqual([{ uid: 1000, inode: 5 }]);
  });

  it("ignores rows that are not this connection, and text that is not a table", () => {
    const text =
      HEADER +
      row(V4("1F90"), V4("C350"), "0A", 1000, 5) + // a listener
      row(V4("1F90"), V4("C350"), "08", 1000, 5) + // closing
      row("0200007F:1F90", "0200007F:C350", "01", 1000, 5) + // 127.0.0.2
      row("0100007F:1F90", "0101A8C0:C350", "01", 1000, 5) + // another peer address
      "garbage\n\n   1: nothing\n" +
      `   2: ${V4("1F90")} ${V4("C350")} 01 x y z q 99999999999999999999 0 99999999999999999999\n`;
    expect(parseProcNetTcp(text, QUERY)).toEqual([]);
    expect(parseProcNetTcp("", QUERY)).toEqual([]);
    expect(parseProcNetTcp("\u0000\u0000\n".repeat(10), QUERY)).toEqual([]);
  });

  it("calls only the same user the same user, and root is not everyone", () => {
    expect(judgeProcRows([{ uid: 1000, inode: 5 }], 1000)).toBe("same_user");
    expect(judgeProcRows([{ uid: 1001, inode: 5 }], 1000)).toBe("other_user");
    expect(judgeProcRows([{ uid: 0, inode: 5 }], 1000)).toBe("other_user");
    expect(judgeProcRows([{ uid: 1000, inode: 5 }], 0)).toBe("other_user");
    expect(judgeProcRows([{ uid: 0, inode: 5 }], 0)).toBe("same_user");
    // A connection that the program has not accepted shows uid 0 and no inode: that is no owner.
    expect(judgeProcRows([{ uid: 0, inode: 0 }], 0)).toBe("unknown");
    expect(judgeProcRows([{ uid: 1000, inode: 0 }], 1000)).toBe("unknown");
    expect(judgeProcRows([], 1000)).toBe("unknown");
    expect(judgeProcRows([{ uid: 1000, inode: 5 }], undefined)).toBe("unknown");
    // One foreign row is enough, also beside our own.
    expect(judgeProcRows([{ uid: 1000, inode: 5 }, { uid: 1001, inode: 6 }], 1000)).toBe("other_user");
    expect(judgeProcRows([{ uid: 1000, inode: 5 }, { uid: 1000, inode: 0 }], 1000)).toBe("unknown");
  });

  const linux = (files: Record<string, string | (() => string)>, extra: Partial<PeerCheckDeps> = {}) => {
    const reads: string[] = [];
    const check = createPeerCheck({
      platform: "linux",
      uid: 1000,
      sleep: noSleep,
      readFile: async (path) => {
        reads.push(path);
        const file = files[path];
        if (file === undefined) throw new Error("ENOENT");
        return typeof file === "function" ? file() : file;
      },
      ...extra,
    });
    return { check, reads };
  };

  it("checks both tables, and says same, other or unknown", async () => {
    const same = linux({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": HEADER + row(V6("1F90"), V6("C350"), "01", 1000, 5) });
    expect(await same.check(QUERY)).toBe("same_user");
    expect(same.reads).toEqual(["/proc/net/tcp", "/proc/net/tcp6"]);
    const other = linux({ "/proc/net/tcp": HEADER + row(V4("1F90"), V4("C350"), "01", 1001, 5), "/proc/net/tcp6": HEADER });
    expect(await other.check(QUERY)).toBe("other_user");
    // A table that cannot be read, or has no such row, proves nothing.
    expect(await linux({}).check(QUERY)).toBe("unknown");
    expect(await linux({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": HEADER }).check(QUERY)).toBe("unknown");
    expect(await linux({ "/proc/net/tcp": "x".repeat(20 * 1024 * 1024), "/proc/net/tcp6": HEADER }).check(QUERY)).toBe("unknown");
  });

  it("tries again for a connection that is not accepted yet, a few times only", async () => {
    let reads = 0;
    const waiting = row(V4("1F90"), V4("C350"), "01", 0, 0);
    const accepted = row(V4("1F90"), V4("C350"), "01", 1000, 5);
    const slow = linux({ "/proc/net/tcp": () => HEADER + (++reads < 3 ? waiting : accepted), "/proc/net/tcp6": HEADER });
    expect(await slow.check(QUERY)).toBe("same_user");
    expect(reads).toBe(3);

    const delays: number[] = [];
    const never = linux(
      { "/proc/net/tcp": HEADER + waiting, "/proc/net/tcp6": HEADER },
      { sleep: async (ms) => void delays.push(ms) },
    );
    expect(await never.check(QUERY)).toBe("unknown");
    expect(delays.length).toBeGreaterThan(2);
    expect(delays.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2_000);
    // Another user is no reason to wait.
    const stranger = linux({ "/proc/net/tcp": HEADER + row(V4("1F90"), V4("C350"), "01", 1001, 5), "/proc/net/tcp6": HEADER });
    expect(await stranger.check(QUERY)).toBe("other_user");
  });
});

describe("the owner of the other end on macOS", () => {
  const own = "127.0.0.1:50000->127.0.0.1:8080";
  const theirs = "127.0.0.1:8080->127.0.0.1:50000";

  it("reads the user of the process that holds OpenBot's end", () => {
    expect(parseLsofOwners(`p512\nu501\nf12\nn${own}\np700\nu502\nf9\nn127.0.0.1:8080\nf10\nn${theirs}\n`, QUERY)).toEqual(["502"]);
    expect(parseLsofOwners(`p512\nu501\nn${theirs}\n`, QUERY)).toEqual(["501"]);
  });

  it("finds nothing in empty, partial or hostile output", () => {
    expect(parseLsofOwners("", QUERY)).toEqual([]);
    expect(parseLsofOwners(`p512\nu501\nn${own}\n`, QUERY)).toEqual([]);
    // A name with no process or user before it.
    expect(parseLsofOwners(`n${theirs}\n`, QUERY)).toEqual([]);
    // A user that is not a number, or the user of an earlier process.
    expect(parseLsofOwners(`p1\nuroot\nn${theirs}\n`, QUERY)).toEqual([]);
    expect(parseLsofOwners(`p1\nu501\np2\nn${theirs}\n`, QUERY)).toEqual([]);
    // The name only matches whole.
    expect(parseLsofOwners(`p1\nu501\nn${theirs}0\nn x${theirs}\nn${theirs} (ESTABLISHED)\n`, QUERY)).toEqual([]);
    expect(parseLsofOwners("\u0000".repeat(1000), QUERY)).toEqual([]);
  });

  it("calls only the same user the same user", () => {
    expect(judgeUids(["501"], 501)).toBe("same_user");
    expect(judgeUids(["501", "501"], 501)).toBe("same_user");
    expect(judgeUids(["502"], 501)).toBe("other_user");
    expect(judgeUids(["0"], 501)).toBe("other_user");
    expect(judgeUids(["501", "0"], 501)).toBe("other_user");
    expect(judgeUids(["0"], 0)).toBe("same_user");
    // An empty answer is not "nobody else": a normal user's lsof shows only that user's processes.
    expect(judgeUids([], 501)).toBe("unknown");
    expect(judgeUids(["501"], undefined)).toBe("unknown");
  });

  it("runs lsof by its absolute path, with fixed arguments, and takes an empty answer as unknown", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const mac = (answer: string | Error) =>
      createPeerCheck({
        platform: "darwin",
        uid: 501,
        sleep: noSleep,
        run: async (file, args) => {
          calls.push({ file, args });
          if (answer instanceof Error) throw answer;
          return answer;
        },
      });
    expect(await mac(`p700\nu501\nn${theirs}\n`)(QUERY)).toBe("same_user");
    expect(calls[0]).toEqual({ file: "/usr/sbin/lsof", args: ["-nP", "-w", "-Fpun", "-iTCP:8080"] });
    expect(await mac(`p700\nu502\nn${theirs}\n`)(QUERY)).toBe("other_user");
    calls.length = 0;
    expect(await mac("")(QUERY)).toBe("unknown");
    expect(calls.length).toBeGreaterThan(1);
    expect(await mac(new Error("spawn failed"))(QUERY)).toBe("unknown");
    expect(await mac(`p700\nu501\nn${own}\n`)(QUERY)).toBe("unknown");
  });
});

describe("other systems", () => {
  it("cannot check, and says so, and runs nothing", async () => {
    const ran: string[] = [];
    for (const platform of ["freebsd", "win32", "aix"] as const) {
      const record = async (what: string) => {
        ran.push(what);
        return "";
      };
      const check = createPeerCheck({ platform, uid: 1000, sleep: noSleep, run: record, readFile: record });
      expect(await check(QUERY)).toBe("unknown");
    }
    expect(ran).toEqual([]);
  });
});
