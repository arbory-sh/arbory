/** Safe read retries when a proxy closes an idle connection before response headers arrive. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBundle, generateUuidV7, type BundleManifest, type BundlePayload } from "@arbory/core";
import { fetchNoteConfirmationsHttp } from "./accepted-notes.js";
import { fetchWhileMoving } from "./cloud-limits.js";
import { CloudSyncClient, loginWithDeviceFlow, reportHostAgentStatus } from "./index.js";
import { fetchSafeRead } from "./safe-reads.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  connId: number;
  reused: boolean;
}

type DropKind = "reset" | "close";

function makeTmp(prefix = "arbory-safe-reads-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function agentWith(files: number, agentUid = generateUuidV7()): BundlePayload {
  return buildBundle({
    agent_uid: agentUid,
    actor: { kind: "cli" },
    collection: {
      source: { runtime: "openclaw" },
      agent: { name: "agent", display_name: "Agent" },
      candidates: Array.from({ length: files }, (_, i) => ({
        bundle_path: `workspace/memory/${i}.md`,
        runtime_path: `memory/${i}.md`,
        slot: "memory_daily" as const,
        bytes: new TextEncoder().encode(`note ${i}\n`),
        executable: false,
        trust_state: "trusted" as const,
      })),
      skipped: [],
      unrestorable: [],
    },
  });
}

function bundleToWire(bundle: BundlePayload): { manifest: BundleManifest; blobs: Record<string, string> } {
  const blobs: Record<string, string> = {};
  for (const [bundlePath, bytes] of bundle.blobs.entries()) {
    blobs[bundlePath] = Buffer.from(bytes).toString("base64");
  }
  return { manifest: bundle.manifest, blobs };
}

function droppedError(code: string): TypeError {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error(`socket error: ${code}`), { code }),
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function dropSocket(req: IncomingMessage, kind: DropKind): void {
  if (kind === "reset") {
    req.socket.resetAndDestroy();
  } else {
    req.socket.destroy();
  }
}

async function serve(
  handler: (req: IncomingMessage, res: ServerResponse, record: RecordedRequest) => void,
) {
  const requests: RecordedRequest[] = [];
  const socketIds = new WeakMap<Socket, number>();
  const seenSockets = new WeakSet<Socket>();
  let nextSocketId = 1;
  let warmSawReuse = false;
  let warmBarrierTarget = 0;
  let warmBarrierPending: Array<{ res: ServerResponse; connId: number }> = [];
  let warmBarrierConnIds: number[] = [];

  const server = createServer((req, res) => {
    const sock = req.socket;
    let connId = socketIds.get(sock);
    const reused = seenSockets.has(sock);
    if (connId === undefined) {
      connId = nextSocketId++;
      socketIds.set(sock, connId);
    }
    seenSockets.add(sock);

    const record: RecordedRequest = {
      method: req.method ?? "",
      path: req.url ?? "",
      authorization: req.headers.authorization,
      connId,
      reused,
    };

    if (record.path === "/__warm") {
      if (reused) warmSawReuse = true;
      res.writeHead(200, { "Content-Length": "2" });
      res.end("ok");
      return;
    }

    if (record.path === "/__warm-parallel") {
      warmBarrierPending.push({ res, connId });
      if (warmBarrierPending.length >= warmBarrierTarget) {
        const pending = warmBarrierPending;
        warmBarrierPending = [];
        warmBarrierConnIds = pending.map((p) => p.connId);
        for (const p of pending) {
          p.res.writeHead(200, { "Content-Length": "2" });
          p.res.end("ok");
        }
      }
      return;
    }

    requests.push(record);
    handler(req, res, record);
  });
  // Keep idle connections open so the next request reuses the warmed socket.
  server.keepAliveTimeout = 0;

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function warm(): Promise<void> {
    warmSawReuse = false;
    for (let i = 0; i < 20 && !warmSawReuse; i++) {
      const res = await fetch(`${url}/__warm`);
      await res.text();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(warmSawReuse).toBe(true);
  }

  async function warmParallel(count: number): Promise<Set<number>> {
    warmBarrierTarget = count;
    warmBarrierPending = [];
    warmBarrierConnIds = [];
    const responses = await Promise.all(
      Array.from({ length: count }, () => fetch(`${url}/__warm-parallel`)),
    );
    await Promise.all(responses.map((res) => res.text()));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const connIds = new Set(warmBarrierConnIds);
    expect(connIds.size).toBe(count);
    return connIds;
  }

  return { url, requests, warm, warmParallel };
}

describe("safe read retries over real HTTP", () => {
  it.each<DropKind>(["reset", "close"])(
    "repeats GET /latest once after %s on a reused idle connection",
    async (kind) => {
      const uid = generateUuidV7();
      const bundle = agentWith(1, uid);
      let attempts = 0;
      const srv = await serve((req, res) => {
        attempts++;
        if (attempts === 1) {
          dropSocket(req, kind);
          return;
        }
        sendJson(res, 200, bundleToWire(bundle));
      });
      await srv.warm();

      const client = new CloudSyncClient({ server_url: srv.url, machine_token: "tok-latest", host_id: "host" });
      const fetched = await client.fetchLatestRemoteBundle(uid);

      expect(fetched?.manifest.snapshot_id).toBe(bundle.manifest.snapshot_id);
      expect(srv.requests).toHaveLength(2);
      const [first, second] = srv.requests;
      expect(first!.reused).toBe(true);
      expect(second!.reused).toBe(false);
      expect(second!.method).toBe(first!.method);
      expect(second!.path).toBe(first!.path);
      expect(second!.authorization).toBe(first!.authorization);
      expect(second!.authorization).toBe("Bearer tok-latest");
      expect(second!.connId).not.toBe(first!.connId);
    },
  );

  it.each<DropKind>(["reset", "close"])(
    "repeats GET /notes once after %s on a reused idle connection",
    async (kind) => {
      const uid = generateUuidV7();
      let attempts = 0;
      const srv = await serve((req, res) => {
        attempts++;
        if (attempts === 1) {
          dropSocket(req, kind);
          return;
        }
        const parsed = new URL(req.url ?? "", "http://127.0.0.1");
        sendJson(res, 200, {
          format: "arbory-notes/1",
          agent_uid: uid,
          request: parsed.searchParams.get("request"),
          notes: [],
        });
      });
      await srv.warm();

      const result = await fetchNoteConfirmationsHttp(srv.url, "tok-notes", uid);

      expect(result.problem).toBeUndefined();
      expect(result.confirmations?.size).toBe(0);
      expect(srv.requests).toHaveLength(2);
      const [first, second] = srv.requests;
      expect(first!.reused).toBe(true);
      expect(second!.reused).toBe(false);
      expect(second!.method).toBe(first!.method);
      expect(second!.path).toBe(first!.path);
      expect(second!.authorization).toBe(first!.authorization);
      expect(second!.authorization).toBe("Bearer tok-notes");
      expect(second!.connId).not.toBe(first!.connId);
    },
  );

  it.each<DropKind>(["reset", "close"])(
    "succeeds on a fresh connection after %s when several stale idle connections exist",
    async (kind) => {
      const uid = generateUuidV7();
      const bundle = agentWith(1, uid);
      let staleConns = new Set<number>();
      const srv = await serve((req, res, rec) => {
        if (staleConns.has(rec.connId)) {
          dropSocket(req, kind);
          return;
        }
        sendJson(res, 200, bundleToWire(bundle));
      });
      staleConns = await srv.warmParallel(3);

      const client = new CloudSyncClient({ server_url: srv.url, machine_token: "tok-stale", host_id: "host" });
      const fetched = await client.fetchLatestRemoteBundle(uid);

      expect(fetched?.manifest.snapshot_id).toBe(bundle.manifest.snapshot_id);
      expect(srv.requests).toHaveLength(2);
      const [first, second] = srv.requests;
      expect(staleConns.has(first!.connId)).toBe(true);
      expect(first!.reused).toBe(true);
      expect(staleConns.has(second!.connId)).toBe(false);
      expect(second!.reused).toBe(false);
    },
  );

  it.each<DropKind>(["reset", "close"])(
    "repeats GET /machine/decisions once after %s on a reused idle connection",
    async (kind) => {
      const uid = generateUuidV7();
      let attempts = 0;
      const srv = await serve((req, res) => {
        attempts++;
        if (attempts === 1) {
          dropSocket(req, kind);
          return;
        }
        sendJson(res, 200, { decisions: [{ agent_uid: uid, decision: "accepted" }] });
      });
      await srv.warm();

      const client = new CloudSyncClient({ server_url: srv.url, machine_token: "tok-decisions", host_id: "host" });
      const decisions = await client.fetchMachineDecisions();

      expect(decisions).toEqual([{ agent_uid: uid, decision: "accepted" }]);
      expect(srv.requests).toHaveLength(2);
      const [first, second] = srv.requests;
      expect(first!.reused).toBe(true);
      expect(second!.reused).toBe(false);
      expect(second!.method).toBe(first!.method);
      expect(second!.path).toBe("/api/v1/machine/decisions");
      expect(second!.path).toBe(first!.path);
      expect(second!.authorization).toBe(first!.authorization);
      expect(second!.authorization).toBe("Bearer tok-decisions");
      expect(second!.connId).not.toBe(first!.connId);
    },
  );

  it("stops after two drops in a row for /latest, /notes, and /machine/decisions", async () => {
    const uid = generateUuidV7();
    const srv = await serve((req) => dropSocket(req, "reset"));

    await srv.warm();
    const client = new CloudSyncClient({ server_url: srv.url, machine_token: "tok", host_id: "host" });
    await expect(client.fetchLatestRemoteBundle(uid)).rejects.toThrow(TypeError);
    await expect(client.fetchLatestRemoteBundle(uid)).rejects.toThrow(/fetch failed/);
    expect(srv.requests).toHaveLength(4);

    srv.requests.length = 0;
    await srv.warm();
    const noteResult = await fetchNoteConfirmationsHttp(srv.url, "tok", uid);
    expect(noteResult).toEqual({ confirmations: null, problem: "network error" });
    expect(srv.requests).toHaveLength(2);

    srv.requests.length = 0;
    await srv.warm();
    await expect(client.fetchMachineDecisions()).rejects.toThrow(/fetch failed/);
    expect(srv.requests).toHaveLength(2);
  });

  it.each([1, 2, 3])(
    "repeats a dropped decisions check during pushBundle step %i without repeating writes",
    async (dropCall) => {
      const uid = generateUuidV7();
      const bundle = agentWith(1, uid);
      const sha = bundle.manifest.files[0]!.sha256;
      let decisionCalls = 0;
      const srv = await serve((req, res, rec) => {
        if (rec.method === "GET" && rec.path === "/api/v1/machine/decisions") {
          decisionCalls++;
          if (decisionCalls === dropCall) {
            dropSocket(req, "reset");
            return;
          }
          sendJson(res, 200, { decisions: [{ agent_uid: uid, decision: "accepted" }] });
          return;
        }
        if (rec.method === "POST" && rec.path === "/api/v1/sync/blobs/check") {
          sendJson(res, 200, { missing: [sha] });
          return;
        }
        if (rec.method === "PUT" && rec.path === `/api/v1/sync/blobs/${sha}`) {
          req.resume();
          req.on("end", () => sendJson(res, 201, { stored: true }));
          return;
        }
        if (rec.method === "POST" && rec.path === "/api/v1/sync/snapshots") {
          req.resume();
          req.on("end", () => sendJson(res, 201, { snapshot_id: bundle.manifest.snapshot_id }));
          return;
        }
        sendJson(res, 500, { error: "unexpected" });
      });

      const client = new CloudSyncClient({ server_url: srv.url, machine_token: "tok", host_id: "host" });
      const result = await client.pushBundle(bundle);
      expect(result.uploaded_blobs).toBe(1);

      const decisionReqs = srv.requests.filter((r) => r.method === "GET" && r.path === "/api/v1/machine/decisions");
      const checkReqs = srv.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/sync/blobs/check");
      const putReqs = srv.requests.filter((r) => r.method === "PUT" && r.path === `/api/v1/sync/blobs/${sha}`);
      const snapReqs = srv.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/sync/snapshots");
      expect(decisionReqs).toHaveLength(4);
      expect(checkReqs).toHaveLength(1);
      expect(putReqs).toHaveLength(1);
      expect(snapReqs).toHaveLength(1);

      // The repeat sits directly after the dropped decisions request before the next step.
      const expectedOrder = [
        "/api/v1/machine/decisions",
        "/api/v1/sync/blobs/check",
        "/api/v1/machine/decisions",
        `/api/v1/sync/blobs/${sha}`,
        "/api/v1/machine/decisions",
        "/api/v1/sync/snapshots",
      ];
      expectedOrder.splice(dropCall === 1 ? 0 : dropCall === 2 ? 2 : 4, 0, "/api/v1/machine/decisions");
      expect(srv.requests.map((r) => r.path)).toEqual(expectedOrder);
    },
  );

  it("aborts pushBundle without committing when decisions keeps dropping before commit", async () => {
    const uid = generateUuidV7();
    const bundle = agentWith(1, uid);
    const sha = bundle.manifest.files[0]!.sha256;
    let decisionCalls = 0;
    const srv = await serve((req, res, rec) => {
      if (rec.method === "GET" && rec.path === "/api/v1/machine/decisions") {
        decisionCalls++;
        if (decisionCalls >= 3) {
          dropSocket(req, "reset");
          return;
        }
        sendJson(res, 200, { decisions: [{ agent_uid: uid, decision: "accepted" }] });
        return;
      }
      if (rec.method === "POST" && rec.path === "/api/v1/sync/blobs/check") {
        sendJson(res, 200, { missing: [sha] });
        return;
      }
      if (rec.method === "PUT" && rec.path === `/api/v1/sync/blobs/${sha}`) {
        req.resume();
        req.on("end", () => sendJson(res, 201, { stored: true }));
        return;
      }
      sendJson(res, 500, { error: "unexpected" });
    });

    const client = new CloudSyncClient({ server_url: srv.url, machine_token: "tok", host_id: "host" });
    await expect(client.pushBundle(bundle)).rejects.toThrow(/fetch failed/);
    expect(decisionCalls).toBe(4);
    expect(srv.requests.filter((r) => r.path === "/api/v1/sync/snapshots")).toHaveLength(0);
  });

  it.each([
    "POST /api/v1/machine/scan",
    "POST /api/v1/machine/discoveries/<uid>/state",
    "POST /api/v1/agents/<uid>/host-status",
    "POST /api/v1/sync/blobs/check",
    "PUT /api/v1/sync/blobs/<sha>",
    "POST /api/v1/sync/snapshots",
    "POST /api/v1/auth/device/start",
    "POST /api/v1/auth/device/poll",
  ])("does not repeat %s when its warmed connection drops", async (label) => {
    const uid = generateUuidV7();
    const bundle = agentWith(1, uid);
    const sha = bundle.manifest.files[0]!.sha256;
    const expectedPath = label.split(" ")[1]!.replace("<uid>", uid).replace("<sha>", sha);
    const expectedMethod = label.split(" ")[0]!;

    const srv = await serve((req, res, rec) => {
      if (rec.method === expectedMethod && rec.path === expectedPath) {
        dropSocket(req, "reset");
        return;
      }
      if (rec.method === "GET" && rec.path === "/api/v1/machine/decisions") {
        sendJson(res, 200, { decisions: [{ agent_uid: uid, decision: "accepted" }] });
        return;
      }
      if (rec.method === "POST" && rec.path === "/api/v1/sync/blobs/check") {
        sendJson(res, 200, { missing: [sha] });
        return;
      }
      if (rec.method === "PUT" && rec.path === `/api/v1/sync/blobs/${sha}`) {
        req.resume();
        req.on("end", () => sendJson(res, 201, { stored: true }));
        return;
      }
      if (rec.method === "POST" && rec.path === "/api/v1/auth/device/start") {
        sendJson(res, 200, {
          device_code: "dev-1",
          user_code: "USER-1",
          verification_uri: "http://127.0.0.1/device",
          expires_in: 60,
          interval: 1,
        });
        return;
      }
      sendJson(res, 500, { error: "unexpected" });
    });
    await srv.warm();

    const cfg = { server_url: srv.url, machine_token: "tok", host_id: "host" };
    const client = new CloudSyncClient(cfg);

    if (label === "POST /api/v1/machine/scan") {
      await expect(
        client.postMachineScan({ scan_id: generateUuidV7(), host_name: "host", agents: [] }),
      ).rejects.toThrow();
    } else if (label === "POST /api/v1/machine/discoveries/<uid>/state") {
      await expect(client.postDiscoveryState(uid, { state: "syncing" })).rejects.toThrow();
    } else if (label === "POST /api/v1/agents/<uid>/host-status") {
      const result = await reportHostAgentStatus(
        cfg,
        uid,
        {
          host_id: "host",
          host_name: "host",
          remote_edits_enabled: false,
          applied_snapshot_id: null,
          pending_snapshot_id: null,
          pending_paths: [],
          conflict_paths: [],
          conflict_agreed: [],
          can_take_notes: true,
          status: "in_sync",
          detail: null,
        },
        () => {},
      );
      expect(result.reported).toBe(false);
    } else if (
      label === "POST /api/v1/sync/blobs/check" ||
      label === "PUT /api/v1/sync/blobs/<sha>" ||
      label === "POST /api/v1/sync/snapshots"
    ) {
      await expect(client.pushBundle(bundle)).rejects.toThrow();
    } else if (label === "POST /api/v1/auth/device/start" || label === "POST /api/v1/auth/device/poll") {
      await expect(
        loginWithDeviceFlow({
          server: srv.url,
          arboryHome: makeTmp(),
          pollIntervalMs: 10,
        }),
      ).rejects.toThrow();
    }

    const matching = srv.requests.filter((r) => r.method === expectedMethod && r.path === expectedPath);
    expect(matching).toHaveLength(1);
  });

  it("does not repeat on idle timeout", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const hangSrv = await serve(() => {
      // Intentionally hang.
    });
    await expect(
      fetchWhileMoving(`${hangSrv.url}/api/v1/sync/agents/agent-1/latest`, {}, 250),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(hangSrv.requests.length).toBeLessThanOrEqual(1);
  });

  it("does not repeat on caller cancel", async () => {
    const cancel = new AbortController();
    const cancelSrv = await serve(() => {
      cancel.abort(new DOMException("cancelled", "AbortError"));
    });
    await expect(
      fetchSafeRead(`${cancelSrv.url}/api/v1/sync/agents/agent-1/latest`, { signal: cancel.signal }),
    ).rejects.toThrow();
    expect(cancelSrv.requests).toHaveLength(1);
  });

  it("does not repeat on HTTP 500", async () => {
    const errSrv = await serve((_req, res) => sendJson(res, 500, { error: "boom" }));
    const res500 = await fetchSafeRead(`${errSrv.url}/api/v1/sync/agents/agent-1/latest`);
    expect(res500.status).toBe(500);
    expect(errSrv.requests).toHaveLength(1);
  });

  it("does not repeat on mid-body break", async () => {
    const brokenSrv = await serve((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Transfer-Encoding": "chunked" });
      res.write('{"partial":');
      res.flushHeaders();
      setTimeout(() => req.socket.destroy(), 20);
    });
    await expect(
      fetchWhileMoving(`${brokenSrv.url}/api/v1/sync/agents/agent-1/latest`, {}, 2_000),
    ).rejects.toThrow();
    expect(brokenSrv.requests).toHaveLength(1);
  });

  it("refuses redirects on the second attempt for /latest and /notes, and still follows an undropped /latest redirect without Authorization", async () => {
    const uid = generateUuidV7();
    const bundle = agentWith(1, uid);

    const targetSrv = await serve((_req, res) => sendJson(res, 200, bundleToWire(bundle)));
    let latestAttempts = 0;
    const latestOrigin = await serve((req, res) => {
      latestAttempts++;
      if (latestAttempts === 1) {
        dropSocket(req, "reset");
        return;
      }
      res.writeHead(302, { Location: `${targetSrv.url}/redirected-latest` });
      res.end();
    });
    await latestOrigin.warm();

    const client = new CloudSyncClient({
      server_url: latestOrigin.url,
      machine_token: "secret-token",
      host_id: "host",
    });
    await expect(client.fetchLatestRemoteBundle(uid)).rejects.toThrow(/fetch failed/);
    expect(latestOrigin.requests).toHaveLength(2);
    expect(targetSrv.requests).toHaveLength(0);

    const undroppedTarget = await serve((_req, res) => sendJson(res, 200, bundleToWire(bundle)));
    const undroppedOrigin = await serve((_req, res) => {
      res.writeHead(302, { Location: `${undroppedTarget.url}/redirected-latest` });
      res.end();
    });
    const undroppedClient = new CloudSyncClient({
      server_url: undroppedOrigin.url,
      machine_token: "secret-token",
      host_id: "host",
    });
    const fetched = await undroppedClient.fetchLatestRemoteBundle(uid);
    expect(fetched?.manifest.snapshot_id).toBe(bundle.manifest.snapshot_id);
    expect(undroppedOrigin.requests).toHaveLength(1);
    expect(undroppedTarget.requests).toHaveLength(1);
    expect(undroppedTarget.requests[0]!.authorization).toBeUndefined();

    const notesTarget = await serve((_req, res) => sendJson(res, 200, {}));
    let notesAttempts = 0;
    const notesOrigin = await serve((req, res) => {
      notesAttempts++;
      if (notesAttempts === 1) {
        dropSocket(req, "reset");
        return;
      }
      res.writeHead(302, { Location: `${notesTarget.url}/redirected-notes` });
      res.end();
    });
    await notesOrigin.warm();

    const noteResult = await fetchNoteConfirmationsHttp(notesOrigin.url, "secret-token", uid);
    expect(noteResult).toEqual({ confirmations: null, problem: "network error" });
    expect(notesOrigin.requests).toHaveLength(2);
    expect(notesTarget.requests).toHaveLength(0);
  });

  it("does not reach an unlisted redirect target twice when /latest redirects to /api/v1/machine/other-read and that drops", async () => {
    const uid = generateUuidV7();
    const srv = await serve((req, res, rec) => {
      if (rec.path === `/api/v1/sync/agents/${uid}/latest`) {
        res.writeHead(302, { Location: `${srv.url}/api/v1/machine/other-read` });
        res.end();
        return;
      }
      if (rec.path === "/api/v1/machine/other-read") {
        dropSocket(req, "reset");
        return;
      }
      sendJson(res, 500, { error: "unexpected" });
    });

    const client = new CloudSyncClient({
      server_url: srv.url,
      machine_token: "tok",
      host_id: "host",
    });
    await expect(client.fetchLatestRemoteBundle(uid)).rejects.toThrow();

    const latestReqs = srv.requests.filter((r) => r.path === `/api/v1/sync/agents/${uid}/latest`);
    const otherReqs = srv.requests.filter((r) => r.path === "/api/v1/machine/other-read");
    expect(latestReqs).toHaveLength(2);
    expect(otherReqs).toHaveLength(1);
  });
});

describe("fetchSafeRead unit rules", () => {
  const latestUrl = "https://api.example.test/api/v1/sync/agents/agent-1/latest";
  const notesUrl = "https://api.example.test/api/v1/sync/agents/agent-1/notes?request=abc";
  const decisionsUrl = "https://api.example.test/api/v1/machine/decisions";

  it.each(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"])(
    "sends one more request on %s for an allowlisted GET",
    async (code) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(droppedError(code));
      const headers = { Authorization: "Bearer tok" };
      const signal = new AbortController().signal;
      await expect(fetchSafeRead(latestUrl, { method: "GET", headers, signal })).rejects.toMatchObject({
        cause: { code },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const secondInit = fetchSpy.mock.calls[1]![1] as RequestInit;
      expect(secondInit.signal).toBe(signal);
      expect(secondInit.headers).toBe(headers);
      expect(secondInit.redirect).toBe("error");

      fetchSpy.mockClear();
      await expect(fetchSafeRead(notesUrl, { headers, signal })).rejects.toMatchObject({ cause: { code } });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const notesSecondInit = fetchSpy.mock.calls[1]![1] as RequestInit;
      expect(notesSecondInit.signal).toBe(signal);
      expect(notesSecondInit.headers).toBe(headers);
      expect(notesSecondInit.redirect).toBe("error");

      fetchSpy.mockClear();
      await expect(fetchSafeRead(decisionsUrl, { headers, signal })).rejects.toMatchObject({ cause: { code } });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const decisionsSecondInit = fetchSpy.mock.calls[1]![1] as RequestInit;
      expect(decisionsSecondInit.signal).toBe(signal);
      expect(decisionsSecondInit.headers).toBe(headers);
      expect(decisionsSecondInit.redirect).toBe("error");
    },
  );

  it.each([
    "ECONNREFUSED",
    "ENOTFOUND",
    "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "CERT_HAS_EXPIRED",
    "ERR_SSL_WRONG_VERSION_NUMBER",
  ])("does not repeat on %s", async (code) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(droppedError(code));
    await expect(fetchSafeRead(latestUrl, { method: "GET" })).rejects.toMatchObject({
      cause: { code },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string, RequestInit]>([
    ["POST on listed path", latestUrl, { method: "POST" }],
    ["HEAD on listed path", latestUrl, { method: "HEAD" }],
    ["PUT on listed path", latestUrl, { method: "PUT" }],
    ["HEAD on decisions path", decisionsUrl, { method: "HEAD" }],
    ["POST on decisions path", decisionsUrl, { method: "POST" }],
    ["listed path with body", latestUrl, { method: "GET", body: "x" }],
    ["unknown path", "https://api.example.test/api/v1/machine/other-read", { method: "GET" }],
    ["longer path", `${latestUrl}/x`, { method: "GET" }],
    ["dot segment path", "https://api.example.test/api/v1/sync/agents/../latest", { method: "GET" }],
  ])("does not repeat ECONNRESET for %s", async (_label, url, init) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(droppedError("ECONNRESET"));
    await expect(fetchSafeRead(url, init)).rejects.toThrow("fetch failed");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("shares the idle timeout budget across both attempts in fetchWhileMoving", async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | null | undefined> = [];
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      calls++;
      signals.push(init?.signal);
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          setTimeout(() => reject(droppedError("ECONNRESET")), 200);
        });
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    });

    const promise = fetchWhileMoving(latestUrl, {}, 300);
    const assertion = expect(promise).rejects.toMatchObject({ name: "TimeoutError" });

    await vi.advanceTimersByTimeAsync(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(signals[0]).toBeDefined();
    expect(signals[1]).toBe(signals[0]);
  });
});
