/**
 * The optional OpenBot connection, against a fake OpenBot that records every request. All agents,
 * memories and keys are made up.
 */
import {
  applyOpenBotConnection,
  connectOpenBot,
  importBundleToOpenBotZip,
  openBotMessage,
  OPENBOT_TRANSFER_MANIFEST,
  readOpenBotConnectionKey,
  type PeerCheck,
  type PeerVerdict,
  resolveOpenBotMcpDir,
  type OpenBotRequest,
} from "@arbory/adapter-openbot";
import { LocalSnapshotStore, type BundleManifest, type BundlePayload } from "@arbory/core";
import { scanTextForSecrets } from "@arbory/scanner";
import { unzipSync, zipSync } from "fflate";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openBotLossLine, openBotStatusLines } from "./openbot-refresh.js";
import { buildMachineScanPayload } from "./scan-protocol.js";
import { loginWithToken, openOpenBotSessionForHome, previewSync, reconcileDaemonOnce, runScan, startDaemon, syncAgentWithApprovalGate } from "./index.js";

const CLI_BIN = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");
const tmpDirs: string[] = [];
const servers: Server[] = [];
const tcpServers: TcpServer[] = [];

/**
 * Only `Date` is controlled; sockets and timers stay real. A scan or sync reads the same clock for its
 * wait limit, so `waitMinutes` must be longer than all `advance` steps of the test together.
 */
function controlClock(start = Date.parse("2026-12-20T12:00:00.000Z")) {
  let now = start;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  return {
    advance(ms: number) {
      now += ms;
      vi.setSystemTime(now);
    },
  };
}

const waitFor = async (check: () => boolean, timeoutMs = 10_000, label = "condition") => {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() >= end) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
    }
    await new Promise((done) => setTimeout(done, 10));
  }
};

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const server of tcpServers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-connection-test-"));
  tmpDirs.push(dir);
  return dir;
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void): Promise<number> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    handler(req, res, Buffer.concat(chunks));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  return (server.address() as { port: number }).port;
}

// ---------------------------------------------------------------- fake OpenBot

const MEMORY_TOOLS = ["list_memories", "create_memory", "update_memory", "delete_memory"];

type Fault = "401" | "500" | "redirect" | "hang" | "garbage" | "huge" | "rpc-error" | null;

async function fakeOpenBot() {
  const key = randomBytes(32).toString("base64url");
  const handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => {
    const message = JSON.parse(body.toString("utf8") || "{}") as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: { agentId?: string } };
    };
    bot.requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      rpc: message.method ?? "",
      ...(message.params?.name ? { tool: message.params.name } : {}),
      auth: req.headers.authorization ?? "",
      host: req.headers.host ?? "",
    });
    if (bot.closeAfter !== null && bot.requests.length >= bot.closeAfter) {
      res.once("close", () => void bot.close());
    }
    const agentId = message.params?.arguments?.agentId ?? "";
    const fault = bot.fault ?? (message.method === "tools/call" ? (bot.listFault.get(agentId) ?? null) : null);
    if (fault === "401") return void res.writeHead(401).end();
    if (fault === "500") return void res.writeHead(500).end(`failed for ${req.headers.authorization}`);
    if (fault === "redirect") return void res.writeHead(307, { location: `http://127.0.0.1:${bot.port}/other` }).end();
    if (fault === "hang") return;
    res.setHeader("content-type", "application/json");
    if (fault === "garbage") return void res.end("<html>not an answer</html>");
    if (fault === "huge") return void res.end(Buffer.alloc(5 * 1024 * 1024, " "));
    if (fault === "rpc-error") {
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -1, message: bot.key } }));
    }
    const reply = (result: unknown) => res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    if (message.method === "initialize") return void reply({ protocolVersion: "2025-06-18", capabilities: {} });
    if (message.method === "notifications/initialized") return void res.writeHead(202).end();
    if (message.method === "tools/list") return void reply({ tools: bot.tools.map((name) => ({ name })) });
    const memories = bot.memories.get(agentId);
    if (!memories) return void reply({ isError: true, content: [{ type: "text", text: "not_found" }] });
    const value = { memories: memories.map((text, i) => ({ id: `m${i}`, text, origin: "person" })) };
    return void reply({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
  };
  const track = (port: number) => {
    const server = servers.find((s) => (s.address() as { port?: number } | null)?.port === port);
    server?.on("connection", (socket) => {
      bot.sockets += 1;
      socket.once("close", () => {
        bot.closedSockets += 1;
      });
    });
  };
  const bot = {
    key,
    dir: join(makeTmp(), "mcp"),
    port: 0,
    sockets: 0,
    closedSockets: 0,
    memories: new Map<string, string[]>(),
    tools: [...MEMORY_TOOLS],
    /** Applies to every request, or to the list of one agent. */
    fault: null as Fault,
    listFault: new Map<string, Fault>(),
    requests: [] as Array<{ method: string; url: string; rpc: string; tool?: string; auth: string; host: string }>,
    /** OpenBot closes after it has answered this many requests. */
    closeAfter: null as number | null,
    close: async () => {
      const server = servers.find((s) => (s.address() as { port?: number } | null)?.port === bot.port);
      if (!server) return;
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
    restart: async () => {
      await bot.close();
      bot.port = await listen(handler);
      track(bot.port);
      mkdirSync(join(bot.dir, "clients"), { recursive: true, mode: 0o700 });
      writeFileSync(join(bot.dir, "port"), String(bot.port), { mode: 0o600 });
    },
    connect: () => {
      mkdirSync(join(bot.dir, "clients"), { recursive: true, mode: 0o700 });
      writeFileSync(join(bot.dir, "port"), String(bot.port), { mode: 0o600 });
      writeFileSync(join(bot.dir, "clients", "arbory"), bot.key, { mode: 0o600 });
    },
    revoke: () => rmSync(join(bot.dir, "clients", "arbory"), { force: true }),
    /** What was asked, as `rpc method` or `rpc method tool`. */
    asked: () => bot.requests.map((r) => (r.tool ? `${r.rpc} ${r.tool}` : r.rpc)),
  };
  bot.port = await listen(handler);
  track(bot.port);
  return bot;
}

const ALLOWED = new Set(["initialize", "notifications/initialized", "tools/list", "tools/call list_memories"]);

function expectOnlyAllowed(bot: Awaited<ReturnType<typeof fakeOpenBot>>): void {
  expect(bot.requests.filter((r) => r.method !== "POST" || r.url !== "/mcp")).toEqual([]);
  expect(bot.asked().filter((asked) => !ALLOWED.has(asked))).toEqual([]);
  expect(bot.requests.filter((r) => r.auth !== `Bearer ${bot.key}` || r.host !== `127.0.0.1:${bot.port}`)).toEqual([]);
}

/** A listener that never answers and counts every byte it receives. */
async function silentListener(port = 0) {
  const seen = { bytes: 0, text: "", connections: 0, closed: 0 };
  const sockets = new Set<import("node:net").Socket>();
  const waiting: Array<{ count: number; wake: () => void }> = [];
  const server = createTcpServer((socket) => {
    seen.connections += 1;
    sockets.add(socket);
    socket.on("close", () => (seen.closed += 1));
    for (const w of waiting.filter((w) => seen.connections >= w.count)) w.wake();
    socket.on("data", (chunk) => {
      seen.bytes += chunk.length;
      seen.text += chunk.toString("latin1");
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  tcpServers.push(server);
  return Object.assign(seen, {
    port: (server.address() as { port: number }).port,
    /** Resolves when the listener has accepted this many connections in all. Fails after 5 s. */
    accepted: (count = 1) =>
      new Promise<void>((resolve, reject) => {
        if (seen.connections >= count) return resolve();
        const timer = setTimeout(() => reject(new Error(`the listener accepted ${seen.connections} of ${count} connections`)), 5_000);
        waiting.push({ count, wake: () => (clearTimeout(timer), resolve()) });
      }),
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  });
}

/** A check for tests that records what it was asked and always says the same user. */
function verdictsFor() {
  const asked: Array<{ serverPort: number; clientPort: number }> = [];
  const check: PeerCheck = async (query) => {
    asked.push(query);
    return "same_user";
  };
  return Object.assign(check, { asked });
}

// ---------------------------------------------------------------- fake Arbory Cloud

async function fakeCloud() {
  const bodies: string[] = [];
  /** The exact text of every scan report that was sent. */
  const scanBodies: string[] = [];
  const blobs = new Map<string, Buffer>();
  const latest = new Map<string, { manifest: BundleManifest; blobs: Record<string, string> }>();
  const scans: Array<Array<{ agent_uid: string; display_name: string; sources: string[]; stats: { memory_items: number }; coverage: Record<string, string> }>> = [];
  const decisions = new Map<string, "accepted" | "declined" | "pending">();
  const cloud = {
    decision: "accepted" as "accepted" | "pending",
    uploads: 0,
    onUpload: null as null | ((manifest: BundleManifest) => void),
    acceptAll: () => {
      cloud.decision = "accepted";
      for (const uid of decisions.keys()) decisions.set(uid, "accepted");
    },
    accept: (uid: string) => decisions.set(uid, "accepted"),
  };
  const port = await listen((req, res, raw) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    bodies.push(`${req.url}\n${JSON.stringify(req.headers)}\n${raw.toString("utf8")}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const json = () => JSON.parse(raw.toString("utf8"));
    if (url.pathname === "/api/v1/machine/scan") {
      scanBodies.push(raw.toString("utf8"));
      const agents = json().agents as (typeof scans)[number];
      scans.push(agents);
      for (const a of agents) if (!decisions.has(a.agent_uid)) decisions.set(a.agent_uid, cloud.decision);
      return send(200, { discoveries: agents.map((a) => ({ agent_uid: a.agent_uid, decision: decisions.get(a.agent_uid), sync_state: "none" })) });
    }
    if (url.pathname === "/api/v1/machine/decisions") {
      return send(200, { decisions: [...decisions].map(([agent_uid, decision]) => ({ agent_uid, decision, decided_at: null })) });
    }
    if (url.pathname.endsWith("/state") || url.pathname.endsWith("/host-status")) return send(200, { ok: true });
    const found = /^\/api\/v1\/sync\/agents\/([^/]+)\/latest$/.exec(url.pathname);
    if (found) {
      const copy = latest.get(decodeURIComponent(found[1]!));
      return copy ? send(200, copy) : send(404, { error: "not_found" });
    }
    if (url.pathname === "/api/v1/sync/blobs/check") {
      return send(200, { missing: (json().digests as string[]).filter((d) => !blobs.has(d)) });
    }
    const blob = /^\/api\/v1\/sync\/blobs\/([0-9a-f]{64})$/.exec(url.pathname);
    if (blob) {
      blobs.set(blob[1]!, raw);
      return send(201, { stored: true });
    }
    if (url.pathname === "/api/v1/sync/snapshots") {
      const manifest = json().manifest as BundleManifest;
      cloud.uploads += 1;
      latest.set(manifest.agent_uid, {
        manifest,
        blobs: Object.fromEntries(manifest.files.map((f) => [f.bundle_path, blobs.get(f.sha256)!.toString("base64")])),
      });
      cloud.onUpload?.(manifest);
      return send(201, { snapshot_id: manifest.snapshot_id });
    }
    return send(404, { error: "unhandled" });
  });
  return Object.assign(cloud, {
    url: `http://127.0.0.1:${port}`,
    bodies,
    scanBodies,
    latest,
    scans,
    copyOf(name: string): BundlePayload {
      const copy = [...latest.values()].find((c) => c.manifest.agent.display_name === name);
      if (!copy) throw new Error(`no copy of ${name}`);
      return {
        manifest: copy.manifest,
        blobs: new Map(Object.entries(copy.blobs).map(([path, b]) => [path, new Uint8Array(Buffer.from(b, "base64"))])),
      };
    },
  });
}

const textOf = (bundle: BundlePayload, path: string) => new TextDecoder().decode(bundle.blobs.get(path));
const recordOf = (bundle: BundlePayload) => JSON.parse(textOf(bundle, "openbot/agent.json"));
const memoriesOf = (bundle: BundlePayload) => (recordOf(bundle).memories as Array<{ text: string }>).map((m) => m.text);

// ---------------------------------------------------------------- a made-up machine

const ATLAS = "agent-11111111-2222-4333-8444-555555555555";
const BEACON = "agent-22222222-3333-4444-8555-666666666666";

const exportAgent = (key: string, name: string, extra: Record<string, unknown>) => ({
  key,
  name,
  title: "",
  description: `${name} does made-up work.`,
  avatarSeed: key,
  avatarHue: null,
  avatar: null,
  provider: "codex",
  model: "default",
  reasoningEffort: "medium",
  notifications: true,
  skills: [],
  files: null,
  routines: [
    { key: "daily", name: "Daily note", instruction: "Write a note.", active: true, timezone: "UTC", schedule: { kind: "daily", time: "08:00" } },
  ],
  oneTimeRoutines: [],
  webhookRoutines: [],
  memories: [],
  archivedMemories: [],
  ...extra,
});

async function machine(options: { withExport?: boolean } = {}) {
  const bot = await fakeOpenBot();
  const cloud = await fakeCloud();
  const root = makeTmp();
  const homeDir = join(root, "home");
  const arboryHome = join(root, "arbory");
  for (const id of [ATLAS, BEACON]) {
    mkdirSync(join(homeDir, "OpenBot", "Agents", id), { recursive: true });
    writeFileSync(join(homeDir, "OpenBot", "Agents", id, "AGENTS.md"), `# Rules of ${id}\n`);
  }
  const exportZip = join(root, "export.zip");
  writeFileSync(
    exportZip,
    zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: new TextEncoder().encode(
        JSON.stringify({
          format: "openbot-instance-transfer",
          version: 1,
          source: { appVersion: "0.94.0", exportedAt: "2026-12-01T10:00:00.000Z" },
          agents: [
            exportAgent(ATLAS, "Atlas", {
              memories: [
                { text: "Ana reads mail at ana@example.test", inclusion: "essential" },
                { text: "The shed key is green", inclusion: "searchable" },
              ],
              archivedMemories: ["An old fact"],
            }),
            exportAgent(BEACON, "Beacon", { memories: [{ text: "Beacon likes short reports" }] }),
          ],
          settings: null,
        }),
      ),
      [`agents/${ATLAS}/skills/report/SKILL.md`]: new TextEncoder().encode("---\nname: report\ndescription: Report\n---\nBody.\n"),
    }),
  );
  bot.memories.set(ATLAS, ["Ana reads mail at [redacted-email]", "The shed key is green"]);
  bot.memories.set(BEACON, ["Beacon likes short reports"]);
  bot.connect();
  loginWithToken({ server: cloud.url, token: "ek_mach_connection_test", arboryHome });

  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const env = { OPENBOT_MCP_DIR: bot.dir };
  const common = { arboryHome, homeDir, env, log, warn: log };
  const m = {
    bot,
    cloud,
    root,
    homeDir,
    arboryHome,
    exportZip,
    env,
    logs,
    said: () => logs.splice(0).join("\n"),
    scan: (extra: Record<string, unknown> = {}) =>
      runScan({ ...common, ...(options.withExport === false ? {} : { openbotExport: exportZip }), pollIntervalMs: 20, waitMinutes: 0.02, ...extra }),
    sync: async (id: string, extra: Record<string, unknown> = {}) => {
      const outcome = await syncAgentWithApprovalGate({ ...common, agentSelector: `openbot:${id}`, ...extra });
      if (outcome.status !== "synced") throw new Error(outcome.status);
      return outcome.result;
    },
  };
  return m;
}

/** Every file under a folder, as one text. */
function allText(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .map((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return allText(path);
      return statSync(path).isFile() ? readFileSync(path, "utf8") : "";
    })
    .join("\n");
}

// ---------------------------------------------------------------- the client

describe("the requests that can be made to OpenBot", () => {
  it("are a fixed list, and anything else is refused before it is sent", async () => {
    const bot = await fakeOpenBot();
    for (const request of [
      { method: "tools/call", tool: "delete_memory", agentId: ATLAS },
      { method: "tools/call", tool: "create_memory", agentId: ATLAS },
      { method: "tools/call", tool: "update_memory", agentId: ATLAS },
      { method: "tools/call", tool: "send_task", agentId: ATLAS },
      { method: "tools/call", agentId: ATLAS },
      { method: "resources/list" },
      { method: "ping" },
    ]) {
      expect(() => openBotMessage(request as unknown as OpenBotRequest, 1)).toThrow("Arbory does not make this request");
    }
    // Nothing of a value that was given reaches the message.
    const message = openBotMessage(
      { method: "tools/call", tool: "list_memories", agentId: ATLAS, name: "delete_memory" } as unknown as OpenBotRequest,
      7,
    );
    expect(message).toEqual({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_memories", arguments: { agentId: ATLAS } } });
    expect(bot.requests).toEqual([]);
  });

  it("finds OpenBot's folder as OpenBot's own helper does", () => {
    const at = (platform: NodeJS.Platform, env: Record<string, string> = {}) =>
      resolveOpenBotMcpDir({ platform, env, homeDir: "/home/a" });
    expect(at("linux")).toBe("/home/a/.config/OpenBot/mcp");
    expect(at("linux", { XDG_CONFIG_HOME: "/cfg" })).toBe("/cfg/OpenBot/mcp");
    expect(at("darwin")).toBe("/home/a/Library/Application Support/OpenBot/mcp");
    expect(at("win32", { APPDATA: "/roaming" })).toBe("/roaming/OpenBot/mcp");
    expect(at("linux", { OPENBOT_MCP_DIR: "/elsewhere" })).toBe("/elsewhere");
  });

  it("connects, lists one agent, and says which agent is not shared", async () => {
    const bot = await fakeOpenBot();
    bot.connect();
    bot.memories.set(ATLAS, ["One"]);
    const connection = await connectOpenBot({ dir: bot.dir });
    expect(connection).toMatchObject({ state: "connected", otherTools: 0, canListMemories: true });
    expect(await connection.listMemories(ATLAS)).toEqual({ kind: "memories", texts: ["One"] });
    expect(await connection.listMemories(BEACON)).toEqual({ kind: "not_shared" });
    expect(connection.state).toBe("connected");
    expect(bot.asked()).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call list_memories", "tools/call list_memories"]);
    expectOnlyAllowed(bot);
  });

  it("says when the connection allows more, or lacks the Memory permission", async () => {
    const bot = await fakeOpenBot();
    bot.connect();
    bot.tools = [...MEMORY_TOOLS, "send_task", "stop_task"];
    expect(await connectOpenBot({ dir: bot.dir })).toMatchObject({ otherTools: 2, canListMemories: true });
    bot.tools = ["send_task"];
    const without = await connectOpenBot({ dir: bot.dir });
    expect(without).toMatchObject({ state: "connected", canListMemories: false });
    expect(await without.listMemories(ATLAS)).toEqual({ kind: "unavailable" });
    expectOnlyAllowed(bot);
  });

  it.each([
    ["401", "revoked"],
    ["500", "disconnected"],
    ["redirect", "disconnected"],
    ["hang", "disconnected"],
    ["garbage", "disconnected"],
    ["huge", "disconnected"],
    ["rpc-error", "disconnected"],
  ] as const)("fails closed on %s, with a reason that holds nothing of the answer", async (fault, state) => {
    const bot = await fakeOpenBot();
    bot.connect();
    bot.fault = fault;
    // Only the hang ends by the time limit. The other answers must not meet it on a slow machine.
    const connection = await connectOpenBot({ dir: bot.dir, timeoutMs: fault === "hang" ? 2_000 : 10_000 });
    expect(connection.state).toBe(state);
    expect(JSON.stringify(connection)).not.toContain(bot.key);
    expect(await connection.listMemories(ATLAS)).toEqual({ kind: "unavailable" });
    // One request, and no second one anywhere else.
    expect(bot.asked()).toEqual(["initialize"]);
    expectOnlyAllowed(bot);
  });

  it("says that OpenBot does not run, and tells a revoked key from none", async () => {
    const bot = await fakeOpenBot();
    expect((await connectOpenBot({ dir: bot.dir })).state).toBe("not_set_up");
    expect((await connectOpenBot({ dir: bot.dir, seenBefore: true })).state).toBe("revoked");
    bot.connect();
    writeFileSync(join(bot.dir, "port"), "1");
    expect((await connectOpenBot({ dir: bot.dir })).state).toBe("not_running");
    rmSync(join(bot.dir, "port"));
    expect((await connectOpenBot({ dir: bot.dir })).state).toBe("not_running");
    writeFileSync(join(bot.dir, "port"), "not a port");
    expect((await connectOpenBot({ dir: bot.dir })).state).toBe("disconnected");
    expect(bot.requests).toEqual([]);
  });

  it.each([
    ["a link", (file: string, key: string) => {
      writeFileSync(`${file}.real`, key, { mode: 0o600 });
      symlinkSync(`${file}.real`, file);
    }, "is a link"],
    ["a folder", (file: string) => mkdirSync(file), "is not a regular file"],
    ["readable by others", (file: string, key: string) => {
      writeFileSync(file, key);
      chmodSync(file, 0o640);
    }, "can be read by other users"],
    ["of another form", (file: string) => writeFileSync(file, "token=abc\n", { mode: 0o600 }), "does not hold a key"],
  ])("refuses a key file that is %s, and sends nothing", async (_what, make, reason) => {
    const bot = await fakeOpenBot();
    bot.connect();
    const file = join(bot.dir, "clients", "arbory");
    rmSync(file);
    make(file, bot.key);
    const connection = await connectOpenBot({ dir: bot.dir });
    expect(connection.state).toBe("disconnected");
    expect(connection.reason).toContain(reason);
    expect(bot.requests).toEqual([]);
  });

  it("makes the key a secret for the filter, whatever an allowlist says", async () => {
    const bot = await fakeOpenBot();
    bot.connect();
    await connectOpenBot({ dir: bot.dir });
    const found = scanTextForSecrets("notes.md", `first line\nsee ${bot.key} there\n`);
    expect(found).toMatchObject([{ rule_id: "arbory-held-key", line: 2 }]);
    expect(scanTextForSecrets("notes.md", bot.key, new Set(found.map((f) => f.match_hash)))).toHaveLength(1);
  });
});

describe("who is at the other end of OpenBot's port", () => {
  const verdictsOf = (...verdicts: PeerVerdict[]) => {
    const asked: Array<{ serverPort: number; clientPort: number }> = [];
    const check: PeerCheck = async (query) => {
      asked.push(query);
      return verdicts[Math.min(asked.length, verdicts.length) - 1]!;
    };
    return Object.assign(check, { asked });
  };

  /**
   * A check that answers only after the listener has accepted the connection, and that then keeps the
   * connection open and undecided for a moment. What the listener has seen in that moment is recorded.
   * `listeners` has, for the n-th check, the listener that the n-th connection goes to (none: answer at once).
   */
  const verdictsAfterAccept = (verdicts: PeerVerdict[], listeners: Array<Awaited<ReturnType<typeof silentListener>> | null>, holdMs = 200) => {
    const asked: Array<{ serverPort: number; clientPort: number }> = [];
    const whileUndecided: Array<{ accepted: number; open: number; bytes: number } | null> = [];
    const check: PeerCheck = async (query) => {
      const n = asked.length;
      asked.push(query);
      const listener = listeners[n] ?? null;
      if (!listener) {
        whileUndecided.push(null);
        return verdicts[Math.min(n, verdicts.length - 1)]!;
      }
      await listener.accepted(1);
      await new Promise((done) => setTimeout(done, holdMs));
      whileUndecided.push({ accepted: listener.connections, open: listener.connections - listener.closed, bytes: listener.bytes });
      return verdicts[Math.min(n, verdicts.length - 1)]!;
    };
    return Object.assign(check, { asked, whileUndecided });
  };

  const withKeyFor = async (port: number) => {
    const bot = await fakeOpenBot();
    bot.port = port;
    bot.connect();
    return bot;
  };

  it("sends not one byte of the key to a program of another user", async () => {
    const stranger = await silentListener();
    const bot = await withKeyFor(stranger.port);
    // The check answers after the program has accepted the connection, and after it has held it open
    // and undecided for a moment. The request is queued in that moment: no byte of it may arrive.
    const check = verdictsAfterAccept(["other_user"], [stranger]);
    const connection = await connectOpenBot({ dir: bot.dir, peerCheck: check, timeoutMs: 2_000 });
    expect(connection.state).toBe("disconnected");
    expect(connection.reason).toBe("another program uses OpenBot's port");
    expect(check.whileUndecided).toEqual([{ accepted: 1, open: 1, bytes: 0 }]);
    expect(stranger.bytes).toBe(0);
    expect(stranger.connections).toBe(1);
    // The check was about the connection that would have carried the key.
    expect(check.asked).toHaveLength(1);
    expect(check.asked[0]!.serverPort).toBe(stranger.port);
    expect(check.asked[0]!.clientPort).not.toBe(stranger.port);
    expect(await connection.listMemories(ATLAS)).toEqual({ kind: "unavailable" });
    expect(stranger.bytes).toBe(0);
  });

  it("sends nothing when it cannot find out who is at the other end", async () => {
    const unknown = await silentListener();
    const bot = await withKeyFor(unknown.port);
    const connection = await connectOpenBot({ dir: bot.dir, peerCheck: verdictsOf("unknown"), timeoutMs: 2_000 });
    expect(connection).toMatchObject({ state: "disconnected", reason: "Arbory could not check which program uses OpenBot's port" });
    expect(unknown.bytes).toBe(0);
    // A check that fails is the same as one that does not know.
    const broken = await connectOpenBot({ dir: bot.dir, peerCheck: async () => Promise.reject(new Error(bot.key)), timeoutMs: 2_000 });
    expect(broken).toMatchObject({ state: "disconnected", reason: "Arbory could not check which program uses OpenBot's port" });
    expect(JSON.stringify(broken)).not.toContain(bot.key);
    expect(unknown.bytes).toBe(0);
  });

  it("works with a program of the same user, and checks each new connection", async () => {
    const bot = await fakeOpenBot();
    bot.connect();
    const check = verdictsOf("same_user");
    const connection = await connectOpenBot({ dir: bot.dir, peerCheck: check });
    expect(connection).toMatchObject({ state: "connected", canListMemories: true });
    bot.memories.set(ATLAS, ["One"]);
    expect(await connection.listMemories(ATLAS)).toEqual({ kind: "memories", texts: ["One"] });
    expect(await connection.listMemories(ATLAS)).toEqual({ kind: "memories", texts: ["One"] });
    // One verified connection carries the whole run.
    expect(check.asked).toHaveLength(1);
    expect(bot.asked()).toHaveLength(5);

    // Where OpenBot closed it, the next request opens one, and that one is checked too.
    servers[0]!.closeAllConnections();
    expect(await connection.listMemories(ATLAS)).toEqual({ kind: "memories", texts: ["One"] });
    expect(check.asked).toHaveLength(2);
    expectOnlyAllowed(bot);
  });

  it("checks again when another program has taken the port after the first request", async () => {
    const bot = await fakeOpenBot();
    bot.connect();
    bot.memories.set(ATLAS, ["One"]);
    // The first connection is OpenBot's. Later ones are not.
    // The second connection goes to the program that takes the port below; it is put in `listeners` then.
    const listeners: Array<Awaited<ReturnType<typeof silentListener>> | null> = [null, null];
    const check = verdictsAfterAccept(["same_user", "other_user"], listeners);
    const connection = await connectOpenBot({ dir: bot.dir, peerCheck: check, timeoutMs: 2_000 });
    expect(connection.state).toBe("connected");
    const requests = bot.requests.length;

    // OpenBot closes. Another program listens on the same port.
    const server = servers.shift()!;
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    const stranger = await silentListener(bot.port);
    listeners[1] = stranger;
    expect(await connection.listMemories(ATLAS)).toEqual({ kind: "unavailable" });
    expect(check.whileUndecided).toEqual([null, { accepted: 1, open: 1, bytes: 0 }]);
    expect(stranger.connections).toBe(1);
    expect(stranger.bytes).toBe(0);
    expect(stranger.text).not.toContain(bot.key);
    expect(check.asked).toHaveLength(2);
    expect(connection).toMatchObject({ state: "disconnected", reason: "another program uses OpenBot's port" });
    expect(bot.requests.length).toBe(requests);
  });

  it("has no setting in the environment or in a command that turns the check off", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const peer = readFileSync(resolve(here, "..", "..", "adapter-openbot", "src", "connection-peer.ts"), "utf8");
    expect(peer).not.toMatch(/(ARBORY|OPENBOT)_[A-Z_]+/);
    for (const file of ["bin.ts", "index.ts", "openbot-refresh.ts"]) {
      expect(readFileSync(resolve(here, file), "utf8"), file).not.toMatch(/peerCheck/);
    }
  });
});

// ---------------------------------------------------------------- the key and the secret filter

describe("the key of the connection and the secret filter", () => {
  const keyFile = (bot: Awaited<ReturnType<typeof fakeOpenBot>>) => join(bot.dir, "clients", "arbory");
  const held = (bot: Awaited<ReturnType<typeof fakeOpenBot>>) =>
    scanTextForSecrets("notes.md", `see ${bot.key} there\n`).some((f) => f.rule_id === "arbory-held-key");

  it.each([
    ["readable by the group", 0o640, "can be read by other users"],
    ["readable by all", 0o644, "can be read by other users"],
    ["writable by all", 0o666, "can be read by other users"],
  ])("knows a key in a file that is %s, and still refuses the file", async (_what, mode, reason) => {
    const bot = await fakeOpenBot();
    bot.connect();
    chmodSync(keyFile(bot), mode);
    expect(held(bot)).toBe(false);
    const connection = await connectOpenBot({ dir: bot.dir });
    expect(connection.state).toBe("disconnected");
    expect(connection.reason).toContain(reason);
    expect(bot.requests).toEqual([]);
    expect(held(bot)).toBe(true);
  });

  it("knows what has the shape of a key in a file with more in it, and refuses the file", async () => {
    const bot = await fakeOpenBot();
    const second = randomBytes(32).toString("base64url");
    bot.connect();
    writeFileSync(keyFile(bot), `# made by a tool\nkey=${bot.key}\nbackup: ${second}\nshort: abc123\n`, { mode: 0o600 });
    const connection = await connectOpenBot({ dir: bot.dir });
    expect(connection.state).toBe("disconnected");
    expect(connection.reason).toContain("does not hold a key");
    expect(bot.requests).toEqual([]);
    expect(held(bot)).toBe(true);
    expect(scanTextForSecrets("notes.md", second).some((f) => f.rule_id === "arbory-held-key")).toBe(true);
    expect(scanTextForSecrets("notes.md", "abc123 is short").some((f) => f.rule_id === "arbory-held-key")).toBe(false);
    // The same, when others can also read the file.
    const other = await fakeOpenBot();
    other.connect();
    writeFileSync(keyFile(other), `${other.key}\nmore\n`, { mode: 0o644 });
    expect((await connectOpenBot({ dir: other.dir })).state).toBe("disconnected");
    expect(held(other)).toBe(true);
  });

  it("does not follow a link to know a key", async () => {
    const bot = await fakeOpenBot();
    bot.connect();
    const real = `${keyFile(bot)}.real`;
    writeFileSync(real, bot.key, { mode: 0o600 });
    rmSync(keyFile(bot));
    symlinkSync(real, keyFile(bot));
    expect((await connectOpenBot({ dir: bot.dir })).reason).toContain("is a link");
    expect(held(bot)).toBe(false);
  });

  it.each([
    ["scan", (m: Awaited<ReturnType<typeof machine>>) => m.scan()],
    ["sync", (m: Awaited<ReturnType<typeof machine>>) => m.sync(ATLAS)],
  ])("holds back a note with the key in %s when the key file is readable by others", async (_cmd, run) => {
    const m = await machine();
    chmodSync(join(m.bot.dir, "clients", "arbory"), 0o644);
    appendFileSync(join(m.homeDir, "OpenBot", "Agents", ATLAS, "AGENTS.md"), `Remember this string: ${m.bot.key}\n`);
    await m.scan();
    await run(m);
    expect(m.said()).toContain("the key file of the connection can be read by other users");
    expect(m.bot.requests).toEqual([]);
    expect(m.cloud.bodies.some((body) => body.includes(m.bot.key))).toBe(false);
    expect(m.cloud.uploads).toBeGreaterThan(0);
    expect(allText(m.arboryHome)).not.toContain(m.bot.key);
  });
});

// ---------------------------------------------------------------- what is made known from a refused file

describe("what a refused key file makes known to the secret filter", () => {
  const refusedFile = async (content: string) => {
    const bot = await fakeOpenBot();
    bot.connect();
    const file = join(bot.dir, "clients", "arbory");
    writeFileSync(file, content, { mode: 0o644 });
    chmodSync(file, 0o644);
    const connection = await connectOpenBot({ dir: bot.dir });
    return { bot, connection };
  };
  const held = (text: string) => scanTextForSecrets("notes.md", text).some((f) => f.rule_id === "arbory-held-key");
  const realKey = () => randomBytes(32).toString("base64url");
  const separators = ["-".repeat(43), "_".repeat(43), "a".repeat(43), "hello_world_".repeat(4).slice(0, 43), "-".repeat(80)];

  it("does not hold back a note because of a string that cannot be a key", async () => {
    const { connection } = await refusedFile(`${separators.join("\n")}\n`);
    expect(connection.state).toBe("disconnected");
    for (const junk of separators) {
      expect(held(`# Title\n${junk}\nText below.\n`), junk).toBe(false);
    }
    expect(held("A table\n| a | b |\n|---|---|\n")).toBe(false);
  });

  it("still uploads a note with a separator, when the key file holds such strings", async () => {
    const m = await machine();
    writeFileSync(join(m.bot.dir, "clients", "arbory"), `${separators.join("\n")}\n${m.bot.key}\n`, { mode: 0o644 });
    chmodSync(join(m.bot.dir, "clients", "arbory"), 0o644);
    appendFileSync(join(m.homeDir, "OpenBot", "Agents", ATLAS, "AGENTS.md"), `Rules\n${"-".repeat(43)}\nMore rules.\n`);
    await m.scan();
    expect(textOf(m.cloud.copyOf("Atlas"), "openbot/AGENTS.md")).toContain(`${"-".repeat(43)}\nMore rules.`);
    expect(m.cloud.bodies.some((body) => body.includes(m.bot.key))).toBe(false);
  });

  it("holds back a real key that comes after 4,096 bytes and after 8 strings that are not keys", async () => {
    const key = realKey();
    const junk = separators.slice(0, 4).concat(separators).slice(0, 8);
    const header = `# written by a tool\n${"x ".repeat(2500)}\n`;
    expect(header.length).toBeGreaterThan(4096);
    const { bot, connection } = await refusedFile(`${header}${junk.join("\n")}\nkey: ${key}\n`);
    expect(connection.state).toBe("disconnected");
    expect(bot.requests).toEqual([]);
    expect(held(`see ${key} there`)).toBe(true);
    // A key with text right beside it is held back too: the filter is not narrowed to whole words.
    expect(held(`token${key}end`)).toBe(true);
    expect(held("see ---------------------------------------------------- there")).toBe(false);
  });

  it("finds a key that crosses a read boundary, and many strings before it", async () => {
    const key = realKey();
    const content = `${"#".repeat(4079)}\n${key}\n`;
    expect(content.indexOf(key)).toBeLessThan(4096);
    expect(content.indexOf(key) + key.length).toBeGreaterThan(4096);
    await refusedFile(content);
    expect(held(`see ${key} there`)).toBe(true);

    const other = realKey();
    const many = Array.from({ length: 150 }, (_, i) => `q${i}`.repeat(20).slice(0, 43)).join("\n");
    await refusedFile(`${many}\n${other}\n`);
    expect(held(`see ${other} there`)).toBe(true);
  });

  it("reads a bounded part of a large file and refuses the file", async () => {
    const inside = realKey();
    const outside = realKey();
    const filler = "# filler\n".repeat(8_000);
    expect(filler.length).toBeGreaterThan(65_536);
    const content = `${inside}\n${filler}${outside}\n`;
    const { bot, connection } = await refusedFile(content);
    expect(connection).toMatchObject({ state: "disconnected" });
    expect(connection.reason).toContain("too large");
    expect(bot.requests).toEqual([]);
    expect(held(`see ${inside} there`)).toBe(true);
    // The limit: what is past the bound of 64 KiB is not read.
    expect(held(`see ${outside} there`)).toBe(false);
  });

  it("always knows the key of a file that can be used, also one that looks like junk", () => {
    const dir = join(makeTmp(), "mcp");
    mkdirSync(join(dir, "clients"), { recursive: true, mode: 0o700 });
    const odd = "Z".repeat(43);
    writeFileSync(join(dir, "clients", "arbory"), odd, { mode: 0o600 });
    expect(readOpenBotConnectionKey(dir)).toEqual({ found: true, key: odd });
    expect(held(`see ${odd} there`)).toBe(true);
  });
});

// ---------------------------------------------------------------- Windows

describe("the connection on Windows", () => {
  it("opens no socket and sends nothing, with a key file and a listener there, and knows the key", async () => {
    const listener = await silentListener();
    const bot = await fakeOpenBot();
    bot.port = listener.port;
    bot.connect();
    const check = verdictsFor();
    const connection = await connectOpenBot({ dir: bot.dir, platform: "win32", peerCheck: check });
    expect(connection.state).toBe("not_available");
    expect(await connection.listMemories(ATLAS)).toEqual({ kind: "unavailable" });
    expect(listener.connections).toBe(0);
    expect(listener.bytes).toBe(0);
    expect(check.asked).toEqual([]);
    expect(scanTextForSecrets("notes.md", `see ${bot.key} there`).some((f) => f.rule_id === "arbory-held-key")).toBe(true);
    // With no key file, too: nothing to read, nothing to send.
    rmSync(join(bot.dir, "clients", "arbory"));
    expect((await connectOpenBot({ dir: bot.dir, platform: "win32" })).state).toBe("not_available");
    expect(listener.connections).toBe(0);
  });

  it("says once, plainly, that it is not available yet, and sends the person to the export", async () => {
    const lines = openBotStatusLines({ state: "not_available", otherTools: 0, canListMemories: false, listMemories: async () => ({ kind: "unavailable" }), check: async () => {}, close: () => {} });
    expect(lines).toEqual([
      "OpenBot connection: not available on Windows yet. To get the memories of OpenBot there, use the OpenBot Transfer export (Server settings > Transfer > Export from this server).",
    ]);
    expect(lines.join("\n")).not.toMatch(/add a connection|MCP access|revoked|disconnected/);
    expect(openBotLossLine("connected", { state: "not_available" })).toBeNull();
  });

  it("keeps the last memories in a scan, says it once, and asks nothing of OpenBot", async () => {
    const m = await machine();
    await m.scan();
    m.said();
    const before = m.bot.requests.length;
    const uploads = m.cloud.uploads;
    const real = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      await m.scan();
      await m.sync(ATLAS);
    } finally {
      Object.defineProperty(process, "platform", { value: real });
    }
    const said = m.said();
    expect(said.split("OpenBot connection: not available on Windows yet.").length - 1).toBe(2);
    expect(said).not.toMatch(/add a connection|MCP access/);
    expect(m.bot.requests.length).toBe(before);
    expect(m.cloud.uploads).toBe(uploads);
    expect(memoriesOf(m.cloud.copyOf("Atlas"))).toContain("The shed key is green");
  });
});

// ---------------------------------------------------------------- a failure during the run

describe("a connection that fails during the run", () => {
  const failed = (reason: string) => `OpenBot connection: failed during this run, because ${reason}. The last memories are kept.`;
  const revoked =
    'OpenBot connection: the key was revoked during this run. The last memories are kept. To connect again, add a connection named "arbory" in OpenBot (Server settings > MCP access).';
  const stopped = "OpenBot connection: OpenBot stopped during this run. The last memories are kept.";
  const times = (text: string, part: string) => text.split(part).length - 1;
  const daemonOnce = async (m: Awaited<ReturnType<typeof machine>>) => {
    const handle = await startDaemon({ arboryHome: m.arboryHome, homeDir: m.homeDir, env: m.env, once: true, log: (l) => m.logs.push(l), warn: (l) => m.logs.push(l) });
    handle.close();
    return m.said();
  };

  const faults = [
    ["status 500", "500", failed("OpenBot answered with status 500")],
    ["a key that is revoked", "401", revoked],
  ] as const;

  it.each(faults)("says it once in sync, scan and the daemon when it ends with %s", async (_what, fault, line) => {
    const sync = await machine();
    await sync.scan();
    sync.said();
    sync.bot.listFault.set(ATLAS, fault);
    const result = await sync.sync(ATLAS);
    const said = sync.said();
    expect(said).toContain("OpenBot connection: connected. Active memories are read from OpenBot.");
    expect(times(said, line)).toBe(1);
    expect(result.pushed_snapshot_id).toBeNull();
    expect(memoriesOf(sync.cloud.copyOf("Atlas"))).toContain("The shed key is green");
    expect(said).not.toContain(sync.bot.key);

    const scan = await machine();
    scan.bot.listFault.set(ATLAS, fault);
    scan.bot.listFault.set(BEACON, fault);
    await scan.scan();
    const scanned = scan.said();
    expect(scanned).toContain("The last memories are kept.");
    expect(scanned).toMatch(fault === "401" ? /the key was revoked/ : /status 500/);
    expect(times(scanned, fault === "401" ? "the key was revoked" : "status 500")).toBe(1);

    const daemon = await machine();
    await daemon.scan();
    daemon.said();
    daemon.bot.listFault.set(ATLAS, fault);
    daemon.bot.listFault.set(BEACON, fault);
    // The daemon reads before it says how the connection is, so its one line is the status line.
    const logged = await daemonOnce(daemon);
    expect(times(logged, fault === "401" ? "the key was revoked" : "status 500")).toBe(1);
    expect(logged).toContain("The last memories are kept.");
  });

  it("says it when OpenBot closes during the run", async () => {
    const sync = await machine();
    await sync.scan();
    sync.said();
    // The greeting of the line about the connection is answered; then OpenBot is gone.
    sync.bot.closeAfter = sync.bot.requests.length + 3;
    await sync.sync(ATLAS);
    const said = sync.said();
    expect(said).toContain("OpenBot connection: connected. Active memories are read from OpenBot.");
    expect(times(said, stopped)).toBe(1);

    const clock = controlClock();
    const scan = await machine();
    scan.cloud.decision = "pending";
    scan.bot.closeAfter = 5; // the greeting and the two lists of the first pass
    const scanning = scan.scan({ openBotMaxAgeMs: 60_000, pollIntervalMs: 20, waitMinutes: 10 });
    await waitFor(() => scan.cloud.scans.length === 1 && scan.bot.closedSockets === 1, 10_000, "first scan and socket close");
    clock.advance(61_000);
    scan.cloud.acceptAll();
    await scanning;
    expect(times(scan.said(), stopped)).toBe(1);

    const daemon = await machine();
    await daemon.scan();
    daemon.said();
    daemon.bot.closeAfter = daemon.bot.requests.length + 3;
    expect(times(await daemonOnce(daemon), "OpenBot connection: OpenBot is not running. The last memories are kept.")).toBe(1);
  });

  it("says it after a timeout", async () => {
    const line = failed("OpenBot did not answer in time");
    const sync = await machine();
    await sync.scan();
    sync.said();
    sync.bot.listFault.set(ATLAS, "hang");
    await sync.sync(ATLAS);
    expect(times(sync.said(), line)).toBe(1);
  }, 60_000);

  it("keeps quiet when the connection works, and when it failed before the run", async () => {
    const m = await machine();
    await m.scan();
    await m.sync(ATLAS);
    expect(m.said()).not.toContain("during this run");
    m.bot.revoke();
    await m.sync(ATLAS);
    const said = m.said();
    expect(said).toContain("OpenBot connection: the key was revoked. The last memories are kept.");
    expect(said).not.toContain("during this run");
  });
});

// ---------------------------------------------------------------- the commands

describe("scan and sync with the connection", () => {
  it("adds the live memories, keeps exact text, and then refreshes without the export file", async () => {
    const m = await machine();
    m.bot.memories.get(ATLAS)!.push("Atlas now writes on Mondays");
    await m.scan();
    let said = m.said();
    expect(said).toContain("OpenBot connection: connected. Active memories are read from OpenBot.");
    expect(said).toContain("Memories compared with the export: 1 new.");
    const scanned = m.cloud.scans[0]!.find((a) => a.display_name === "Atlas")!;
    expect(scanned.sources).toEqual(["folder", "openbot_export", "openbot_mcp"]);
    expect(scanned.stats.memory_items).toBe(4);
    let atlas = m.cloud.copyOf("Atlas");
    expect(recordOf(atlas).memories).toEqual([
      { text: "Ana reads mail at ana@example.test", inclusion: "essential" },
      { text: "The shed key is green", inclusion: "searchable" },
      { text: "Atlas now writes on Mondays" },
    ]);
    expect(recordOf(atlas).arboryMemorySource).toBe("connection");

    // The person deletes the export file, then changes memories in OpenBot.
    rmSync(m.exportZip);
    m.bot.memories.set(ATLAS, ["Ana reads mail at [redacted-email]", "The shed key is blue", "Call [redacted-email] monthly"]);
    const result = await m.sync(ATLAS);
    expect(result.memory_note).toBe(
      "Memories compared with the last copy: 2 new, 1 hidden by OpenBot, 2 no longer listed (kept as archived).",
    );
    atlas = m.cloud.copyOf("Atlas");
    expect(memoriesOf(atlas)).toEqual(["Ana reads mail at ana@example.test", "Call [redacted-email] monthly", "The shed key is blue"]);
    expect(recordOf(atlas).archivedMemories).toEqual(["The shed key is green", "Atlas now writes on Mondays", "An old fact"]);
    // Name, routines, the export's skill and the folder's instructions are still there.
    expect(recordOf(atlas)).toMatchObject({ name: "Atlas", routines: [{ name: "Daily note" }] });
    expect(atlas.manifest.agent.display_name).toBe("Atlas");
    expect(atlas.manifest.files.map((f) => f.bundle_path)).toEqual(
      expect.arrayContaining(["openbot/skills/report/SKILL.md", "openbot/AGENTS.md", "openbot/MEMORY.md"]),
    );

    // The same again changes nothing.
    const uploads = m.cloud.uploads;
    expect((await m.sync(ATLAS)).pushed_snapshot_id).toBeNull();
    expect(m.cloud.uploads).toBe(uploads);
    expectOnlyAllowed(m.bot);
    expect(m.cloud.bodies.join("\n") + allText(m.arboryHome) + m.logs.join("\n")).not.toContain(m.bot.key);

    const restored = importBundleToOpenBotZip(atlas);
    const agent = restored.manifest.agents[0]!;
    expect(agent).not.toHaveProperty("arboryMemorySource");
    expect(agent.memories).toEqual([
      { text: "Ana reads mail at ana@example.test", inclusion: "essential" },
      { text: "Call [redacted-email] monthly" },
      { text: "The shed key is blue" },
    ]);
    expect(agent.archivedMemories).toHaveLength(3);
    expect(restored.report.warnings).toContain(
      '1 memory was read with a part hidden by OpenBot; it is restored as it was read, with "[redacted]" in that place.',
    );
  });

  it("keeps the last memories when the key is revoked or OpenBot does not run, and still syncs the folder", async () => {
    const m = await machine();
    m.bot.memories.get(ATLAS)!.push("From the connection");
    await m.scan();
    const before = memoriesOf(m.cloud.copyOf("Atlas"));
    rmSync(m.exportZip);
    m.said();
    const asked = m.bot.requests.length;

    m.bot.revoke();
    let uploads = m.cloud.uploads;
    expect(await m.sync(ATLAS)).toMatchObject({ pushed_snapshot_id: null });
    expect(m.said()).toContain("OpenBot connection: the key was revoked. The last memories are kept.");
    expect(m.cloud.uploads).toBe(uploads);

    appendFileSync(join(m.homeDir, "OpenBot", "Agents", ATLAS, "AGENTS.md"), "New rule.\n");
    await m.sync(ATLAS);
    const atlas = m.cloud.copyOf("Atlas");
    expect(m.cloud.uploads).toBe(uploads + 1);
    expect(memoriesOf(atlas)).toEqual(before);
    expect(textOf(atlas, "openbot/AGENTS.md")).toContain("New rule.");
    expect(recordOf(atlas).routines).toHaveLength(1);

    m.bot.connect();
    writeFileSync(join(m.bot.dir, "port"), "1");
    uploads = m.cloud.uploads;
    await m.sync(ATLAS);
    expect(m.said()).toContain("OpenBot connection: OpenBot is not running. The last memories are kept.");
    expect(m.cloud.uploads).toBe(uploads);
    expect(m.bot.requests.length).toBe(asked);
    expectOnlyAllowed(m.bot);
  });

  it("never reads a missing agent as an empty one, and does not mix a failed one", async () => {
    const m = await machine();
    await m.scan();
    rmSync(m.exportZip);
    m.bot.memories.delete(ATLAS);
    m.bot.memories.set(BEACON, ["Beacon likes long reports"]);
    const uploads = m.cloud.uploads;
    const atlas = await m.sync(ATLAS);
    expect(atlas.memory_note).toBe("Memories: not in the connection. The last ones are kept.");
    expect(m.cloud.uploads).toBe(uploads);

    m.bot.listFault.set(BEACON, "garbage");
    expect((await m.sync(BEACON)).pushed_snapshot_id).toBeNull();
    m.bot.listFault.set(BEACON, "401");
    expect((await m.sync(BEACON)).pushed_snapshot_id).toBeNull();
    expect(memoriesOf(m.cloud.copyOf("Beacon"))).toEqual(["Beacon likes short reports"]);
    expectOnlyAllowed(m.bot);
  });

  it("holds back a live memory with a secret, the key included", async () => {
    const m = await machine();
    const secret = ["sk-ant-", "api03-", "MadeUpForTheConnectionTest1234567890"].join("");
    m.bot.memories.get(BEACON)!.push(`The key of the fake service is ${secret}`, `Arbory uses ${m.bot.key}`);
    await m.scan();
    expect(memoriesOf(m.cloud.copyOf("Beacon"))).toEqual(["Beacon likes short reports"]);
    const sent = m.cloud.bodies.join("\n") + allText(join(m.arboryHome, "store")) + m.logs.join("\n");
    expect(sent).not.toContain(m.bot.key);
    expect(sent).not.toContain(secret);
    expect(m.said()).toContain("change it in OpenBot. The next sync reads it.");
  });

  it("asks nothing with --no-openbot-connection, and nothing in a dry run", async () => {
    const m = await machine();
    await m.scan({ noOpenBotConnection: true });
    await m.sync(ATLAS, { noOpenBotConnection: true });
    await previewSync({ agentSelector: `openbot:${ATLAS}`, arboryHome: m.arboryHome, openbotRoot: join(m.homeDir, "OpenBot") });
    expect(m.bot.requests).toEqual([]);
    expect(m.said()).not.toContain("OpenBot connection:");
    expect(recordOf(m.cloud.copyOf("Atlas"))).not.toHaveProperty("arboryMemorySource");
  });

  it("asks only for the list in the daemon", async () => {
    const m = await machine();
    await m.scan();
    m.bot.requests.length = 0;
    m.bot.memories.get(BEACON)!.push("Seen by the daemon");
    const handle = await startDaemon({ arboryHome: m.arboryHome, homeDir: m.homeDir, env: m.env, once: true, log: (l) => m.logs.push(l), warn: (l) => m.logs.push(l) });
    handle.close();
    expect(memoriesOf(m.cloud.copyOf("Beacon"))).toContain("Seen by the daemon");
    expect(m.said()).toContain("[arbory daemon] OpenBot connection: connected.");
    expect(m.bot.asked()).toContain("tools/call list_memories");
    expectOnlyAllowed(m.bot);

    // Passes of a running daemon read through one connection until the next scan is due.
    const runState = { pushedSnapshotIds: new Set<string>(), handledRemoteSnapshots: new Map<string, string>() };
    const pass = () => reconcileDaemonOnce({ arboryHome: m.arboryHome, homeDir: m.homeDir, env: m.env, log: () => {}, warn: () => {} }, runState);
    await pass();
    m.bot.requests.length = 0;
    await pass();
    expect(m.bot.requests).toEqual([]);
  });

  it("prints one line in discover, without asking for any memory", async () => {
    const m = await machine();
    const discover = async (env: Record<string, string>, ...args: string[]) =>
      (
        await promisify(execFile)(process.execPath, [CLI_BIN, "discover", ...args], {
          env: { PATH: process.env.PATH ?? "", HOME: m.homeDir, ARBORY_HOME: m.arboryHome, ARBORY_SKIP_ENV_FILES: "1", ...env },
          timeout: 15_000,
        })
      ).stdout;
    expect(await discover(m.env)).toContain("OpenBot connection: connected. Active memories are read from OpenBot.");
    expect(m.bot.asked()).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    m.bot.tools = [...MEMORY_TOOLS, "send_task"];
    expect(await discover(m.env)).toContain("The connection allows more than Arbory needs (1 other tool).");
    m.bot.tools = ["send_task"];
    expect(await discover(m.env)).toContain("has no Memory permission");
    m.bot.revoke();
    expect(await discover(m.env)).toContain("OpenBot connection: the key was revoked.");
    expect(await discover({ OPENBOT_MCP_DIR: join(m.root, "none"), ARBORY_HOME: join(m.root, "fresh") })).toContain(
      "OpenBot connection: not set up.",
    );
    const asked = m.bot.requests.length;
    expect(await discover(m.env, "--no-openbot-connection")).not.toContain("OpenBot connection");
    expect(m.bot.requests.length).toBe(asked);
    expectOnlyAllowed(m.bot);
  });

  it("copies the memories of an agent folder without an export, and says what is missing", async () => {
    const m = await machine({ withExport: false });
    writeFileSync(join(m.homeDir, "OpenBot", "Agents", BEACON, "MEMORY.md"), "- A file of the folder.\n");
    await m.scan();
    const said = m.said();
    expect(said).toContain("Partial copy: the name, routines and archived memories are missing (no OpenBot export given).");
    expect(said).toContain("Will include: instructions, memories (2)");
    const scanned = m.cloud.scans[0]!.find((a) => a.stats.memory_items === 2)!;
    expect(scanned.sources).toEqual(["folder", "openbot_mcp"]);
    expect(scanned.coverage).toMatchObject({ memories: "partial", routines: "missing" });

    const atlasName = "OpenBot agent 11111111";
    expect(memoriesOf(m.cloud.copyOf(atlasName))).toEqual(["Ana reads mail at [redacted-email]", "The shed key is green"]);
    m.bot.memories.set(ATLAS, ["The shed key is green"]);
    await m.sync(ATLAS);
    const atlas = m.cloud.copyOf(atlasName);
    expect(recordOf(atlas).archivedMemories).toEqual(["Ana reads mail at [redacted-email]"]);

    const restored = importBundleToOpenBotZip(atlas);
    const agent = restored.manifest.agents[0]!;
    expect(agent.memories).toEqual([{ text: "The shed key is green" }]);
    expect(agent.archivedMemories).toEqual(["Ana reads mail at [redacted-email]"]);
    expect(restored.report.warnings.join("\n")).not.toContain("cannot be read");
    expect(Object.keys(unzipSync(restored.zipBytes)).join("\n")).not.toContain("openbot-connection");

    // A memory file of the folder stays a file, beside the live memories.
    const beacon = importBundleToOpenBotZip(m.cloud.copyOf("OpenBot agent 22222222"));
    expect(beacon.manifest.agents[0]!.memories).toEqual([{ text: "Beacon likes short reports" }]);
    expect(Object.keys(unzipSync(beacon.zipBytes)).join("\n")).toContain("MEMORY.md");

    // Revoked: the folder is uploaded as it is now, and the memories stay.
    m.bot.revoke();
    appendFileSync(join(m.homeDir, "OpenBot", "Agents", ATLAS, "AGENTS.md"), "New rule.\n");
    await m.sync(ATLAS);
    expect(memoriesOf(m.cloud.copyOf(atlasName))).toEqual(["The shed key is green"]);
    expectOnlyAllowed(m.bot);
  });

  it("leaves a collection alone when the connection has nothing to do with it", () => {
    const collected = {
      source: { runtime: "openbot" as const, runtime_agent_id: ATLAS, workspace_label: ATLAS },
      agent: { name: ATLAS },
      candidates: [],
      skipped: [],
      unrestorable: [],
    };
    expect(applyOpenBotConnection({ agent: { runtime_agent_id: ATLAS }, collected, previous: null, readAt: null, live: null })).toBeNull();
  });
});

// ---------------------------------------------------------------- the scan report

describe("the scan report: the export day and the state of the connection", () => {
  type Entry = Record<string, unknown> & { display_name: string };
  const entriesOf = (m: Awaited<ReturnType<typeof machine>>): Record<string, Entry> => {
    const body = JSON.parse(m.cloud.scanBodies.at(-1)!) as { agents: Entry[] };
    return Object.fromEntries(body.agents.map((a) => [a.display_name, a]));
  };
  /** A scan that is sent and not yet accepted, so the exact body can be seen. */
  const report = async (m: Awaited<ReturnType<typeof machine>>) => {
    m.cloud.decision = "pending";
    await m.scan({ noWait: true });
    return entriesOf(m);
  };
  const ENTRY_KEYS = ["agent_uid", "coverage", "display_name", "openbot_connection", "openbot_export_date", "platform", "sources", "stats"];

  it("tells connected, with the day of the export", async () => {
    const m = await machine();
    const atlas = (await report(m))["Atlas"]!;
    expect(atlas.openbot_connection).toBe("connected");
    expect(atlas.openbot_export_date).toBe("2026-12-01");
    expect(Object.keys(atlas).filter((k) => k.startsWith("openbot_")).sort()).toEqual(["openbot_connection", "openbot_export_date"]);
    expect(Object.keys(atlas).sort()).toEqual(ENTRY_KEYS);
  });

  it("tells disconnected when the connection does not work after the reads", async () => {
    const closed = await machine();
    await closed.bot.close();
    expect((await report(closed))["Atlas"]!.openbot_connection).toBe("disconnected");

    // OpenBot answers 401: the key is revoked. (With the key file gone, nothing says there was a connection.)
    const revoked = await machine();
    revoked.bot.fault = "401";
    expect((await report(revoked))["Atlas"]!.openbot_connection).toBe("disconnected");

    const noPermission = await machine();
    noPermission.bot.tools = ["create_memory"];
    expect((await report(noPermission))["Atlas"]!.openbot_connection).toBe("disconnected");
    // Another program at OpenBot's port gives "disconnected" too: see the peer check tests above.
  });

  it("tells disconnected when a read fails, and not_set_up when there never was a connection", async () => {
    const failing = await machine();
    failing.bot.fault = "500";
    expect((await report(failing))["Atlas"]!.openbot_connection).toBe("disconnected");

    const never = await machine();
    rmSync(join(never.bot.dir, "port"));
    rmSync(join(never.bot.dir, "clients", "arbory"));
    const entries = await report(never);
    expect(entries["Atlas"]!.openbot_connection).toBe("not_set_up");
    expect(entries["Atlas"]!.openbot_export_date).toBe("2026-12-01");
  });

  it("leaves the state out on Windows and when the connection is switched off, and keeps the day", async () => {
    const windows = await machine();
    const real = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    let entries: Record<string, Entry>;
    try {
      entries = await report(windows);
    } finally {
      Object.defineProperty(process, "platform", { value: real });
    }
    expect("openbot_connection" in entries["Atlas"]!).toBe(false);
    expect(entries["Atlas"]!.openbot_export_date).toBe("2026-12-01");
    expect(windows.bot.requests).toEqual([]);

    const off = await machine();
    off.cloud.decision = "pending";
    await off.scan({ noWait: true, noOpenBotConnection: true });
    expect("openbot_connection" in entriesOf(off)["Atlas"]!).toBe(false);
    expect(entriesOf(off)["Atlas"]!.openbot_export_date).toBe("2026-12-01");
  });

  it("uses the day the file was written when the export has no date, and no day when nothing is known", async () => {
    const m = await machine({ withExport: false });
    const noDate = join(m.root, "no-date.zip");
    const manifest = JSON.parse(new TextDecoder().decode(unzipSync(readFileSync(m.exportZip))[OPENBOT_TRANSFER_MANIFEST]!));
    delete manifest.source.exportedAt;
    const files = unzipSync(readFileSync(m.exportZip));
    files[OPENBOT_TRANSFER_MANIFEST] = new TextEncoder().encode(JSON.stringify(manifest));
    writeFileSync(noDate, zipSync(files));
    utimesSync(noDate, new Date("2026-11-20T12:00:00Z"), new Date("2026-11-20T12:00:00Z"));
    m.cloud.decision = "pending";
    await m.scan({ noWait: true, openbotExport: noDate });
    expect(entriesOf(m)["Atlas"]!.openbot_export_date).toBe("2026-11-20");

    // The file is gone and the last copy never had a time: the day is not guessed.
    m.cloud.decision = "accepted";
    const accepted = await machine({ withExport: false });
    accepted.cloud.decision = "accepted";
    await accepted.scan({ openbotExport: noDate });
    rmSync(noDate);
    await accepted.scan({ noWait: true, openbotExport: undefined });
    const gone = entriesOf(accepted)["Atlas"]!;
    expect(gone.sources).toContain("openbot_export");
    expect("openbot_export_date" in gone).toBe(false);
  });

  it("keeps the day of the export when the file is gone and the last copy knows it", async () => {
    const m = await machine();
    await m.scan();
    rmSync(m.exportZip);
    m.cloud.decision = "pending";
    // No file is named now: the remembered one is gone.
    await m.scan({ noWait: true, openbotExport: undefined });
    const atlas = entriesOf(m)["Atlas"]!;
    expect(atlas.openbot_export_date).toBe("2026-12-01");
    expect(atlas.openbot_connection).toBe("connected");
  });

  it("sends no reason, path, file name, port or key, and nothing for an agent that is not OpenBot", async () => {
    const m = await machine();
    await report(m);
    const text = m.cloud.scanBodies.at(-1)!;
    for (const secret of [m.bot.key, String(m.bot.port), "export.zip", m.exportZip, m.bot.dir, "reason"]) expect(text).not.toContain(secret);

    const payload = buildMachineScanPayload({
      agents: [
        {
          agent: { runtime: "openclaw", agent_uid: "agent-claw-0001", display_name: "Claw", sources: ["folder"] } as never,
          stats: { memory_items: 1 } as never,
          coverage: {} as never,
          export_date: "2026-12-01",
        },
      ],
      openbotConnection: "connected",
      hostName: "host",
      os: "linux",
    } as never) as { agents: Array<Record<string, unknown>> };
    expect(Object.keys(payload.agents[0]!).filter((k) => k.startsWith("openbot_"))).toEqual([]);
  });

  it("sends only a real calendar day", () => {
    const entry = (export_date: string) =>
      (
        buildMachineScanPayload({
          agents: [{ agent: { runtime: "openbot", agent_uid: "agent-bot-0001", display_name: "Bot", sources: ["openbot_export"] } as never, stats: {} as never, coverage: {} as never, export_date }],
          hostName: "host",
          os: "linux",
        } as never) as { agents: Array<Record<string, unknown>> }
      ).agents[0]!;
    expect(entry("2026-12-01").openbot_export_date).toBe("2026-12-01");
    for (const bad of ["2026-02-30", "2026-13-01", "yesterday", "2026-12-01T10:00:00Z", "", "/home/sam/export.zip"]) {
      expect("openbot_export_date" in entry(bad)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------- one connection per scan or sync

describe("one OpenBot connection for a whole scan or sync", () => {
  const CEDAR = "agent-33333333-4444-4555-8666-777777777777";
  const countOf = (asked: readonly string[], what: string) => asked.filter((a) => a === what).length;

  async function addCedar(m: Awaited<ReturnType<typeof machine>>) {
    mkdirSync(join(m.homeDir, "OpenBot", "Agents", CEDAR), { recursive: true });
    writeFileSync(join(m.homeDir, "OpenBot", "Agents", CEDAR, "AGENTS.md"), `# Rules of ${CEDAR}\n`);
    const files = unzipSync(readFileSync(m.exportZip));
    const manifest = JSON.parse(new TextDecoder().decode(files[OPENBOT_TRANSFER_MANIFEST]!)) as {
      agents: Array<Record<string, unknown>>;
    };
    manifest.agents.push(exportAgent(CEDAR, "Cedar", { memories: [{ text: "Cedar keeps notes" }] }));
    files[OPENBOT_TRANSFER_MANIFEST] = new TextEncoder().encode(JSON.stringify(manifest));
    writeFileSync(m.exportZip, zipSync(files));
    m.bot.memories.set(CEDAR, ["Cedar keeps notes"]);
  }

  it("scans 3 accepted OpenBot agents with one socket, one greeting, and one list per agent", async () => {
    const m = await machine();
    await addCedar(m);
    const res = await m.scan();
    expect(res.synced_uids).toHaveLength(3);
    const asked = m.bot.asked();
    expect(countOf(asked, "initialize")).toBe(1);
    expect(countOf(asked, "notifications/initialized")).toBe(1);
    expect(countOf(asked, "tools/list")).toBe(1);
    expect(countOf(asked, "tools/call list_memories")).toBe(3);
    expect(m.bot.sockets).toBe(1);
    await waitFor(() => m.bot.closedSockets === m.bot.sockets);
    expect(m.bot.closedSockets).toBe(1);
    expectOnlyAllowed(m.bot);
    expect(m.said()).not.toContain(m.bot.key);
  });

  it("scans 3 waiting agents approved at once with one greeting and one socket", async () => {
    const m = await machine();
    await addCedar(m);
    m.cloud.decision = "pending";
    const scanning = m.scan({ pollIntervalMs: 20, waitMinutes: 1 });
    await waitFor(() => m.cloud.scans.length === 1);
    m.cloud.acceptAll();
    const res = await scanning;
    expect(res.synced_uids).toHaveLength(3);
    const asked = m.bot.asked();
    expect(countOf(asked, "initialize")).toBe(1);
    expect(countOf(asked, "notifications/initialized")).toBe(1);
    expect(countOf(asked, "tools/list")).toBe(1);
    expect(countOf(asked, "tools/call list_memories")).toBe(3);
    expect(m.bot.sockets).toBe(1);
    await waitFor(() => m.bot.closedSockets === 1);
    expect(m.bot.closedSockets).toBe(1);
    expectOnlyAllowed(m.bot);
    expect(m.said()).not.toContain(m.bot.key);
  });

  it("syncs a waiting agent with one greeting, one socket, and closes it afterwards", async () => {
    const m = await machine();
    m.cloud.decision = "pending";
    const syncing = m.sync(ATLAS, { pollIntervalMs: 20, waitMinutes: 1 });
    await waitFor(() => m.cloud.scans.length === 1);
    m.cloud.acceptAll();
    await syncing;
    const asked = m.bot.asked();
    expect(countOf(asked, "initialize")).toBe(1);
    expect(countOf(asked, "notifications/initialized")).toBe(1);
    expect(countOf(asked, "tools/list")).toBe(1);
    expect(countOf(asked, "tools/call list_memories")).toBe(1);
    expect(m.bot.sockets).toBe(1);
    await waitFor(() => m.bot.closedSockets === 1);
    expect(m.bot.closedSockets).toBe(1);
    expectOnlyAllowed(m.bot);
    expect(m.said()).not.toContain(m.bot.key);

    // Accepted agent sync also uses one greeting and closes its socket.
    m.bot.requests.length = 0;
    const beforeSockets = m.bot.sockets;
    await m.sync(ATLAS);
    expect(countOf(m.bot.asked(), "initialize")).toBe(1);
    expect(countOf(m.bot.asked(), "tools/call list_memories")).toBe(1);
    expect(m.bot.sockets - beforeSockets).toBe(1);
    await waitFor(() => m.bot.closedSockets === m.bot.sockets);
    expect(m.bot.closedSockets).toBe(m.bot.sockets);
    expectOnlyAllowed(m.bot);
    expect(m.said()).not.toContain(m.bot.key);
  });

  it("re-checks and re-reads memories after a long wait without a second initialize, and updates memories_read_at", async () => {
    const clock = controlClock();
    const m = await machine();
    m.cloud.decision = "pending";
    const scanning = m.scan({ openBotMaxAgeMs: 60_000, pollIntervalMs: 20, waitMinutes: 10 });
    await waitFor(() => m.cloud.scans.length === 1, 10_000, "first scan");
    clock.advance(61_000);
    const afterWait = Date.now();
    m.bot.memories.set(ATLAS, ["Ana reads mail at [redacted-email]", "The shed key is green", "Updated during wait"]);
    m.cloud.acceptAll();
    const res = await scanning;
    expect(res.synced_uids).toHaveLength(2);
    expect(memoriesOf(m.cloud.copyOf("Atlas"))).toContain("Updated during wait");
    const syncState = JSON.parse(readFileSync(join(m.arboryHome, "sync-state.json"), "utf8")) as Record<string, { memories_read_at?: string }>;
    const atlasUid = m.cloud.copyOf("Atlas").manifest.agent_uid;
    expect(Date.parse(syncState[atlasUid]?.memories_read_at ?? "")).toBeGreaterThanOrEqual(afterWait);
    const asked = m.bot.asked();
    expect(countOf(asked, "initialize")).toBe(1);
    expect(countOf(asked, "tools/list")).toBe(2);
    expect(countOf(asked, "tools/call list_memories")).toBe(4);
    expect(m.bot.sockets).toBe(1);
    await waitFor(() => m.bot.closedSockets === 1, 10_000, "socket closed");
    expect(m.bot.closedSockets).toBe(1);
    expectOnlyAllowed(m.bot);
    expect(m.said()).not.toContain(m.bot.key);
  });

  it("checks the connection again before agent 2 when agent 1 takes longer than maxAgeMs", async () => {
    const clock = controlClock();
    const m = await machine();
    m.cloud.decision = "pending";
    let advancedDuringAgent1 = false;
    const scanning = m.scan({ openBotMaxAgeMs: 60_000, pollIntervalMs: 20, waitMinutes: 10 });
    await waitFor(() => m.cloud.scans.length === 1, 10_000, "first scan");
    clock.advance(61_000);
    m.cloud.onUpload = () => {
      if (!advancedDuringAgent1) {
        advancedDuringAgent1 = true;
        clock.advance(61_000);
      }
    };
    m.cloud.acceptAll();
    const res = await scanning;
    expect(res.synced_uids).toHaveLength(2);
    expect(advancedDuringAgent1).toBe(true);
    const asked = m.bot.asked();
    expect(countOf(asked, "initialize")).toBe(1);
    expect(countOf(asked, "tools/list")).toBe(3);
    expect(countOf(asked, "tools/call list_memories")).toBe(4);
    expect(m.bot.sockets).toBe(1);
    await waitFor(() => m.bot.closedSockets === 1, 10_000, "socket closed");
    expect(m.bot.closedSockets).toBe(1);
    expectOnlyAllowed(m.bot);
    expect(m.said()).not.toContain(m.bot.key);
  });

  it("re-checks and re-reads memories on sync after a long wait without a second initialize", async () => {
    const clock = controlClock();
    const m = await machine();
    m.cloud.decision = "pending";
    const syncing = m.sync(ATLAS, { openbotExport: m.exportZip, openBotMaxAgeMs: 60_000, pollIntervalMs: 20, waitMinutes: 10 });
    await waitFor(() => m.cloud.scans.length === 1, 10_000, "first scan");
    clock.advance(61_000);
    const afterWait = Date.now();
    m.bot.memories.set(ATLAS, ["Ana reads mail at [redacted-email]", "Sync updated after wait"]);
    m.cloud.acceptAll();
    await syncing;
    expect(memoriesOf(m.cloud.copyOf("Atlas"))).toContain("Sync updated after wait");
    const syncState = JSON.parse(readFileSync(join(m.arboryHome, "sync-state.json"), "utf8")) as Record<string, { memories_read_at?: string }>;
    const atlasUid = m.cloud.copyOf("Atlas").manifest.agent_uid;
    expect(Date.parse(syncState[atlasUid]?.memories_read_at ?? "")).toBeGreaterThanOrEqual(afterWait);
    const asked = m.bot.asked();
    expect(countOf(asked, "initialize")).toBe(1);
    expect(countOf(asked, "tools/list")).toBe(2);
    expect(countOf(asked, "tools/call list_memories")).toBe(2);
    expect(m.bot.sockets).toBe(1);
    await waitFor(() => m.bot.closedSockets === 1, 10_000, "socket closed");
    expect(m.bot.closedSockets).toBe(1);
    expectOnlyAllowed(m.bot);
    expect(m.said()).not.toContain(m.bot.key);
  });

  it("reconnects on a new port when OpenBot restarts during the wait and uploads new memories without reporting a loss", async () => {
    const clock = controlClock();
    const m = await machine();
    m.cloud.decision = "pending";
    const scanning = m.scan({ openBotMaxAgeMs: 60_000, pollIntervalMs: 20, waitMinutes: 10 });
    await waitFor(() => m.cloud.scans.length === 1, 10_000, "first scan");
    const oldPort = m.bot.port;
    await m.bot.restart();
    expect(m.bot.port).not.toBe(oldPort);
    clock.advance(61_000);
    const afterWait = Date.now();
    m.bot.memories.set(ATLAS, ["Ana reads mail at [redacted-email]", "After restart"]);
    m.cloud.acceptAll();
    const res = await scanning;
    expect(res.synced_uids).toHaveLength(2);
    expect(memoriesOf(m.cloud.copyOf("Atlas"))).toContain("After restart");
    const syncState = JSON.parse(readFileSync(join(m.arboryHome, "sync-state.json"), "utf8")) as Record<string, { memories_read_at?: string }>;
    const atlasUid = m.cloud.copyOf("Atlas").manifest.agent_uid;
    expect(Date.parse(syncState[atlasUid]?.memories_read_at ?? "")).toBeGreaterThanOrEqual(afterWait);
    const said = m.said();
    expect(said).not.toContain("during this run");
    expect(said).not.toContain(m.bot.key);
    expect(countOf(m.bot.asked(), "initialize")).toBe(2);
    expect(m.bot.sockets).toBe(2);
    await waitFor(() => m.bot.closedSockets === 2, 10_000, "both sockets closed");
    expect(m.bot.closedSockets).toBe(2);
    // Requests went to both old and new port with the same key and only allowed methods.
    expect(m.bot.requests.filter((r) => r.method !== "POST" || r.url !== "/mcp")).toEqual([]);
    expect(m.bot.asked().filter((asked) => !ALLOWED.has(asked))).toEqual([]);
    expect(m.bot.requests.filter((r) => r.auth !== `Bearer ${m.bot.key}`)).toEqual([]);
  });

  it("remembers openbot_connection_seen when a reopened connection is the first one that works", async () => {
    const clock = controlClock();
    const m = await machine();
    writeFileSync(join(m.bot.dir, "port"), "1", { mode: 0o600 });
    const session = await openOpenBotSessionForHome(m.arboryHome, { env: m.env, homeDir: m.homeDir, maxAgeMs: 60_000 });
    try {
      expect(session.connection?.state).toBe("not_running");
      expect(existsSync(join(m.arboryHome, "config.json"))).toBe(false);
      m.bot.connect();
      clock.advance(61_000);
      await session.ready();
      expect(session.connection?.state).toBe("connected");
      expect(JSON.parse(readFileSync(join(m.arboryHome, "config.json"), "utf8")).openbot_connection_seen).toBe(true);
      await m.bot.close();
      m.bot.revoke();
      clock.advance(61_000);
      await session.ready();
      expect(session.connection?.state).toBe("revoked");
    } finally {
      session.close();
    }
    expectOnlyAllowed(m.bot);
  });

  it("handles a connection lost midway between agent 1 and agent 2 without endless reconnects, and recovers when OpenBot is back", async () => {
    const clock = controlClock();
    const m = await machine();
    await addCedar(m);
    // Greeting (3) + Atlas list (1) = 4; server closes before Beacon and Cedar.
    m.bot.closeAfter = 4;
    m.bot.memories.set(ATLAS, ["Ana reads mail at [redacted-email]", "The shed key is green", "Live before drop"]);
    m.bot.memories.set(BEACON, ["Should not be read"]);
    m.bot.memories.set(CEDAR, ["Should not be read"]);
    const res = await m.scan();
    expect(res.synced_uids).toHaveLength(3);
    expect(memoriesOf(m.cloud.copyOf("Atlas"))).toContain("Live before drop");
    expect(memoriesOf(m.cloud.copyOf("Beacon"))).toEqual(["Beacon likes short reports"]);
    expect(memoriesOf(m.cloud.copyOf("Cedar"))).toEqual(["Cedar keeps notes"]);
    const said = m.said();
    expect(said.split("OpenBot is not running").length - 1).toBe(1);
    expect(said).not.toContain(m.bot.key);
    expect(m.bot.sockets).toBe(1);
    expect(countOf(m.bot.asked(), "initialize")).toBe(1);
    expect(countOf(m.bot.asked(), "tools/call list_memories")).toBe(1);

    // Lost midway during the upload pass (after status was printed as connected): loss said once.
    const r = await machine();
    r.bot.memories.set(ATLAS, ["Ana reads mail at [redacted-email]", "The shed key is green", "Atlas live"]);
    r.bot.memories.set(BEACON, ["Beacon live after recovery"]);
    r.cloud.decision = "pending";
    const scanning = r.scan({ openBotMaxAgeMs: 60_000, pollIntervalMs: 20, waitMinutes: 10 });
    await waitFor(() => r.cloud.scans.length === 1, 10_000, "first scan");
    // Greeting (3) + initial 2 lists (2) + check (1) + Atlas re-read (1) = 7; closes before Beacon.
    r.bot.closeAfter = 7;
    clock.advance(61_000);
    r.cloud.acceptAll();
    const rRes = await scanning;
    expect(rRes.synced_uids).toHaveLength(2);
    expect(memoriesOf(r.cloud.copyOf("Atlas"))).toContain("Atlas live");
    expect(memoriesOf(r.cloud.copyOf("Beacon"))).toEqual(["Beacon likes short reports"]);
    const rSaid = r.said();
    expect(rSaid.split("OpenBot stopped during this run").length - 1).toBe(1);
    expect(rSaid).not.toContain(r.bot.key);
    expectOnlyAllowed(r.bot);

    // Lost midway, then OpenBot comes back: the next ready() connects once and reads the missing agent.

    const rec = await machine();
    rec.bot.memories.set(ATLAS, ["Atlas before drop"]);
    rec.bot.memories.set(BEACON, ["Beacon after back"]);
    const session = await openOpenBotSessionForHome(rec.arboryHome, { env: rec.env, homeDir: rec.homeDir, maxAgeMs: 60_000 });
    try {
      rec.bot.closeAfter = 4;
      expect(await session.list(ATLAS)).toEqual({ kind: "memories", texts: ["Atlas before drop"] });
      expect(await session.list(BEACON)).toEqual({ kind: "unavailable" });
      expect(session.connection?.state).toBe("not_running");
      rec.bot.closeAfter = null;
      await rec.bot.restart();
      await session.ready();
      expect(session.connection?.state).toBe("connected");
      expect(await session.list(ATLAS)).toEqual({ kind: "memories", texts: ["Atlas before drop"] });
      expect(await session.list(BEACON)).toEqual({ kind: "memories", texts: ["Beacon after back"] });
      expect(countOf(rec.bot.asked(), "initialize")).toBe(2);
      expect(countOf(rec.bot.asked(), "tools/call list_memories")).toBe(2);
    } finally {
      session.close();
    }
    expect(rec.bot.requests.filter((req) => req.auth !== `Bearer ${rec.bot.key}`)).toEqual([]);
  });

  it("keeps last memories when the key is revoked during the wait", async () => {
    const clock = controlClock();
    const m = await machine();
    m.cloud.decision = "pending";
    const scanning = m.scan({ openBotMaxAgeMs: 60_000, pollIntervalMs: 20, waitMinutes: 10 });
    await waitFor(() => m.cloud.scans.length === 1, 10_000, "first scan");
    m.bot.fault = "401";
    m.bot.revoke();
    clock.advance(61_000);
    m.cloud.acceptAll();
    const res = await scanning;
    expect(res.synced_uids).toHaveLength(2);
    const said = m.said();
    expect(said.split("the key was revoked during this run").length - 1).toBe(1);
    expect(said).not.toContain(m.bot.key);
    expect(memoriesOf(m.cloud.copyOf("Atlas"))).toEqual(["Ana reads mail at ana@example.test", "The shed key is green"]);
    expectOnlyAllowed(m.bot);
  });

  it("keeps last memories when the Memory permission is removed during the wait", async () => {
    const clock = controlClock();
    const m = await machine();
    m.cloud.decision = "pending";
    const scanning = m.scan({ openBotMaxAgeMs: 60_000, pollIntervalMs: 20, waitMinutes: 10 });
    await waitFor(() => m.cloud.scans.length === 1, 10_000, "first scan");
    const listsBefore = countOf(m.bot.asked(), "tools/call list_memories");
    m.bot.tools = ["send_task"];
    clock.advance(61_000);
    m.cloud.acceptAll();
    const res = await scanning;
    expect(res.synced_uids).toHaveLength(2);
    expect(countOf(m.bot.asked(), "initialize")).toBe(1);
    expect(countOf(m.bot.asked(), "tools/list")).toBe(2);
    expect(countOf(m.bot.asked(), "tools/call list_memories")).toBe(listsBefore);
    expect(memoriesOf(m.cloud.copyOf("Atlas"))).toEqual(["Ana reads mail at ana@example.test", "The shed key is green"]);
    expect(m.said()).not.toContain(m.bot.key);
    expectOnlyAllowed(m.bot);
  });

  it("closes the OpenBot socket after --no-openbot-connection, noWait scan, daemon once, and daemon close", async () => {
    const off = await machine();
    await off.scan({ noOpenBotConnection: true });
    expect(off.bot.sockets).toBe(0);
    expect(off.bot.requests).toEqual([]);

    const nw = await machine();
    nw.cloud.decision = "pending";
    await nw.scan({ noWait: true });
    await waitFor(() => nw.bot.closedSockets === nw.bot.sockets);
    expect(nw.bot.sockets).toBe(1);
    expect(nw.bot.closedSockets).toBe(1);
    expectOnlyAllowed(nw.bot);

    const dOnce = await machine();
    const onceHandle = await startDaemon({ arboryHome: dOnce.arboryHome, homeDir: dOnce.homeDir, env: dOnce.env, once: true, log: () => {}, warn: () => {} });
    onceHandle.close();
    await waitFor(() => dOnce.bot.closedSockets === dOnce.bot.sockets);
    expect(dOnce.bot.sockets).toBe(1);
    expect(dOnce.bot.closedSockets).toBe(1);
    expectOnlyAllowed(dOnce.bot);

    const dLive = await machine();
    const liveHandle = await startDaemon({ arboryHome: dLive.arboryHome, homeDir: dLive.homeDir, env: dLive.env, intervalMs: 60_000, log: () => {}, warn: () => {} });
    expect(dLive.bot.sockets).toBe(1);
    liveHandle.close();
    await waitFor(() => dLive.bot.closedSockets === dLive.bot.sockets);
    expect(dLive.bot.closedSockets).toBe(1);
    expectOnlyAllowed(dLive.bot);

    // Replacing the daemon's session after scanIntervalMs closes the old socket.
    const clock = controlClock();
    const dReplace = await machine();
    const runState = { pushedSnapshotIds: new Set<string>(), handledRemoteSnapshots: new Map<string, string>() };
    const pass = () => reconcileDaemonOnce({ arboryHome: dReplace.arboryHome, homeDir: dReplace.homeDir, env: dReplace.env, scanIntervalMs: 60_000, log: () => {}, warn: () => {} }, runState);
    await pass();
    expect(dReplace.bot.sockets).toBe(1);
    clock.advance(61_000);
    await pass();
    expect(dReplace.bot.sockets).toBe(2);
    await waitFor(() => dReplace.bot.closedSockets === 1, 10_000, "old daemon socket closed");
    expect(dReplace.bot.closedSockets).toBe(1);
    (runState as { openbot?: { close: () => void } }).openbot?.close();
    await waitFor(() => dReplace.bot.closedSockets === 2, 10_000, "new daemon socket closed");
    expect(dReplace.bot.closedSockets).toBe(2);
    expectOnlyAllowed(dReplace.bot);

    // discover closes its socket before exiting.
    const disc = await machine();
    await promisify(execFile)(process.execPath, [CLI_BIN, "discover"], {
      env: { PATH: process.env.PATH ?? "", HOME: disc.homeDir, ARBORY_HOME: disc.arboryHome, ARBORY_SKIP_ENV_FILES: "1", ...disc.env },
      timeout: 15_000,
    });
    await waitFor(() => disc.bot.closedSockets === disc.bot.sockets);
    expect(disc.bot.sockets).toBe(1);
    expect(disc.bot.closedSockets).toBe(1);
    expectOnlyAllowed(disc.bot);
  });

  it("expires each cached agent memory list independently of another agent's read", async () => {
    const clock = controlClock();
    const m = await machine();
    const maxAgeMs = 60_000;
    m.bot.memories.set(ATLAS, ["Atlas v1"]);
    m.bot.memories.set(BEACON, ["Beacon v1"]);
    const session = await openOpenBotSessionForHome(m.arboryHome, { env: m.env, homeDir: m.homeDir, maxAgeMs });
    try {
      expect(await session.list(ATLAS)).toEqual({ kind: "memories", texts: ["Atlas v1"] });
      const atlasReadAt1 = session.readAt(ATLAS)!;
      const atlasAtMs1 = Date.parse(atlasReadAt1);

      clock.advance(30_000);
      expect(await session.list(BEACON)).toEqual({ kind: "memories", texts: ["Beacon v1"] });
      const beaconReadAt1 = session.readAt(BEACON)!;
      const beaconAtMs1 = Date.parse(beaconReadAt1);

      m.bot.memories.set(ATLAS, ["Atlas v2"]);
      m.bot.memories.set(BEACON, ["Beacon v2"]);

      // Move past Atlas's expiry while Beacon and lastOkAt remain fresh.
      clock.advance(31_000);
      await session.ready();
      expect(await session.list(ATLAS)).toEqual({ kind: "memories", texts: ["Atlas v2"] });
      expect(Date.parse(session.readAt(ATLAS)!)).toBeGreaterThan(atlasAtMs1);
      expect(await session.list(BEACON)).toEqual({ kind: "memories", texts: ["Beacon v1"] });
      expect(session.readAt(BEACON)).toBe(beaconReadAt1);
      expect(countOf(m.bot.asked(), "tools/list")).toBe(1);
      expect(countOf(m.bot.asked(), "tools/call list_memories")).toBe(3);

      // Direct list() also evicts an expired settled entry without ready().
      clock.advance(30_000);
      expect(await session.list(BEACON)).toEqual({ kind: "memories", texts: ["Beacon v2"] });
      expect(Date.parse(session.readAt(BEACON)!)).toBeGreaterThan(beaconAtMs1);
      expect(countOf(m.bot.asked(), "tools/call list_memories")).toBe(4);
    } finally {
      session.close();
    }
    expectOnlyAllowed(m.bot);
    expect(m.said()).not.toContain(m.bot.key);
  });

  it("does not read stored manifests when setting the first agreed map for OpenBot agents", async () => {
    const m = await machine();
    const listSpy = vi.spyOn(LocalSnapshotStore.prototype, "listSnapshots");
    try {
      const res = await m.scan();
      expect(res.synced_uids).toHaveLength(2);
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });
});
