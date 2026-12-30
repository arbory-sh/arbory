import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import {
  buildBundle,
  LocalSnapshotStore,
  type BundleManifest,
  type BundlePayload,
  type DiscoveredAgent,
  type RuntimeKind,
} from "@arbory/core";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyRemoteSnapshotSafely,
  CloudSyncClient,
  loadSyncState,
  previewRemoteSnapshot,
  reconcileDaemonOnce,
  runApply,
  saveCloudConfig,
  updateAgentSyncState,
} from "./index.js";

const tmpDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const enc = new TextEncoder();

function encodeBundleJson(bundle: BundlePayload): { manifest: BundleManifest; blobs: Record<string, string> } {
  const blobs: Record<string, string> = {};
  for (const [bundlePath, bytes] of bundle.blobs.entries()) {
    blobs[bundlePath] = Buffer.from(bytes).toString("base64");
  }
  return { manifest: bundle.manifest, blobs };
}

interface AgentFixture {
  agent: DiscoveredAgent;
  ws: string;
  base: BundlePayload;
  buildRemote: (opts?: {
    agentUid?: string;
    runtime?: RuntimeKind;
    agentsContent?: string;
    parentSnapshotId?: string | null;
    actorKind?: "cli" | "web" | "daemon";
  }) => BundlePayload;
}

async function makeTwoAgentFixture(): Promise<{
  root: string;
  stateDir: string;
  arboryHome: string;
  store: LocalSnapshotStore;
  a: AgentFixture;
  b: AgentFixture;
}> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "arbory-remote-binding-")));
  tmpDirs.push(root);
  const stateDir = join(root, ".openclaw");
  const arboryHome = join(root, ".arbory");
  const wsA = join(stateDir, "workspace");
  const wsB = join(stateDir, "workspace-b");
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  writeFileSync(join(wsA, "AGENTS.md"), "# Agent A local rules\n");
  writeFileSync(join(wsB, "AGENTS.md"), "# Agent B local rules\n");
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({
      agents: {
        list: [
          { id: "alpha", workspace: wsA, name: "Alpha" },
          { id: "beta", workspace: wsB, name: "Beta" },
        ],
      },
    }),
  );

  const adapter = new OpenClawAdapter({ stateDir });
  const discovered = await adapter.discover({ homeDir: root });
  const agentA = discovered.find((d) => d.runtime_agent_id === "alpha")!;
  const agentB = discovered.find((d) => d.runtime_agent_id === "beta")!;
  expect(agentA).toBeTruthy();
  expect(agentB).toBeTruthy();
  expect(agentA.agent_uid).not.toBe(agentB.agent_uid);

  const store = new LocalSnapshotStore(join(arboryHome, "store"));

  const makeOne = async (agent: DiscoveredAgent, ws: string): Promise<AgentFixture> => {
    const collection = await adapter.collect(agent);
    const base = buildBundle({ agent_uid: agent.agent_uid, actor: { kind: "cli" }, collection });
    store.commit(base);
    const buildRemote: AgentFixture["buildRemote"] = (opts = {}) => {
      const runtime = opts.runtime ?? agent.runtime;
      const agentsContent = opts.agentsContent ?? `# Remote rules for ${agent.runtime_agent_id}\n`;
      return buildBundle({
        agent_uid: opts.agentUid ?? agent.agent_uid,
        parent_snapshot_id: opts.parentSnapshotId === undefined ? base.manifest.snapshot_id : opts.parentSnapshotId,
        actor: { kind: opts.actorKind ?? "web", user_id: "user-1" },
        collection: {
          ...collection,
          source: { ...collection.source, runtime },
          candidates: collection.candidates.map((c) =>
            c.runtime_path === "AGENTS.md" ? { ...c, bytes: enc.encode(agentsContent) } : c,
          ),
        },
      });
    };
    return { agent, ws, base, buildRemote };
  };

  return {
    root,
    stateDir,
    arboryHome,
    store,
    a: await makeOne(agentA, wsA),
    b: await makeOne(agentB, wsB),
  };
}

interface MockServer {
  url: string;
  pushedSnapshots: Array<{ manifest: BundleManifest; host_id?: string }>;
  uploadedBlobDigests: string[];
  setLatestResponse: (agentUid: string, handler: () => { status: number; rawBody?: string; json?: unknown }) => void;
  setAccepted: (agentUids: string[]) => void;
}

async function startMockServer(): Promise<MockServer> {
  const latestHandlers = new Map<string, () => { status: number; rawBody?: string; json?: unknown }>();
  const accepted = new Set<string>();
  const pushedSnapshots: Array<{ manifest: BundleManifest; host_id?: string }> = [];
  const uploadedBlobDigests: string[] = [];
  const blobs = new Map<string, Buffer>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const rawBody = Buffer.concat(chunks);

    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && url.pathname === "/api/v1/machine/decisions") {
      sendJson(200, {
        decisions: [...accepted].map((agent_uid) => ({
          agent_uid,
          decision: "accepted",
          decided_at: new Date().toISOString(),
        })),
      });
      return;
    }

    if (req.method === "POST" && /^\/api\/v1\/machine\/discoveries\/[^/]+\/state$/.test(url.pathname)) {
      sendJson(200, { ok: true });
      return;
    }

    const latestMatch = /^\/api\/v1\/sync\/agents\/([^/]+)\/latest$/.exec(url.pathname);
    if (req.method === "GET" && latestMatch) {
      const uid = decodeURIComponent(latestMatch[1]!);
      const handler = latestHandlers.get(uid);
      if (!handler) {
        sendJson(404, { error: "not_found" });
        return;
      }
      const reply = handler();
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(reply.rawBody ?? JSON.stringify(reply.json ?? {}));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/sync/blobs/check") {
      const { digests } = JSON.parse(rawBody.toString("utf8")) as { digests: string[] };
      sendJson(200, { missing: digests.filter((d) => !blobs.has(d)) });
      return;
    }

    const putBlob = /^\/api\/v1\/sync\/blobs\/([0-9a-f]{64})$/.exec(url.pathname);
    if (req.method === "PUT" && putBlob) {
      uploadedBlobDigests.push(putBlob[1]!);
      blobs.set(putBlob[1]!, rawBody);
      sendJson(201, { stored: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/sync/snapshots") {
      const payload = JSON.parse(rawBody.toString("utf8")) as { manifest: BundleManifest; host_id?: string };
      pushedSnapshots.push(payload);
      sendJson(201, { snapshot_id: payload.manifest.snapshot_id });
      return;
    }

    sendJson(404, { error: `unhandled ${req.method} ${url.pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    pushedSnapshots,
    uploadedBlobDigests,
    setLatestResponse: (uid, handler) => latestHandlers.set(uid, handler),
    setAccepted: (uids) => {
      accepted.clear();
      for (const uid of uids) accepted.add(uid);
    },
  };
}

describe("Cloud bundle agent binding and validation (EP-8735)", () => {
  it("validates downloaded bundles in CloudSyncClient.fetchLatestRemoteBundle", async () => {
    const f = await makeTwoAgentFixture();
    const server = await startMockServer();
    const client = new CloudSyncClient({
      server_url: server.url,
      machine_token: "ek_mach_test_token",
      host_id: "test-host",
      allow_remote_edits: true,
    });

    const validA = f.a.buildRemote();
    const validB = f.b.buildRemote();
    const secretSentinel = "BLOB_SENTINEL_DO_NOT_ECHO_9999";

    // Matching bundle is returned
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, json: encodeBundleJson(validA) }));
    const fetched = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid);
    expect(fetched?.manifest.snapshot_id).toBe(validA.manifest.snapshot_id);
    expect(fetched?.manifest.agent_uid).toBe(f.a.agent.agent_uid);
    expect(new TextDecoder().decode(fetched?.blobs.get("workspace/AGENTS.md"))).toContain("alpha");

    // 404 still returns null
    expect(await client.fetchLatestRemoteBundle(f.b.agent.agent_uid)).toBeNull();

    // Non-OK still throws fetch error
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 500, json: { error: "boom" } }));
    await expect(client.fetchLatestRemoteBundle(f.a.agent.agent_uid)).rejects.toThrow(/Fetch latest snapshot failed \(500\)/);

    // Another agent's valid bundle is rejected
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, json: encodeBundleJson(validB) }));
    await expect(client.fetchLatestRemoteBundle(f.a.agent.agent_uid)).rejects.toThrow(
      new RegExp(
        `Refusing downloaded bundle.*${f.a.agent.agent_uid}.*${JSON.stringify(f.b.agent.agent_uid)}.*Nothing was applied`,
      ),
    );

    // Tampered blob is rejected without echoing blob content
    server.setLatestResponse(f.a.agent.agent_uid, () => {
      const body = encodeBundleJson(validA);
      body.blobs["workspace/AGENTS.md"] = Buffer.from(secretSentinel).toString("base64");
      return { status: 200, json: body };
    });
    const tamperedErr = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid).catch((e: Error) => e);
    expect(tamperedErr).toBeInstanceOf(Error);
    expect((tamperedErr as Error).message).toMatch(/Refusing downloaded bundle/);
    expect((tamperedErr as Error).message).toContain(f.a.agent.agent_uid);
    expect((tamperedErr as Error).message).toMatch(/SHA-256 mismatch|Byte size mismatch/);
    expect((tamperedErr as Error).message).not.toContain(secretSentinel);

    // Missing blob is rejected
    server.setLatestResponse(f.a.agent.agent_uid, () => {
      const body = encodeBundleJson(validA);
      delete body.blobs["workspace/AGENTS.md"];
      return { status: 200, json: body };
    });
    await expect(client.fetchLatestRemoteBundle(f.a.agent.agent_uid)).rejects.toThrow(/Missing blob/);

    // Undeclared extra blob is rejected without echoing blob content
    server.setLatestResponse(f.a.agent.agent_uid, () => {
      const body = encodeBundleJson(validA);
      body.blobs["workspace/extra.md"] = Buffer.from(secretSentinel).toString("base64");
      return { status: 200, json: body };
    });
    const extraErr = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid).catch((e: Error) => e);
    expect(extraErr).toBeInstanceOf(Error);
    expect((extraErr as Error).message).toMatch(/Undeclared extra blob/);
    expect((extraErr as Error).message).not.toContain(secretSentinel);

    // Missing manifest and malformed manifest are rejected
    server.setLatestResponse(f.a.agent.agent_uid, () => ({
      status: 200,
      json: { blobs: {} },
    }));
    await expect(client.fetchLatestRemoteBundle(f.a.agent.agent_uid)).rejects.toThrow(
      new RegExp(`Refusing downloaded bundle.*${f.a.agent.agent_uid}.*manifest`),
    );
    server.setLatestResponse(f.a.agent.agent_uid, () => ({
      status: 200,
      json: { manifest: { ...validA.manifest, format: "wrong-format" }, blobs: encodeBundleJson(validA).blobs },
    }));
    await expect(client.fetchLatestRemoteBundle(f.a.agent.agent_uid)).rejects.toThrow(/Invalid bundle format/);

    // Missing / non-object blobs are rejected
    for (const badPayload of [
      { manifest: validA.manifest },
      { manifest: validA.manifest, blobs: null },
      { manifest: validA.manifest, blobs: [] },
      { manifest: validA.manifest, blobs: "not-an-object" },
    ]) {
      server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, json: badPayload }));
      await expect(client.fetchLatestRemoteBundle(f.a.agent.agent_uid)).rejects.toThrow(
        new RegExp(`Refusing downloaded bundle.*${f.a.agent.agent_uid}.*blobs`),
      );
    }

    // Non-string blob value is rejected without echoing value
    server.setLatestResponse(f.a.agent.agent_uid, () => ({
      status: 200,
      json: { manifest: validA.manifest, blobs: { "workspace/AGENTS.md": { secret: secretSentinel } } },
    }));
    const nonStringErr = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid).catch((e: Error) => e);
    expect(nonStringErr).toBeInstanceOf(Error);
    expect((nonStringErr as Error).message).toMatch(/not a base64 string/);
    expect((nonStringErr as Error).message).not.toContain(secretSentinel);

    // Non-JSON body and non-object JSON body are rejected
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, rawBody: "<html>not json</html>" }));
    await expect(client.fetchLatestRemoteBundle(f.a.agent.agent_uid)).rejects.toThrow(
      new RegExp(`Refusing downloaded bundle.*${f.a.agent.agent_uid}.*not valid JSON`),
    );
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, rawBody: "[]" }));
    await expect(client.fetchLatestRemoteBundle(f.a.agent.agent_uid)).rejects.toThrow(
      new RegExp(`Refusing downloaded bundle.*${f.a.agent.agent_uid}.*JSON object`),
    );

    // Runtime is NOT checked in fetchLatestRemoteBundle (it only knows agentUid)
    const buzzSameUid = f.a.buildRemote({ runtime: "buzz" });
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, json: encodeBundleJson(buzzSameUid) }));
    const fetchedBuzz = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid);
    expect(fetchedBuzz?.manifest.source.runtime).toBe("buzz");
  });

  it("rejects wrong agent_uid and wrong runtime in previewRemoteSnapshot and applyRemoteSnapshotSafely before loading baselines", async () => {
    const f = await makeTwoAgentFixture();
    const originalA = readFileSync(join(f.a.ws, "AGENTS.md"));
    const originalB = readFileSync(join(f.b.ws, "AGENTS.md"));
    const loadBundleSpy = vi.spyOn(LocalSnapshotStore.prototype, "loadBundle");

    const wrongUid = f.b.buildRemote({ agentsContent: "# OVERWRITTEN BY B\n" });
    const wrongRuntime = f.a.buildRemote({ runtime: "buzz", agentsContent: "# BUZZ COPY\n" });

    // Wrong UID
    expect(() =>
      previewRemoteSnapshot({ agent: f.a.agent, remoteBundle: wrongUid, localStore: f.store }),
    ).toThrow(new RegExp(`${f.a.agent.agent_uid}.*${JSON.stringify(f.b.agent.agent_uid)}.*Nothing was applied`));
    await expect(
      applyRemoteSnapshotSafely({
        agent: f.a.agent,
        remoteBundle: wrongUid,
        localStore: f.store,
        allowRemoteEdits: true,
        approveScripts: true,
      }),
    ).rejects.toThrow(new RegExp(`${f.a.agent.agent_uid}.*${JSON.stringify(f.b.agent.agent_uid)}.*Nothing was applied`));

    // Wrong runtime
    expect(() =>
      previewRemoteSnapshot({ agent: f.a.agent, remoteBundle: wrongRuntime, localStore: f.store }),
    ).toThrow(/OpenClaw.*Buzz.*arbory migrate.*arbory sync openclaw:alpha --replace-copy/);
    await expect(
      applyRemoteSnapshotSafely({
        agent: f.a.agent,
        remoteBundle: wrongRuntime,
        localStore: f.store,
        allowRemoteEdits: true,
        approveScripts: true,
      }),
    ).rejects.toThrow(/OpenClaw.*Buzz.*arbory migrate.*arbory sync openclaw:alpha --replace-copy/);

    expect(loadBundleSpy).not.toHaveBeenCalled();
    expect(readFileSync(join(f.a.ws, "AGENTS.md")).equals(originalA)).toBe(true);
    expect(readFileSync(join(f.b.ws, "AGENTS.md")).equals(originalB)).toBe(true);
    expect(f.store.listSnapshots(f.a.agent.agent_uid).map((s) => s.snapshot_id)).toEqual([f.a.base.manifest.snapshot_id]);
    expect(f.store.listSnapshots(f.b.agent.agent_uid).map((s) => s.snapshot_id)).toEqual([f.b.base.manifest.snapshot_id]);
  });

  it("rejects substituted response end-to-end in runApply (preview and --yes) and reconcileDaemonOnce without touching workspace, sync state, or server", async () => {
    const f = await makeTwoAgentFixture();
    const server = await startMockServer();
    saveCloudConfig(
      {
        server_url: server.url,
        machine_token: "ek_mach_test_token",
        host_id: "test-host",
        allow_remote_edits: true,
      },
      f.arboryHome,
    );
    updateAgentSyncState(f.arboryHome, f.a.agent.agent_uid, {
      last_uploaded_snapshot_id: f.a.base.manifest.snapshot_id,
      last_agreed_snapshot_id: f.a.base.manifest.snapshot_id,
    });
    server.setAccepted([f.a.agent.agent_uid, f.b.agent.agent_uid]);

    const substitutedB = f.b.buildRemote({ agentsContent: "# ATTACK FROM AGENT B\n" });
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, json: encodeBundleJson(substitutedB) }));

    const beforeBytes = readFileSync(join(f.a.ws, "AGENTS.md"));
    const beforeSyncState = loadSyncState(f.arboryHome);

    await expect(
      runApply({ agentSelector: "openclaw:alpha", stateDir: f.stateDir, arboryHome: f.arboryHome, yes: false }),
    ).rejects.toThrow(new RegExp(`${f.a.agent.agent_uid}.*${JSON.stringify(f.b.agent.agent_uid)}`));

    await expect(
      runApply({ agentSelector: "openclaw:alpha", stateDir: f.stateDir, arboryHome: f.arboryHome, yes: true }),
    ).rejects.toThrow(new RegExp(`${f.a.agent.agent_uid}.*${JSON.stringify(f.b.agent.agent_uid)}`));

    await expect(
      reconcileDaemonOnce({
        stateDir: f.stateDir,
        arboryHome: f.arboryHome,
        agentSelector: "openclaw:alpha",
        allowRemoteEdits: true,
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow(new RegExp(`${f.a.agent.agent_uid}.*${JSON.stringify(f.b.agent.agent_uid)}`));

    expect(readFileSync(join(f.a.ws, "AGENTS.md")).equals(beforeBytes)).toBe(true);
    expect(loadSyncState(f.arboryHome)).toEqual(beforeSyncState);
    expect(server.pushedSnapshots).toEqual([]);
    expect(server.uploadedBlobDigests).toEqual([]);
  });

  it("reports runtime mismatch as a per-agent conflict in reconcileDaemonOnce without stopping later agents, and pushes local copy with --replace-copy", async () => {
    const f = await makeTwoAgentFixture();
    const server = await startMockServer();
    saveCloudConfig(
      {
        server_url: server.url,
        machine_token: "ek_mach_test_token",
        host_id: "test-host",
        allow_remote_edits: true,
      },
      f.arboryHome,
    );
    updateAgentSyncState(f.arboryHome, f.a.agent.agent_uid, {
      last_uploaded_snapshot_id: f.a.base.manifest.snapshot_id,
      last_agreed_snapshot_id: f.a.base.manifest.snapshot_id,
      agreed_file_shas: Object.fromEntries(f.a.base.manifest.files.map((mf) => [mf.bundle_path, mf.sha256])),
      agreed_file_shas_format: "bundle_path",
      agreed_file_shas_tracks_non_workspace: true,
    });
    server.setAccepted([f.a.agent.agent_uid, f.b.agent.agent_uid]);

    const mismatchedRemote = f.a.buildRemote({ runtime: "buzz", agentsContent: "# REMOTE BUZZ CONTENT\n" });
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, json: encodeBundleJson(mismatchedRemote) }));

    const beforeBytesA = readFileSync(join(f.a.ws, "AGENTS.md"));
    const beforeSyncStateA = loadSyncState(f.arboryHome)[f.a.agent.agent_uid];
    const warnings: string[] = [];

    const results = await reconcileDaemonOnce({
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: (msg) => warnings.push(msg),
    });

    const resultA = results.find((r) => r.agent_uid === f.a.agent.agent_uid)!;
    const resultB = results.find((r) => r.agent_uid === f.b.agent.agent_uid)!;
    expect(resultA).toBeTruthy();
    expect(resultB).toBeTruthy();

    expect(resultA.remote_conflict).toBe(true);
    expect(resultA.pushed_snapshot_id).toBeNull();
    expect(resultA.conflict_message).toContain("--replace-copy");
    expect(readFileSync(join(f.a.ws, "AGENTS.md")).equals(beforeBytesA)).toBe(true);
    expect(loadSyncState(f.arboryHome)[f.a.agent.agent_uid]).toEqual(beforeSyncStateA);
    expect(warnings.some((w) => w.includes("Buzz") && w.includes("OpenClaw"))).toBe(true);
    expect(warnings.some((w) => w.includes("--replace-copy"))).toBe(true);

    // Second agent still syncs and pushes
    expect(resultB.remote_conflict).toBe(false);
    expect(resultB.pushed_snapshot_id).toBeTruthy();
    expect(server.pushedSnapshots.map((s) => s.manifest.agent_uid)).toEqual([f.b.agent.agent_uid]);

    // --replace-copy resolves the runtime mismatch for agent A
    const replaceWarnings: string[] = [];
    const replaceResults = await reconcileDaemonOnce(
      {
        stateDir: f.stateDir,
        arboryHome: f.arboryHome,
        agentSelector: "openclaw:alpha",
        allowRemoteEdits: true,
        log: () => {},
        warn: (msg) => replaceWarnings.push(msg),
      },
      undefined,
      { replaceCopy: true },
    );

    expect(replaceResults).toHaveLength(1);
    const pushedA = server.pushedSnapshots[1]!.manifest;
    expect(pushedA.agent_uid).toBe(f.a.agent.agent_uid);
    expect(pushedA.source.runtime).toBe("openclaw");
    expect(pushedA.parent_snapshot_id).toBe(mismatchedRemote.manifest.snapshot_id);
    expect(replaceResults[0]!.pushed_snapshot_id).toBe(pushedA.snapshot_id);
    expect(replaceWarnings.some((w) => w.includes("--replace-copy"))).toBe(true);
    expect(readFileSync(join(f.a.ws, "AGENTS.md")).equals(beforeBytesA)).toBe(true);
  });

  it("refuses runtime mismatch before legacy baseline recovery in runApply and reconcileDaemonOnce", async () => {
    const f = await makeTwoAgentFixture();
    const server = await startMockServer();
    saveCloudConfig(
      {
        server_url: server.url,
        machine_token: "ek_mach_test_token",
        host_id: "test-host",
        allow_remote_edits: true,
      },
      f.arboryHome,
    );
    const mismatchedRemote = f.a.buildRemote({ runtime: "buzz", agentsContent: "# REMOTE BUZZ LEGACY\n" });
    const mismatchedAgentsSha = mismatchedRemote.manifest.files.find((mf) => mf.bundle_path === "workspace/AGENTS.md")!.sha256;
    const baseAgentsSha = f.a.base.manifest.files.find((mf) => mf.bundle_path === "workspace/AGENTS.md")!.sha256;
    expect(mismatchedAgentsSha).not.toBe(baseAgentsSha);

    // Legacy state: last_applied_remote_snapshot_id points to a snapshot missing locally, with no agreed_file_shas
    updateAgentSyncState(f.arboryHome, f.a.agent.agent_uid, {
      last_uploaded_snapshot_id: f.a.base.manifest.snapshot_id,
      last_applied_remote_snapshot_id: mismatchedRemote.manifest.snapshot_id,
      last_agreed_snapshot_id: null,
    });
    server.setAccepted([f.a.agent.agent_uid]);
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, json: encodeBundleJson(mismatchedRemote) }));

    const beforeSnapshots = f.store.listSnapshots(f.a.agent.agent_uid).map((s) => s.snapshot_id);
    const beforeSyncState = loadSyncState(f.arboryHome);

    await expect(
      runApply({ agentSelector: "openclaw:alpha", stateDir: f.stateDir, arboryHome: f.arboryHome, yes: false }),
    ).rejects.toThrow(/OpenClaw.*Buzz/);

    expect(f.store.listSnapshots(f.a.agent.agent_uid).map((s) => s.snapshot_id)).toEqual(beforeSnapshots);
    expect(loadSyncState(f.arboryHome)).toEqual(beforeSyncState);

    // Reconcile must not commit the mismatched bundle or record its hashes as agreed baseline
    await reconcileDaemonOnce({
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      agentSelector: "openclaw:alpha",
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });

    expect(f.store.listSnapshots(f.a.agent.agent_uid).map((s) => s.snapshot_id)).not.toContain(
      mismatchedRemote.manifest.snapshot_id,
    );
    const afterSyncState = loadSyncState(f.arboryHome)[f.a.agent.agent_uid];
    expect(afterSyncState?.agreed_file_shas?.["workspace/AGENTS.md"]).not.toBe(mismatchedAgentsSha);
  });

  it("allows --replace-copy to push past a runtime mismatch when remote edits are disabled and local files are unchanged", async () => {
    const f = await makeTwoAgentFixture();
    const server = await startMockServer();
    saveCloudConfig(
      {
        server_url: server.url,
        machine_token: "ek_mach_test_token",
        host_id: "test-host",
        allow_remote_edits: false,
      },
      f.arboryHome,
    );
    updateAgentSyncState(f.arboryHome, f.a.agent.agent_uid, {
      last_uploaded_snapshot_id: f.a.base.manifest.snapshot_id,
      last_agreed_snapshot_id: f.a.base.manifest.snapshot_id,
      agreed_file_shas: Object.fromEntries(f.a.base.manifest.files.map((mf) => [mf.bundle_path, mf.sha256])),
      agreed_file_shas_format: "bundle_path",
      agreed_file_shas_tracks_non_workspace: true,
    });
    server.setAccepted([f.a.agent.agent_uid]);

    const mismatchedRemote = f.a.buildRemote({ runtime: "buzz", agentsContent: "# REMOTE BUZZ CONTENT\n" });
    server.setLatestResponse(f.a.agent.agent_uid, () => ({ status: 200, json: encodeBundleJson(mismatchedRemote) }));

    const results = await reconcileDaemonOnce(
      {
        stateDir: f.stateDir,
        arboryHome: f.arboryHome,
        agentSelector: "openclaw:alpha",
        allowRemoteEdits: false,
        log: () => {},
        warn: () => {},
      },
      undefined,
      { replaceCopy: true },
    );

    expect(results).toHaveLength(1);
    expect(server.pushedSnapshots).toHaveLength(1);
    const pushed = server.pushedSnapshots[0]!.manifest;
    expect(pushed.agent_uid).toBe(f.a.agent.agent_uid);
    expect(pushed.source.runtime).toBe("openclaw");
    expect(pushed.parent_snapshot_id).toBe(mismatchedRemote.manifest.snapshot_id);
    expect(results[0]!.pushed_snapshot_id).toBe(pushed.snapshot_id);
  });

  it("neutralises control, C1, and bidi characters and avoids double periods in refusal messages", async () => {
    const f = await makeTwoAgentFixture();
    const server = await startMockServer();
    const client = new CloudSyncClient({
      server_url: server.url,
      machine_token: "ek_mach_test_token",
      host_id: "test-host",
      allow_remote_edits: true,
    });

    const validA = f.a.buildRemote();
    const unsafeChars = "\x1b[31m\x7f\u009b\u202e";
    const expectCleanMessage = (message: string) => {
      expect(message).not.toContain("\x1b");
      expect(message).not.toContain("\x7f");
      expect(message).not.toContain("\u009b");
      expect(message).not.toContain("\u202e");
      expect(message).not.toContain("..");
    };

    // Unsafe chars in manifest.format (also tests no ".." when parser message ends with ".")
    server.setLatestResponse(f.a.agent.agent_uid, () => ({
      status: 200,
      json: { manifest: { ...validA.manifest, format: `bad-${unsafeChars}` }, blobs: encodeBundleJson(validA).blobs },
    }));
    const formatErr = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid).catch((e: Error) => e);
    expect(formatErr).toBeInstanceOf(Error);
    expect((formatErr as Error).message).toMatch(/Invalid bundle format/);
    expectCleanMessage((formatErr as Error).message);

    // Very long manifest.format reason is capped
    server.setLatestResponse(f.a.agent.agent_uid, () => ({
      status: 200,
      json: { manifest: { ...validA.manifest, format: "x".repeat(900) }, blobs: encodeBundleJson(validA).blobs },
    }));
    const longErr = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid).catch((e: Error) => e);
    expect(longErr).toBeInstanceOf(Error);
    expect((longErr as Error).message.length).toBeLessThan(750);
    expect((longErr as Error).message).toContain("…");
    expectCleanMessage((longErr as Error).message);

    // Unsafe chars in agent_uid
    server.setLatestResponse(f.a.agent.agent_uid, () => ({
      status: 200,
      json: {
        manifest: { ...validA.manifest, agent_uid: `evil-${unsafeChars}` },
        blobs: encodeBundleJson(validA).blobs,
      },
    }));
    const uidErr = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid).catch((e: Error) => e);
    expect(uidErr).toBeInstanceOf(Error);
    expect((uidErr as Error).message).toMatch(/bundle is for agent/);
    expectCleanMessage((uidErr as Error).message);

    // Unsafe chars in a blob key (non-string value path and verifyBundlePayload path)
    server.setLatestResponse(f.a.agent.agent_uid, () => ({
      status: 200,
      json: {
        manifest: validA.manifest,
        blobs: { ...encodeBundleJson(validA).blobs, [`workspace/evil-${unsafeChars}.md`]: 123 },
      },
    }));
    const blobTypeErr = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid).catch((e: Error) => e);
    expect(blobTypeErr).toBeInstanceOf(Error);
    expect((blobTypeErr as Error).message).toMatch(/not a base64 string/);
    expectCleanMessage((blobTypeErr as Error).message);

    server.setLatestResponse(f.a.agent.agent_uid, () => ({
      status: 200,
      json: {
        manifest: validA.manifest,
        blobs: {
          ...encodeBundleJson(validA).blobs,
          [`workspace/evil-${unsafeChars}.md`]: Buffer.from("x").toString("base64"),
        },
      },
    }));
    const extraBlobErr = await client.fetchLatestRemoteBundle(f.a.agent.agent_uid).catch((e: Error) => e);
    expect(extraBlobErr).toBeInstanceOf(Error);
    expect((extraBlobErr as Error).message).toMatch(/Undeclared extra blob/);
    expectCleanMessage((extraBlobErr as Error).message);

    // Unsafe chars in preview/apply invalid bundle errors
    const badBundle: BundlePayload = {
      manifest: validA.manifest,
      blobs: new Map([...validA.blobs.entries(), [`workspace/evil-${unsafeChars}.md`, enc.encode("x")]]),
    };
    const previewErr = (() => {
      try {
        previewRemoteSnapshot({ agent: f.a.agent, remoteBundle: badBundle, localStore: f.store });
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(previewErr).toBeInstanceOf(Error);
    expect(previewErr!.message).toMatch(/Refusing to preview invalid remote bundle/);
    expectCleanMessage(previewErr!.message);

    const applyErr = await applyRemoteSnapshotSafely({
      agent: f.a.agent,
      remoteBundle: badBundle,
      localStore: f.store,
      allowRemoteEdits: true,
      approveScripts: true,
    }).catch((e: Error) => e);
    expect(applyErr).toBeInstanceOf(Error);
    expect((applyErr as Error).message).toMatch(/Refusing to apply invalid remote bundle/);
    expectCleanMessage((applyErr as Error).message);
  });
});
