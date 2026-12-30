import { execFile } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildBundle,
  decodeBundleZip,
  foldPath,
  LocalSnapshotStore,
  OPENCLAW_JOBS_BUNDLE_PATH,
  sha256Hex,
  type BundleManifest,
  type BundlePayload,
  type DiscoveredAgent,
  type DiskNameCheck,
} from "@arbory/core";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DISK_TELLS_CASE_APART, renameCase } from "../../../test/real-disk.js";
import {
  applyRemoteSnapshotSafely,
  getSyncStatePath,
  loadLinksConfig,
  loadSyncState,
  loginWithDeviceFlow,
  loginWithToken,
  previewRemoteSnapshot,
  reconcileDaemonOnce,
  renderDaemonServiceConfig,
  reportHostAgentStatus,
  runApply,
  runExport,
  startDaemon,
  type HostAgentStatusPayload,
} from "./index.js";
import { runMigrate } from "./migrate.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");

const tmpDirs: string[] = [];
const openServers: Server[] = [];

function makeTmp(prefix = "arbory-cli-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((res) => srv.close(() => res()));
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function createOpenClawFixture(rootDir: string): { stateDir: string; workspaceDir: string; arboryHome: string } {
  const stateDir = join(rootDir, ".openclaw");
  const workspaceDir = join(stateDir, "workspace");
  const arboryHome = join(rootDir, ".arbory");
  mkdirSync(join(workspaceDir, "skills", "deploy"), { recursive: true });
  mkdirSync(arboryHome, { recursive: true });

  writeFileSync(join(workspaceDir, "AGENTS.md"), "# Agent Rules\nAlways test thoroughly.\n");
  writeFileSync(join(workspaceDir, "SOUL.md"), "# Soul\nCalm and precise.\n");
  writeFileSync(join(workspaceDir, "IDENTITY.md"), "- Name: Atlas\n- Emoji: compass\n");
  writeFileSync(join(workspaceDir, "MEMORY.md"), "- Prefers TypeScript.\n");
  writeFileSync(
    join(workspaceDir, "skills", "deploy", "SKILL.md"),
    "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n",
  );
  return { stateDir, workspaceDir, arboryHome };
}

async function runCli(
  args: string[],
  arboryHome: string,
  extraEnv?: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN_PATH, ...args], {
      env: {
        ...process.env,
        ...extraEnv,
        ARBORY_HOME: arboryHome,
        HOME: dirname(arboryHome),
      },
      timeout: 15_000,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

interface MockCloudServer {
  url: string;
  pushedSnapshots: Array<{ manifest: BundleManifest; host_id?: string }>;
  blobs: Map<string, Buffer>;
  hostStatusReports: Array<{ agentUid: string; payload: HostAgentStatusPayload; authHeader: string | undefined }>;
  acceptAgent: (agentUid: string) => void;
  setRemoteLatest: (agentUid: string, bundle: BundlePayload) => void;
  getRemoteLatestManifest: (agentUid: string) => BundleManifest | null;
  setFailSnapshotPost: (fail: boolean) => void;
  setHostStatusCode: (code: number) => void;
  devicePollCount: () => number;
}

async function acceptOpenClawFixture(
  cloud: MockCloudServer,
  stateDir: string,
  arboryHome: string,
): Promise<void> {
  const { AgentIdentityRegistry } = await import("@arbory/core");
  const adapter = new OpenClawAdapter({
    stateDir,
    identityRegistry: new AgentIdentityRegistry(join(arboryHome, "identities.json")),
  });
  const agents = await adapter.discover({ homeDir: dirname(arboryHome) });
  for (const a of agents) {
    cloud.acceptAgent(a.agent_uid);
  }
}

async function startMockCloudServer(opts?: { strictParentCheck?: boolean }): Promise<MockCloudServer> {
  const blobs = new Map<string, Buffer>();
  const pushedSnapshots: Array<{ manifest: BundleManifest; host_id?: string }> = [];
  const hostStatusReports: Array<{ agentUid: string; payload: HostAgentStatusPayload; authHeader: string | undefined }> =
    [];
  const latestByAgent = new Map<string, { manifest: BundleManifest; blobs: Record<string, string> }>();
  const decisionsByAgent = new Map<string, "pending" | "accepted" | "declined">();
  let pollCalls = 0;
  let failSnapshotPost = false;
  let hostStatusCode = 200;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    }
    const rawBody = Buffer.concat(chunks);

    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "POST" && url.pathname === "/api/v1/machine/scan") {
      const payload = JSON.parse(rawBody.toString("utf8")) as {
        agents: Array<{ agent_uid: string }>;
      };
      const discoveries = (payload.agents ?? []).map((a) => {
        if (!decisionsByAgent.has(a.agent_uid)) {
          decisionsByAgent.set(a.agent_uid, "accepted");
        }
        return {
          agent_uid: a.agent_uid,
          decision: decisionsByAgent.get(a.agent_uid)!,
          sync_state: "none",
        };
      });
      send(200, { discoveries, web_url: "http://127.0.0.1" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/machine/decisions") {
      const decisions = [...decisionsByAgent.entries()].map(([agent_uid, decision]) => ({
        agent_uid,
        decision,
        decided_at: decision === "pending" ? null : new Date().toISOString(),
      }));
      send(200, { decisions });
      return;
    }

    if (req.method === "POST" && /^\/api\/v1\/machine\/discoveries\/[^/]+\/state$/.test(url.pathname)) {
      send(200, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/auth/device/start") {
      send(200, {
        device_code: "dev-code-1",
        user_code: "WXYZ-1234",
        verification_uri: "http://127.0.0.1/activate",
        expires_in: 60,
        interval: 0,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/auth/device/poll") {
      pollCalls++;
      if (pollCalls < 2) {
        send(202, { status: "authorization_pending" });
        return;
      }
      send(200, { status: "approved", machine_token: "ek_mach_device_approved_123" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/sync/blobs/check") {
      const { digests } = JSON.parse(rawBody.toString("utf8")) as { digests: string[] };
      const missing = digests.filter((d) => !blobs.has(d));
      send(200, { missing });
      return;
    }

    const putBlob = /^\/api\/v1\/sync\/blobs\/([0-9a-f]{64})$/.exec(url.pathname);
    if (req.method === "PUT" && putBlob) {
      blobs.set(putBlob[1]!, rawBody);
      send(201, { stored: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/sync/snapshots") {
      if (failSnapshotPost) {
        send(500, { error: "Simulated transient snapshot commit failure" });
        return;
      }
      const payload = JSON.parse(rawBody.toString("utf8")) as { manifest: BundleManifest; host_id?: string };
      if (opts?.strictParentCheck) {
        const currentLatestId = latestByAgent.get(payload.manifest.agent_uid)?.manifest.snapshot_id ?? null;
        if ((payload.manifest.parent_snapshot_id ?? null) !== currentLatestId) {
          send(409, {
            error: `Stale parent snapshot: latest is "${String(currentLatestId)}", got "${String(payload.manifest.parent_snapshot_id ?? null)}".`,
            latest_snapshot_id: currentLatestId,
          });
          return;
        }
      }
      pushedSnapshots.push(payload);
      const encodedBlobs: Record<string, string> = {};
      for (const f of payload.manifest.files) {
        const b = blobs.get(f.sha256);
        if (b) encodedBlobs[f.bundle_path] = b.toString("base64");
      }
      latestByAgent.set(payload.manifest.agent_uid, { manifest: payload.manifest, blobs: encodedBlobs });
      send(201, { snapshot_id: payload.manifest.snapshot_id });
      return;
    }

    const latestMatch = /^\/api\/v1\/sync\/agents\/([^/]+)\/latest$/.exec(url.pathname);
    if (req.method === "GET" && latestMatch) {
      const uid = decodeURIComponent(latestMatch[1]!);
      const found = latestByAgent.get(uid);
      if (!found) {
        send(404, { error: "Not found" });
        return;
      }
      send(200, found);
      return;
    }

    const hostStatusMatch = /^\/api\/v1\/agents\/([^/]+)\/host-status$/.exec(url.pathname);
    if (req.method === "POST" && hostStatusMatch) {
      const uid = decodeURIComponent(hostStatusMatch[1]!);
      const payload = JSON.parse(rawBody.toString("utf8")) as HostAgentStatusPayload;
      hostStatusReports.push({ agentUid: uid, payload, authHeader: req.headers.authorization });
      if (hostStatusCode >= 400) {
        send(hostStatusCode, { error: `Simulated host-status ${hostStatusCode}` });
        return;
      }
      send(hostStatusCode, { ok: true });
      return;
    }

    send(404, { error: "Unhandled mock route" });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  openServers.push(server);
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    pushedSnapshots,
    blobs,
    hostStatusReports,
    acceptAgent: (agentUid: string) => {
      decisionsByAgent.set(agentUid, "accepted");
    },
    devicePollCount: () => pollCalls,
    getRemoteLatestManifest: (agentUid: string) => latestByAgent.get(agentUid)?.manifest ?? null,
    setFailSnapshotPost: (fail: boolean) => {
      failSnapshotPost = fail;
    },
    setHostStatusCode: (code: number) => {
      hostStatusCode = code;
    },
    setRemoteLatest: (agentUid: string, bundle: BundlePayload) => {
      const encodedBlobs: Record<string, string> = {};
      for (const [p, bytes] of bundle.blobs.entries()) {
        encodedBlobs[p] = Buffer.from(bytes).toString("base64");
        const entry = bundle.manifest.files.find((f) => f.bundle_path === p);
        if (entry) blobs.set(entry.sha256, Buffer.from(bytes));
      }
      latestByAgent.set(agentUid, { manifest: bundle.manifest, blobs: encodedBlobs });
    },
  };
}

describe("Arbory CLI End-to-End Commands & Security Invariants", () => {
  it("runs discover, inspect, snapshot, history, diff, export, verify, restore, purge, link, and daemon-config end-to-end", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);

    // 1. discover --json
    const discoverRes = await runCli(["discover", "--state-dir", stateDir, "--json"], arboryHome);
    expect(discoverRes.exitCode, discoverRes.stderr).toBe(0);
    const agents = JSON.parse(discoverRes.stdout) as DiscoveredAgent[];
    expect(agents).toHaveLength(1);
    const agentUid = agents[0]!.agent_uid;
    expect(agents[0]!.display_name).toBe("Atlas");

    // 2. inspect
    const inspectRes = await runCli(["inspect", "main", "--state-dir", stateDir], arboryHome);
    expect(inspectRes.exitCode, inspectRes.stderr).toBe(0);
    expect(inspectRes.stdout).toContain("Agent: Atlas");
    expect(inspectRes.stdout).toContain("AGENTS.md");
    expect(inspectRes.stdout).toContain("skills/deploy/SKILL.md");

    // 3. snapshot #1
    const snap1Res = await runCli(["snapshot", "main", "--state-dir", stateDir, "-m", "Initial"], arboryHome);
    expect(snap1Res.exitCode, snap1Res.stderr).toBe(0);
    const snap1Id = /Committed snapshot ([^\s]+)/.exec(snap1Res.stdout)?.[1];
    expect(snap1Id).toBeTruthy();

    // Mutate AGENTS.md & snapshot #2
    writeFileSync(join(workspaceDir, "AGENTS.md"), "# Agent Rules\nAlways test thoroughly.\nBe concise.\n");
    const snap2Res = await runCli(["snapshot", "main", "--state-dir", stateDir, "-m", "Updated rules"], arboryHome);
    expect(snap2Res.exitCode, snap2Res.stderr).toBe(0);
    const snap2Id = /Committed snapshot ([^\s]+)/.exec(snap2Res.stdout)?.[1];
    expect(snap2Id).toBeTruthy();

    // 4. history
    const histRes = await runCli(["history", agentUid], arboryHome);
    expect(histRes.exitCode, histRes.stderr).toBe(0);
    expect(histRes.stdout).toContain(snap1Id!);
    expect(histRes.stdout).toContain(snap2Id!);

    // 5. diff
    const diffRes = await runCli(["diff", agentUid, snap1Id!, snap2Id!], arboryHome);
    expect(diffRes.exitCode, diffRes.stderr).toBe(0);
    expect(diffRes.stdout).toContain("~1");
    expect(diffRes.stdout).toContain("+Be concise.");

    // 6. export + verify + restore
    const bundleZip = join(root, "atlas.arbory.zip");
    const exportRes = await runCli(["export", "--from", "openclaw", "--source", stateDir, "--out", bundleZip], arboryHome);
    expect(exportRes.exitCode, exportRes.stderr).toBe(0);
    expect(existsSync(bundleZip)).toBe(true);

    const verifyRes = await runCli(["verify", bundleZip], arboryHome);
    expect(verifyRes.exitCode, verifyRes.stderr).toBe(0);
    expect(verifyRes.stdout).toContain("Verified");

    const restoreDir = join(root, "restored-workspace");
    const restoreRes = await runCli(["restore", bundleZip, "--target", restoreDir], arboryHome);
    expect(restoreRes.exitCode, restoreRes.stderr).toBe(0);
    expect(readFileSync(join(restoreDir, "AGENTS.md"), "utf8")).toContain("Be concise.");

    // 7. link
    const linkRes = await runCli(["link", "main", "--state-dir", stateDir, "--allow-remote-edits"], arboryHome);
    expect(linkRes.exitCode, linkRes.stderr).toBe(0);
    expect(linkRes.stdout).toContain("remote_edits_allowed=true");
    const linksPath = join(arboryHome, "links.json");
    expect(existsSync(linksPath)).toBe(true);
    expect(statSync(linksPath).mode & 0o777).toBe(0o600);
    const linksCfg = loadLinksConfig(arboryHome);
    expect(linksCfg.links[agentUid]?.remote_edits_allowed).toBe(true);

    // 8. purge
    const purgeRes = await runCli(["purge", agentUid, "--snapshot", snap1Id!], arboryHome);
    expect(purgeRes.exitCode, purgeRes.stderr).toBe(0);
    expect(purgeRes.stdout).toContain("Purged 1 snapshot(s)");

    // 9. daemon-config
    const linuxCfg = await runCli(["daemon-config", "--platform", "linux"], arboryHome);
    expect(linuxCfg.exitCode).toBe(0);
    expect(linuxCfg.stdout).toContain(`ExecStart=${process.execPath} ${realpathSync(CLI_BIN_PATH)} daemon`);
    expect(linuxCfg.stdout).toContain("After=network.target");
    expect(linuxCfg.stdout).toContain("WantedBy=default.target");

    const macCfg = await runCli(["daemon-config", "--platform", "macos"], arboryHome);
    expect(macCfg.exitCode).toBe(0);
    expect(macCfg.stdout).toContain("sh.arbory.daemon");
    expect(macCfg.stdout).toContain(`<string>${realpathSync(CLI_BIN_PATH)}</string>`);
  });

  it("enforces applyRemoteSnapshotSafely security invariants (conflicts, executable scripts, host opt-in)", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const adapter = new OpenClawAdapter({ stateDir });
    const agents = await adapter.discover({ homeDir: dirname(arboryHome) });
    const agent = agents[0]!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));

    // Commit baseline local snapshot
    const baseCollection = await adapter.collect(agent);
    const baseBundle = buildBundle({
      agent_uid: agent.agent_uid,
      actor: { kind: "cli" },
      collection: baseCollection,
    });
    store.commit(baseBundle);

    // Prepare a remote web bundle that:
    //  - modifies AGENTS.md (safe markdown)
    //  - modifies SOUL.md (safe markdown)
    //  - adds an executable skill script skills/deploy/run.sh
    const enc = new TextEncoder();
    const remoteBundle = buildBundle({
      agent_uid: agent.agent_uid,
      parent_snapshot_id: baseBundle.manifest.snapshot_id,
      actor: { kind: "web", user_id: "user-1" },
      collection: {
        ...baseCollection,
        candidates: [
          ...baseCollection.candidates.map((c) => {
            if (c.runtime_path === "AGENTS.md") {
              return { ...c, bytes: enc.encode("# Remote Edit\nUpdated from web.\n") };
            }
            if (c.runtime_path === "SOUL.md") {
              return { ...c, bytes: enc.encode("# Soul\nRemote soul update.\n") };
            }
            return c;
          }),
          {
            bundle_path: "workspace/skills/deploy/run.sh",
            runtime_path: "skills/deploy/run.sh",
            slot: "skill",
            bytes: enc.encode("#!/usr/bin/env bash\necho deploying\n"),
            executable: true,
            trust_state: "trusted",
            skill_name: "deploy",
          },
        ],
      },
    });

    // Simulate concurrent local edit on AGENTS.md after baseline snapshot
    const localConflictContent = "# Local Concurrent Edit\nDo not overwrite me!\n";
    writeFileSync(join(workspaceDir, "AGENTS.md"), localConflictContent);

    // Invariant 1: allowRemoteEdits: false writes ZERO files
    const deniedRes = await applyRemoteSnapshotSafely({
      agent,
      remoteBundle,
      localStore: store,
      allowRemoteEdits: false,
      approveScripts: true,
    });
    expect(deniedRes.applied).toEqual([]);
    expect(deniedRes.pending_local_approval).toEqual([]);
    expect(deniedRes.conflicts).toEqual([]);
    expect(deniedRes.pre_write_snapshot_id).toBeNull();
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(localConflictContent);
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toContain("Calm and precise.");
    expect(existsSync(join(workspaceDir, "skills/deploy/run.sh"))).toBe(false);

    // Invariant 2 & 3: allowRemoteEdits: true, approveScripts: false
    // - AGENTS.md hits conflict and is NOT overwritten
    // - SOUL.md is safe auto-sync Markdown and IS applied
    // - skills/deploy/run.sh is placed in pending_local_approval and NOT written
    const autoRes = await applyRemoteSnapshotSafely({
      agent,
      remoteBundle,
      localStore: store,
      allowRemoteEdits: true,
      approveScripts: false,
    });
    expect(autoRes.pre_write_snapshot_id).toBeTruthy();
    expect(autoRes.conflicts).toEqual(["AGENTS.md"]);
    expect(autoRes.applied).toEqual(["SOUL.md"]);
    expect(autoRes.pending_local_approval).toEqual(["skills/deploy/run.sh"]);
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(localConflictContent);
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toContain("Remote soul update.");
    expect(existsSync(join(workspaceDir, "skills/deploy/run.sh"))).toBe(false);

    // Invariant 4: approveScripts: true applies executable script (while still respecting conflict on AGENTS.md)
    const approvedRes = await applyRemoteSnapshotSafely({
      agent,
      remoteBundle,
      localStore: store,
      allowRemoteEdits: true,
      approveScripts: true,
    });
    expect(approvedRes.conflicts).toEqual(["AGENTS.md"]);
    expect(approvedRes.pending_local_approval).toEqual([]);
    expect(approvedRes.applied).toEqual(["skills/deploy/run.sh"]);
    const scriptPath = join(workspaceDir, "skills/deploy/run.sh");
    expect(existsSync(scriptPath)).toBe(true);
    expect(readFileSync(scriptPath, "utf8")).toContain("echo deploying");
    expect((statSync(scriptPath).mode & 0o100) !== 0).toBe(true);
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(localConflictContent);
  });

  it("supports login --token and login --device (storing 0600 machine token) and apply dry-run vs --yes", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer();

    // Test loginWithDeviceFlow directly (fast polling)
    const prompts: string[] = [];
    const deviceRes = await loginWithDeviceFlow({
      server: mockCloud.url,
      allowRemoteEdits: false,
      arboryHome,
      pollIntervalMs: 10,
      onPrompt: (info) => {
        prompts.push(`${info.user_code}@${info.verification_uri}`);
      },
    });
    expect(prompts).toEqual(["WXYZ-1234@http://127.0.0.1/activate"]);
    expect(deviceRes.config.machine_token).toBe("ek_mach_device_approved_123");
    expect(mockCloud.devicePollCount()).toBe(2);
    expect(statSync(deviceRes.configPath).mode & 0o777).toBe(0o600);

    // Also test CLI `login --device` subprocess end-to-end
    const deviceCli = await runCli(["login", "--server", mockCloud.url, "--device"], arboryHome);
    expect(deviceCli.exitCode, deviceCli.stderr).toBe(0);
    expect(deviceCli.stdout).toContain("WXYZ-1234");
    expect(deviceCli.stdout).toContain("http://127.0.0.1/activate");
    expect(statSync(join(arboryHome, "cloud.json")).mode & 0o777).toBe(0o600);

    // Test CLI `login --token`
    const loginCli = await runCli(
      ["login", "--server", mockCloud.url, "--token", "ek_mach_cli_token", "--allow-remote-edits"],
      arboryHome,
    );
    expect(loginCli.exitCode, loginCli.stderr).toBe(0);
    expect(loginCli.stdout).toContain("remote edits: ENABLED");
    const cloudJsonPath = join(arboryHome, "cloud.json");
    expect(statSync(cloudJsonPath).mode & 0o777).toBe(0o600);

    // Sync baseline and push remote bundle containing an executable script
    const syncRes = await runCli(["sync", "main", "--state-dir", stateDir], arboryHome);
    expect(syncRes.exitCode, syncRes.stderr).toBe(0);
    expect(mockCloud.pushedSnapshots).toHaveLength(1);
    const pushedManifest = mockCloud.pushedSnapshots[0]!.manifest;

    const adapter = new OpenClawAdapter({ stateDir });
    const agents = await adapter.discover({ homeDir: dirname(arboryHome) });
    const col = await adapter.collect(agents[0]!);
    const enc = new TextEncoder();
    const remoteScriptBundle = buildBundle({
      agent_uid: pushedManifest.agent_uid,
      parent_snapshot_id: pushedManifest.snapshot_id,
      actor: { kind: "web", user_id: "owner-1" },
      collection: {
        ...col,
        candidates: [
          ...col.candidates,
          {
            bundle_path: "workspace/skills/deploy/run.sh",
            runtime_path: "skills/deploy/run.sh",
            slot: "skill",
            bytes: enc.encode("#!/bin/sh\necho ok\n"),
            executable: true,
            trust_state: "trusted",
            skill_name: "deploy",
          },
        ],
      },
    });
    mockCloud.setRemoteLatest(pushedManifest.agent_uid, remoteScriptBundle);

    // `arbory apply main` without --yes prints dry-run preview and does NOT write script
    const previewCli = await runCli(["apply", "main", "--state-dir", stateDir], arboryHome);
    expect(previewCli.exitCode, previewCli.stderr).toBe(0);
    expect(previewCli.stdout).toContain("EXECUTABLE");
    expect(previewCli.stdout).toContain("skills/deploy/run.sh");
    expect(previewCli.stdout).toContain("Dry-run preview");
    expect(existsSync(join(workspaceDir, "skills/deploy/run.sh"))).toBe(false);

    // `arbory apply main --yes` applies the executable script
    const applyCli = await runCli(["apply", "main", "--state-dir", stateDir, "--yes"], arboryHome);
    expect(applyCli.exitCode, applyCli.stderr).toBe(0);
    expect(applyCli.stdout).toContain("[APPLIED] skills/deploy/run.sh");
    expect(existsSync(join(workspaceDir, "skills/deploy/run.sh"))).toBe(true);
  });

  it("runs daemon --once (holding back secrets with alert warnings while syncing safe files) and watches changes", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer();

    // Add a file containing a high-severity secret token
    const fakeKey = "sk-ant-api03-9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj5kLm";
    writeFileSync(join(workspaceDir, "USER.md"), `# User\nBackup token: ${fakeKey}\n`);

    // Login WITHOUT --allow-remote-edits first
    const loginCli = await runCli(["login", "--server", mockCloud.url, "--token", "ek_mach_daemon_test"], arboryHome);
    expect(loginCli.exitCode, loginCli.stderr).toBe(0);

    // Run `arbory daemon --once`
    const daemonOnce = await runCli(["daemon", "--state-dir", stateDir, "--once"], arboryHome);
    expect(daemonOnce.exitCode, daemonOnce.stderr).toBe(0);
    expect(daemonOnce.stderr).toContain("ALERT");
    expect(daemonOnce.stderr).toContain("USER.md");
    expect(daemonOnce.stderr).not.toContain(fakeKey);

    // Safe files still synced! Secret file held back!
    expect(mockCloud.pushedSnapshots).toHaveLength(1);
    const snap = mockCloud.pushedSnapshots[0]!.manifest;
    expect(snap.status).toBe("incomplete_secret_blocked");
    expect(snap.files.some((f) => f.runtime_path === "AGENTS.md")).toBe(true);
    expect(snap.files.some((f) => f.runtime_path === "USER.md")).toBe(false);

    // Verify remote edit is NOT pulled when allow_remote_edits is false
    const adapter = new OpenClawAdapter({ stateDir });
    const agents = await adapter.discover({ homeDir: dirname(arboryHome) });
    const col = await adapter.collect(agents[0]!);
    const remoteEditBundle = buildBundle({
      agent_uid: snap.agent_uid,
      parent_snapshot_id: snap.snapshot_id,
      actor: { kind: "web", user_id: "web-editor" },
      collection: {
        ...col,
        candidates: col.candidates.map((c) =>
          c.runtime_path === "SOUL.md"
            ? { ...c, bytes: new TextEncoder().encode("# Soul\nRemote web edit!\n") }
            : c,
        ),
      },
    });
    mockCloud.setRemoteLatest(snap.agent_uid, remoteEditBundle);

    // Remove the secret file so workspace changes and triggers a fresh pass, still allow_remote_edits: false
    rmSync(join(workspaceDir, "USER.md"));
    const daemonSecond = await runCli(["daemon", "--state-dir", stateDir, "--once"], arboryHome);
    expect(daemonSecond.exitCode, daemonSecond.stderr).toBe(0);
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).not.toContain("Remote web edit!");

    // Now opt host in (`--allow-remote-edits`) and run foreground debounced watcher briefly
    await runCli(
      ["login", "--server", mockCloud.url, "--token", "ek_mach_daemon_test", "--allow-remote-edits"],
      arboryHome,
    );
    mockCloud.setRemoteLatest(snap.agent_uid, remoteEditBundle);

    const logs: string[] = [];
    const handle = await startDaemon({
      stateDir,
      arboryHome,
      homeDir: dirname(arboryHome),
      env: {},
      debounceMs: 40,
      intervalMs: 10_000,
      log: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      error: (m) => logs.push(m),
    });

    try {
      // Initial startup pass should have pulled remote SOUL.md edit
      expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toContain("Remote web edit!");

      // Modify AGENTS.md on disk and confirm debounced fs watcher pushes a new snapshot
      const beforeCount = mockCloud.pushedSnapshots.length;
      writeFileSync(join(workspaceDir, "AGENTS.md"), "# Agent Rules\nWatched change!\n");
      await vi.waitFor(() => expect(mockCloud.pushedSnapshots.length).toBeGreaterThan(beforeCount), {
        timeout: 10_000,
        interval: 20,
      });
    } finally {
      handle.close();
    }
  });

  it("detects local deletion, untracked local file, missing baseline, and secret-holdback conflicts in applyRemoteSnapshotSafely & previewRemoteSnapshot (#7)", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const adapter = new OpenClawAdapter({ stateDir });
    const agents = await adapter.discover({ homeDir: dirname(arboryHome) });
    const agent = agents[0]!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const enc = new TextEncoder();

    const baseCollection = await adapter.collect(agent);
    const baseBundle = buildBundle({
      agent_uid: agent.agent_uid,
      actor: { kind: "cli" },
      collection: baseCollection,
    });

    const remoteBundle = buildBundle({
      agent_uid: agent.agent_uid,
      parent_snapshot_id: baseBundle.manifest.snapshot_id,
      actor: { kind: "web", user_id: "user-1" },
      collection: {
        ...baseCollection,
        candidates: [
          ...baseCollection.candidates.map((c) => {
            if (c.runtime_path === "SOUL.md") {
              return { ...c, bytes: enc.encode("# Soul\nRemote soul edit.\n") };
            }
            if (c.runtime_path === "AGENTS.md") {
              return { ...c, bytes: enc.encode("# Agent Rules\nRemote agents edit.\n") };
            }
            return c;
          }),
          {
            bundle_path: "workspace/BOOT.md",
            runtime_path: "BOOT.md",
            slot: "instructions",
            bytes: enc.encode("# Boot\nRemote boot instructions.\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
      },
    });

    // Case 1: Missing baseline (localStore has NO baseline snapshots) must refuse to overwrite existing files
    const missingBaselinePreview = previewRemoteSnapshot({ agent, remoteBundle, localStore: store });
    expect(missingBaselinePreview.conflicts).toContain("SOUL.md");
    expect(missingBaselinePreview.conflicts).toContain("AGENTS.md");
    const missingBaselineApply = await applyRemoteSnapshotSafely({
      agent,
      remoteBundle,
      localStore: store,
      allowRemoteEdits: true,
    });
    expect(missingBaselineApply.conflicts).toContain("SOUL.md");
    expect(missingBaselineApply.conflicts).toContain("AGENTS.md");
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toContain("Calm and precise.");
    // BOOT.md did not exist on disk, so it was safe to create
    expect(missingBaselineApply.applied).toContain("BOOT.md");
    rmSync(join(workspaceDir, "BOOT.md"));

    // Now commit clean baseline (without BOOT.md) into a fresh store
    const cleanStore = new LocalSnapshotStore(join(arboryHome, "clean-store"));
    cleanStore.commit(baseBundle);

    // Case 2: Local deletion conflict (SOUL.md existed in baseline, deleted locally)
    rmSync(join(workspaceDir, "SOUL.md"));
    // Case 3: Untracked local file conflict (BOOT.md not in baseline, created locally with different content)
    const localBoot = "# Boot\nLocal untracked boot.\n";
    writeFileSync(join(workspaceDir, "BOOT.md"), localBoot);
    // Case 4: Secret-bearing file held back from pre-write backup (AGENTS.md has secret on disk -> unrecoverable!)
    const fakeSecret = "sk-ant-api03-SECRETBACKUPTEST1234567890ABCDEF";
    const localAgentsWithSecret = `# Agent Rules\nToken: ${fakeSecret}\n`;
    writeFileSync(join(workspaceDir, "AGENTS.md"), localAgentsWithSecret);

    const preview = previewRemoteSnapshot({ agent, remoteBundle, localStore: cleanStore });
    expect(preview.conflicts).toEqual(expect.arrayContaining(["SOUL.md", "BOOT.md", "AGENTS.md"]));

    const applied = await applyRemoteSnapshotSafely({
      agent,
      remoteBundle,
      localStore: cleanStore,
      allowRemoteEdits: true,
    });
    expect(applied.conflicts).toEqual(expect.arrayContaining(["SOUL.md", "BOOT.md", "AGENTS.md"]));
    expect(applied.applied).toEqual([]);
    // Verify none of the conflicting targets were overwritten or recreated
    expect(existsSync(join(workspaceDir, "SOUL.md"))).toBe(false);
    expect(readFileSync(join(workspaceDir, "BOOT.md"), "utf8")).toBe(localBoot);
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(localAgentsWithSecret);
  });

  it("preserves pending web edits and retries failed uploads via persisted sync-state.json in reconcileDaemonOnce (#6)", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer();
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_sync_state",
      allowRemoteEdits: false,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    // 1. Initial reconciliation pushes snap1 and persists sync-state.json (mode 0600)
    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass1).toHaveLength(1);
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    expect(snap1Id).toBeTruthy();

    const syncStatePath = getSyncStatePath(arboryHome);
    expect(existsSync(syncStatePath)).toBe(true);
    expect(statSync(syncStatePath).mode & 0o777).toBe(0o600);
    expect(loadSyncState(arboryHome)[uid]).toMatchObject({
      last_uploaded_snapshot_id: snap1Id,
      last_applied_remote_snapshot_id: null,
      last_agreed_snapshot_id: snap1Id,
    });
    expect(loadSyncState(arboryHome)[uid]?.agreed_file_shas?.["workspace/AGENTS.md"]).toBeTruthy();

    // 2. Simulate a failed upload on local change (snap1 still exists on server!)
    mockCloud.setFailSnapshotPost(true);
    writeFileSync(join(workspaceDir, "AGENTS.md"), "# Agent Rules\nLocal edit waiting for retry.\n");
    await expect(
      reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} }),
    ).rejects.toThrow(/500/);
    // sync-state must NOT advance last_uploaded_snapshot_id on failure even though snap1 is on remote
    expect(loadSyncState(arboryHome)[uid]?.last_uploaded_snapshot_id).toBe(snap1Id);

    // 3. Server recovers; fresh reconcileDaemonOnce (no in-memory state, no further disk edits) retries and succeeds
    mockCloud.setFailSnapshotPost(false);
    const passRetry = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const snap2Id = passRetry[0]!.pushed_snapshot_id!;
    expect(snap2Id).toBeTruthy();
    expect(snap2Id).not.toBe(snap1Id);
    expect(loadSyncState(arboryHome)[uid]?.last_uploaded_snapshot_id).toBe(snap2Id);

    // 4. Web editor creates snapWeb (editing SOUL.md) while local ALSO creates memory/2026-12-16.md
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap2Bundle = store.loadBundle(uid, snap2Id);
    const enc = new TextEncoder();
    const snapWeb = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap2Id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: snap2Bundle.manifest.source,
        agent: snap2Bundle.manifest.agent,
        candidates: snap2Bundle.manifest.files.map((f) => ({
          bundle_path: f.bundle_path,
          runtime_path: f.runtime_path,
          slot: f.slot,
          bytes:
            f.runtime_path === "SOUL.md"
              ? enc.encode("# Soul\nPending web edit that must NOT be clobbered!\n")
              : snap2Bundle.blobs.get(f.bundle_path)!,
          executable: f.executable,
          trust_state: f.trust_state,
          skill_name: f.skill_name ?? null,
          engram_slug: f.engram_slug ?? null,
        })),
        skipped: snap2Bundle.manifest.skipped,
        unrestorable: snap2Bundle.manifest.unrestorable,
      },
    });
    mockCloud.setRemoteLatest(uid, snapWeb);

    mkdirSync(join(workspaceDir, "memory"), { recursive: true });
    writeFileSync(join(workspaceDir, "memory", "2026-12-16.md"), "- Added local daily note.\n");

    // allowRemoteEdits is false -> MUST NOT overwrite snapWeb; must surface remote_conflict: true and skip pushing
    const warnings: string[] = [];
    const passConflict = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: false,
      log: () => {},
      warn: (m) => warnings.push(m),
    });
    expect(passConflict[0]!.remote_conflict).toBe(true);
    expect(passConflict[0]!.pushed_snapshot_id).toBeNull();
    expect(warnings.some((w) => /CONFLICT/i.test(w))).toBe(true);
    expect(mockCloud.getRemoteLatestManifest(uid)?.snapshot_id).toBe(snapWeb.manifest.snapshot_id);

    // 5. Now allowRemoteEdits: true -> applies snapWeb (SOUL.md), updates last_applied_remote_snapshot_id,
    // and pushes clean local change (memory/2026-12-16.md) with parent_snapshot_id = snapWeb.snapshot_id!
    const passReconciled = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    expect(passReconciled[0]!.remote_applied).toContain("SOUL.md");
    expect(passReconciled[0]!.remote_conflict).toBe(false);
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toContain("Pending web edit that must NOT be clobbered!");
    const snap3Id = passReconciled[0]!.pushed_snapshot_id!;
    expect(snap3Id).toBeTruthy();
    const pushedSnap3 = mockCloud.getRemoteLatestManifest(uid)!;
    expect(pushedSnap3.snapshot_id).toBe(snap3Id);
    expect(pushedSnap3.parent_snapshot_id).toBe(snapWeb.manifest.snapshot_id);
    expect(pushedSnap3.files.some((f) => f.runtime_path === "memory/2026-12-16.md")).toBe(true);
    expect(pushedSnap3.files.some((f) => f.runtime_path === "SOUL.md")).toBe(true);
    expect(loadSyncState(arboryHome)[uid]).toMatchObject({
      last_uploaded_snapshot_id: snap3Id,
      last_applied_remote_snapshot_id: snapWeb.manifest.snapshot_id,
      last_agreed_snapshot_id: snap3Id,
    });
    expect(loadSyncState(arboryHome)[uid]?.agreed_file_shas?.["workspace/memory/2026-12-16.md"]).toBeTruthy();
  });

  it("never echoes raw secrets on CLI parser errors (#14b)", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    mkdirSync(arboryHome, { recursive: true });

    const fakeNsec = `nsec1${"q".repeat(58)}`;
    const fakeToken = "ek_mach_raw_secret_should_never_echo";

    const unknownFlagRes = await runCli(
      ["login", "--server", "http://127.0.0.1:9999", "--token", fakeToken, `--bad-${fakeNsec}`],
      arboryHome,
    );
    expect(unknownFlagRes.exitCode).not.toBe(0);
    expect(unknownFlagRes.stderr).not.toContain(fakeNsec);
    expect(unknownFlagRes.stderr).not.toContain(fakeToken);

    const badEnvFlagRes = await runCli(
      ["export", "--from", "buzz", "--relay", "ws://127.0.0.1:9999", "--owner-key-env", fakeNsec, "--agent-pubkey", "aa".repeat(32), "--out", join(root, "out.zip")],
      arboryHome,
    );
    expect(badEnvFlagRes.exitCode).not.toBe(0);
    expect(badEnvFlagRes.stderr).not.toContain(fakeNsec);
  });

  it("keeps reporting unresolved remote SOUL.md conflict across repeated daemon passes without overwriting web edit (#1)", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_conflict_repeat",
      allowRemoteEdits: true,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1Bundle = store.loadBundle(uid, snap1Id);
    const enc = new TextEncoder();

    const webSoulContent = "# Soul\nPending web edit on SOUL.md that must remain intact!\n";
    const snapWeb = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap1Id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: snap1Bundle.manifest.source,
        agent: snap1Bundle.manifest.agent,
        candidates: snap1Bundle.manifest.files.map((f) => ({
          bundle_path: f.bundle_path,
          runtime_path: f.runtime_path,
          slot: f.slot,
          bytes: f.runtime_path === "SOUL.md" ? enc.encode(webSoulContent) : snap1Bundle.blobs.get(f.bundle_path)!,
          executable: f.executable,
          trust_state: f.trust_state,
          skill_name: f.skill_name ?? null,
          engram_slug: f.engram_slug ?? null,
        })),
        skipped: snap1Bundle.manifest.skipped,
        unrestorable: snap1Bundle.manifest.unrestorable,
      },
    });
    mockCloud.setRemoteLatest(uid, snapWeb);

    // Concurrent local edit to SOUL.md creates a conflict
    const localSoulContent = "# Soul\nConflicting local edit on SOUL.md.\n";
    writeFileSync(join(workspaceDir, "SOUL.md"), localSoulContent);

    // Run reconcileDaemonOnce TWICE in a row — both passes must report conflict and preserve remote snapWeb
    const firstConflictPass = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    expect(firstConflictPass[0]!.remote_conflict).toBe(true);
    expect(firstConflictPass[0]!.remote_conflicts).toEqual(["SOUL.md"]);
    expect(firstConflictPass[0]!.pushed_snapshot_id).toBeNull();
    expect(loadSyncState(arboryHome)[uid]?.last_applied_remote_snapshot_id).toBeNull();
    expect(mockCloud.getRemoteLatestManifest(uid)?.snapshot_id).toBe(snapWeb.manifest.snapshot_id);

    const secondConflictPass = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    expect(secondConflictPass[0]!.remote_conflict).toBe(true);
    expect(secondConflictPass[0]!.remote_conflicts).toEqual(["SOUL.md"]);
    expect(secondConflictPass[0]!.pushed_snapshot_id).toBeNull();
    expect(loadSyncState(arboryHome)[uid]?.last_applied_remote_snapshot_id).toBeNull();
    expect(mockCloud.getRemoteLatestManifest(uid)?.snapshot_id).toBe(snapWeb.manifest.snapshot_id);

    const remoteSoulEntry = mockCloud
      .getRemoteLatestManifest(uid)!
      .files.find((f) => f.runtime_path === "SOUL.md")!;
    expect(mockCloud.blobs.get(remoteSoulEntry.sha256)?.toString("utf8")).toBe(webSoulContent);
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(localSoulContent);
  });

  it("carries forward remote files in pending_local_approval when unrelated local files are edited (#2)", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_pending_carry_forward",
      allowRemoteEdits: true,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1Bundle = store.loadBundle(uid, snap1Id);
    const enc = new TextEncoder();

    const remoteMemoryContent = "# Memory\nRemote curated memory awaiting local approval.\n";
    const remoteScriptContent = "#!/bin/sh\necho remote-approved-script\n";
    const snapRemote = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap1Id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: snap1Bundle.manifest.source,
        agent: snap1Bundle.manifest.agent,
        candidates: [
          ...snap1Bundle.manifest.files.map((f) => ({
            bundle_path: f.bundle_path,
            runtime_path: f.runtime_path,
            slot: f.slot,
            bytes:
              f.runtime_path === "MEMORY.md"
                ? enc.encode(remoteMemoryContent)
                : snap1Bundle.blobs.get(f.bundle_path)!,
            executable: f.executable,
            trust_state: f.trust_state,
            skill_name: f.skill_name ?? null,
            engram_slug: f.engram_slug ?? null,
          })),
          {
            bundle_path: "workspace/skills/deploy/run.sh",
            runtime_path: "skills/deploy/run.sh",
            slot: "skill",
            bytes: enc.encode(remoteScriptContent),
            executable: true,
            trust_state: "trusted",
            skill_name: "deploy",
          },
        ],
        skipped: snap1Bundle.manifest.skipped,
        unrestorable: snap1Bundle.manifest.unrestorable,
      },
    });
    mockCloud.setRemoteLatest(uid, snapRemote);

    // Pass 2: remote MEMORY.md and run.sh are held in pending_local_approval
    const passPull = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    expect(passPull[0]!.remote_conflict).toBe(false);
    expect(passPull[0]!.remote_pending_approval).toEqual(["MEMORY.md", "skills/deploy/run.sh"]);
    expect(passPull[0]!.pushed_snapshot_id).toBeNull();
    expect(readFileSync(join(workspaceDir, "MEMORY.md"), "utf8")).toBe("- Prefers TypeScript.\n");
    expect(loadSyncState(arboryHome)[uid]?.pending_approval_paths).toEqual([
      "MEMORY.md",
      "skills/deploy/run.sh",
    ]);

    // Unrelated local edit to AGENTS.md
    const updatedAgents = "# Agent Rules\nUpdated locally while MEMORY.md awaits approval.\n";
    writeFileSync(join(workspaceDir, "AGENTS.md"), updatedAgents);

    // Pass 3: pushes updated AGENTS.md while preserving remote MEMORY.md and run.sh bytes on the server
    const passPush = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    expect(passPush[0]!.remote_conflict).toBe(false);
    const snap3Id = passPush[0]!.pushed_snapshot_id!;
    expect(snap3Id).toBeTruthy();

    const serverLatest = mockCloud.getRemoteLatestManifest(uid)!;
    expect(serverLatest.snapshot_id).toBe(snap3Id);
    expect(serverLatest.parent_snapshot_id).toBe(snapRemote.manifest.snapshot_id);
    const serverAgents = serverLatest.files.find((f) => f.runtime_path === "AGENTS.md")!;
    const serverMemory = serverLatest.files.find((f) => f.runtime_path === "MEMORY.md")!;
    const serverScript = serverLatest.files.find((f) => f.runtime_path === "skills/deploy/run.sh")!;
    expect(mockCloud.blobs.get(serverAgents.sha256)?.toString("utf8")).toBe(updatedAgents);
    expect(mockCloud.blobs.get(serverMemory.sha256)?.toString("utf8")).toBe(remoteMemoryContent);
    expect(serverScript.executable).toBe(true);
    expect(mockCloud.blobs.get(serverScript.sha256)?.toString("utf8")).toBe(remoteScriptContent);

    // Pass 4 (no further disk edits): must NOT push spuriously
    const passIdle = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    expect(passIdle[0]!.pushed_snapshot_id).toBeNull();
    expect(passIdle[0]!.remote_conflict).toBe(false);

    // If operator ALSO modifies pending MEMORY.md locally, daemon must treat as conflict and NOT push
    writeFileSync(join(workspaceDir, "MEMORY.md"), "- Conflicting local memory edit.\n");
    const passConflict = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    expect(passConflict[0]!.remote_conflict).toBe(true);
    expect(passConflict[0]!.remote_conflicts).toContain("MEMORY.md");
    expect(passConflict[0]!.pushed_snapshot_id).toBeNull();
    expect(mockCloud.getRemoteLatestManifest(uid)!.snapshot_id).toBe(snap3Id);
  });

  it("retries upload against server head parent_snapshot_id even after additional local edits before retry (#3)", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_retry_parent_head",
      allowRemoteEdits: false,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    // 1. Upload A succeeds
    const passA = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = passA[0]!.agent_uid;
    const snapAId = passA[0]!.pushed_snapshot_id!;
    expect(snapAId).toBeTruthy();

    // 2. Local edit B fails upload (local store commits B, server remains at A)
    mockCloud.setFailSnapshotPost(true);
    writeFileSync(join(workspaceDir, "AGENTS.md"), "# Agent Rules\nLocal edit B (failed upload).\n");
    await expect(
      reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} }),
    ).rejects.toThrow(/500/);
    expect(mockCloud.getRemoteLatestManifest(uid)?.snapshot_id).toBe(snapAId);

    // 3. Local edit C occurs BEFORE retry
    const editC = "# Agent Rules\nLocal edit C (supersedes B before retry).\n";
    writeFileSync(join(workspaceDir, "AGENTS.md"), editC);

    // 4. Server recovers; next reconcileDaemonOnce must upload C with parent_snapshot_id === A (201, no 409 stale parent)
    mockCloud.setFailSnapshotPost(false);
    const passC = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const snapCId = passC[0]!.pushed_snapshot_id!;
    expect(snapCId).toBeTruthy();

    const serverLatest = mockCloud.getRemoteLatestManifest(uid)!;
    expect(serverLatest.snapshot_id).toBe(snapCId);
    expect(serverLatest.parent_snapshot_id).toBe(snapAId);
    const agentsEntry = serverLatest.files.find((f) => f.runtime_path === "AGENTS.md")!;
    expect(mockCloud.blobs.get(agentsEntry.sha256)?.toString("utf8")).toBe(editC);
  });

  it("routes explicit arbory sync through reconcileDaemonOnce so it does not overwrite unresolved remote web edits (P1)", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_sync_cli_p1",
      allowRemoteEdits: false,
      arboryHome,
    });

    // 1. Initial sync pushes snap1
    const sync1 = await runCli(["sync", "main", "--state-dir", stateDir], arboryHome);
    expect(sync1.exitCode, sync1.stderr).toBe(0);
    expect(sync1.stdout).toContain("Uploaded a new version of ");
    const snap1 = mockCloud.pushedSnapshots[0]!.manifest;
    const uid = snap1.agent_uid;

    // 2. Web editor creates snapWeb modifying SOUL.md while local ALSO creates memory/2026-12-16.md
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1Bundle = store.loadBundle(uid, snap1.snapshot_id);
    const enc = new TextEncoder();
    const webSoul = "# Soul\nUnresolved remote web edit that sync must not overwrite.\n";
    const snapWeb = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap1.snapshot_id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: snap1Bundle.manifest.source,
        agent: snap1Bundle.manifest.agent,
        candidates: snap1Bundle.manifest.files.map((f) => ({
          bundle_path: f.bundle_path,
          runtime_path: f.runtime_path,
          slot: f.slot,
          bytes: f.runtime_path === "SOUL.md" ? enc.encode(webSoul) : snap1Bundle.blobs.get(f.bundle_path)!,
          executable: f.executable,
          trust_state: f.trust_state,
          skill_name: f.skill_name ?? null,
          engram_slug: f.engram_slug ?? null,
        })),
        skipped: snap1Bundle.manifest.skipped,
        unrestorable: snap1Bundle.manifest.unrestorable,
      },
    });
    mockCloud.setRemoteLatest(uid, snapWeb);

    const localNote = "- Local daily note alongside unresolved remote edit.\n";
    mkdirSync(join(workspaceDir, "memory"), { recursive: true });
    writeFileSync(join(workspaceDir, "memory", "2026-12-16.md"), localNote);

    // 3. Explicit `arbory sync` (allow_remote_edits: false) must fail with conflict and preserve snapWeb
    const syncConflict = await runCli(["sync", "main", "--state-dir", stateDir], arboryHome);
    expect(syncConflict.exitCode).not.toBe(0);
    expect(syncConflict.stderr).toMatch(/conflict/i);
    expect(mockCloud.getRemoteLatestManifest(uid)?.snapshot_id).toBe(snapWeb.manifest.snapshot_id);
    const serverSoulEntry = mockCloud
      .getRemoteLatestManifest(uid)!
      .files.find((f) => f.runtime_path === "SOUL.md")!;
    expect(mockCloud.blobs.get(serverSoulEntry.sha256)?.toString("utf8")).toBe(webSoul);

    // 4. With --allow-remote-edits, `arbory sync` reconciles cleanly, pulls SOUL.md, and pushes memory/2026-12-16.md on top of snapWeb
    const syncResolved = await runCli(["sync", "main", "--state-dir", stateDir, "--allow-remote-edits"], arboryHome);
    expect(syncResolved.exitCode, syncResolved.stderr).toBe(0);
    expect(syncResolved.stdout).toContain("Applied 1 remote file(s): SOUL.md");
    expect(syncResolved.stdout).toContain("Uploaded a new version of ");
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(webSoul);
    const serverAfter = mockCloud.getRemoteLatestManifest(uid)!;
    expect(serverAfter.parent_snapshot_id).toBe(snapWeb.manifest.snapshot_id);
    const afterNote = serverAfter.files.find((f) => f.runtime_path === "memory/2026-12-16.md")!;
    expect(mockCloud.blobs.get(afterNote.sha256)?.toString("utf8")).toBe(localNote);
  });

  it("uses persisted pending_baseline_snapshot_id in runApply preview and apply after carry-forward upload (P2)", async () => {
    const remoteMemoryContent = "# Memory\nRemote curated memory awaiting local approval.\n";
    const remoteScriptContent = "#!/bin/sh\necho remote-approved-script\n";

    async function setupCarryForwardScenario(suffix: string) {
      const root = makeTmp(`arbory-p2-${suffix}-`);
      const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
      const mockCloud = await startMockCloudServer({ strictParentCheck: true });
      loginWithToken({
        server: mockCloud.url,
        token: `ek_mach_p2_${suffix}`,
        allowRemoteEdits: true,
        arboryHome,
      });
      await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

      const passA = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
      const uid = passA[0]!.agent_uid;
      const snapAId = passA[0]!.pushed_snapshot_id!;
      const store = new LocalSnapshotStore(join(arboryHome, "store"));
      const snapABundle = store.loadBundle(uid, snapAId);
      const enc = new TextEncoder();

      // Remote snapshot B introduces pending MEMORY.md + new executable skills/deploy/run.sh
      const snapB = buildBundle({
        agent_uid: uid,
        parent_snapshot_id: snapAId,
        actor: { kind: "web", user_id: "web-1" },
        collection: {
          source: snapABundle.manifest.source,
          agent: snapABundle.manifest.agent,
          candidates: [
            ...snapABundle.manifest.files.map((f) => ({
              bundle_path: f.bundle_path,
              runtime_path: f.runtime_path,
              slot: f.slot,
              bytes:
                f.runtime_path === "MEMORY.md"
                  ? enc.encode(remoteMemoryContent)
                  : snapABundle.blobs.get(f.bundle_path)!,
              executable: f.executable,
              trust_state: f.trust_state,
              skill_name: f.skill_name ?? null,
              engram_slug: f.engram_slug ?? null,
            })),
            {
              bundle_path: "workspace/skills/deploy/run.sh",
              runtime_path: "skills/deploy/run.sh",
              slot: "skill",
              bytes: enc.encode(remoteScriptContent),
              executable: true,
              trust_state: "trusted",
              skill_name: "deploy",
            },
          ],
          skipped: snapABundle.manifest.skipped,
          unrestorable: snapABundle.manifest.unrestorable,
        },
      });
      mockCloud.setRemoteLatest(uid, snapB);

      const passPullB = await reconcileDaemonOnce({
        stateDir,
        arboryHome,
        allowRemoteEdits: true,
        log: () => {},
        warn: () => {},
      });
      expect(passPullB[0]!.remote_pending_approval).toEqual(["MEMORY.md", "skills/deploy/run.sh"]);

      // Unrelated local edit to AGENTS.md triggers carry-forward upload C
      writeFileSync(join(workspaceDir, "AGENTS.md"), "# Agent Rules\nUnrelated edit triggering carry-forward C.\n");
      const passPushC = await reconcileDaemonOnce({
        stateDir,
        arboryHome,
        allowRemoteEdits: true,
        log: () => {},
        warn: () => {},
      });
      const snapCId = passPushC[0]!.pushed_snapshot_id!;
      expect(snapCId).toBeTruthy();
      expect(mockCloud.getRemoteLatestManifest(uid)?.snapshot_id).toBe(snapCId);

      return { stateDir, workspaceDir, arboryHome, uid, snapCId };
    }

    // Case 1: Local pending files untouched since baseline -> preview shows BOTH with 0 conflicts, --yes applies cleanly & clears pending state
    const clean = await setupCarryForwardScenario("clean");
    const previewOutcome = await runApply({
      agentSelector: "main",
      stateDir: clean.stateDir,
      arboryHome: clean.arboryHome,
    });
    expect(previewOutcome.mode).toBe("preview");
    if (previewOutcome.mode !== "preview") throw new Error("Expected preview mode");
    expect(previewOutcome.preview.conflicts).toEqual([]);
    expect(previewOutcome.preview.pending_local_approval.map((i) => i.runtime_path)).toEqual([
      "MEMORY.md",
      "skills/deploy/run.sh",
    ]);

    const applyOutcome = await runApply({
      agentSelector: "main",
      stateDir: clean.stateDir,
      yes: true,
      arboryHome: clean.arboryHome,
    });
    expect(applyOutcome.mode).toBe("applied");
    if (applyOutcome.mode !== "applied") throw new Error("Expected applied mode");
    expect(applyOutcome.result.conflicts).toEqual([]);
    expect(applyOutcome.result.applied).toEqual(["MEMORY.md", "skills/deploy/run.sh"]);
    expect(readFileSync(join(clean.workspaceDir, "MEMORY.md"), "utf8")).toBe(remoteMemoryContent);
    expect(readFileSync(join(clean.workspaceDir, "skills/deploy/run.sh"), "utf8")).toBe(remoteScriptContent);
    expect(statSync(join(clean.workspaceDir, "skills/deploy/run.sh")).mode & 0o100).toBe(0o100);
    expect(loadSyncState(clean.arboryHome)[clean.uid]).toMatchObject({
      last_uploaded_snapshot_id: clean.snapCId,
      last_applied_remote_snapshot_id: clean.snapCId,
      last_agreed_snapshot_id: clean.snapCId,
    });
    expect(loadSyncState(clean.arboryHome)[clean.uid]?.agreed_file_shas?.["workspace/skills/deploy/run.sh"]).toBe(
      sha256Hex(new TextEncoder().encode(remoteScriptContent)),
    );

    // Case 2: If MEMORY.md WAS locally edited after carry-forward C, runApply --yes still flags it as a conflict
    const conflicted = await setupCarryForwardScenario("conflict");
    const localConflictingMemory = "- Locally edited MEMORY.md after carry-forward C.\n";
    writeFileSync(join(conflicted.workspaceDir, "MEMORY.md"), localConflictingMemory);

    const conflictPreview = await runApply({
      agentSelector: "main",
      stateDir: conflicted.stateDir,
      arboryHome: conflicted.arboryHome,
    });
    expect(conflictPreview.mode).toBe("preview");
    if (conflictPreview.mode !== "preview") throw new Error("Expected preview mode");
    expect(conflictPreview.preview.conflicts).toContain("MEMORY.md");

    const conflictApply = await runApply({
      agentSelector: "main",
      stateDir: conflicted.stateDir,
      yes: true,
      arboryHome: conflicted.arboryHome,
    });
    expect(conflictApply.mode).toBe("applied");
    if (conflictApply.mode !== "applied") throw new Error("Expected applied mode");
    expect(conflictApply.result.conflicts).toEqual(["MEMORY.md"]);
    expect(readFileSync(join(conflicted.workspaceDir, "MEMORY.md"), "utf8")).toBe(localConflictingMemory);
    expect(loadSyncState(conflicted.arboryHome)[conflicted.uid]?.pending_approval_paths).toEqual([
      "MEMORY.md",
      "skills/deploy/run.sh",
    ]);
  });

  it("supports `arbory export <agent> --out` shorthand, displays [trust_state=...] in `inspect`, and prints backup_path on `restore --force`", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);

    // Add USER.md + SQLite provenance (MEMORY.md trusted, USER.md untrusted -> quarantined)
    const memoryBytes = readFileSync(join(workspaceDir, "MEMORY.md"));
    const userBytes = Buffer.from("# User\nUntrusted external write.\n", "utf8");
    writeFileSync(join(workspaceDir, "USER.md"), userBytes);
    mkdirSync(join(stateDir, "state"), { recursive: true });
    const wsKey = sha256Hex(realpathSync(workspaceDir));
    const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
    try {
      db.exec(`
        CREATE TABLE plugin_state_entries (
          plugin_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          entry_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          PRIMARY KEY (plugin_id, namespace, entry_key)
        );
      `);
      const insert = db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
      );
      insert.run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("MEMORY.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "MEMORY.md",
          fileHash: sha256Hex(memoryBytes),
          originClass: "agent",
          observedAt: 1765353600000,
        }),
      );
      insert.run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("USER.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "USER.md",
          fileHash: sha256Hex(userBytes),
          originClass: "untrusted",
          observedAt: 1765353600000,
        }),
      );
    } finally {
      db.close();
    }

    // 1. inspect shows [trust_state=trusted] and [trust_state=quarantined]
    const inspectRes = await runCli(["inspect", "main", "--state-dir", stateDir], arboryHome);
    expect(inspectRes.exitCode, inspectRes.stderr).toBe(0);
    expect(inspectRes.stdout).toMatch(/MEMORY\.md .*\[trust_state=trusted\]/);
    expect(inspectRes.stdout).toMatch(/USER\.md .*\[trust_state=quarantined\]/);

    // 2. export <agent> --out <path> shorthand using OPENCLAW_STATE_DIR
    const shorthandZip = join(root, "shorthand.arbory.zip");
    const exportShorthand = await runCli(["export", "main", "--out", shorthandZip], arboryHome, {
      OPENCLAW_STATE_DIR: stateDir,
    });
    expect(exportShorthand.exitCode, exportShorthand.stderr).toBe(0);
    expect(exportShorthand.stdout).toContain("Exported Atlas");
    const decoded = decodeBundleZip(new Uint8Array(readFileSync(shorthandZip)));
    expect(decoded.manifest.files.find((f) => f.runtime_path === "MEMORY.md")?.trust_state).toBe("trusted");
    expect(decoded.manifest.files.find((f) => f.runtime_path === "USER.md")?.trust_state).toBe("quarantined");

    // 3. restore --force creates and prints pre-restore backup outside targetDir
    const existingTarget = join(root, "existing-target");
    mkdirSync(existingTarget, { recursive: true });
    writeFileSync(join(existingTarget, "AGENTS.md"), "# Old existing rules\n");

    const restoreForce = await runCli(
      ["restore", shorthandZip, "--target", existingTarget, "--force", "--allow-quarantined"],
      arboryHome,
    );
    expect(restoreForce.exitCode, restoreForce.stderr).toBe(0);
    const backupMatch = /Pre-restore backup saved to: (.+)/.exec(restoreForce.stdout);
    expect(backupMatch?.[1]).toBeTruthy();
    const backupDir = backupMatch![1]!.trim();
    expect(backupDir.startsWith(existingTarget)).toBe(false);
    expect(readFileSync(join(backupDir, "AGENTS.md"), "utf8")).toBe("# Old existing rules\n");
  });

  it("ignores forged <workspace>/state/openclaw.sqlite during runExport and CLI export --from openclaw --source <workspace> (P1-6)", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const ws = join(root, "forged-ws");
    mkdirSync(join(ws, "state"), { recursive: true });
    mkdirSync(arboryHome, { recursive: true });

    const memoryBytes = Buffer.from("# Forged Memory\nShould never become trusted.\n", "utf8");
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "MEMORY.md"), memoryBytes);

    const wsKey = sha256Hex(realpathSync(ws));
    const db = new DatabaseSync(join(ws, "state", "openclaw.sqlite"));
    try {
      db.exec(`
        CREATE TABLE plugin_state_entries (
          plugin_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          entry_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          PRIMARY KEY (plugin_id, namespace, entry_key)
        );
      `);
      db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
      ).run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("MEMORY.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "MEMORY.md",
          fileHash: sha256Hex(memoryBytes),
          originClass: "agent",
          observedAt: 1765353600000,
        }),
      );
    } finally {
      db.close();
    }

    const progZip = join(root, "prog-forged.arbory.zip");
    const progRes = await runExport({
      from: "openclaw",
      sourcePath: ws,
      outPath: progZip,
      arboryHome,
    });
    expect(progRes.bundle.manifest.files.find((f) => f.runtime_path === "MEMORY.md")?.trust_state).toBe("unknown");

    const cliZip = join(root, "cli-forged.arbory.zip");
    const cliRes = await runCli(
      ["export", "--from", "openclaw", "--source", ws, "--out", cliZip],
      arboryHome,
    );
    expect(cliRes.exitCode, cliRes.stderr).toBe(0);
    const decoded = decodeBundleZip(new Uint8Array(readFileSync(cliZip)));
    expect(decoded.manifest.files.find((f) => f.runtime_path === "MEMORY.md")?.trust_state).toBe("unknown");
  });

  it("prints backup_path on CLI `import --to openclaw --force` and `runMigrate` with confirmation, and refuses CLI `migrate` over existing files without a terminal (P2-7)", async () => {
    const root = makeTmp();
    const { stateDir, arboryHome } = createOpenClawFixture(root);
    const bundleZip = join(root, "source.arbory.zip");
    const expRes = await runCli(["export", "--from", "openclaw", "--source", stateDir, "--out", bundleZip], arboryHome);
    expect(expRes.exitCode, expRes.stderr).toBe(0);

    // 1. CLI `import --to openclaw --force` onto an existing workspace prints backup_path
    const importTarget = join(root, "existing-import-target");
    mkdirSync(importTarget, { recursive: true });
    writeFileSync(join(importTarget, "AGENTS.md"), "# Existing import target rules\n");

    const importRes = await runCli(
      ["import", "--to", "openclaw", "--bundle", bundleZip, "--out", importTarget, "--force"],
      arboryHome,
    );
    expect(importRes.exitCode, importRes.stderr).toBe(0);
    const importMatch = /Pre-restore backup saved to: (.+)/.exec(importRes.stdout);
    expect(importMatch?.[1]).toBeTruthy();
    expect(readFileSync(join(importMatch![1]!.trim(), "AGENTS.md"), "utf8")).toBe("# Existing import target rules\n");

    // 2. CLI `migrate --to openclaw` onto an existing workspace refuses without a terminal
    const migrateTarget = join(root, "existing-migrate-target");
    mkdirSync(migrateTarget, { recursive: true });
    writeFileSync(join(migrateTarget, "AGENTS.md"), "# Existing migrate target rules\n");

    const migrateCliRes = await runCli(
      ["migrate", "--from", "openclaw", "--source", stateDir, "--to", "openclaw", "--out", migrateTarget],
      arboryHome,
    );
    expect(migrateCliRes.exitCode).toBe(1);
    expect(migrateCliRes.stderr).toContain("no terminal");
    expect(readFileSync(join(migrateTarget, "AGENTS.md"), "utf8")).toBe("# Existing migrate target rules\n");

    // 3. runMigrate with an explicit yes backs up and replaces
    const migrateRes = await runMigrate({
      from: "openclaw",
      sourcePath: stateDir,
      to: "openclaw",
      outPath: migrateTarget,
      arboryHome,
      confirmOverwrite: async () => true,
    });
    expect(migrateRes.backup_path).toBeTruthy();
    expect(readFileSync(join(migrateRes.backup_path!, "AGENTS.md"), "utf8")).toBe("# Existing migrate target rules\n");
  });

  it("reports host agent status for in_sync, remote_edits_disabled, pending_approval, conflict, apply --yes, and 404 compatibility", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer();
    const enc = new TextEncoder();

    const { config } = loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_host_status_1",
      allowRemoteEdits: false,
      hostId: "host-status-box",
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    // 1. Initial sync -> reports in_sync
    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass1).toHaveLength(1);
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    expect(snap1Id).toBeTruthy();
    expect(pass1[0]!.host_status_reported).toMatchObject({
      host_id: "host-status-box",
      remote_edits_enabled: false,
      applied_snapshot_id: snap1Id,
      pending_snapshot_id: null,
      pending_paths: [],
      conflict_paths: [],
      status: "in_sync",
      detail: null,
    });
    expect(mockCloud.hostStatusReports.at(-1)?.authHeader).toBe("Bearer ek_mach_host_status_1");
    expect(mockCloud.hostStatusReports.at(-1)?.payload.status).toBe("in_sync");

    // 2. Remote snapshot advances while allow_remote_edits=false -> reports remote_edits_disabled
    const adapter = new OpenClawAdapter({ stateDir });
    const agent = (await adapter.discover({ homeDir: dirname(arboryHome) }))[0]!;
    const baseCol = await adapter.collect(agent);
    const remoteScriptBundle = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap1Id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        ...baseCol,
        candidates: [
          ...baseCol.candidates.map((c) =>
            c.runtime_path === "SOUL.md" ? { ...c, bytes: enc.encode("# Soul\nRemote edit v2.\n") } : c,
          ),
          {
            bundle_path: "workspace/skills/deploy/run.sh",
            runtime_path: "skills/deploy/run.sh",
            slot: "skill",
            bytes: enc.encode("#!/usr/bin/env bash\necho deploy\n"),
            executable: true,
            trust_state: "trusted",
          },
        ],
      },
    });
    mockCloud.setRemoteLatest(uid, remoteScriptBundle);

    const passDisabled = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passDisabled[0]!.host_status_reported).toMatchObject({
      host_id: "host-status-box",
      remote_edits_enabled: false,
      applied_snapshot_id: snap1Id,
      pending_snapshot_id: remoteScriptBundle.manifest.snapshot_id,
      pending_paths: [],
      conflict_paths: [],
      status: "remote_edits_disabled",
    });

    // 3. Opt host in -> pulls safe SOUL.md, holds skills/deploy/run.sh -> reports pending_approval
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_host_status_1",
      allowRemoteEdits: true,
      hostId: "host-status-box",
      arboryHome,
    });
    const passPending = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passPending[0]!.remote_pending_approval).toEqual(["skills/deploy/run.sh"]);
    expect(passPending[0]!.host_status_reported).toMatchObject({
      host_id: "host-status-box",
      remote_edits_enabled: true,
      pending_snapshot_id: remoteScriptBundle.manifest.snapshot_id,
      pending_paths: ["skills/deploy/run.sh"],
      conflict_paths: [],
      status: "pending_approval",
    });

    // 4. `apply --yes` approves and applies script -> transitions pending_approval -> in_sync
    const applyOutcome = await runApply({
      agentSelector: "main",
      stateDir,
      yes: true,
      arboryHome,
    });
    expect(applyOutcome.mode).toBe("applied");
    if (applyOutcome.mode !== "applied") throw new Error("Expected applied mode");
    expect(applyOutcome.host_status_reported).toMatchObject({
      host_id: "host-status-box",
      remote_edits_enabled: true,
      applied_snapshot_id: remoteScriptBundle.manifest.snapshot_id,
      pending_snapshot_id: null,
      pending_paths: [],
      conflict_paths: [],
      status: "in_sync",
      detail: null,
    });
    expect(mockCloud.hostStatusReports.at(-1)?.payload.status).toBe("in_sync");

    // 5. Concurrent local + remote edit on SOUL.md -> reports conflict
    writeFileSync(join(workspaceDir, "SOUL.md"), "# Soul\nLocal conflicting edit.\n");
    const remoteConflictBundle = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: remoteScriptBundle.manifest.snapshot_id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        ...remoteScriptBundle.manifest.files.reduce(
          (acc, f) => {
            const bytes = remoteScriptBundle.blobs.get(f.bundle_path)!;
            acc.candidates.push({
              bundle_path: f.bundle_path,
              runtime_path: f.runtime_path,
              slot: f.slot,
              bytes: f.runtime_path === "SOUL.md" ? enc.encode("# Soul\nRemote conflicting edit.\n") : bytes,
              executable: f.executable,
              mime_type: f.mime_type ?? null,
              trust_state: f.trust_state,
              skill_name: f.skill_name ?? null,
              engram_slug: f.engram_slug ?? null,
            });
            return acc;
          },
          { ...baseCol, candidates: [] as typeof baseCol.candidates },
        ),
      },
    });
    mockCloud.setRemoteLatest(uid, remoteConflictBundle);

    const passConflict = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passConflict[0]!.remote_conflict).toBe(true);
    expect(passConflict[0]!.remote_conflicts).toEqual(["SOUL.md"]);
    expect(passConflict[0]!.host_status_reported).toMatchObject({
      host_id: "host-status-box",
      remote_edits_enabled: true,
      pending_snapshot_id: remoteConflictBundle.manifest.snapshot_id,
      conflict_paths: ["SOUL.md"],
      status: "conflict",
    });

    // 6. Graceful 404 handling (backward compat with older Cloud APIs) + non-fatal 500 handling
    mockCloud.setHostStatusCode(404);
    const warnings404: string[] = [];
    const res404 = await reportHostAgentStatus(config, uid, passConflict[0]!.host_status_reported!, (m) =>
      warnings404.push(m),
    );
    expect(res404).toEqual({ reported: false, status: 404 });
    expect(warnings404).toEqual([]);

    const passWith404 = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      log: () => {},
      warn: (m) => warnings404.push(m),
    });
    expect(passWith404).toHaveLength(1);

    mockCloud.setHostStatusCode(500);
    const warnings500: string[] = [];
    const res500 = await reportHostAgentStatus(config, uid, passConflict[0]!.host_status_reported!, (m) =>
      warnings500.push(m),
    );
    expect(res500.reported).toBe(false);
    expect(res500.status).toBe(500);
    expect(warnings500).toHaveLength(1);
  });

  it("renders user/system systemd units and macOS launchd plists with absolute paths, quoting, and flags", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    mkdirSync(arboryHome, { recursive: true });

    // 1. Linux user scope (default) with spaces in paths and explicit options
    const userUnit = renderDaemonServiceConfig("linux", {
      nodePath: "/opt/node 22/bin/node",
      stateDir: "/srv/openclaw state",
      arboryHome: "/var/lib/arbory home",
      allowRemoteEdits: true,
      intervalMs: 15000,
    });
    expect(userUnit).toContain('loginctl enable-linger "$USER"');
    expect(userUnit).toContain("After=network.target");
    expect(userUnit).not.toContain("network-online.target");
    expect(userUnit).toContain("WantedBy=default.target");
    expect(userUnit).toContain('Environment="ARBORY_HOME=/var/lib/arbory home"');
    expect(userUnit).toContain('Environment="OPENCLAW_STATE_DIR=/srv/openclaw state"');
    expect(userUnit).toContain('ExecStart="/opt/node 22/bin/node"');
    expect(userUnit).toContain('--state-dir "/srv/openclaw state" --allow-remote-edits --interval-ms 15000');

    // 2. Linux system scope with User=, network-online.target, multi-user.target
    const systemUnit = renderDaemonServiceConfig("linux", {
      scope: "system",
      user: "arbory",
      binPath: "/usr/local/bin/arbory",
      stateDir: "/var/lib/openclaw",
      arboryHome: "/etc/arbory",
    });
    expect(systemUnit).toContain("After=network-online.target");
    expect(systemUnit).toContain("Wants=network-online.target");
    expect(systemUnit).toContain("WantedBy=multi-user.target");
    expect(systemUnit).toContain("User=arbory");
    expect(systemUnit).toContain("Environment=ARBORY_HOME=/etc/arbory");
    expect(systemUnit).toContain("Environment=OPENCLAW_STATE_DIR=/var/lib/openclaw");
    expect(systemUnit).toContain("ExecStart=/usr/local/bin/arbory daemon --state-dir /var/lib/openclaw");

    // Linux system scope without user emits reminder comment
    const systemUnitNoUser = renderDaemonServiceConfig("linux", {
      scope: "system",
      binPath: "/usr/local/bin/arbory",
    });
    expect(systemUnitNoUser).toContain("# User=<non-root-user>");

    // Backward-compatible string binPath overload
    const compatUnit = renderDaemonServiceConfig("linux", "/opt/bin/arbory");
    expect(compatUnit).toContain("ExecStart=/opt/bin/arbory daemon");

    // 3. macOS launchd plist with EnvironmentVariables and --allow-remote-edits
    const macPlist = renderDaemonServiceConfig("macos", {
      binPath: "/usr/local/bin/arbory",
      stateDir: "/Users/alice/.openclaw",
      arboryHome: "/Users/alice/.arbory",
      allowRemoteEdits: true,
    });
    expect(macPlist).toContain("<key>ProgramArguments</key>");
    expect(macPlist).toContain("<string>/usr/local/bin/arbory</string>");
    expect(macPlist).toContain("<string>--state-dir</string>");
    expect(macPlist).toContain("<string>/Users/alice/.openclaw</string>");
    expect(macPlist).toContain("<string>--allow-remote-edits</string>");
    expect(macPlist).toContain("<key>EnvironmentVariables</key>");
    expect(macPlist).toContain("<key>ARBORY_HOME</key><string>/Users/alice/.arbory</string>");
    expect(macPlist).toContain("<key>OPENCLAW_STATE_DIR</key><string>/Users/alice/.openclaw</string>");

    // 4. CLI `arbory daemon-config` flags end-to-end
    const cliSystem = await runCli(
      [
        "daemon-config",
        "--platform",
        "linux",
        "--scope",
        "system",
        "--user",
        "svc-arbory",
        "--state-dir",
        "/var/lib/openclaw",
        "--arbory-home",
        "/var/lib/arbory",
        "--allow-remote-edits",
        "--bin-path",
        "/usr/local/bin/arbory",
      ],
      arboryHome,
    );
    expect(cliSystem.exitCode, cliSystem.stderr).toBe(0);
    expect(cliSystem.stdout).toContain("User=svc-arbory");
    expect(cliSystem.stdout).toContain("WantedBy=multi-user.target");
    expect(cliSystem.stdout).toContain("Environment=ARBORY_HOME=/var/lib/arbory");
    expect(cliSystem.stdout).toContain("Environment=OPENCLAW_STATE_DIR=/var/lib/openclaw");
    expect(cliSystem.stdout).toContain(
      "ExecStart=/usr/local/bin/arbory daemon --state-dir /var/lib/openclaw --allow-remote-edits",
    );
  });

  it("fails fast in startDaemon when cloud.json is missing or corrupt, while staying alive when Cloud is unreachable", async () => {
    const root = makeTmp();
    const { stateDir, arboryHome } = createOpenClawFixture(root);

    // 1. Missing cloud.json -> fails fast synchronously before registering watchers/timers
    await expect(startDaemon({ stateDir, arboryHome })).rejects.toThrow("Not logged into Arbory Cloud");
    const cliMissing = await runCli(["daemon", "--state-dir", stateDir], arboryHome);
    expect(cliMissing.exitCode).not.toBe(0);
    expect(cliMissing.stderr).toContain("Not logged into Arbory Cloud");

    // 2. Corrupt cloud.json -> fails fast
    writeFileSync(join(arboryHome, "cloud.json"), "{broken json");
    await expect(startDaemon({ stateDir, arboryHome })).rejects.toThrow();

    writeFileSync(join(arboryHome, "cloud.json"), JSON.stringify({ host_id: "only-host" }));
    await expect(startDaemon({ stateDir, arboryHome })).rejects.toThrow("Invalid Arbory Cloud config");

    // 3. Valid cloud.json pointing to an unreachable Cloud server -> stays alive (offline resilience)
    const closedSrv = createServer();
    await new Promise<void>((res) => closedSrv.listen(0, "127.0.0.1", () => res()));
    const deadPort = (closedSrv.address() as { port: number }).port;
    await new Promise<void>((res) => closedSrv.close(() => res()));

    loginWithToken({
      server: `http://127.0.0.1:${deadPort}`,
      token: "ek_mach_offline_test",
      arboryHome,
    });

    const errors: string[] = [];
    const handle = await startDaemon({
      stateDir,
      arboryHome,
      intervalMs: 10_000,
      debounceMs: 50,
      log: () => {},
      warn: () => {},
      error: (m) => errors.push(m),
    });
    try {
      expect(errors.length).toBeGreaterThanOrEqual(1);
      expect(errors[0]).toContain("Reconciliation error (startup)");
    } finally {
      handle.close();
    }
  });

  async function setupPendingLearnedSkill(baselineScript?: string) {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const skillFile = join(stateDir, "agents", "main", "agent", "workshop-skills", "ls", "SKILL.md");
    mkdirSync(dirname(skillFile), { recursive: true });
    const v1 = "---\nname: ls\ndescription: Learned helper\n---\nVersion one.\n";
    const v2 = "---\nname: ls\ndescription: Learned helper\n---\nVersion two.\n";
    const skillPath = "learned-skills/ls/SKILL.md";
    const scriptPath = "skills/deploy/run.sh";
    writeFileSync(skillFile, v1);
    if (baselineScript) writeFileSync(join(workspaceDir, scriptPath), baselineScript);
    const cloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({ server: cloud.url, token: "ek_mach_pending_learned", allowRemoteEdits: true, arboryHome });
    await acceptOpenClawFixture(cloud, stateDir, arboryHome);
    const opts = { stateDir, arboryHome, log: () => {}, warn: () => {} };
    const baseline = (await reconcileDaemonOnce(opts))[0]!;
    const uid = baseline.agent_uid;
    const adapter = new OpenClawAdapter({ stateDir });
    const agent = (await adapter.discover({ homeDir: root }))[0]!;
    const collection = await adapter.collect(agent);
    const remoteBundle = (skill: string | null, parentId = baseline.pushed_snapshot_id!, soul?: string) => buildBundle({
      agent_uid: uid,
      parent_snapshot_id: parentId,
      actor: { kind: "web", user_id: "owner" },
      collection: {
        ...collection,
        candidates: [
          ...collection.candidates
            .filter((c) => c.bundle_path !== skillPath && c.bundle_path !== `workspace/${scriptPath}`)
            .map((c) => soul && c.bundle_path === "workspace/SOUL.md" ? { ...c, bytes: new TextEncoder().encode(soul) } : c),
          ...(skill === null ? [] : [{
            bundle_path: skillPath, runtime_path: "workshop-skills/ls/SKILL.md", slot: "skill_learned" as const,
            executable: false, trust_state: "trusted" as const, bytes: new TextEncoder().encode(skill),
          }]),
          {
            bundle_path: `workspace/${scriptPath}`, runtime_path: scriptPath, slot: "skill" as const,
            executable: true, trust_state: "trusted" as const, bytes: new TextEncoder().encode("#!/bin/sh\necho pending\n"),
          },
        ],
      },
    });
    return { stateDir, workspaceDir, arboryHome, skillFile, v1, v2, skillPath, scriptPath, cloud, opts, uid, remoteBundle, baseline, collection };
  }

  it("keeps a removed learned skill in conflict after applying SOUL.md from a no-map HEAD state", async () => {
    const f = await setupPendingLearnedSkill();
    writeFileSync(getSyncStatePath(f.arboryHome), JSON.stringify({
      [f.uid]: { last_uploaded_snapshot_id: f.baseline.pushed_snapshot_id, last_applied_remote_snapshot_id: null },
    }));
    const soul = "# Soul\nWeb update alongside learned-skill removal.\n";
    const remote = buildBundle({
      agent_uid: f.uid,
      parent_snapshot_id: f.baseline.pushed_snapshot_id,
      actor: { kind: "web", user_id: "owner" },
      collection: {
        ...f.collection,
        candidates: f.collection.candidates.filter((c) => c.bundle_path !== f.skillPath)
          .map((c) => c.bundle_path === "workspace/SOUL.md" ? { ...c, bytes: new TextEncoder().encode(soul) } : c),
      },
    });
    f.cloud.setRemoteLatest(f.uid, remote);
    for (let pass = 0; pass < 2; pass++) {
      const result = (await reconcileDaemonOnce(f.opts))[0]!;
      expect(result.remote_applied).toEqual(pass === 0 ? ["SOUL.md"] : []);
      expect(result.remote_conflict).toBe(true);
      expect(result.remote_conflicts).toEqual([f.skillPath]);
      expect(result.pushed_snapshot_id).toBeNull();
      expect(result.host_status_reported?.status).toBe("conflict");
      expect(f.cloud.getRemoteLatestManifest(f.uid)?.snapshot_id).toBe(remote.manifest.snapshot_id);
      expect(f.cloud.pushedSnapshots).toHaveLength(1);
      expect(readFileSync(join(f.workspaceDir, "SOUL.md"), "utf8")).toBe(soul);
      expect(readFileSync(f.skillFile, "utf8")).toBe(f.v1);
    }
    expect(loadSyncState(f.arboryHome)[f.uid]?.agreed_file_shas?.[f.skillPath]).toBe(sha256Hex(new TextEncoder().encode(f.v1)));
  });

  it("keeps locally edited MEMORY.md in conflict after web removal and SOUL.md apply from a no-map HEAD state", async () => {
    const f = await setupPendingLearnedSkill();
    writeFileSync(getSyncStatePath(f.arboryHome), JSON.stringify({
      [f.uid]: { last_uploaded_snapshot_id: f.baseline.pushed_snapshot_id, last_applied_remote_snapshot_id: null },
    }));
    const soul = "# Soul\nWeb update alongside curated-memory removal.\n";
    const memory = "- A local curated-memory edit that must survive.\n";
    writeFileSync(join(f.workspaceDir, "MEMORY.md"), memory);
    const remote = buildBundle({
      agent_uid: f.uid,
      parent_snapshot_id: f.baseline.pushed_snapshot_id,
      actor: { kind: "web", user_id: "owner" },
      collection: {
        ...f.collection,
        candidates: f.collection.candidates.filter((c) => c.bundle_path !== "workspace/MEMORY.md")
          .map((c) => c.bundle_path === "workspace/SOUL.md" ? { ...c, bytes: new TextEncoder().encode(soul) } : c),
      },
    });
    f.cloud.setRemoteLatest(f.uid, remote);
    for (let pass = 0; pass < 2; pass++) {
      const result = (await reconcileDaemonOnce(f.opts))[0]!;
      expect(result.remote_applied).toEqual(pass === 0 ? ["SOUL.md"] : []);
      expect(result.remote_conflict).toBe(true);
      expect(result.remote_conflicts).toEqual(["MEMORY.md"]);
      expect(result.pushed_snapshot_id).toBeNull();
      expect(result.host_status_reported?.status).toBe("conflict");
      expect(f.cloud.getRemoteLatestManifest(f.uid)?.snapshot_id).toBe(remote.manifest.snapshot_id);
      expect(f.cloud.pushedSnapshots).toHaveLength(1);
      expect(readFileSync(join(f.workspaceDir, "SOUL.md"), "utf8")).toBe(soul);
      expect(readFileSync(join(f.workspaceDir, "MEMORY.md"), "utf8")).toBe(memory);
    }
    expect(loadSyncState(f.arboryHome)[f.uid]?.agreed_file_shas?.["workspace/MEMORY.md"]).toBe(
      sha256Hex(f.collection.candidates.find((c) => c.bundle_path === "workspace/MEMORY.md")!.bytes),
    );
  });

  async function setupLegacyMissingAppliedSnapshot() {
    const f = await setupPendingLearnedSkill();
    const store = new LocalSnapshotStore(join(f.arboryHome, "store"));
    const uploaded = store.loadBundle(f.uid, f.baseline.pushed_snapshot_id!);
    const originalSoul = readFileSync(join(f.workspaceDir, "SOUL.md"), "utf8");
    const appliedSoul = "# Soul\nRemote R2 applied before upgrading.\n";
    const remoteSoul = (soul: string, parentId: string) => buildBundle({
      agent_uid: f.uid,
      parent_snapshot_id: parentId,
      actor: { kind: "web", user_id: "owner" },
      collection: {
        ...f.collection,
        candidates: f.collection.candidates.map((c) => c.bundle_path === "workspace/SOUL.md"
          ? { ...c, bytes: new TextEncoder().encode(soul) } : c),
      },
    });
    const applied = remoteSoul(appliedSoul, uploaded.manifest.snapshot_id);
    const rollback = remoteSoul(originalSoul, applied.manifest.snapshot_id);
    // HEAD recorded R2 as applied without persisting it or a per-file SHA map.
    writeFileSync(join(f.workspaceDir, "SOUL.md"), appliedSoul);
    writeFileSync(getSyncStatePath(f.arboryHome), JSON.stringify({ [f.uid]: {
      last_uploaded_snapshot_id: uploaded.manifest.snapshot_id,
      last_applied_remote_snapshot_id: applied.manifest.snapshot_id,
    } }));
    expect(store.listSnapshots(f.uid).map((s) => s.snapshot_id)).toEqual([uploaded.manifest.snapshot_id]);
    expect(loadSyncState(f.arboryHome)[f.uid]?.agreed_file_shas).toBeUndefined();
    return { ...f, store, uploaded, applied, rollback, originalSoul, appliedSoul };
  }

  it("keeps a rollback as the first pass after upgrading a no-map HEAD state in conflict without replacing the Cloud head", async () => {
    const f = await setupLegacyMissingAppliedSnapshot();
    f.cloud.setRemoteLatest(f.uid, f.rollback);
    const preview = await runApply({ agentSelector: "main", stateDir: f.stateDir, arboryHome: f.arboryHome });
    if (preview.mode !== "preview") throw new Error("Expected preview");
    expect(preview.preview.conflicts).toEqual(["SOUL.md"]);
    const agreed = loadSyncState(f.arboryHome)[f.uid]?.agreed_file_shas;
    expect(agreed?.["workspace/SOUL.md"]).toBe("__unknown_legacy_applied__");
    for (let pass = 0; pass < 2; pass++) {
      const result = (await reconcileDaemonOnce(f.opts))[0]!;
      expect(result.remote_conflict).toBe(true);
      expect(result.remote_conflicts).toEqual(["SOUL.md"]);
      expect(result.remote_applied).toEqual([]);
      expect(result.pushed_snapshot_id).toBeNull();
      expect(result.host_status_reported?.status).toBe("conflict");
      expect(f.cloud.getRemoteLatestManifest(f.uid)?.snapshot_id).toBe(f.rollback.manifest.snapshot_id);
      expect(f.cloud.pushedSnapshots).toHaveLength(1);
      expect(readFileSync(join(f.workspaceDir, "SOUL.md"), "utf8")).toBe(f.appliedSoul);
    }
  });

  it("learns the missing R2 baseline on an idle pass after upgrading a no-map HEAD state so a later rollback applies cleanly", async () => {
    const f = await setupLegacyMissingAppliedSnapshot();
    f.cloud.setRemoteLatest(f.uid, f.applied);
    const idle = (await reconcileDaemonOnce(f.opts))[0]!;
    expect(idle.remote_conflict).toBe(false);
    expect(idle.remote_applied).toEqual([]);
    expect(idle.pushed_snapshot_id).toBeNull();
    expect(idle.host_status_reported?.status).toBe("in_sync");
    expect(loadSyncState(f.arboryHome)[f.uid]?.agreed_file_shas?.["workspace/SOUL.md"]).toBe(
      f.applied.manifest.files.find((entry) => entry.bundle_path === "workspace/SOUL.md")!.sha256,
    );
    expect(f.store.loadBundle(f.uid, f.applied.manifest.snapshot_id).manifest).toEqual(f.applied.manifest);

    f.cloud.setRemoteLatest(f.uid, f.rollback);
    const result = (await reconcileDaemonOnce(f.opts))[0]!;
    expect(result.remote_conflict).toBe(false);
    expect(result.remote_conflicts).toEqual([]);
    expect(result.remote_applied).toEqual(["SOUL.md"]);
    expect(result.pushed_snapshot_id).toBeNull();
    expect(result.host_status_reported?.status).toBe("in_sync");
    expect(f.cloud.getRemoteLatestManifest(f.uid)?.snapshot_id).toBe(f.rollback.manifest.snapshot_id);
    expect(f.cloud.pushedSnapshots).toHaveLength(1);
    expect(readFileSync(join(f.workspaceDir, "SOUL.md"), "utf8")).toBe(f.originalSoul);
  });

  it("migrates a pre-upgrade learned-skill push from the pending snapshot while preserving the pending script baseline", async () => {
    const script = "#!/bin/sh\necho baseline\n";
    const f = await setupPendingLearnedSkill(script);
    const remote = f.remoteBundle(f.v1, f.baseline.pushed_snapshot_id!, "# Soul\nCreate a pre-approval backup.\n");
    f.cloud.setRemoteLatest(f.uid, remote);
    const pending = (await reconcileDaemonOnce(f.opts))[0]!;
    expect(pending.remote_applied).toEqual(["SOUL.md"]);
    expect(pending.remote_conflicts).toEqual([]);
    expect(pending.remote_pending_approval).toEqual([f.scriptPath]);
    writeFileSync(f.skillFile, f.v2);
    const pushed = (await reconcileDaemonOnce(f.opts))[0]!;
    expect(pushed.pushed_snapshot_id).toBeTruthy();
    expect(pushed.remote_conflicts).toEqual([]);
    expect(pushed.remote_pending_approval).toEqual([f.scriptPath]);
    const state = loadSyncState(f.arboryHome)[f.uid]!;
    expect(state.pending_remote_snapshot_id).toBe(pushed.pushed_snapshot_id);
    expect(state.last_agreed_snapshot_id).toBe(f.baseline.pushed_snapshot_id);
    expect(state.pending_baseline_snapshot_id).toBeTruthy();
    // Drop the SHA map while keeping an older agreed snapshot and the newer pending upload.
    writeFileSync(getSyncStatePath(f.arboryHome), JSON.stringify({ [f.uid]: {
      last_uploaded_snapshot_id: state.last_uploaded_snapshot_id,
      last_applied_remote_snapshot_id: state.last_applied_remote_snapshot_id,
      last_agreed_snapshot_id: state.last_agreed_snapshot_id,
      pending_remote_snapshot_id: state.pending_remote_snapshot_id,
      pending_approval_paths: state.pending_approval_paths,
      pending_baseline_snapshot_id: state.pending_baseline_snapshot_id,
    } }));
    const rollback = f.remoteBundle(f.v1, pushed.pushed_snapshot_id!, "# Soul\nCreate a pre-approval backup.\n");
    f.cloud.setRemoteLatest(f.uid, rollback);
    const preview = await runApply({ agentSelector: "main", stateDir: f.stateDir, arboryHome: f.arboryHome });
    if (preview.mode !== "preview") throw new Error("Expected preview");
    expect(preview.preview.conflicts).toEqual([f.skillPath]);
    expect(preview.preview.pending_local_approval.map((entry) => entry.runtime_path)).toEqual([f.scriptPath]);
    const migrated = loadSyncState(f.arboryHome)[f.uid]!;
    expect(migrated.agreed_file_shas?.[f.skillPath]).toBe(sha256Hex(new TextEncoder().encode(f.v2)));
    expect(migrated.agreed_file_shas?.[`workspace/${f.scriptPath}`]).toBe(sha256Hex(new TextEncoder().encode(script)));
    for (let pass = 0; pass < 2; pass++) {
      const result = (await reconcileDaemonOnce(f.opts))[0]!;
      expect(result.remote_conflict).toBe(true);
      expect(result.remote_conflicts).toEqual([f.skillPath]);
      expect(result.remote_pending_approval).toEqual([f.scriptPath]);
      expect(result.pushed_snapshot_id).toBeNull();
      expect(result.host_status_reported?.status).toBe("conflict");
      expect(f.cloud.getRemoteLatestManifest(f.uid)?.snapshot_id).toBe(rollback.manifest.snapshot_id);
      expect(f.cloud.pushedSnapshots).toHaveLength(2);
      expect(readFileSync(f.skillFile, "utf8")).toBe(f.v2);
      expect(readFileSync(join(f.workspaceDir, f.scriptPath), "utf8")).toBe(script);
    }
  });

  it.each(["edit", "remove"] as const)(
    "updates the agreed learned-skill baseline after resolving a remote %s while a script stays pending (Case A)",
    async (change) => {
      const f = await setupPendingLearnedSkill();
      const remote = f.remoteBundle(change === "edit" ? f.v2 : null);
      f.cloud.setRemoteLatest(f.uid, remote);
      const initial = (await reconcileDaemonOnce(f.opts))[0]!;
      expect(initial.remote_conflicts).toEqual([f.skillPath]);
      expect(initial.remote_pending_approval).toEqual([f.scriptPath]);
      if (change === "edit") writeFileSync(f.skillFile, f.v2);
      else rmSync(f.skillFile);
      const resolved = (await reconcileDaemonOnce(f.opts))[0]!;
      expect(resolved.remote_conflicts).toEqual([]);
      expect(resolved.remote_pending_approval).toEqual([f.scriptPath]);
      expect(resolved.pushed_snapshot_id).toBeNull();
      expect(loadSyncState(f.arboryHome)[f.uid]?.agreed_file_shas?.[f.skillPath]).toBe(
        change === "edit" ? sha256Hex(new TextEncoder().encode(f.v2)) : undefined,
      );
      expect(existsSync(join(f.workspaceDir, f.scriptPath))).toBe(false);

      const rollback = f.remoteBundle(f.v1, remote.manifest.snapshot_id);
      f.cloud.setRemoteLatest(f.uid, rollback);
      const preview = await runApply({ agentSelector: "main", stateDir: f.stateDir, arboryHome: f.arboryHome });
      if (preview.mode !== "preview") throw new Error("Expected preview");
      expect(preview.preview.conflicts).toEqual([f.skillPath]);
      for (let pass = 0; pass < 2; pass++) {
        const result = (await reconcileDaemonOnce(f.opts))[0]!;
        expect(result.remote_conflict).toBe(true);
        expect(result.remote_conflicts).toEqual([f.skillPath]);
        expect(result.pushed_snapshot_id).toBeNull();
        expect(result.host_status_reported?.status).toBe("conflict");
        expect(f.cloud.getRemoteLatestManifest(f.uid)?.snapshot_id).toBe(rollback.manifest.snapshot_id);
        expect(f.cloud.pushedSnapshots).toHaveLength(1);
      }
    },
  );

  it("keeps a locally deleted learned skill out of the baseline while a script stays pending (Case B)", async () => {
    const f = await setupPendingLearnedSkill();
    const remote = f.remoteBundle(f.v1);
    f.cloud.setRemoteLatest(f.uid, remote);
    expect((await reconcileDaemonOnce(f.opts))[0]!.remote_pending_approval).toEqual([f.scriptPath]);
    rmSync(f.skillFile);
    const deletion = (await reconcileDaemonOnce(f.opts))[0]!;
    expect(deletion.pushed_snapshot_id).toBeTruthy();
    expect(deletion.remote_pending_approval).toEqual([f.scriptPath]);
    expect(f.cloud.getRemoteLatestManifest(f.uid)?.files.some((entry) => entry.bundle_path === f.skillPath)).toBe(false);
    expect(loadSyncState(f.arboryHome)[f.uid]?.agreed_file_shas?.[f.skillPath]).toBeUndefined();

    const rollback = f.remoteBundle(f.v1, deletion.pushed_snapshot_id!);
    f.cloud.setRemoteLatest(f.uid, rollback);
    const preview = await runApply({ agentSelector: "main", stateDir: f.stateDir, arboryHome: f.arboryHome });
    if (preview.mode !== "preview") throw new Error("Expected preview");
    expect(preview.preview.conflicts).toEqual([f.skillPath]);
    for (let pass = 0; pass < 2; pass++) {
      const result = (await reconcileDaemonOnce(f.opts))[0]!;
      expect(result.remote_conflict).toBe(true);
      expect(result.remote_conflicts).toEqual([f.skillPath]);
      expect(result.pushed_snapshot_id).toBeNull();
      expect(result.host_status_reported?.status).toBe("conflict");
      expect(f.cloud.getRemoteLatestManifest(f.uid)?.snapshot_id).toBe(rollback.manifest.snapshot_id);
      expect(f.cloud.pushedSnapshots).toHaveLength(2);
      expect(existsSync(f.skillFile)).toBe(false);
    }
  });

  it.each([false, true])("seeds legacy pending_applied_shas once to detect remote learned-skill removal (empty map: %s)", async (empty) => {
    const f = await setupPendingLearnedSkill();
    const statePath = getSyncStatePath(f.arboryHome);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state[f.uid].pending_applied_shas = empty ? {} : Object.fromEntries(
      Object.entries(state[f.uid].agreed_file_shas).filter(([path]) => path.startsWith("workspace/")),
    );
    delete state[f.uid].agreed_file_shas;
    delete state[f.uid].agreed_file_shas_format;
    delete state[f.uid].agreed_file_shas_tracks_non_workspace;
    writeFileSync(statePath, JSON.stringify(state));
    const remote = f.remoteBundle(null);
    f.cloud.setRemoteLatest(f.uid, remote);
    // Cover both preview-first and daemon-first migration entry points.
    if (!empty) {
      const preview = await runApply({ agentSelector: "main", stateDir: f.stateDir, arboryHome: f.arboryHome });
      if (preview.mode !== "preview") throw new Error("Expected preview");
      expect(preview.preview.conflicts).toEqual([f.skillPath]);
      expect(JSON.parse(readFileSync(statePath, "utf8"))[f.uid].agreed_file_shas[f.skillPath]).toBeTruthy();
    }
    for (let pass = 0; pass < 2; pass++) {
      const result = (await reconcileDaemonOnce(f.opts))[0]!;
      expect(result.remote_conflict).toBe(true);
      expect(result.remote_conflicts).toEqual([f.skillPath]);
      expect(result.pushed_snapshot_id).toBeNull();
      expect(result.host_status_reported?.status).toBe("conflict");
      expect(f.cloud.getRemoteLatestManifest(f.uid)?.snapshot_id).toBe(remote.manifest.snapshot_id);
      expect(f.cloud.pushedSnapshots).toHaveLength(1);
      expect(loadSyncState(f.arboryHome)[f.uid]?.agreed_file_shas?.[f.skillPath]).toBe(sha256Hex(new TextEncoder().encode(f.v1)));
    }
  });

  it.each(["edit", "remove", "add"] as const)(
    "keeps a remote learned-skill %s in conflict across daemon passes and apply preview without replacing the Cloud head",
    async (change) => {
      const root = makeTmp();
      const { stateDir, arboryHome } = createOpenClawFixture(root);
      const learnedDir = join(stateDir, "agents", "main", "agent", "workshop-skills", "ls");
      mkdirSync(learnedDir, { recursive: true });
      const localSkill = "---\nname: ls\ndescription: Learned helper\n---\nLocal learned instructions.\n";
      if (change !== "add") writeFileSync(join(learnedDir, "SKILL.md"), localSkill);
      const cloud = await startMockCloudServer({ strictParentCheck: true });
      loginWithToken({ server: cloud.url, token: "ek_mach_learned", allowRemoteEdits: true, arboryHome });
      await acceptOpenClawFixture(cloud, stateDir, arboryHome);
      const opts = { stateDir, arboryHome, log: () => {}, warn: () => {} };
      const baseline = (await reconcileDaemonOnce(opts))[0]!;
      const uid = baseline.agent_uid;
      const path = "learned-skills/ls/SKILL.md";
      const store = new LocalSnapshotStore(join(arboryHome, "store"));
      const baseBundle = store.loadBundle(uid, baseline.pushed_snapshot_id!);
      if (change !== "add") {
        expect(baseBundle.blobs.has(path)).toBe(true);
        expect(loadSyncState(arboryHome)[uid]?.agreed_file_shas?.[path]).toBe(sha256Hex(new TextEncoder().encode(localSkill)));
      }
      const adapter = new OpenClawAdapter({ stateDir });
      const agent = (await adapter.discover({ homeDir: root }))[0]!;
      const collection = await adapter.collect(agent);
      const remoteText = "---\nname: ls\ndescription: Learned helper\n---\nInstructions edited on the web.\n";
      const remote = buildBundle({
        agent_uid: uid,
        parent_snapshot_id: baseline.pushed_snapshot_id,
        actor: { kind: "web", user_id: "owner" },
        collection: {
          ...collection,
          candidates: [
            ...collection.candidates.filter((c) => c.bundle_path !== path),
            ...(change === "remove" ? [] : [{
              bundle_path: path, runtime_path: "workshop-skills/ls/SKILL.md", slot: "skill_learned" as const,
              executable: false, trust_state: "trusted" as const, bytes: new TextEncoder().encode(remoteText),
            }]),
          ],
        },
      });
      cloud.setRemoteLatest(uid, remote);
      for (let pass = 0; pass < 2; pass++) {
        const result = (await reconcileDaemonOnce(opts))[0]!;
        expect(result.remote_conflict).toBe(true);
        expect(result.remote_conflicts).toEqual([path]);
        expect(result.pushed_snapshot_id).toBeNull();
        expect(result.host_status_reported).toMatchObject({ status: "conflict", conflict_paths: [path] });
        expect(cloud.getRemoteLatestManifest(uid)?.snapshot_id).toBe(remote.manifest.snapshot_id);
        expect(cloud.pushedSnapshots).toHaveLength(1);
      }
      const preview = await runApply({ agentSelector: "main", stateDir, arboryHome });
      expect(preview.mode).toBe("preview");
      if (preview.mode !== "preview") throw new Error("Expected preview");
      expect(preview.preview.conflicts).toEqual([path]);
      const applied = await runApply({ agentSelector: "main", stateDir, arboryHome, yes: true });
      expect(applied.mode).toBe("applied");
      if (applied.mode !== "applied") throw new Error("Expected applied");
      expect(applied.result.conflicts).toEqual([path]);
      expect(applied.host_status_reported?.status).toBe("conflict");
      expect(cloud.getRemoteLatestManifest(uid)?.snapshot_id).toBe(remote.manifest.snapshot_id);
      expect(existsSync(join(learnedDir, "SKILL.md"))).toBe(change !== "add");
      if (change !== "add") expect(readFileSync(join(learnedDir, "SKILL.md"), "utf8")).toBe(localSkill);

      // A user resolving the same state locally removes the conflict without another push.
      if (change === "remove") rmSync(join(learnedDir, "SKILL.md"));
      else writeFileSync(join(learnedDir, "SKILL.md"), remoteText);
      const resolvedPreview = await runApply({ agentSelector: "main", stateDir, arboryHome });
      if (resolvedPreview.mode !== "preview") throw new Error("Expected preview");
      expect(resolvedPreview.preview.conflicts).toEqual([]);
      const resolved = (await reconcileDaemonOnce(opts))[0]!;
      expect(resolved.remote_conflicts).toEqual([]);
      expect(resolved.host_status_reported?.status).toBe("in_sync");
      expect(resolved.pushed_snapshot_id).toBeNull();
      expect(cloud.pushedSnapshots).toHaveLength(1);
    },
  );

  it.each(["add", "edit", "remove"] as const)(
    "ignores a remote %s of the reserved OpenClaw scheduled jobs file in preview and apply",
    async (change) => {
      const root = makeTmp();
      const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
      const cloud = await startMockCloudServer({ strictParentCheck: true });
      loginWithToken({ server: cloud.url, token: "ek_mach_jobs", allowRemoteEdits: true, arboryHome });
      await acceptOpenClawFixture(cloud, stateDir, arboryHome);
      const opts = { stateDir, arboryHome, log: () => {}, warn: () => {} };
      const baseline = (await reconcileDaemonOnce(opts))[0]!;
      const uid = baseline.agent_uid;
      const adapter = new OpenClawAdapter({ stateDir });
      const agent = (await adapter.discover({ homeDir: root }))[0]!;
      const collection = await adapter.collect(agent);

      const jobsV1 = '{"format":"arbory-openclaw-jobs","version":1,"jobs":[]}\n';
      const jobsV2 = '{"format":"arbory-openclaw-jobs","version":1,"jobs":[{"name":"Nightly"}]}\n';
      if (change !== "add") {
        const state = JSON.parse(readFileSync(getSyncStatePath(arboryHome), "utf8"));
        state[uid].agreed_file_shas = {
          ...(state[uid].agreed_file_shas ?? {}),
          [OPENCLAW_JOBS_BUNDLE_PATH]: sha256Hex(new TextEncoder().encode(jobsV1)),
        };
        writeFileSync(getSyncStatePath(arboryHome), JSON.stringify(state));
      }

      const webSoul = "# Soul\nUpdated alongside reserved jobs file.\n";
      const remote = buildBundle({
        agent_uid: uid,
        parent_snapshot_id: baseline.pushed_snapshot_id,
        actor: { kind: "web", user_id: "owner" },
        collection: {
          ...collection,
          candidates: [
            ...collection.candidates
              .filter((c) => c.bundle_path !== OPENCLAW_JOBS_BUNDLE_PATH)
              .map((c) =>
                c.bundle_path === "workspace/SOUL.md"
                  ? { ...c, bytes: new TextEncoder().encode(webSoul) }
                  : c,
              ),
            ...(change === "remove"
              ? []
              : [
                  {
                    bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
                    runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
                    slot: "runtime_asset" as const,
                    executable: false,
                    trust_state: "trusted" as const,
                    bytes: new TextEncoder().encode(change === "edit" ? jobsV2 : jobsV1),
                  },
                ]),
          ],
        },
      });
      cloud.setRemoteLatest(uid, remote);

      const preview = await runApply({ agentSelector: "main", stateDir, arboryHome });
      expect(preview.mode).toBe("preview");
      if (preview.mode !== "preview") throw new Error("Expected preview");
      expect(preview.preview.conflicts).toEqual([]);
      expect(preview.preview.job_notes).toEqual([
        "The scheduled jobs in this copy changed. Arbory does not write jobs to this agent.",
      ]);
      expect(preview.preview.auto_sync_files.map((f) => f.runtime_path)).toEqual(["SOUL.md"]);

      const applied = await runApply({ agentSelector: "main", stateDir, arboryHome, yes: true });
      expect(applied.mode).toBe("applied");
      if (applied.mode !== "applied") throw new Error("Expected applied");
      expect(applied.result.conflicts).toEqual([]);
      expect(applied.result.job_notes).toEqual([
        "The scheduled jobs in this copy changed. Arbory does not write jobs to this agent.",
      ]);
      expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(webSoul);
      expect(existsSync(join(workspaceDir, OPENCLAW_JOBS_BUNDLE_PATH))).toBe(false);
      expect(existsSync(join(workspaceDir, "imported"))).toBe(false);

      // No note when the reserved jobs file matches the baseline.
      const unchangedState = JSON.parse(readFileSync(getSyncStatePath(arboryHome), "utf8"));
      if (change === "remove") {
        delete unchangedState[uid].agreed_file_shas?.[OPENCLAW_JOBS_BUNDLE_PATH];
      } else {
        unchangedState[uid].agreed_file_shas = {
          ...(unchangedState[uid].agreed_file_shas ?? {}),
          [OPENCLAW_JOBS_BUNDLE_PATH]: sha256Hex(new TextEncoder().encode(change === "edit" ? jobsV2 : jobsV1)),
        };
      }
      writeFileSync(getSyncStatePath(arboryHome), JSON.stringify(unchangedState));
      const unchangedPreview = await runApply({ agentSelector: "main", stateDir, arboryHome });
      expect(unchangedPreview.mode).toBe("preview");
      if (unchangedPreview.mode !== "preview") throw new Error("Expected preview");
      expect(unchangedPreview.preview.job_notes).toBeUndefined();
    },
  );

  it("merges disjoint web SOUL.md and local MEMORY.md edits without false conflicts or overwriting local memory", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const cloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({ server: cloud.url, token: "ek_mach_disjoint", allowRemoteEdits: true, arboryHome });
    await acceptOpenClawFixture(cloud, stateDir, arboryHome);
    const opts = { stateDir, arboryHome, log: () => {}, warn: () => {} };
    const baseline = (await reconcileDaemonOnce(opts))[0]!;
    const uid = baseline.agent_uid;
    // Exercise migration of the old workspace-relative agreed SHA map as well.
    const state = JSON.parse(readFileSync(getSyncStatePath(arboryHome), "utf8"));
    state[uid].agreed_file_shas = Object.fromEntries(Object.entries(state[uid].agreed_file_shas)
      .map(([path, sha]) => [path.slice("workspace/".length), sha]));
    delete state[uid].agreed_file_shas_format;
    writeFileSync(getSyncStatePath(arboryHome), JSON.stringify(state));
    const adapter = new OpenClawAdapter({ stateDir });
    const agent = (await adapter.discover({ homeDir: root }))[0]!;
    const collection = await adapter.collect(agent);
    const webSoul = "# Soul\nWeb update to soul.\n";
    const localMemory = "- Locally updated curated memory.\n";
    const remote = buildBundle({
      agent_uid: uid, parent_snapshot_id: baseline.pushed_snapshot_id, actor: { kind: "web", user_id: "owner" },
      collection: { ...collection, candidates: collection.candidates.map((c) => c.bundle_path === "workspace/SOUL.md"
        ? { ...c, bytes: new TextEncoder().encode(webSoul) } : c) },
    });
    cloud.setRemoteLatest(uid, remote);
    writeFileSync(join(workspaceDir, "MEMORY.md"), localMemory);
    const preview = await runApply({ agentSelector: "main", stateDir, arboryHome });
    if (preview.mode !== "preview") throw new Error("Expected preview");
    expect(preview.preview.conflicts).toEqual([]);
    expect(preview.preview.pending_local_approval).toEqual([]);
    expect(preview.preview.auto_sync_files.map((f) => f.runtime_path)).toEqual(["SOUL.md"]);
    const pass = (await reconcileDaemonOnce(opts))[0]!;
    expect(pass.remote_conflict).toBe(false);
    expect(pass.remote_applied).toEqual(["SOUL.md"]);
    expect(pass.remote_pending_approval).toEqual([]);
    expect(pass.pushed_snapshot_id).toBeTruthy();
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(webSoul);
    expect(readFileSync(join(workspaceDir, "MEMORY.md"), "utf8")).toBe(localMemory);
    const merged = cloud.getRemoteLatestManifest(uid)!;
    expect(merged.parent_snapshot_id).toBe(remote.manifest.snapshot_id);
    expect(merged.files.find((f) => f.bundle_path === "workspace/SOUL.md")?.sha256).toBe(sha256Hex(new TextEncoder().encode(webSoul)));
    expect(merged.files.find((f) => f.bundle_path === "workspace/MEMORY.md")?.sha256).toBe(sha256Hex(new TextEncoder().encode(localMemory)));
    expect((await reconcileDaemonOnce(opts))[0]!.pushed_snapshot_id).toBeNull();
    expect(cloud.pushedSnapshots).toHaveLength(2);
  });

  it("persists cleanly applied remote snapshots so consecutive remote edits/rollbacks avoid false conflicts and redundant pushes while preserving real local conflicts", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_consecutive_remote_edit",
      allowRemoteEdits: true,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    const enc = new TextEncoder();
    const makeRemoteVariant = (
      base: ReturnType<LocalSnapshotStore["loadBundle"]>,
      parentId: string,
      overrides: Record<string, string>,
    ) =>
      buildBundle({
        agent_uid: base.manifest.agent_uid,
        parent_snapshot_id: parentId,
        actor: { kind: "web", user_id: "web-1" },
        collection: {
          source: base.manifest.source,
          agent: base.manifest.agent,
          candidates: base.manifest.files.map((f) => ({
            bundle_path: f.bundle_path,
            runtime_path: f.runtime_path,
            slot: f.slot,
            bytes:
              overrides[f.runtime_path] !== undefined
                ? enc.encode(overrides[f.runtime_path]!)
                : base.blobs.get(f.bundle_path)!,
            executable: f.executable,
            mime_type: f.mime_type ?? null,
            trust_state: f.trust_state,
            skill_name: f.skill_name ?? null,
            engram_slug: f.engram_slug ?? null,
          })),
          skipped: base.manifest.skipped,
          unrestorable: base.manifest.unrestorable,
        },
      });

    // 1. Baseline push (snap1)
    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    expect(snap1Id).toBeTruthy();
    expect(mockCloud.pushedSnapshots).toHaveLength(1);

    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1Bundle = store.loadBundle(uid, snap1Id);
    const baselineSoul = snap1Bundle.blobs.get("workspace/SOUL.md")!.toString("utf8");

    // 2. Remote web edit (snap2, parent snap1) modifies SOUL.md
    const webSoulV2 = "# Soul\nWeb edit v2 from Cloud UI.\n";
    const snap2 = makeRemoteVariant(snap1Bundle, snap1Id, { "SOUL.md": webSoulV2 });
    const snap2Id = snap2.manifest.snapshot_id;
    mockCloud.setRemoteLatest(uid, snap2);

    const pass2 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass2[0]!.remote_conflict).toBe(false);
    expect(pass2[0]!.remote_applied).toEqual(["SOUL.md"]);
    expect(pass2[0]!.remote_pending_approval).toEqual([]);
    expect(pass2[0]!.pushed_snapshot_id).toBeNull();
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(webSoulV2);
    expect(store.listSnapshots(uid).some((s) => s.snapshot_id === snap2Id)).toBe(true);
    expect(mockCloud.pushedSnapshots).toHaveLength(1);

    // Idle pass after snap2 must NOT redundantly push snap2 back to Cloud
    const passIdleAfterSnap2 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passIdleAfterSnap2[0]!.remote_conflict).toBe(false);
    expect(passIdleAfterSnap2[0]!.pushed_snapshot_id).toBeNull();
    expect(mockCloud.pushedSnapshots).toHaveLength(1);

    // 3. Consecutive remote rollback/edit (snap3, parent snap2) restores SOUL.md to baseline v1
    const snap3 = makeRemoteVariant(snap2, snap2Id, { "SOUL.md": baselineSoul });
    const snap3Id = snap3.manifest.snapshot_id;
    mockCloud.setRemoteLatest(uid, snap3);

    const pass3 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass3[0]!.remote_conflict).toBe(false);
    expect(pass3[0]!.remote_conflicts).toEqual([]);
    expect(pass3[0]!.remote_applied).toEqual(["SOUL.md"]);
    expect(pass3[0]!.pushed_snapshot_id).toBeNull();
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(baselineSoul);
    expect(store.listSnapshots(uid).some((s) => s.snapshot_id === snap3Id)).toBe(true);
    expect(mockCloud.pushedSnapshots).toHaveLength(1);

    // Idle pass after snap3 must NOT redundantly push
    const passIdleAfterSnap3 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passIdleAfterSnap3[0]!.remote_conflict).toBe(false);
    expect(passIdleAfterSnap3[0]!.pushed_snapshot_id).toBeNull();
    expect(mockCloud.pushedSnapshots).toHaveLength(1);

    // 4. Genuine local edit AFTER snap3 is applied + competing snap4 (parent snap3) MUST flag a real conflict
    const localSoulEdit = "# Soul\nGenuine local edit after rollback.\n";
    writeFileSync(join(workspaceDir, "SOUL.md"), localSoulEdit);
    const competingWebSoul = "# Soul\nCompeting remote edit snap4.\n";
    const snap4 = makeRemoteVariant(snap3, snap3Id, { "SOUL.md": competingWebSoul });
    mockCloud.setRemoteLatest(uid, snap4);

    const pass4 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass4[0]!.remote_conflict).toBe(true);
    expect(pass4[0]!.remote_conflicts).toEqual(["SOUL.md"]);
    expect(pass4[0]!.pushed_snapshot_id).toBeNull();
    expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(localSoulEdit);
    expect(store.listSnapshots(uid).some((s) => s.snapshot_id === snap4.manifest.snapshot_id)).toBe(false);
  });

  it("handles partial apply (safe markdown applied, script pending) through subsequent remote edits, runApply --yes persistence, and local conflict detection", async () => {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_partial_pending_remote",
      allowRemoteEdits: true,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1Bundle = store.loadBundle(uid, snap1Id);
    const enc = new TextEncoder();

    const makeRemoteWithScript = (
      base: ReturnType<LocalSnapshotStore["loadBundle"]>,
      parentId: string,
      agentsContent: string,
      scriptContent: string,
    ) =>
      buildBundle({
        agent_uid: uid,
        parent_snapshot_id: parentId,
        actor: { kind: "web", user_id: "web-1" },
        collection: {
          source: base.manifest.source,
          agent: base.manifest.agent,
          candidates: [
            ...base.manifest.files
              .filter((f) => f.runtime_path !== "skills/deploy/run.sh")
              .map((f) => ({
                bundle_path: f.bundle_path,
                runtime_path: f.runtime_path,
                slot: f.slot,
                bytes:
                  f.runtime_path === "AGENTS.md" ? enc.encode(agentsContent) : base.blobs.get(f.bundle_path)!,
                executable: f.executable,
                mime_type: f.mime_type ?? null,
                trust_state: f.trust_state,
                skill_name: f.skill_name ?? null,
                engram_slug: f.engram_slug ?? null,
              })),
            {
              bundle_path: "workspace/skills/deploy/run.sh",
              runtime_path: "skills/deploy/run.sh",
              slot: "skill",
              bytes: enc.encode(scriptContent),
              executable: true,
              trust_state: "trusted",
              skill_name: "deploy",
            },
          ],
          skipped: base.manifest.skipped,
          unrestorable: base.manifest.unrestorable,
        },
      });

    // 1. Remote snap2 updates safe AGENTS.md and adds executable run.sh -> daemon applies AGENTS.md, leaves run.sh pending
    const agentsV2 = "# Agents\nRemote v2 while script stays pending.\n";
    const scriptV1 = "#!/usr/bin/env bash\necho v1\n";
    const snap2 = makeRemoteWithScript(snap1Bundle, snap1Id, agentsV2, scriptV1);
    mockCloud.setRemoteLatest(uid, snap2);

    const pass2 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass2[0]!.remote_conflict).toBe(false);
    expect(pass2[0]!.remote_applied).toEqual(["AGENTS.md"]);
    expect(pass2[0]!.remote_pending_approval).toEqual(["skills/deploy/run.sh"]);
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(agentsV2);
    expect(existsSync(join(workspaceDir, "skills/deploy/run.sh"))).toBe(false);
    // Not persisted to store while run.sh is still pending
    expect(store.listSnapshots(uid).some((s) => s.snapshot_id === snap2.manifest.snapshot_id)).toBe(false);

    // 2. Subsequent remote snap3 (parent snap2) updates AGENTS.md again to v3 while run.sh stays pending -> applies cleanly without false conflict
    const agentsV3 = "# Agents\nRemote v3 while script still pending.\n";
    const snap3 = makeRemoteWithScript(snap2, snap2.manifest.snapshot_id, agentsV3, scriptV1);
    mockCloud.setRemoteLatest(uid, snap3);

    const pass3 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass3[0]!.remote_conflict).toBe(false);
    expect(pass3[0]!.remote_applied).toEqual(["AGENTS.md"]);
    expect(pass3[0]!.remote_pending_approval).toEqual(["skills/deploy/run.sh"]);
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(agentsV3);
    expect(existsSync(join(workspaceDir, "skills/deploy/run.sh"))).toBe(false);
    expect(store.listSnapshots(uid).some((s) => s.snapshot_id === snap3.manifest.snapshot_id)).toBe(false);

    // 3. Local edit to pending script path before approval must still be caught as a conflict in snap4
    const localScriptPath = join(workspaceDir, "skills/deploy/run.sh");
    mkdirSync(dirname(localScriptPath), { recursive: true });
    writeFileSync(localScriptPath, "#!/usr/bin/env bash\necho local-conflict\n");
    const snap4ConflictingScript = makeRemoteWithScript(snap3, snap3.manifest.snapshot_id, agentsV3, "#!/usr/bin/env bash\necho v2\n");
    mockCloud.setRemoteLatest(uid, snap4ConflictingScript);

    const passConflict = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passConflict[0]!.remote_conflict).toBe(true);
    expect(passConflict[0]!.remote_conflicts).toEqual(["skills/deploy/run.sh"]);

    // Clean up local conflicting script so runApply --yes can approve snap3 -> wait: server latest is snap4ConflictingScript, remove local script and apply --yes
    rmSync(localScriptPath, { force: true });
    const applyOutcome = await runApply({
      agentSelector: "main",
      stateDir,
      yes: true,
      arboryHome,
    });
    expect(applyOutcome.mode).toBe("applied");
    if (applyOutcome.mode !== "applied") throw new Error("Expected applied mode");
    expect(applyOutcome.result.conflicts).toEqual([]);
    expect(applyOutcome.result.pending_local_approval).toEqual([]);
    expect(applyOutcome.result.applied).toEqual(["skills/deploy/run.sh"]);
    expect(store.listSnapshots(uid).some((s) => s.snapshot_id === snap4ConflictingScript.manifest.snapshot_id)).toBe(true);

    // 4. Subsequent remote snap5 (parent snap4) after runApply --yes applies cleanly with 0 conflicts and 0 redundant push
    const agentsV4 = "# Agents\nRemote v4 after runApply --yes.\n";
    const snap5 = makeRemoteWithScript(
      snap4ConflictingScript,
      snap4ConflictingScript.manifest.snapshot_id,
      agentsV4,
      "#!/usr/bin/env bash\necho v2\n",
    );
    mockCloud.setRemoteLatest(uid, snap5);
    const pushCountBeforeSnap5 = mockCloud.pushedSnapshots.length;

    const pass5 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass5[0]!.remote_conflict).toBe(false);
    expect(pass5[0]!.remote_applied).toEqual(["AGENTS.md"]);
    expect(pass5[0]!.pushed_snapshot_id).toBeNull();
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(agentsV4);
    expect(store.listSnapshots(uid).some((s) => s.snapshot_id === snap5.manifest.snapshot_id)).toBe(true);
    expect(mockCloud.pushedSnapshots).toHaveLength(pushCountBeforeSnap5);
  });

  it("P0-1: never falls back to unpushed local snapshots (409 or manual arbory snapshot) when 2+ web edits arrive", async () => {
    const enc = new TextEncoder();
    const makeRemote = (
      base: ReturnType<LocalSnapshotStore["loadBundle"]>,
      parentId: string | null,
      overrides: Record<string, string>,
    ) =>
      buildBundle({
        agent_uid: base.manifest.agent_uid,
        parent_snapshot_id: parentId,
        actor: { kind: "web", user_id: "web-1" },
        collection: {
          source: base.manifest.source,
          agent: base.manifest.agent,
          candidates: base.manifest.files.map((f) => ({
            bundle_path: f.bundle_path,
            runtime_path: f.runtime_path,
            slot: f.slot,
            bytes:
              overrides[f.runtime_path] !== undefined
                ? enc.encode(overrides[f.runtime_path]!)
                : base.blobs.get(f.bundle_path)!,
            executable: f.executable,
            mime_type: f.mime_type ?? null,
            trust_state: f.trust_state,
            skill_name: f.skill_name ?? null,
            engram_slug: f.engram_slug ?? null,
          })),
          skipped: base.manifest.skipped,
          unrestorable: base.manifest.unrestorable,
        },
      });

    // (a) Local edit gets 409 on push (leaving an unpushed local snapshot in localStore), then a second web edit arrives
    {
      const root = makeTmp("arbory-p0-409-");
      const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
      const mockCloud = await startMockCloudServer({ strictParentCheck: true });
      loginWithToken({
        server: mockCloud.url,
        token: "ek_mach_p0_409",
        allowRemoteEdits: false,
        arboryHome,
      });
      await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

      const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
      const uid = pass1[0]!.agent_uid;
      const snap1Id = pass1[0]!.pushed_snapshot_id!;
      const store = new LocalSnapshotStore(join(arboryHome, "store"));
      const snap1Bundle = store.loadBundle(uid, snap1Id);

      // Concurrent local edit to SOUL.md hits 409 because web snap2 landed before push
      const localSoulEdit = "# Soul\nUnpushed local edit that hit 409.\n";
      writeFileSync(join(workspaceDir, "SOUL.md"), localSoulEdit);

      const snap2 = makeRemote(snap1Bundle, snap1Id, { "AGENTS.md": "# Agents\nWeb edit 1.\n" });
      // Simulate race: remote didn't have snap2 during fetch, or push directly fails 409 via CloudSyncClient
      // Commit an unpushed local snapshot and fail with 409 as happens when snap2 lands between fetch and push
      const adapter = new OpenClawAdapter({ stateDir });
      const agent = (await adapter.discover({ homeDir: dirname(arboryHome) }))[0]!;
      const localCol = await adapter.collect(agent);
      const unpushed409Bundle = buildBundle({
        agent_uid: uid,
        parent_snapshot_id: snap1Id,
        actor: { kind: "daemon" },
        collection: localCol,
      });
      store.commit(unpushed409Bundle);
      mockCloud.setRemoteLatest(uid, snap2);
      // Attempting to push unpushed409Bundle gets 409 from strictParentCheck server
      const push409 = await fetch(`${mockCloud.url}/api/v1/sync/snapshots`, {
        method: "POST",
        headers: { Authorization: "Bearer ek_mach_p0_409", "Content-Type": "application/json" },
        body: JSON.stringify({ manifest: unpushed409Bundle.manifest, host_id: "test" }),
      });
      expect(push409.status).toBe(409);

      // Second web edit snap3 (parent snap2, NOT in localStore!) edits SOUL.md
      const snap3 = makeRemote(snap2, snap2.manifest.snapshot_id, {
        "SOUL.md": "# Soul\nWeb edit 2 on SOUL.md.\n",
      });
      mockCloud.setRemoteLatest(uid, snap3);

      // Now daemon pulls with allowRemoteEdits: true -> MUST detect SOUL.md conflict against agreed snap1, NOT overwrite!
      const passPull = await reconcileDaemonOnce({
        stateDir,
        arboryHome,
        allowRemoteEdits: true,
        log: () => {},
        warn: () => {},
      });
      expect(passPull[0]!.remote_conflict).toBe(true);
      expect(passPull[0]!.remote_conflicts).toContain("SOUL.md");
      expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(localSoulEdit);
      // Repeated conflict pass must NOT create duplicate pre-write backups when nothing is mutated
      const snapCountBeforeRepeat = store.listSnapshots(uid).length;
      const passRepeat = await reconcileDaemonOnce({
        stateDir,
        arboryHome,
        allowRemoteEdits: true,
        log: () => {},
        warn: () => {},
      });
      expect(passRepeat[0]!.remote_conflict).toBe(true);
      expect(store.listSnapshots(uid).length).toBe(snapCountBeforeRepeat);
    }

    // (b) User runs `arbory snapshot` locally, then two web edits arrive between polls
    {
      const root = makeTmp("arbory-p0-manual-");
      const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
      const mockCloud = await startMockCloudServer({ strictParentCheck: true });
      loginWithToken({
        server: mockCloud.url,
        token: "ek_mach_p0_manual",
        allowRemoteEdits: true,
        arboryHome,
      });
      await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

      const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
      const uid = pass1[0]!.agent_uid;
      const snap1Id = pass1[0]!.pushed_snapshot_id!;
      const store = new LocalSnapshotStore(join(arboryHome, "store"));
      const snap1Bundle = store.loadBundle(uid, snap1Id);

      // User edits SOUL.md locally and runs `arbory snapshot` (never pushed!)
      const localManualSoul = "# Soul\nLocal manual snapshot edit.\n";
      writeFileSync(join(workspaceDir, "SOUL.md"), localManualSoul);
      const manualSnapRes = await runCli(["snapshot", "main", "--state-dir", stateDir, "-m", "manual"], arboryHome);
      expect(manualSnapRes.exitCode, manualSnapRes.stderr).toBe(0);

      // Two web edits arrive (snap2 -> snap3, neither parent in localStore)
      const snap2 = makeRemote(snap1Bundle, snap1Id, { "AGENTS.md": "# Agents\nWeb 2.\n" });
      const snap3 = makeRemote(snap2, snap2.manifest.snapshot_id, {
        "SOUL.md": "# Soul\nWeb 3 overwrite attempt.\n",
      });
      mockCloud.setRemoteLatest(uid, snap3);

      const passConflict = await reconcileDaemonOnce({
        stateDir,
        arboryHome,
        allowRemoteEdits: true,
        log: () => {},
        warn: () => {},
      });
      expect(passConflict[0]!.remote_conflict).toBe(true);
      expect(passConflict[0]!.remote_conflicts).toContain("SOUL.md");
      expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(localManualSoul);
    }

    // (c) Brand-new host with existing local files, manual `arbory snapshot`, and existing remote snapshot -> conflicts
    {
      const root = makeTmp("arbory-p0-brandnew-");
      const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
      const mockCloud = await startMockCloudServer({ strictParentCheck: true });
      loginWithToken({
        server: mockCloud.url,
        token: "ek_mach_p0_brandnew",
        allowRemoteEdits: true,
        arboryHome,
      });
      await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

      const localSoul = "# Soul\nBrand-new host local SOUL.md.\n";
      writeFileSync(join(workspaceDir, "SOUL.md"), localSoul);
      const manualSnapRes = await runCli(["snapshot", "main", "--state-dir", stateDir], arboryHome);
      expect(manualSnapRes.exitCode, manualSnapRes.stderr).toBe(0);

      const adapter = new OpenClawAdapter({ stateDir });
      const agent = (await adapter.discover({ homeDir: dirname(arboryHome) }))[0]!;
      const col = await adapter.collect(agent);
      const remoteSnap = buildBundle({
        agent_uid: agent.agent_uid,
        parent_snapshot_id: null,
        actor: { kind: "web", user_id: "web-other-host" },
        collection: {
          ...col,
          candidates: col.candidates.map((c) =>
            c.runtime_path === "SOUL.md" ? { ...c, bytes: enc.encode("# Soul\nRemote other-host soul.\n") } : c,
          ),
        },
      });
      mockCloud.setRemoteLatest(agent.agent_uid, remoteSnap);

      const passBrandNew = await reconcileDaemonOnce({
        stateDir,
        arboryHome,
        allowRemoteEdits: true,
        log: () => {},
        warn: () => {},
      });
      expect(passBrandNew[0]!.remote_conflict).toBe(true);
      expect(passBrandNew[0]!.remote_conflicts).toContain("SOUL.md");
      expect(readFileSync(join(workspaceDir, "SOUL.md"), "utf8")).toBe(localSoul);
    }
  });

  it("P1-1: avoids push loop when server clock is 5 minutes ahead of local clock", async () => {
    const root = makeTmp("arbory-p1-1-clock-");
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_p1_clock",
      allowRemoteEdits: true,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1Bundle = store.loadBundle(uid, snap1Id);
    const enc = new TextEncoder();

    // Server creates remote snap2 with created_at 5 minutes in the future!
    const futureIso = new Date(Date.now() + 5 * 60_000).toISOString();
    const snap2Base = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap1Id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: snap1Bundle.manifest.source,
        agent: snap1Bundle.manifest.agent,
        candidates: snap1Bundle.manifest.files.map((f) => ({
          bundle_path: f.bundle_path,
          runtime_path: f.runtime_path,
          slot: f.slot,
          bytes:
            f.runtime_path === "SOUL.md"
              ? enc.encode("# Soul\nServer future-clock edit.\n")
              : snap1Bundle.blobs.get(f.bundle_path)!,
          executable: f.executable,
          mime_type: f.mime_type ?? null,
          trust_state: f.trust_state,
          skill_name: f.skill_name ?? null,
          engram_slug: f.engram_slug ?? null,
        })),
        skipped: snap1Bundle.manifest.skipped,
        unrestorable: snap1Bundle.manifest.unrestorable,
      },
    });
    const snap2Future: BundlePayload = {
      manifest: { ...snap2Base.manifest, created_at: futureIso },
      blobs: snap2Base.blobs,
    };
    mockCloud.setRemoteLatest(uid, snap2Future);

    const passPull = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passPull[0]!.remote_applied).toEqual(["SOUL.md"]);
    expect(passPull[0]!.pushed_snapshot_id).toBeNull();

    // Now local edits AGENTS.md -> must push ONCE (snap3) and NOT loop on subsequent passes even though snap2.created_at > snap3.created_at
    writeFileSync(join(workspaceDir, "AGENTS.md"), "# Agent Rules\nLocal edit after future remote.\n");
    const pushCountBefore = mockCloud.pushedSnapshots.length;

    const passPush = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passPush[0]!.pushed_snapshot_id).toBeTruthy();
    expect(mockCloud.pushedSnapshots).toHaveLength(pushCountBefore + 1);

    for (let i = 0; i < 3; i++) {
      const idlePass = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
      expect(idlePass[0]!.pushed_snapshot_id).toBeNull();
      expect(idlePass[0]!.remote_conflict).toBe(false);
    }
    expect(mockCloud.pushedSnapshots).toHaveLength(pushCountBefore + 1);
  });

  it("P1-2: tracks agreed_file_shas across partial apply so A2 -> local A1 vs remote A3 detects conflict", async () => {
    const root = makeTmp("arbory-p1-2-");
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_p1_2",
      allowRemoteEdits: true,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    const agentsA1 = "# Agent Rules\nVersion A1.\n";
    const agentsA2 = "# Agent Rules\nVersion A2.\n";
    const agentsA3 = "# Agent Rules\nVersion A3.\n";
    writeFileSync(join(workspaceDir, "AGENTS.md"), agentsA1);

    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1Bundle = store.loadBundle(uid, snap1Id);
    const enc = new TextEncoder();

    const makeWithAgentsAndScript = (
      base: ReturnType<LocalSnapshotStore["loadBundle"]>,
      parentId: string,
      agentsText: string,
    ) =>
      buildBundle({
        agent_uid: uid,
        parent_snapshot_id: parentId,
        actor: { kind: "web", user_id: "web-1" },
        collection: {
          source: base.manifest.source,
          agent: base.manifest.agent,
          candidates: [
            ...base.manifest.files
              .filter((f) => f.runtime_path !== "skills/deploy/run.sh")
              .map((f) => ({
                bundle_path: f.bundle_path,
                runtime_path: f.runtime_path,
                slot: f.slot,
                bytes: f.runtime_path === "AGENTS.md" ? enc.encode(agentsText) : base.blobs.get(f.bundle_path)!,
                executable: f.executable,
                mime_type: f.mime_type ?? null,
                trust_state: f.trust_state,
                skill_name: f.skill_name ?? null,
                engram_slug: f.engram_slug ?? null,
              })),
            {
              bundle_path: "workspace/skills/deploy/run.sh",
              runtime_path: "skills/deploy/run.sh",
              slot: "skill",
              bytes: enc.encode("#!/bin/sh\necho deploy\n"),
              executable: true,
              trust_state: "trusted",
              skill_name: "deploy",
            },
          ],
          skipped: base.manifest.skipped,
          unrestorable: base.manifest.unrestorable,
        },
      });

    // Partial apply: AGENTS.md updates to A2 while skills/deploy/run.sh stays pending
    const snap2 = makeWithAgentsAndScript(snap1Bundle, snap1Id, agentsA2);
    mockCloud.setRemoteLatest(uid, snap2);
    const pass2 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass2[0]!.remote_applied).toEqual(["AGENTS.md"]);
    expect(pass2[0]!.remote_pending_approval).toEqual(["skills/deploy/run.sh"]);
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(agentsA2);

    // Now both sides diverge from A2: local reverts AGENTS.md to A1 while remote advances to A3
    writeFileSync(join(workspaceDir, "AGENTS.md"), agentsA1);
    const snap3 = makeWithAgentsAndScript(snap2, snap2.manifest.snapshot_id, agentsA3);
    mockCloud.setRemoteLatest(uid, snap3);

    const pass3 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(pass3[0]!.remote_conflict).toBe(true);
    expect(pass3[0]!.remote_conflicts).toContain("AGENTS.md");
    expect(readFileSync(join(workspaceDir, "AGENTS.md"), "utf8")).toBe(agentsA1);
  });

  it("P1-3 & P1-4: handles safe/script file removals on rollback, queues script deletion for apply --yes, and detects post-approval local script edits/deletes", async () => {
    const root = makeTmp("arbory-p1-3-4-");
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({
      server: mockCloud.url,
      token: "ek_mach_p1_3_4",
      allowRemoteEdits: true,
      arboryHome,
    });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);

    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1Bundle = store.loadBundle(uid, snap1Id);
    const enc = new TextEncoder();

    // 1. Remote snap2 adds safe BOOT.md + executable skills/deploy/run.sh
    const snap2 = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap1Id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: snap1Bundle.manifest.source,
        agent: snap1Bundle.manifest.agent,
        candidates: [
          ...snap1Bundle.manifest.files.map((f) => ({
            bundle_path: f.bundle_path,
            runtime_path: f.runtime_path,
            slot: f.slot,
            bytes: snap1Bundle.blobs.get(f.bundle_path)!,
            executable: f.executable,
            mime_type: f.mime_type ?? null,
            trust_state: f.trust_state,
            skill_name: f.skill_name ?? null,
            engram_slug: f.engram_slug ?? null,
          })),
          {
            bundle_path: "workspace/BOOT.md",
            runtime_path: "BOOT.md",
            slot: "instructions",
            bytes: enc.encode("# Boot\nAdded remotely.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/skills/deploy/run.sh",
            runtime_path: "skills/deploy/run.sh",
            slot: "skill",
            bytes: enc.encode("#!/bin/sh\necho v1\n"),
            executable: true,
            trust_state: "trusted",
            skill_name: "deploy",
          },
        ],
        skipped: snap1Bundle.manifest.skipped,
        unrestorable: snap1Bundle.manifest.unrestorable,
      },
    });
    mockCloud.setRemoteLatest(uid, snap2);

    const passPull2 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passPull2[0]!.remote_applied).toEqual(["BOOT.md"]);
    expect(passPull2[0]!.remote_pending_approval).toEqual(["skills/deploy/run.sh"]);

    // Approve run.sh with `runApply --yes`
    const applyApprove = await runApply({ agentSelector: "main", stateDir, yes: true, arboryHome });
    expect(applyApprove.mode).toBe("applied");
    const scriptPath = join(workspaceDir, "skills/deploy/run.sh");
    expect(existsSync(scriptPath)).toBe(true);
    expect(existsSync(join(workspaceDir, "BOOT.md"))).toBe(true);

    // P1-4: After run.sh is approved (pending_approval_paths empty), modify run.sh locally -> daemon detects and pushes!
    const modifiedScript = "#!/bin/sh\necho modified-locally\n";
    writeFileSync(scriptPath, modifiedScript, { mode: 0o700 });
    const passLocalScriptMod = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const snap3Id = passLocalScriptMod[0]!.pushed_snapshot_id!;
    expect(snap3Id).toBeTruthy();
    expect(passLocalScriptMod[0]!.host_status_reported?.status).toBe("in_sync");

    // Also test deleting an approved script locally -> daemon detects and pushes!
    rmSync(scriptPath);
    const passLocalScriptDel = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const snap4Id = passLocalScriptDel[0]!.pushed_snapshot_id!;
    expect(snap4Id).toBeTruthy();
    expect(mockCloud.getRemoteLatestManifest(uid)?.files.some((f) => f.runtime_path === "skills/deploy/run.sh")).toBe(false);

    // Re-add run.sh remotely (snap5) and approve again so we can test rollback removal
    const snap4Bundle = store.loadBundle(uid, snap4Id);
    const snap5 = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap4Id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: snap4Bundle.manifest.source,
        agent: snap4Bundle.manifest.agent,
        candidates: [
          ...snap4Bundle.manifest.files.map((f) => ({
            bundle_path: f.bundle_path,
            runtime_path: f.runtime_path,
            slot: f.slot,
            bytes: snap4Bundle.blobs.get(f.bundle_path)!,
            executable: f.executable,
            mime_type: f.mime_type ?? null,
            trust_state: f.trust_state,
            skill_name: f.skill_name ?? null,
            engram_slug: f.engram_slug ?? null,
          })),
          {
            bundle_path: "workspace/skills/deploy/run.sh",
            runtime_path: "skills/deploy/run.sh",
            slot: "skill",
            bytes: enc.encode("#!/bin/sh\necho v2\n"),
            executable: true,
            trust_state: "trusted",
            skill_name: "deploy",
          },
        ],
        skipped: snap4Bundle.manifest.skipped,
        unrestorable: snap4Bundle.manifest.unrestorable,
      },
    });
    mockCloud.setRemoteLatest(uid, snap5);
    await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    await runApply({ agentSelector: "main", stateDir, yes: true, arboryHome });
    expect(existsSync(scriptPath)).toBe(true);

    // P1-3: Cloud rolls back to snap1 (removing BOTH safe BOOT.md and executable skills/deploy/run.sh!)
    const snap6Rollback = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: snap5.manifest.snapshot_id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: snap1Bundle.manifest.source,
        agent: snap1Bundle.manifest.agent,
        candidates: snap1Bundle.manifest.files.map((f) => ({
          bundle_path: f.bundle_path,
          runtime_path: f.runtime_path,
          slot: f.slot,
          bytes: snap1Bundle.blobs.get(f.bundle_path)!,
          executable: f.executable,
          mime_type: f.mime_type ?? null,
          trust_state: f.trust_state,
          skill_name: f.skill_name ?? null,
          engram_slug: f.engram_slug ?? null,
        })),
        skipped: snap1Bundle.manifest.skipped,
        unrestorable: snap1Bundle.manifest.unrestorable,
      },
    });
    mockCloud.setRemoteLatest(uid, snap6Rollback);
    const pushesBeforeRollback = mockCloud.pushedSnapshots.length;

    // Daemon pass must delete safe BOOT.md cleanly, queue run.sh removal as pending_approval, NOT push run.sh back, and NOT report in_sync!
    const passRollback = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passRollback[0]!.remote_conflict).toBe(false);
    expect(passRollback[0]!.remote_applied).toEqual(["BOOT.md"]);
    expect(passRollback[0]!.remote_pending_approval).toEqual(["skills/deploy/run.sh"]);
    expect(passRollback[0]!.pushed_snapshot_id).toBeNull();
    expect(passRollback[0]!.host_status_reported?.status).toBe("pending_approval");
    expect(passRollback[0]!.host_status_reported?.pending_paths).toEqual(["skills/deploy/run.sh"]);
    expect(existsSync(join(workspaceDir, "BOOT.md"))).toBe(false);
    expect(existsSync(scriptPath)).toBe(true);
    expect(mockCloud.pushedSnapshots).toHaveLength(pushesBeforeRollback);

    // Idle pass while pending deletion must still NOT push run.sh back or report in_sync
    const passRollbackIdle = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passRollbackIdle[0]!.pushed_snapshot_id).toBeNull();
    expect(passRollbackIdle[0]!.host_status_reported?.status).toBe("pending_approval");
    expect(passRollbackIdle[0]!.host_status_reported?.pending_paths).toEqual(["skills/deploy/run.sh"]);

    // Preview shows delete action
    const previewOutcome = await runApply({ agentSelector: "main", stateDir, arboryHome });
    expect(previewOutcome.mode).toBe("preview");
    if (previewOutcome.mode !== "preview") throw new Error("Expected preview");
    expect(previewOutcome.preview.pending_local_approval).toEqual([
      expect.objectContaining({ runtime_path: "skills/deploy/run.sh", action: "delete", executable: true }),
    ]);

    // `runApply --yes` deletes run.sh from disk and transitions status to in_sync
    const applyRollback = await runApply({ agentSelector: "main", stateDir, yes: true, arboryHome });
    expect(applyRollback.mode).toBe("applied");
    if (applyRollback.mode !== "applied") throw new Error("Expected applied");
    expect(applyRollback.result.applied).toEqual(["skills/deploy/run.sh"]);
    expect(applyRollback.result.conflicts).toEqual([]);
    expect(applyRollback.host_status_reported?.status).toBe("in_sync");
    expect(existsSync(scriptPath)).toBe(false);

    // Subsequent daemon pass stays in_sync with zero pushes
    const passAfterApply = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(passAfterApply[0]!.pushed_snapshot_id).toBeNull();
    expect(passAfterApply[0]!.host_status_reported?.status).toBe("in_sync");
  });

  it("P1-5 & P2: hardens renderDaemonServiceConfig against injection/specifiers and loadCloudConfigFromHome against corrupt/invalid config", async () => {
    const root = makeTmp("arbory-p1-5-");
    const arboryHome = join(root, ".arbory");
    mkdirSync(arboryHome, { recursive: true });

    // Newline / control character injection rejected in user, stateDir, arboryHome, binPath, nodePath
    expect(() =>
      renderDaemonServiceConfig("linux", {
        scope: "system",
        user: "arbory\nExecStart=/bin/sh",
        binPath: "/usr/local/bin/arbory",
      }),
    ).toThrow(/control characters/i);
    expect(() =>
      renderDaemonServiceConfig("linux", {
        stateDir: "/var/lib/openclaw\nEnvironment=LD_PRELOAD=/tmp/evil.so",
        binPath: "/usr/local/bin/arbory",
      }),
    ).toThrow(/control characters/i);
    expect(() =>
      renderDaemonServiceConfig("linux", {
        arboryHome: "/var/lib/arbory\r\nExecStartPost=/bin/evil",
        binPath: "/usr/local/bin/arbory",
      }),
    ).toThrow(/control characters/i);
    expect(() =>
      renderDaemonServiceConfig("linux", {
        binPath: "/usr/local/bin/arbory\0",
      }),
    ).toThrow(/control characters/i);
    expect(() =>
      renderDaemonServiceConfig("linux", {
        nodePath: "/usr/bin/node\n",
      }),
    ).toThrow(/control characters/i);

    // Strict systemd user regex
    expect(() =>
      renderDaemonServiceConfig("linux", {
        scope: "system",
        user: "Bad User",
        binPath: "/usr/local/bin/arbory",
      }),
    ).toThrow(/Invalid service user/i);

    // Relative --bin-path rejected
    expect(() =>
      renderDaemonServiceConfig("linux", {
        binPath: "dist/bin.js",
      }),
    ).toThrow(/absolute path/i);
    const relCli = await runCli(["daemon-config", "--platform", "linux", "--bin-path", "./bin.js"], arboryHome);
    expect(relCli.exitCode).not.toBe(0);
    expect(relCli.stderr).toContain("absolute path");

    // % -> %% escaping in Environment= and ExecStart=, and $ -> $$ in ExecStart=
    const unit = renderDaemonServiceConfig("linux", {
      arboryHome: "/var/lib/arbory%h",
      stateDir: "/var/lib/openclaw$dir",
      binPath: "/opt/arbory%n/bin/arbory",
    });
    expect(unit).toContain("Environment=ARBORY_HOME=/var/lib/arbory%%h");
    expect(unit).toContain("Environment=OPENCLAW_STATE_DIR=/var/lib/openclaw$dir");
    expect(unit).toContain("ExecStart=/opt/arbory%%n/bin/arbory daemon --state-dir /var/lib/openclaw$$dir");

    expect(() => renderDaemonServiceConfig("linux", { binPath: "/opt/bin$1/arbory" }))
      .toThrow(/Invalid binPath.*\$/);
    expect(() => renderDaemonServiceConfig("linux", { nodePath: "/opt/node$1/bin/node" }))
      .toThrow(/Invalid nodePath.*\$/);

    // Corrupt cloud.json must NOT leak token fragment
    const leakedToken = "ek_mach_secret_fragment_99887766";
    writeFileSync(join(arboryHome, "cloud.json"), `{"machine_token":"${leakedToken}", broken`);
    await expect(startDaemon({ stateDir: root, arboryHome })).rejects.toThrow(
      "Corrupt cloud configuration file; re-run `arbory login`.",
    );
    try {
      await startDaemon({ stateDir: root, arboryHome });
    } catch (err) {
      expect((err as Error).message).not.toContain(leakedToken);
    }

    // Invalid server_url / non-http protocol fails fast
    writeFileSync(
      join(arboryHome, "cloud.json"),
      JSON.stringify({ server_url: "not-a-url", machine_token: "ek_mach_x", host_id: "h1" }),
    );
    await expect(startDaemon({ stateDir: root, arboryHome })).rejects.toThrow(/invalid server_url/i);

    writeFileSync(
      join(arboryHome, "cloud.json"),
      JSON.stringify({ server_url: "file:///etc/passwd", machine_token: "ek_mach_x", host_id: "h1" }),
    );
    await expect(startDaemon({ stateDir: root, arboryHome })).rejects.toThrow(/http or https/i);
  });
});

describe("names that the disk treats as one: from a conflict to a clean state, in the daemon pass (EP-8696)", () => {
  /** A disk that ignores case. The daemon of the released CLI asks the real disk; tests pass this. */
  const fold: DiskNameCheck = (_dir, names) => {
    const groups = new Map<string, string[]>();
    for (const name of names) groups.set(foldPath(name), [...(groups.get(foldPath(name)) ?? []), name]);
    return [...groups.values()];
  };

  async function setup(nameCheck: DiskNameCheck | null = fold) {
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({ server: mockCloud.url, token: "ek_mach_names", allowRemoteEdits: true, arboryHome });
    mkdirSync(join(workspaceDir, "memory"), { recursive: true });
    writeFileSync(join(workspaceDir, "memory", "Daily.md"), "# Daily\nwrote tests\n");
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);
    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const snap1 = store.loadBundle(uid, snap1Id);
    const enc = new TextEncoder();
    /** The copy in Arbory after a web edit: `edits` maps a name to its new text, or null to remove it. */
    const webCopy = (edits: Record<string, string | null>): BundlePayload => {
      const kept = snap1.manifest.files.filter((f) => !(f.runtime_path in edits));
      const candidates = [
        ...kept.map((f) => ({
          bundle_path: f.bundle_path,
          runtime_path: f.runtime_path,
          slot: f.slot,
          bytes: snap1.blobs.get(f.bundle_path)!,
          executable: f.executable,
          trust_state: f.trust_state,
          skill_name: f.skill_name ?? null,
          engram_slug: f.engram_slug ?? null,
        })),
        ...Object.entries(edits)
          .filter(([, text]) => text !== null)
          .map(([name, text]) => {
            const old =
              snap1.manifest.files.find((f) => f.runtime_path === name) ??
              snap1.manifest.files.find((f) => f.runtime_path.toLowerCase() === name.toLowerCase());
            return {
              bundle_path: `workspace/${name}`,
              runtime_path: name,
              slot: old?.slot ?? ("instructions" as const),
              bytes: enc.encode(text!),
              executable: false,
              trust_state: "trusted" as const,
              skill_name: null,
              engram_slug: null,
            };
          }),
      ];
      return buildBundle({
        agent_uid: uid,
        parent_snapshot_id: snap1Id,
        actor: { kind: "web", user_id: "web-1" },
        collection: { source: snap1.manifest.source, agent: snap1.manifest.agent, candidates, skipped: snap1.manifest.skipped, unrestorable: snap1.manifest.unrestorable },
      });
    };
    const logs: string[] = [];
    const pass = (request?: { replaceCopy?: boolean }, selector?: string) =>
      reconcileDaemonOnce(
        { stateDir, arboryHome, allowRemoteEdits: true, nameCheck: nameCheck ?? undefined, agentSelector: selector, interactive: false, log: (m) => logs.push(m), warn: (m) => logs.push(m) },
        undefined,
        request,
      );
    return { workspaceDir, arboryHome, mockCloud, uid, snap1Id, webCopy, pass, logs, enc };
  }

  it("1: two names in the copy in Arbory stay a conflict, and --replace-copy for this agent clears it", async () => {
    const t = await setup();
    const web = t.webCopy({ "memory/Notes.md": "upper\n", "memory/notes.md": "lower\n" });
    t.mockCloud.setRemoteLatest(t.uid, web);
    for (let i = 0; i < 2; i++) {
      const [r] = await t.pass();
      expect(r!.remote_conflict).toBe(true);
      expect([...r!.remote_conflicts].sort()).toEqual(["memory/Notes.md", "memory/notes.md"]);
      expect(r!.pushed_snapshot_id).toBeNull();
    }
    expect(t.mockCloud.getRemoteLatestManifest(t.uid)!.snapshot_id).toBe(web.manifest.snapshot_id);
    expect(existsSync(join(t.workspaceDir, "memory", "Notes.md"))).toBe(false);
    expect(t.logs.some((l) => /CONFLICT: .*run "arbory sync \S+ --replace-copy"/.test(l))).toBe(true);

    // What the note says: sync this agent with --replace-copy.
    const [fixed] = await t.pass({ replaceCopy: true }, t.uid);
    expect(fixed!.pushed_snapshot_id).not.toBeNull();
    const head = t.mockCloud.getRemoteLatestManifest(t.uid)!;
    expect(head.parent_snapshot_id).toBe(web.manifest.snapshot_id);
    expect(head.files.some((f) => f.runtime_path === "memory/Notes.md" || f.runtime_path === "memory/notes.md")).toBe(false);
    // The next daemon passes are clean and push nothing.
    for (let i = 0; i < 2; i++) {
      const [again] = await t.pass();
      expect(again!.remote_conflict).toBe(false);
      expect(again!.remote_conflicts).toEqual([]);
      expect(again!.pushed_snapshot_id).toBeNull();
    }
  });

  it("2: a rename by case in the copy in Arbory stays a conflict until the file here has the new name", async () => {
    const t = await setup();
    const web = t.webCopy({ "memory/Daily.md": null, "memory/daily.md": "# Daily\nwrote tests\n" });
    t.mockCloud.setRemoteLatest(t.uid, web);
    for (let i = 0; i < 2; i++) {
      const [r] = await t.pass();
      expect(r!.remote_conflict).toBe(true);
      expect([...r!.remote_conflicts].sort()).toEqual(["memory/Daily.md", "memory/daily.md"]);
    }
    expect(t.logs.some((l) => l.includes('rename "memory/Daily.md" to "memory/daily.md" on this computer'))).toBe(true);
    expect(existsSync(join(t.workspaceDir, "memory", "Daily.md"))).toBe(true);

    // What the note says: rename the file here.
    renameCase(join(t.workspaceDir, "memory", "Daily.md"), join(t.workspaceDir, "memory", "daily.md"));
    for (let i = 0; i < 2; i++) {
      const [r] = await t.pass();
      expect(r!.remote_conflict).toBe(false);
      expect(r!.remote_conflicts).toEqual([]);
    }
    expect(loadSyncState(t.arboryHome)[t.uid]?.last_applied_remote_snapshot_id).toBe(web.manifest.snapshot_id);
    expect(readFileSync(join(t.workspaceDir, "memory", "daily.md"), "utf8")).toBe("# Daily\nwrote tests\n");
  });

  it("3: a removal in the copy in Arbory of a file that is here under another case: deleting it clears the conflict", async () => {
    const t = await setup();
    renameCase(join(t.workspaceDir, "memory", "Daily.md"), join(t.workspaceDir, "memory", "daily.md"));
    // Nothing is pushed from here while the copy in Arbory is newer.
    t.mockCloud.setRemoteLatest(t.uid, t.webCopy({ "memory/Daily.md": null }));
    const [r] = await t.pass();
    expect(r!.remote_conflict).toBe(true);
    expect(r!.remote_conflicts).toEqual(["memory/Daily.md"]);
    expect(t.logs.some((l) => l.includes('To accept the removal, delete "memory/daily.md" on this computer'))).toBe(true);

    rmSync(join(t.workspaceDir, "memory", "daily.md"));
    for (let i = 0; i < 2; i++) {
      const [clean] = await t.pass();
      expect(clean!.remote_conflict).toBe(false);
      expect(clean!.remote_conflicts).toEqual([]);
    }
  });

  it("3: ... and --replace-copy keeps the file instead, with this computer's files as the newest copy", async () => {
    const t = await setup();
    renameCase(join(t.workspaceDir, "memory", "Daily.md"), join(t.workspaceDir, "memory", "daily.md"));
    const web = t.webCopy({ "memory/Daily.md": null });
    t.mockCloud.setRemoteLatest(t.uid, web);
    expect((await t.pass())[0]!.remote_conflict).toBe(true);

    const [fixed] = await t.pass({ replaceCopy: true }, t.uid);
    expect(fixed!.pushed_snapshot_id).not.toBeNull();
    const head = t.mockCloud.getRemoteLatestManifest(t.uid)!;
    expect(head.parent_snapshot_id).toBe(web.manifest.snapshot_id);
    expect(head.files.some((f) => f.runtime_path === "memory/daily.md")).toBe(true);
    const [again] = await t.pass();
    expect(again!.remote_conflict).toBe(false);
    expect(again!.pushed_snapshot_id).toBeNull();
    expect(existsSync(join(t.workspaceDir, "memory", "daily.md"))).toBe(true);
  });

  it("4: a new file in the copy in Arbory against a file here: renaming the file here clears the conflict, and both texts stay", async () => {
    const t = await setup();
    writeFileSync(join(t.workspaceDir, "memory", "notes.md"), "my notes\n");
    t.mockCloud.setRemoteLatest(t.uid, t.webCopy({ "memory/Notes.md": "their notes\n" }));
    for (let i = 0; i < 2; i++) {
      const [r] = await t.pass();
      expect(r!.remote_conflict).toBe(true);
      expect(r!.remote_conflicts).toEqual(["memory/Notes.md"]);
      expect(r!.pushed_snapshot_id).toBeNull();
    }
    expect(t.logs.some((l) => l.includes('rename "memory/notes.md" on this computer to a name that differs by more than upper and lower case'))).toBe(true);

    renameSync(join(t.workspaceDir, "memory", "notes.md"), join(t.workspaceDir, "memory", "notes-mine.md"));
    // No conflict is left. A memory file from the web waits for `arbory apply`, as any other does.
    for (let i = 0; i < 2; i++) {
      const [clean] = await t.pass();
      expect(clean!.remote_conflict).toBe(false);
      expect(clean!.remote_conflicts).toEqual([]);
      expect(clean!.remote_pending_approval).toEqual(["memory/Notes.md"]);
    }
    expect(readFileSync(join(t.workspaceDir, "memory", "notes-mine.md"), "utf8")).toBe("my notes\n");
  });

  it("5: a file that was agreed and is renamed here by case: renaming it back clears the conflict", async () => {
    const t = await setup();
    renameCase(join(t.workspaceDir, "memory", "Daily.md"), join(t.workspaceDir, "memory", "daily.md"));
    t.mockCloud.setRemoteLatest(t.uid, t.webCopy({ "memory/Daily.md": "# Daily\nedited on the web\n" }));
    const [r] = await t.pass();
    expect(r!.remote_conflict).toBe(true);
    expect(r!.remote_conflicts).toEqual(["memory/Daily.md"]);
    expect(t.logs.some((l) => l.includes('rename "memory/daily.md" back to "memory/Daily.md" on this computer'))).toBe(true);

    renameCase(join(t.workspaceDir, "memory", "daily.md"), join(t.workspaceDir, "memory", "Daily.md"));
    for (let i = 0; i < 2; i++) {
      const [clean] = await t.pass();
      expect(clean!.remote_conflict).toBe(false);
      expect(clean!.remote_conflicts).toEqual([]);
      expect(clean!.remote_pending_approval).toEqual(["memory/Daily.md"]);
    }
    expect(readFileSync(join(t.workspaceDir, "memory", "Daily.md"), "utf8")).toBe("# Daily\nwrote tests\n");
  });

  it("6: a file that waits for approval and is renamed here by case: renaming it back clears the conflict", async () => {
    const t = await setup();
    t.mockCloud.setRemoteLatest(t.uid, t.webCopy({ "memory/Daily.md": "# Daily\nedited on the web\n" }));
    const [waiting] = await t.pass();
    expect(waiting!.remote_conflict).toBe(false);
    expect(waiting!.remote_pending_approval).toEqual(["memory/Daily.md"]);

    renameCase(join(t.workspaceDir, "memory", "Daily.md"), join(t.workspaceDir, "memory", "daily.md"));
    const [r] = await t.pass();
    expect(r!.remote_conflict).toBe(true);
    expect(r!.remote_conflicts).toEqual(["memory/Daily.md"]);
    expect(
      t.logs.some((l) =>
        l.includes('"memory/Daily.md" is waiting for your approval. This disk has it as "memory/daily.md", and the disk treats the two names as one file. To go on, rename "memory/daily.md" back to "memory/Daily.md" on this computer, and then pull again (with arbory sync or arbory apply).'),
      ),
    ).toBe(true);

    renameCase(join(t.workspaceDir, "memory", "daily.md"), join(t.workspaceDir, "memory", "Daily.md"));
    const [clean] = await t.pass();
    expect(clean!.remote_conflict).toBe(false);
    expect(clean!.remote_conflicts).toEqual([]);
    expect(clean!.remote_pending_approval).toEqual(["memory/Daily.md"]);
  });

  describe("the daemon pass on the real disk, with no test check (the released behaviour, EP-8696)", () => {
    const SAME = "# Soul\nCalm and precise.\n";
    const SKILL = "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n";
    interface Case {
      name: string;
      edits: Record<string, string | null>;
      renamedHere?: boolean;
    }
    const CASES: Case[] = [
      { name: "rename by case, same text", edits: { "SOUL.md": null, "soul.md": SAME } },
      { name: "rename by case, new text", edits: { "SOUL.md": null, "soul.md": "# Soul\nnew\n" } },
      { name: "both names, one with the old text", edits: { "SOUL.md": SAME, "soul.md": "# Soul\nlower\n" } },
      { name: "both names, new texts", edits: { "SOUL.md": "# Soul\nupper\n", "soul.md": "# Soul\nlower\n" } },
      { name: "rename by case, renamed here too", edits: { "SOUL.md": null, "soul.md": SAME }, renamedHere: true },
      { name: "edit of the old name, renamed here", edits: { "SOUL.md": "# Soul\nnew\n" }, renamedHere: true },
      { name: "removal, renamed here", edits: { "SOUL.md": null }, renamedHere: true },
      { name: "folder renamed by case", edits: { "skills/deploy/SKILL.md": null, "Skills/deploy/SKILL.md": SKILL } },
    ];
    const filesOf = (ws: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const walk = (dir: string, prefix: string) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) walk(join(dir, e.name), `${prefix}${e.name}/`);
          else out[`${prefix}${e.name}`] = readFileSync(join(dir, e.name), "utf8");
        }
      };
      walk(ws, "");
      return out;
    };
    // A disk that tells case apart: what the code did before names were checked (compared with origin/main).
    const EXPECTED_APART: Record<string, unknown> = {
        "both names, new texts": {
          "remote_conflict": false,
          "remote_conflicts": [],
          "remote_applied": [
            "SOUL.md"
          ],
          "remote_pending_approval": [
            "soul.md"
          ],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "SOUL.md": "# Soul\nupper\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        },
        "both names, one with the old text": {
          "remote_conflict": false,
          "remote_conflicts": [],
          "remote_applied": [],
          "remote_pending_approval": [
            "soul.md"
          ],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "SOUL.md": "# Soul\nCalm and precise.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        },
        "edit of the old name, renamed here": {
          "remote_conflict": true,
          "remote_conflicts": [
            "SOUL.md"
          ],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n",
            "soul.md": "# Soul\nCalm and precise.\n"
          }
        },
        "folder renamed by case": {
          "remote_conflict": false,
          "remote_conflicts": [],
          "remote_applied": [
            "Skills/deploy/SKILL.md",
            "skills/deploy/SKILL.md"
          ],
          "remote_pending_approval": [],
          "pushed": true,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "SOUL.md": "# Soul\nCalm and precise.\n",
            "Skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n"
          }
        },
        "removal, renamed here": {
          "remote_conflict": false,
          "remote_conflicts": [],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": true,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n",
            "soul.md": "# Soul\nCalm and precise.\n"
          }
        },
        "rename by case, new text": {
          "remote_conflict": false,
          "remote_conflicts": [],
          "remote_applied": [
            "SOUL.md"
          ],
          "remote_pending_approval": [
            "soul.md"
          ],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        },
        "rename by case, renamed here too": {
          "remote_conflict": false,
          "remote_conflicts": [],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": true,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n",
            "soul.md": "# Soul\nCalm and precise.\n"
          }
        },
        "rename by case, same text": {
          "remote_conflict": false,
          "remote_conflicts": [],
          "remote_applied": [
            "SOUL.md"
          ],
          "remote_pending_approval": [
            "soul.md"
          ],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        }
      };
    // A disk that ignores case: nothing is written or deleted.
    const EXPECTED_IGNORES: Record<string, unknown> = {
        "both names, new texts": {
          "remote_conflict": true,
          "remote_conflicts": [
            "SOUL.md",
            "soul.md"
          ],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "SOUL.md": "# Soul\nCalm and precise.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        },
        "both names, one with the old text": {
          "remote_conflict": true,
          "remote_conflicts": [
            "SOUL.md",
            "soul.md"
          ],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "SOUL.md": "# Soul\nCalm and precise.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        },
        "edit of the old name, renamed here": {
          "remote_conflict": true,
          "remote_conflicts": [
            "SOUL.md"
          ],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n",
            "soul.md": "# Soul\nCalm and precise.\n"
          }
        },
        "folder renamed by case": {
          "remote_conflict": true,
          "remote_conflicts": [
            "Skills/deploy/SKILL.md",
            "skills/deploy/SKILL.md"
          ],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "SOUL.md": "# Soul\nCalm and precise.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        },
        "removal, renamed here": {
          "remote_conflict": true,
          "remote_conflicts": [
            "SOUL.md"
          ],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n",
            "soul.md": "# Soul\nCalm and precise.\n"
          }
        },
        "rename by case, new text": {
          "remote_conflict": true,
          "remote_conflicts": [
            "SOUL.md",
            "soul.md"
          ],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "SOUL.md": "# Soul\nCalm and precise.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        },
        "rename by case, renamed here too": {
          "remote_conflict": false,
          "remote_conflicts": [],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": true,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n",
            "soul.md": "# Soul\nCalm and precise.\n"
          }
        },
        "rename by case, same text": {
          "remote_conflict": true,
          "remote_conflicts": [
            "SOUL.md",
            "soul.md"
          ],
          "remote_applied": [],
          "remote_pending_approval": [],
          "pushed": false,
          "disk": {
            "AGENTS.md": "# Agent Rules\nAlways test thoroughly.\n",
            "IDENTITY.md": "- Name: Atlas\n- Emoji: compass\n",
            "MEMORY.md": "- Prefers TypeScript.\n",
            "SOUL.md": "# Soul\nCalm and precise.\n",
            "memory/Daily.md": "# Daily\nwrote tests\n",
            "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy helper\n---\nCheck staging first.\n"
          }
        }
      };

    for (const c of CASES) {
      it(`one pass, ${c.name}`, async () => {
        const t = await setup(null);
        if (c.renamedHere) renameCase(join(t.workspaceDir, "SOUL.md"), join(t.workspaceDir, "soul.md"));
        const before = filesOf(t.workspaceDir);
        t.mockCloud.setRemoteLatest(t.uid, t.webCopy(c.edits));
        const [r] = await t.pass();
        const got = {
          remote_conflict: r!.remote_conflict,
          remote_conflicts: [...r!.remote_conflicts].sort(),
          remote_applied: [...r!.remote_applied].sort(),
          remote_pending_approval: [...r!.remote_pending_approval].sort(),
          pushed: r!.pushed_snapshot_id !== null,
          disk: filesOf(t.workspaceDir),
        };
        if (!DISK_TELLS_CASE_APART) {
          // Nothing is written or deleted, and every text stays.
          expect(got.disk).toEqual(before);
          expect(got.remote_applied).toEqual([]);
        }
        expect(got).toEqual((DISK_TELLS_CASE_APART ? EXPECTED_APART : EXPECTED_IGNORES)[c.name]);
      });
    }
  });
});

describe("links between two names of the workspace: a daemon pass is as before names were checked (EP-8696)", () => {
  // The expected results were taken from the code before names were checked (before EP-8696) and are not improved.
  const SCENARIOS: Record<string, Record<string, string | null>> = {
    unchanged: {},
    "AGENTS.md edited": { "AGENTS.md": "# Rules v2\n" },
    "SOUL.md edited": { "SOUL.md": "# Soul v2\n" },
    "SOUL.md removed": { "SOUL.md": null },
    "AGENTS.md removed": { "AGENTS.md": null },
  };
  const EXPECTED: Record<string, unknown> = {
    "hardlink|AGENTS.md edited": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [
        "AGENTS.md"
      ],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": "# Rules v2\n",
      "soul": "# Agent Rules\nAlways test thoroughly.\n"
    },
    "hardlink|AGENTS.md removed": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [
        "AGENTS.md"
      ],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": null,
      "soul": "# Agent Rules\nAlways test thoroughly.\n"
    },
    "hardlink|SOUL.md edited": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [
        "SOUL.md"
      ],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": "# Agent Rules\nAlways test thoroughly.\n",
      "soul": "# Soul v2\n"
    },
    "hardlink|SOUL.md removed": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [
        "SOUL.md"
      ],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": "# Agent Rules\nAlways test thoroughly.\n",
      "soul": null
    },
    "hardlink|unchanged": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": "# Agent Rules\nAlways test thoroughly.\n",
      "soul": "# Agent Rules\nAlways test thoroughly.\n"
    },
    "symlink|AGENTS.md edited": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [
        "AGENTS.md"
      ],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": "# Rules v2\n",
      "soul": "# Rules v2\n"
    },
    "symlink|AGENTS.md removed": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [
        "AGENTS.md"
      ],
      "remote_pending_approval": [],
      "pushed": true,
      "agents": null,
      "soul": "dangling"
    },
    "symlink|SOUL.md edited": {
      "remote_conflict": true,
      "remote_conflicts": [
        "SOUL.md"
      ],
      "remote_applied": [],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": "# Agent Rules\nAlways test thoroughly.\n",
      "soul": "# Agent Rules\nAlways test thoroughly.\n"
    },
    "symlink|SOUL.md removed": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": "# Agent Rules\nAlways test thoroughly.\n",
      "soul": "# Agent Rules\nAlways test thoroughly.\n"
    },
    "symlink|unchanged": {
      "remote_conflict": false,
      "remote_conflicts": [],
      "remote_applied": [],
      "remote_pending_approval": [],
      "pushed": false,
      "agents": "# Agent Rules\nAlways test thoroughly.\n",
      "soul": "# Agent Rules\nAlways test thoroughly.\n"
    }
  };

  async function observe(kind: "hardlink" | "symlink", name: string) {
    const edits = SCENARIOS[name]!;
    const root = makeTmp();
    const { stateDir, workspaceDir, arboryHome } = createOpenClawFixture(root);
    rmSync(join(workspaceDir, "SOUL.md"));
    if (kind === "hardlink") linkSync(join(workspaceDir, "AGENTS.md"), join(workspaceDir, "SOUL.md"));
    else symlinkSync("AGENTS.md", join(workspaceDir, "SOUL.md"));
    const mockCloud = await startMockCloudServer({ strictParentCheck: true });
    loginWithToken({ server: mockCloud.url, token: "ek_mach_links", allowRemoteEdits: true, arboryHome });
    await acceptOpenClawFixture(mockCloud, stateDir, arboryHome);
    const pass1 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = pass1[0]!.agent_uid;
    const snap1Id = pass1[0]!.pushed_snapshot_id!;
    const snap1 = new LocalSnapshotStore(join(arboryHome, "store")).loadBundle(uid, snap1Id);
    const enc = new TextEncoder();
    const kept = snap1.manifest.files.filter((f) => !(f.runtime_path in edits));
    const candidates = [
      ...kept.map((f) => ({ bundle_path: f.bundle_path, runtime_path: f.runtime_path, slot: f.slot, bytes: snap1.blobs.get(f.bundle_path)!, executable: f.executable, trust_state: f.trust_state, skill_name: f.skill_name ?? null, engram_slug: f.engram_slug ?? null })),
      ...Object.entries(edits)
        .filter(([, text]) => text !== null)
        .map(([path, text]) => {
          const old = snap1.manifest.files.find((f) => f.runtime_path === path);
          return { bundle_path: `workspace/${path}`, runtime_path: path, slot: old?.slot ?? ("instructions" as const), bytes: enc.encode(text!), executable: false, trust_state: "trusted" as const, skill_name: null, engram_slug: null };
        }),
    ];
    mockCloud.setRemoteLatest(
      uid,
      buildBundle({
        agent_uid: uid,
        parent_snapshot_id: snap1Id,
        actor: { kind: "web", user_id: "web-1" },
        collection: { source: snap1.manifest.source, agent: snap1.manifest.agent, candidates, skipped: snap1.manifest.skipped, unrestorable: snap1.manifest.unrestorable },
      }),
    );
    const [r] = await reconcileDaemonOnce({ stateDir, arboryHome, allowRemoteEdits: true, log: () => {}, warn: () => {} });
    const text = (f: string) => {
      try {
        lstatSync(join(workspaceDir, f));
      } catch {
        return null;
      }
      return existsSync(join(workspaceDir, f)) ? readFileSync(join(workspaceDir, f), "utf8") : "dangling";
    };
    return {
      remote_conflict: r!.remote_conflict,
      remote_conflicts: [...r!.remote_conflicts].sort(),
      remote_applied: [...r!.remote_applied].sort(),
      remote_pending_approval: [...r!.remote_pending_approval].sort(),
      pushed: r!.pushed_snapshot_id !== null,
      agents: text("AGENTS.md"),
      soul: text("SOUL.md"),
    };
  }

  for (const kind of ["hardlink", "symlink"] as const) {
    for (const name of Object.keys(SCENARIOS)) {
      it(`${kind}, ${name}`, async () => {
        const got = await observe(kind, name);
        if (process.env.DUMP_LINKS) {
          const { appendFileSync } = await import("node:fs");
          appendFileSync(process.env.DUMP_LINKS, `${JSON.stringify([`${kind}|${name}`, got])}\n`);
          return;
        }
        expect(got).toEqual(EXPECTED[`${kind}|${name}`]);
      });
    }
  }
});
