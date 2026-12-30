/**
 * Unit tests for `OpenBotConnection.check()` and `OpenBotConnection.close()`, against a fake local
 * OpenBot server. All keys, memories and ports are made up.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectOpenBot, type PeerCheck, type PeerVerdict } from "./connection.js";

const MEMORY_TOOLS = ["list_memories", "create_memory", "update_memory", "delete_memory"];
const ALLOWED = new Set(["initialize", "notifications/initialized", "tools/list", "tools/call list_memories"]);
const AGENT_ID = "agent-11111111-2222-4333-8444-555555555555";

const tmpDirs: string[] = [];
const servers: Server[] = [];
const tcpServers: TcpServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const server of tcpServers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fakeBot() {
  const dir = mkdtempSync(join(tmpdir(), "arbory-adapter-conn-"));
  tmpDirs.push(dir);
  const key = randomBytes(32).toString("base64url");
  const bot = {
    dir: join(dir, "mcp"),
    key,
    port: 0,
    sockets: 0,
    closedSockets: 0,
    tools: [...MEMORY_TOOLS],
    fault: null as null | "401" | "500" | "garbage",
    onListMemories: null as null | ((res: ServerResponse) => void),
    requests: [] as Array<{ method: string; url: string; rpc: string; tool?: string; auth: string; host: string }>,
    asked: () => bot.requests.map((r) => (r.tool ? `${r.rpc} ${r.tool}` : r.rpc)),
    connect: () => {
      mkdirSync(join(bot.dir, "clients"), { recursive: true, mode: 0o700 });
      writeFileSync(join(bot.dir, "port"), String(bot.port), { mode: 0o600 });
      writeFileSync(join(bot.dir, "clients", "arbory"), bot.key, { mode: 0o600 });
    },
    close: async () => {
      const server = servers.find((s) => (s.address() as { port?: number } | null)?.port === bot.port);
      if (!server) return;
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const message = JSON.parse(body.toString("utf8") || "{}") as {
      id?: number;
      method?: string;
      params?: { name?: string };
    };
    bot.requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      rpc: message.method ?? "",
      ...(message.params?.name ? { tool: message.params.name } : {}),
      auth: req.headers.authorization ?? "",
      host: req.headers.host ?? "",
    });
    if (bot.fault === "401") return void res.writeHead(401).end();
    if (bot.fault === "500") return void res.writeHead(500).end(bot.key);
    res.setHeader("content-type", "application/json");
    if (bot.fault === "garbage") return void res.end("not json");
    const reply = (result: unknown) => res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    if (message.method === "initialize") return void reply({ protocolVersion: "2025-06-18", capabilities: {} });
    if (message.method === "notifications/initialized") return void res.writeHead(202).end();
    if (message.method === "tools/list") return void reply({ tools: bot.tools.map((name) => ({ name })) });
    if (bot.onListMemories) return void bot.onListMemories(res);
    const value = { memories: [{ id: "m0", text: "Hello", origin: "person" }] };
    return void reply({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
  });
  server.on("connection", (socket) => {
    bot.sockets += 1;
    socket.once("close", () => {
      bot.closedSockets += 1;
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  bot.port = (server.address() as { port: number }).port;
  bot.connect();
  return bot;
}

async function silentListener(port = 0) {
  const seen = { bytes: 0, text: "", connections: 0, closed: 0 };
  const sockets = new Set<Socket>();
  const waiters: Array<() => void> = [];
  const server = createTcpServer((socket) => {
    seen.connections += 1;
    sockets.add(socket);
    socket.on("close", () => (seen.closed += 1));
    socket.on("data", (chunk) => {
      seen.bytes += chunk.length;
      seen.text += chunk.toString("latin1");
    });
    socket.on("error", () => {});
    for (const wake of waiters.splice(0)) wake();
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  tcpServers.push(server);
  return Object.assign(seen, {
    port: (server.address() as { port: number }).port,
    accepted: () =>
      seen.connections > 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push(resolve)),
    stop: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  });
}

function expectOnlyAllowed(bot: Awaited<ReturnType<typeof fakeBot>>): void {
  expect(bot.requests.filter((r) => r.method !== "POST" || r.url !== "/mcp")).toEqual([]);
  expect(bot.asked().filter((asked) => !ALLOWED.has(asked))).toEqual([]);
  expect(bot.requests.filter((r) => r.auth !== `Bearer ${bot.key}` || r.host !== `127.0.0.1:${bot.port}`)).toEqual([]);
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

describe("OpenBotConnection check() and close()", () => {
  it("re-checks tools/list on the same socket and updates canListMemories and otherTools", async () => {
    const bot = await fakeBot();
    const asked: Array<{ serverPort: number; clientPort: number }> = [];
    const peerCheck: PeerCheck = async (query) => {
      asked.push(query);
      return "same_user";
    };
    const conn = await connectOpenBot({ dir: bot.dir, peerCheck });
    expect(conn).toMatchObject({ state: "connected", canListMemories: true, otherTools: 0 });
    expect(asked).toHaveLength(1);
    expect(bot.sockets).toBe(1);

    bot.tools = [...MEMORY_TOOLS, "send_task", "stop_task"];
    await conn.check();
    expect(conn).toMatchObject({ state: "connected", canListMemories: true, otherTools: 2 });
    expect(bot.sockets).toBe(1);
    expect(asked).toHaveLength(1);

    bot.tools = ["send_task"];
    await conn.check();
    expect(conn).toMatchObject({ state: "connected", canListMemories: false, otherTools: 1 });
    expect(await conn.listMemories(AGENT_ID)).toEqual({ kind: "unavailable" });
    expect(bot.asked()).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/list"]);
    expectOnlyAllowed(bot);

    conn.close();
    await waitFor(() => bot.closedSockets === 1);
    expect(bot.closedSockets).toBe(1);
  });

  it("sets failure state on check() fault, stops further requests, and never leaks the key", async () => {
    const bot = await fakeBot();
    const conn = await connectOpenBot({ dir: bot.dir });
    bot.fault = "401";
    await conn.check();
    expect(conn.state).toBe("revoked");
    expect(JSON.stringify(conn)).not.toContain(bot.key);
    const count = bot.requests.length;
    await conn.check();
    expect(await conn.listMemories(AGENT_ID)).toEqual({ kind: "unavailable" });
    expect(bot.requests.length).toBe(count);
    expectOnlyAllowed(bot);
    await waitFor(() => bot.closedSockets === 1);
    expect(bot.closedSockets).toBe(1);

    const bot2 = await fakeBot();
    const conn2 = await connectOpenBot({ dir: bot2.dir });
    bot2.fault = "500";
    await conn2.check();
    expect(conn2.state).toBe("disconnected");
    expect(conn2.reason).toBe("OpenBot answered with status 500");
    expect(JSON.stringify(conn2)).not.toContain(bot2.key);
    expectOnlyAllowed(bot2);

    const bot3 = await fakeBot();
    const conn3 = await connectOpenBot({ dir: bot3.dir });
    bot3.fault = "garbage";
    await conn3.check();
    expect(conn3.state).toBe("disconnected");
    expect(JSON.stringify(conn3)).not.toContain(bot3.key);
    expectOnlyAllowed(bot3);
  });

  it("close() is idempotent and stops any further check() or listMemories() request", async () => {
    const bot = await fakeBot();
    const conn = await connectOpenBot({ dir: bot.dir });
    conn.close();
    conn.close();
    await waitFor(() => bot.closedSockets === 1);
    expect(bot.closedSockets).toBe(1);
    const count = bot.requests.length;
    await conn.check();
    expect(await conn.listMemories(AGENT_ID)).toEqual({ kind: "unavailable" });
    expect(bot.requests.length).toBe(count);
    expectOnlyAllowed(bot);
  });

  it("close() while listMemories() is in flight does not retry or reopen a socket", async () => {
    const bot = await fakeBot();
    let arrived!: () => void;
    const requestArrived = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    // Hold the list_memories response open on the reused keep-alive socket.
    bot.onListMemories = () => {
      arrived();
    };
    const conn = await connectOpenBot({ dir: bot.dir, timeoutMs: 2_000 });
    expect(bot.sockets).toBe(1);
    const requestsBefore = bot.requests.length;

    const pending = conn.listMemories(AGENT_ID);
    await requestArrived;
    conn.close();

    expect(await pending).toEqual({ kind: "unavailable" });
    await waitFor(() => bot.closedSockets === 1);
    await new Promise((done) => setTimeout(done, 50));
    expect(bot.sockets).toBe(1);
    expect(bot.closedSockets).toBe(1);
    expect(bot.requests.length).toBe(requestsBefore + 1);
    expectOnlyAllowed(bot);
  });

  it("unusable connections provide safe no-op check() and close()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arbory-adapter-unusable-"));
    tmpDirs.push(dir);
    const conn = await connectOpenBot({ dir });
    expect(conn.state).toBe("not_set_up");
    await conn.check();
    conn.close();
    conn.close();
    expect(await conn.listMemories(AGENT_ID)).toEqual({ kind: "unavailable" });
  });

  it("runs owner check before sending any byte on check() reconnect to a stranger on the same or new port", async () => {
    const bot = await fakeBot();
    const verdicts: PeerVerdict[] = ["same_user", "other_user"];
    const asked: Array<{ serverPort: number; clientPort: number }> = [];
    let stranger: Awaited<ReturnType<typeof silentListener>> | null = null;
    const whileUndecided: Array<{ bytes: number } | null> = [];
    const peerCheck: PeerCheck = async (query) => {
      const i = asked.length;
      asked.push(query);
      if (stranger) {
        await stranger.accepted();
        await new Promise((done) => setTimeout(done, 100));
        whileUndecided.push({ bytes: stranger.bytes });
      } else {
        whileUndecided.push(null);
      }
      return verdicts[Math.min(i, verdicts.length - 1)]!;
    };

    const conn = await connectOpenBot({ dir: bot.dir, peerCheck, timeoutMs: 2_000 });
    expect(conn.state).toBe("connected");
    await bot.close();
    stranger = await silentListener(bot.port);
    await conn.check();
    expect(conn).toMatchObject({ state: "disconnected", reason: "another program uses OpenBot's port" });
    expect(asked).toHaveLength(2);
    expect(whileUndecided).toEqual([null, { bytes: 0 }]);
    expect(stranger.connections).toBe(1);
    expect(stranger.bytes).toBe(0);
    expect(stranger.text).not.toContain(bot.key);
    expectOnlyAllowed(bot);
    conn.close();

    // Reopen on a new port where another user's program listens: 0 bytes sent.
    const otherStranger = await silentListener();
    writeFileSync(join(bot.dir, "port"), String(otherStranger.port), { mode: 0o600 });
    const reopenedCheck: PeerCheck = async () => {
      await otherStranger.accepted();
      return "other_user";
    };
    const reopened = await connectOpenBot({ dir: bot.dir, peerCheck: reopenedCheck, timeoutMs: 2_000 });
    expect(reopened).toMatchObject({ state: "disconnected", reason: "another program uses OpenBot's port" });
    expect(otherStranger.connections).toBe(1);
    expect(otherStranger.bytes).toBe(0);
    expect(otherStranger.text).not.toContain(bot.key);
    reopened.close();
  });
});
