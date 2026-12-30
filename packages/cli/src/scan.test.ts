import { AgentIdentityRegistry, buildBundle, LocalSnapshotStore, type BundleManifest, type DiscoveredAgent } from "@arbory/core";
import {
  formatUnmatchedOpenBotExportNote,
  OPENBOT_STAGE_B_APPLY_ERROR,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  OpenBotAdapter,
} from "@arbory/adapter-openbot";
import { zipSync } from "fflate";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NOT_ACCEPTED_MESSAGE,
  applyRemoteSnapshotSafely,
  CloudSyncClient,
  loadArboryConfig,
  loginWithToken,
  runScan,
  sanitizeDisplayName,
  startDaemon,
  syncAgentWithApprovalGate,
} from "./index.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");

const tmpDirs: string[] = [];
const openServers: Server[] = [];

function makeTmp(prefix = "arbory-scan-test-"): string {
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
    const dir = tmpDirs.pop()!;
    for (const base of [dir, join(dir, "home")]) {
      try {
        chmodSync(join(base, "Library", "Application Support", "OpenBot"), 0o700);
      } catch {
        // ignore
      }
      try {
        chmodSync(join(base, "Library", "Application Support", "OpenBot", "agent-api-keys", "x"), 0o600);
      } catch {
        // ignore
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runCli(
  args: string[],
  envOverrides: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN_PATH, ...args], {
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: "",
        OPENCLAW_WORKSPACE_DIR: "",
        OPENCLAW_CONFIG_PATH: "",
        OPENCLAW_PROFILE: "",
        OPENBOT_AGENTS_ROOT: "",
        OPENBOT_DATA_DIR: "",
        BUZZ_HOME: "",
        ...envOverrides,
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

interface RecordedRequest {
  method: string;
  pathname: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  jsonBody: unknown;
}

async function startRecordingScanServer(opts?: {
  webUrl?: string;
  initialDecision?: "pending" | "accepted" | "declined";
  rejectBlobs403?: boolean;
}) {
  const requests: RecordedRequest[] = [];
  const decisions = new Map<string, "pending" | "accepted" | "declined">();
  const stateUpdates: Array<{ agentUid: string; body: Record<string, unknown> }> = [];
  const blobs = new Map<string, Buffer>();
  const latestByAgent = new Map<string, { manifest: BundleManifest; blobs: Record<string, string> }>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    const rawBuf = Buffer.concat(chunks);
    const rawBody = rawBuf.toString("utf8");
    let jsonBody: unknown = undefined;
    if (rawBody && req.headers["content-type"]?.includes("application/json")) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        jsonBody = undefined;
      }
    }

    requests.push({
      method: req.method ?? "GET",
      pathname: url.pathname,
      headers: req.headers,
      rawBody,
      jsonBody,
    });

    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "POST" && url.pathname === "/api/v1/machine/scan") {
      const payload = jsonBody as { agents: Array<{ agent_uid: string }> };
      const discoveries = (payload.agents ?? []).map((a) => {
        if (!decisions.has(a.agent_uid)) {
          decisions.set(a.agent_uid, opts?.initialDecision ?? "pending");
        }
        return {
          agent_uid: a.agent_uid,
          decision: decisions.get(a.agent_uid)!,
          sync_state: "none",
        };
      });
      send(200, {
        discoveries,
        ...(opts?.webUrl !== undefined ? { web_url: opts.webUrl } : {}),
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/machine/decisions") {
      send(200, {
        decisions: [...decisions.entries()].map(([agent_uid, decision]) => ({
          agent_uid,
          decision,
          decided_at: decision === "pending" ? null : new Date().toISOString(),
        })),
      });
      return;
    }

    const stateMatch = /^\/api\/v1\/machine\/discoveries\/([^/]+)\/state$/.exec(url.pathname);
    if (req.method === "POST" && stateMatch) {
      const uid = decodeURIComponent(stateMatch[1]!);
      stateUpdates.push({ agentUid: uid, body: (jsonBody ?? {}) as Record<string, unknown> });
      send(200, { ok: true });
      return;
    }

    const latestMatch = /^\/api\/v1\/sync\/agents\/([^/]+)\/latest$/.exec(url.pathname);
    if (req.method === "GET" && latestMatch) {
      const uid = decodeURIComponent(latestMatch[1]!);
      const found = latestByAgent.get(uid);
      if (!found) {
        send(404, { error: "not_found" });
        return;
      }
      send(200, found);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/sync/blobs/check") {
      if (opts?.rejectBlobs403) {
        send(403, { error: "agent_not_accepted", message: AGENT_NOT_ACCEPTED_MESSAGE });
        return;
      }
      const { digests } = jsonBody as { digests: string[] };
      send(200, { missing: digests.filter((d) => !blobs.has(d)) });
      return;
    }

    const putBlob = /^\/api\/v1\/sync\/blobs\/([0-9a-f]{64})$/.exec(url.pathname);
    if (req.method === "PUT" && putBlob) {
      if (opts?.rejectBlobs403) {
        send(403, { error: "agent_not_accepted", message: AGENT_NOT_ACCEPTED_MESSAGE });
        return;
      }
      blobs.set(putBlob[1]!, rawBuf);
      send(201, { stored: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/sync/snapshots") {
      if (opts?.rejectBlobs403) {
        send(403, { error: "agent_not_accepted", message: AGENT_NOT_ACCEPTED_MESSAGE });
        return;
      }
      const payload = jsonBody as { manifest: BundleManifest };
      const encodedBlobs: Record<string, string> = {};
      for (const f of payload.manifest.files) {
        const b = blobs.get(f.sha256);
        if (b) encodedBlobs[f.bundle_path] = b.toString("base64");
      }
      latestByAgent.set(payload.manifest.agent_uid, { manifest: payload.manifest, blobs: encodedBlobs });
      send(201, { snapshot_id: payload.manifest.snapshot_id });
      return;
    }

    if (req.method === "POST" && /^\/api\/v1\/agents\/[^/]+\/host-status$/.test(url.pathname)) {
      send(200, { ok: true });
      return;
    }

    send(404, { error: "unhandled" });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  openServers.push(server);
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    decisions,
    stateUpdates,
    blobs,
    latestByAgent,
    setDecision: (uid: string, decision: "pending" | "accepted" | "declined") => {
      decisions.set(uid, decision);
    },
  };
}

function buildMixedHomeFixture(root: string) {
  const homeDir = join(root, "home");
  const arboryHome = join(root, "arbory-home");
  mkdirSync(arboryHome, { recursive: true });

  // 2 OpenClaw agents in ~/.openclaw
  const openclawDir = join(homeDir, ".openclaw");
  const ocWs1 = join(openclawDir, "workspace-alpha");
  const ocWs2 = join(openclawDir, "workspace-beta");
  mkdirSync(join(ocWs1, "memory"), { recursive: true });
  mkdirSync(join(ocWs2, "skills", "lint"), { recursive: true });
  writeFileSync(
    join(openclawDir, "openclaw.json"),
    JSON.stringify({
      agents: {
        entries: {
          alpha: { name: "Alpha Claw", workspace: ocWs1 },
          beta: { name: "Beta Claw", workspace: ocWs2 },
        },
      },
    }),
  );
  writeFileSync(join(ocWs1, "AGENTS.md"), "# Alpha Rules\nOPENCLAW_ALPHA_CONTENT\n");
  writeFileSync(join(ocWs1, "memory", "2026-12-22.md"), "- Alpha daily note.\n");
  writeFileSync(join(ocWs2, "SOUL.md"), "# Beta Soul\nOPENCLAW_BETA_CONTENT\n");
  writeFileSync(
    join(ocWs2, "skills", "lint", "SKILL.md"),
    "---\nname: lint\ndescription: Lint\n---\nLint code.\n",
  );

  // 3 OpenBot agents in ~/OpenBot/Agents/agent-<uuid> + Shared/ + Downloads/
  const openbotRoot = join(homeDir, "OpenBot");
  const obUuid1 = "11111111-2222-4333-8444-555555555555";
  const obUuid2 = "22222222-3333-4444-8555-666666666666";
  const obUuid3 = "33333333-4444-4555-8666-777777777777";
  const obWs1 = join(openbotRoot, "Agents", `agent-${obUuid1}`);
  const obWs2 = join(openbotRoot, "Agents", `agent-${obUuid2}`);
  const obWs3 = join(openbotRoot, "Agents", `agent-${obUuid3}`);
  mkdirSync(join(openbotRoot, "Shared"), { recursive: true });
  mkdirSync(join(openbotRoot, "Downloads"), { recursive: true });
  writeFileSync(join(openbotRoot, "Shared", "shared-doc.md"), "not an agent");
  writeFileSync(join(openbotRoot, "Downloads", "file.zip"), "not an agent");

  // Agent 1: full layout with excluded dirs/files + outside symlink
  const outsideDir = join(root, "outside");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "outside-secret.md"), "OUTSIDE_SYMLINK_LEAK_CONTENT\n");

  mkdirSync(join(obWs1, ".secrets"), { recursive: true });
  mkdirSync(join(obWs1, "tmp"), { recursive: true });
  mkdirSync(join(obWs1, "browser-screenshots"), { recursive: true });
  mkdirSync(join(obWs1, "scripts"), { recursive: true });
  mkdirSync(join(obWs1, ".openbot"), { recursive: true });
  mkdirSync(join(obWs1, ".agents", "skills", "foo"), { recursive: true });
  mkdirSync(join(obWs1, ".agents", "skills", "nested-repo", ".git"), { recursive: true });
  mkdirSync(join(obWs1, ".claude", "skills", "bar"), { recursive: true });

  const secretInDotSecrets = ["sk-ant-", "api03-", "SyntheticDotSecrets9876543210abcdef"].join("");
  writeFileSync(join(obWs1, "AGENTS.md"), "# OB1 Rules\nOPENBOT_OB1_RULES_CONTENT\n");
  writeFileSync(join(obWs1, "CLAUDE.md"), "# OB1 Claude\nOPENBOT_OB1_CLAUDE_CONTENT\n");
  writeFileSync(join(obWs1, "MEMORY.md"), "- OB1 memory line.\n");
  writeFileSync(join(obWs1, "AGENTS.md.bak-1"), "OB1_BACKUP_NEVER_SEND");
  writeFileSync(join(obWs1, ".secrets", "token.txt"), `API_KEY=${secretInDotSecrets}\n`);
  writeFileSync(join(obWs1, "tmp", "scratch.txt"), "OB1_TMP_NEVER_SEND");
  writeFileSync(join(obWs1, "browser-screenshots", "x.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]));
  writeFileSync(join(obWs1, "scripts", "run.sh"), "#!/bin/sh\necho never\n");
  writeFileSync(join(obWs1, ".openbot", "skills-lock.json"), '{"lock":true}\n');
  writeFileSync(join(obWs1, ".agents", "skills", "foo", "SKILL.md"), "---\nname: foo\ndescription: Foo\n---\nOPENBOT_FOO_SKILL\n");
  writeFileSync(join(obWs1, ".agents", "skills", "nested-repo", "SKILL.md"), "NESTED_GIT_SKILL_NEVER_SEND");
  writeFileSync(join(obWs1, ".claude", "skills", "bar", "SKILL.md"), "---\nname: bar\ndescription: Bar\n---\nOPENBOT_BAR_SKILL\n");
  symlinkSync(join(outsideDir, "outside-secret.md"), join(obWs1, ".claude", "skills", "bar", "escape.md"));

  // Agent 2 & 3
  mkdirSync(join(obWs2, "memory"), { recursive: true });
  writeFileSync(join(obWs2, "AGENTS.md"), "# OB2 Rules\n");
  writeFileSync(join(obWs2, "memory", "2026-12-22.md"), "OB2 daily\n");
  mkdirSync(obWs3, { recursive: true });
  writeFileSync(join(obWs3, "AGENTS.md"), "# OB3 Rules\n");

  // Unreadable OpenBot app data that must NEVER be opened
  const appDataDir = join(homeDir, "Library", "Application Support", "OpenBot");
  mkdirSync(join(appDataDir, "agent-api-keys"), { recursive: true });
  const appKeyFile = join(appDataDir, "agent-api-keys", "x");
  writeFileSync(appKeyFile, "UNREADABLE_APP_DATA_KEY");
  chmodSync(appKeyFile, 0o000);
  chmodSync(appDataDir, 0o000);

  return {
    homeDir,
    arboryHome,
    openclawDir,
    openbotRoot,
    obUuid1,
    obUuid2,
    obUuid3,
    obWs1,
    secretInDotSecrets,
    appKeyFile,
  };
}

describe("Scan protocol, acceptance enforcement, mixed runtime discovery & OpenBot Stage A safety", () => {
  it("discovers mixed home (2 OpenClaw + 3 OpenBot) and supports id, uid, and runtime-prefixed selectors", async () => {
    const root = makeTmp();
    const fx = buildMixedHomeFixture(root);

    const res = await runCli(["discover"], { HOME: fx.homeDir, ARBORY_HOME: fx.arboryHome });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain("Alpha Claw (openclaw:alpha)");
    expect(res.stdout).toContain("Beta Claw (openclaw:beta)");
    expect(res.stdout).toContain(`OpenBot agent 11111111 (openbot:agent-${fx.obUuid1})`);
    expect(res.stdout).toContain(`OpenBot agent 22222222 (openbot:agent-${fx.obUuid2})`);
    expect(res.stdout).toContain(`OpenBot agent 33333333 (openbot:agent-${fx.obUuid3})`);
    expect(res.stdout).not.toContain("Shared");
    expect(res.stdout).not.toContain("Downloads");

    const jsonRes = await runCli(["discover", "--json"], { HOME: fx.homeDir, ARBORY_HOME: fx.arboryHome });
    expect(jsonRes.exitCode, jsonRes.stderr).toBe(0);
    const list = JSON.parse(jsonRes.stdout) as DiscoveredAgent[];
    expect(list).toHaveLength(5);
    expect(list.filter((a) => a.runtime === "openclaw")).toHaveLength(2);
    expect(list.filter((a) => a.runtime === "openbot")).toHaveLength(3);

    // Selectors: openbot:<id>, openclaw:<id>, uid, plain id
    const ob1 = list.find((a) => a.runtime_agent_id === `agent-${fx.obUuid1}`)!;
    const inspPrefixed = await runCli(["inspect", `openbot:agent-${fx.obUuid1}`], {
      HOME: fx.homeDir,
      ARBORY_HOME: fx.arboryHome,
    });
    expect(inspPrefixed.exitCode, inspPrefixed.stderr).toBe(0);
    expect(inspPrefixed.stdout).toContain("AGENTS.md");
    expect(inspPrefixed.stdout).toContain(".agents/skills/foo/SKILL.md");
    expect(inspPrefixed.stdout).toContain(".claude/skills/bar/SKILL.md");
    expect(inspPrefixed.stdout).not.toContain(fx.secretInDotSecrets);

    const inspUid = await runCli(["inspect", ob1.agent_uid], {
      HOME: fx.homeDir,
      ARBORY_HOME: fx.arboryHome,
    });
    expect(inspUid.exitCode, inspUid.stderr).toBe(0);
    expect(inspUid.stdout).toContain(ob1.agent_uid);
  });

  it("enforces zero pre-accept content leakage in arbory scan and sends X-Arbory-Agent-Uid after accept", async () => {
    const root = makeTmp();
    const fx = buildMixedHomeFixture(root);
    const srv = await startRecordingScanServer({
      webUrl: "https://app.arbory.sh/w/demo",
      initialDecision: "pending",
    });
    loginWithToken({ server: srv.url, token: "ek_mach_scan_strict", arboryHome: fx.arboryHome });

    const logs: string[] = [];
    const warnings: string[] = [];

    // 1. --no-wait sends ONLY POST /api/v1/machine/scan and prints web_url + promise sentence
    const noWaitRes = await runScan({
      arboryHome: fx.arboryHome,
      homeDir: fx.homeDir,
      env: { OPENCLAW_STATE_DIR: fx.openclawDir, OPENBOT_AGENTS_ROOT: fx.openbotRoot },
      noWait: true,
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
    });
    expect(noWaitRes.discovered_count).toBe(5);
    expect(noWaitRes.pending_uids).toHaveLength(5);
    expect(srv.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual(["POST /api/v1/machine/scan"]);
    expect(logs[0]).toContain("Found 5 agents. Open https://app.arbory.sh/w/demo/ to accept or decline them. Nothing is uploaded until you accept it in the web app.");

    // Deep-verify POST /api/v1/machine/scan body keys and zero content/path/secret leakage
    const scanReq = srv.requests[0]!;
    const body = scanReq.jsonBody as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["agents", "host_name", "scan_id"]);
    const agentsBody = body.agents as Array<Record<string, unknown>>;
    expect(agentsBody).toHaveLength(5);
    for (const entry of agentsBody) {
      // Only an OpenBot entry carries the state of the connection (here: no export, so no export day).
      const keys = ["agent_uid", "coverage", "display_name", "platform", "sources", "stats"];
      expect(Object.keys(entry).sort()).toEqual(entry.platform === "openbot" ? [...keys, "openbot_connection"].sort() : keys);
      if (entry.platform === "openbot") expect(["connected", "disconnected", "not_set_up"]).toContain(entry.openbot_connection);
      expect(["openclaw", "openbot"]).toContain(entry.platform);
      expect(entry.sources).toEqual(["folder"]);
      const coverage = entry.coverage as Record<string, string>;
      expect(Object.keys(coverage).sort()).toEqual(["files", "instructions", "memories", "routines", "skills"]);
      if (entry.platform === "openclaw") {
        expect(coverage.routines).toBe("not_applicable");
      } else {
        expect(coverage.memories).toBe("missing");
        expect(coverage.routines).toBe("missing");
        expect(coverage.files).toBe("not_applicable");
      }
      const stats = entry.stats as Record<string, unknown>;
      expect(Object.keys(stats).sort()).toEqual([
        "instructions",
        "memory",
        "memory_items",
        "other",
        "routine_items",
        "skills",
      ]);
      expect(Number.isInteger(stats.memory_items)).toBe(true);
      expect(Number.isInteger(stats.routine_items)).toBe(true);
      for (const catKey of ["instructions", "memory", "skills", "other"] as const) {
        const cat = stats[catKey] as Record<string, unknown>;
        expect(Object.keys(cat).sort()).toEqual(["bytes", "files"]);
        expect(Number.isInteger(cat.files)).toBe(true);
        expect(Number.isInteger(cat.bytes)).toBe(true);
      }
    }

    const forbiddenSnippets = [
      fx.homeDir,
      fx.obWs1,
      fx.secretInDotSecrets,
      "AGENTS.md",
      "CLAUDE.md",
      "MEMORY.md",
      "SKILL.md",
      "OPENCLAW_ALPHA_CONTENT",
      "OPENBOT_OB1_RULES_CONTENT",
      "OPENBOT_FOO_SKILL",
      "OPENBOT_BAR_SKILL",
      "OUTSIDE_SYMLINK_LEAK_CONTENT",
      "NESTED_GIT_SKILL_NEVER_SEND",
      "OB1_BACKUP_NEVER_SEND",
      "OB1_TMP_NEVER_SEND",
      "skills-lock.json",
      "token.txt",
      "UNREADABLE_APP_DATA_KEY",
      fx.obUuid1,
    ];
    for (const snippet of forbiddenSnippets) {
      expect(scanReq.rawBody).not.toContain(snippet);
    }

    // 2. Listening scan: before decisions, only /machine/scan and /machine/decisions are called.
    // Then accept 1 OpenBot agent and decline the other 4 -> syncs accepted agent with X-Arbory-Agent-Uid.
    srv.requests.length = 0;
    const scanPromiseLogs: string[] = [];
    const ob1Uid = agentsBody.find((a) => a.display_name === "OpenBot agent 11111111")!.agent_uid as string;
    const otherUids = agentsBody.map((a) => a.agent_uid as string).filter((u) => u !== ob1Uid);

    let decisionsPollSeen = false;
    const origInterval = setInterval(() => {
      if (srv.requests.some((r) => r.pathname === "/api/v1/machine/decisions")) {
        decisionsPollSeen = true;
        // Before accepting, assert no blob or snapshot calls occurred
        const preAcceptUploadCalls = srv.requests.filter(
          (r) => r.pathname.startsWith("/api/v1/sync/"),
        );
        expect(preAcceptUploadCalls).toHaveLength(0);

        srv.setDecision(ob1Uid, "accepted");
        for (const u of otherUids) srv.setDecision(u, "declined");
        clearInterval(origInterval);
      }
    }, 15);

    const listenRes = await runScan({
      arboryHome: fx.arboryHome,
      homeDir: fx.homeDir,
      env: { OPENCLAW_STATE_DIR: fx.openclawDir, OPENBOT_AGENTS_ROOT: fx.openbotRoot },
      pollIntervalMs: 25,
      waitMinutes: 1,
      log: (m) => scanPromiseLogs.push(m),
      warn: () => {},
    });
    clearInterval(origInterval);

    expect(decisionsPollSeen).toBe(true);
    expect(listenRes.synced_uids).toEqual([ob1Uid]);
    expect(listenRes.declined_uids).toHaveLength(4);
    expect(listenRes.timed_out).toBe(false);
    expect(listenRes.aborted).toBe(false);

    // Verify X-Arbory-Agent-Uid header on blob check & blob uploads
    const blobCheckReqs = srv.requests.filter((r) => r.pathname === "/api/v1/sync/blobs/check");
    const blobPutReqs = srv.requests.filter((r) => r.pathname.startsWith("/api/v1/sync/blobs/") && r.method === "PUT");
    expect(blobCheckReqs.length).toBeGreaterThanOrEqual(1);
    expect(blobPutReqs.length).toBeGreaterThanOrEqual(1);
    for (const r of [...blobCheckReqs, ...blobPutReqs]) {
      expect(r.headers["x-arbory-agent-uid"]).toBe(ob1Uid);
    }

    // Verify discovery state transitions: syncing -> added
    const ob1States = srv.stateUpdates.filter((s) => s.agentUid === ob1Uid).map((s) => s.body.state);
    expect(ob1States).toEqual(["syncing", "added"]);

    // Verify .secrets content never appeared in any outbound request
    for (const r of srv.requests) {
      expect(r.rawBody).not.toContain(fx.secretInDotSecrets);
    }
  });

  it("handles scan Ctrl-C abort, timeout, display_name sanitization, and no web address when web_url is absent", async () => {
    const root = makeTmp();
    const fx = buildMixedHomeFixture(root);
    const srv = await startRecordingScanServer({ initialDecision: "pending" }); // no web_url -> no address is printed
    loginWithToken({ server: srv.url, token: "ek_mach_scan_ctrlc", arboryHome: fx.arboryHome });

    // Sanitization check
    const dirty = `\u0000\u202E  ${"x".repeat(95)}\u0007  `;
    expect(sanitizeDisplayName(dirty)).toBe("x".repeat(80));

    // Ctrl-C abort exits cleanly once the scan has been sent and the wait has begun
    const controller = new AbortController();
    const logs: string[] = [];
    const abortAfterScan = vi
      .waitFor(
        () => {
          expect(srv.requests.some((r) => r.pathname === "/api/v1/machine/scan")).toBe(true);
          expect(logs.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 10_000, interval: 10 },
      )
      .then(() => controller.abort());
    const abortedRes = await runScan({
      arboryHome: fx.arboryHome,
      homeDir: fx.homeDir,
      env: { OPENCLAW_STATE_DIR: fx.openclawDir, OPENBOT_AGENTS_ROOT: fx.openbotRoot },
      pollIntervalMs: 30,
      waitMinutes: 5,
      signal: controller.signal,
      log: (m) => logs.push(m),
      warn: () => {},
    });
    await abortAfterScan;
    expect(abortedRes.aborted).toBe(true);
    expect(abortedRes.web_url).toBeUndefined();
    expect(logs[0]).toContain("Open the Arbory web app to accept or decline them.");
    expect(logs.join("\n")).not.toContain(srv.url);
  });

  it("enforces declined (exit 1, no uploads), pending --no-wait (no uploads), and 403 agent_not_accepted handling", async () => {
    const root = makeTmp();
    const fx = buildMixedHomeFixture(root);
    const srv = await startRecordingScanServer({
      webUrl: "https://app.arbory.sh",
      initialDecision: "pending",
    });
    loginWithToken({ server: srv.url, token: "ek_mach_gate_test", arboryHome: fx.arboryHome });

    const adapter = new OpenBotAdapter({
      homeDir: fx.homeDir,
      openbotRoot: fx.openbotRoot,
      identityRegistry: new AgentIdentityRegistry(join(fx.arboryHome, "identities.json")),
    });
    const obAgents = await adapter.discover();
    const ob1 = obAgents[0]!;

    // 1. Pending agent with `sync --no-wait` -> sends one-agent scan, prints waiting message, no uploads
    const pendingRes = await runCli(
      ["sync", ob1.runtime_agent_id, "--no-wait"],
      { HOME: fx.homeDir, ARBORY_HOME: fx.arboryHome },
    );
    expect(pendingRes.exitCode, pendingRes.stderr).toBe(0);
    expect(pendingRes.stdout).toContain(`${ob1.display_name} is waiting for approval in the web app at https://app.arbory.sh/. Nothing was uploaded.`);
    expect(srv.requests.some((r) => r.pathname.startsWith("/api/v1/sync/"))).toBe(false);
    const oneAgentScan = srv.requests.find((r) => r.pathname === "/api/v1/machine/scan")!;
    expect((oneAgentScan.jsonBody as { agents: unknown[] }).agents).toHaveLength(1);

    // 2. Declined agent -> `sync` exits 1 with exact message, zero upload calls
    srv.requests.length = 0;
    srv.setDecision(ob1.agent_uid, "declined");
    const declinedRes = await runCli(
      ["sync", ob1.runtime_agent_id],
      { HOME: fx.homeDir, ARBORY_HOME: fx.arboryHome },
    );
    expect(declinedRes.exitCode).toBe(1);
    expect(declinedRes.stderr).toContain(`${ob1.display_name} was declined in the web app. Change that in the web app to sync it.`);
    expect(srv.requests.some((r) => r.pathname.startsWith("/api/v1/sync/"))).toBe(false);

    // 3. Server 403 agent_not_accepted -> plain message
    const srv403 = await startRecordingScanServer({ initialDecision: "accepted", rejectBlobs403: true });
    loginWithToken({ server: srv403.url, token: "ek_mach_403_test", arboryHome: fx.arboryHome });
    srv403.setDecision(ob1.agent_uid, "accepted");
    await expect(
      syncAgentWithApprovalGate({
        agentSelector: ob1.runtime_agent_id,
        openbotRoot: fx.openbotRoot,
        arboryHome: fx.arboryHome,
      }),
    ).rejects.toThrow(AGENT_NOT_ACCEPTED_MESSAGE);

    // Direct pushBundle on unaccepted agent also blocks before any blob check
    const col = await adapter.collect(ob1);
    const bundle = buildBundle({ agent_uid: ob1.agent_uid, actor: { kind: "cli" }, collection: col });
    const client = new CloudSyncClient({ server_url: srv.url, machine_token: "ek_mach_gate_test", host_id: "h" });
    await expect(client.pushBundle(bundle)).rejects.toThrow(/declined/i);
  });

  it("refuses apply and remote edits for OpenBot (exit 1, files untouched) while leaving OpenClaw unchanged", async () => {
    const root = makeTmp();
    const fx = buildMixedHomeFixture(root);
    const srv = await startRecordingScanServer({ initialDecision: "accepted" });
    loginWithToken({
      server: srv.url,
      token: "ek_mach_openbot_no_apply",
      allowRemoteEdits: true,
      arboryHome: fx.arboryHome,
    });

    const beforeAgentsMd = readFileSync(join(fx.obWs1, "AGENTS.md"), "utf8");

    const applyPreview = await runCli(["apply", `agent-${fx.obUuid1}`], {
      HOME: fx.homeDir,
      ARBORY_HOME: fx.arboryHome,
    });
    expect(applyPreview.exitCode).toBe(1);
    expect(applyPreview.stderr).toContain(OPENBOT_STAGE_B_APPLY_ERROR);

    const applyYes = await runCli(["apply", `agent-${fx.obUuid1}`, "--yes"], {
      HOME: fx.homeDir,
      ARBORY_HOME: fx.arboryHome,
    });
    expect(applyYes.exitCode).toBe(1);
    expect(applyYes.stderr).toContain(OPENBOT_STAGE_B_APPLY_ERROR);

    const linkAllowRemote = await runCli(
      ["link", `agent-${fx.obUuid1}`, "--allow-remote-edits"],
      { HOME: fx.homeDir, ARBORY_HOME: fx.arboryHome },
    );
    expect(linkAllowRemote.exitCode).toBe(1);
    expect(linkAllowRemote.stderr).toContain(OPENBOT_STAGE_B_APPLY_ERROR);

    // sync --allow-remote-edits prints stage-B message and ignores --allow-remote-edits for OpenBot
    const syncAllowRemote = await runCli(
      ["sync", `agent-${fx.obUuid1}`, "--allow-remote-edits"],
      { HOME: fx.homeDir, ARBORY_HOME: fx.arboryHome },
    );
    expect(syncAllowRemote.exitCode, syncAllowRemote.stderr).toBe(0);
    expect(syncAllowRemote.stderr).toContain(OPENBOT_STAGE_B_APPLY_ERROR);
    expect(readFileSync(join(fx.obWs1, "AGENTS.md"), "utf8")).toBe(beforeAgentsMd);

    // Direct applyRemoteSnapshotSafely refuses OpenBot
    const adapter = new OpenBotAdapter({ homeDir: fx.homeDir, openbotRoot: fx.openbotRoot });
    const ob1 = (await adapter.discover())[0]!;
    const bundle = buildBundle({
      agent_uid: ob1.agent_uid,
      actor: { kind: "web" },
      collection: await adapter.collect(ob1),
    });
    await expect(
      applyRemoteSnapshotSafely({
        agent: ob1,
        remoteBundle: bundle,
        localStore: new LocalSnapshotStore(join(fx.arboryHome, "store")),
        allowRemoteEdits: true,
      }),
    ).rejects.toThrow(OPENBOT_STAGE_B_APPLY_ERROR);
    expect(readFileSync(join(fx.obWs1, "AGENTS.md"), "utf8")).toBe(beforeAgentsMd);
  });

  it("daemon sends scan at start and periodically, polls decisions, syncs accepted agents only, and watches allowlisted OpenBot paths", async () => {
    const root = makeTmp();
    const fx = buildMixedHomeFixture(root);
    const srv = await startRecordingScanServer({ initialDecision: "pending" });
    loginWithToken({ server: srv.url, token: "ek_mach_daemon_scan", arboryHome: fx.arboryHome });

    const logs: string[] = [];
    const handle = await startDaemon({
      stateDir: fx.openclawDir,
      openbotRoot: fx.openbotRoot,
      arboryHome: fx.arboryHome,
      intervalMs: 80,
      scanIntervalMs: 140,
      debounceMs: 30,
      log: (m) => logs.push(m),
      warn: () => {},
      error: () => {},
    });

    try {
      const scanCallsOf = () => srv.requests.filter((r) => r.pathname === "/api/v1/machine/scan");
      const decisionCallsOf = () => srv.requests.filter((r) => r.pathname === "/api/v1/machine/decisions");

      // Wait for at least 2 scans and multiple decision polls while all agents are pending
      await vi.waitFor(
        () => {
          expect(scanCallsOf().length).toBeGreaterThanOrEqual(2);
          expect(decisionCallsOf().length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 10_000, interval: 20 },
      );
      const scanCalls = scanCallsOf();
      const decisionCalls = decisionCallsOf();
      expect(scanCalls.length).toBeGreaterThanOrEqual(2);
      expect(decisionCalls.length).toBeGreaterThanOrEqual(2);
      expect(srv.requests.filter((r) => r.pathname.startsWith("/api/v1/sync/"))).toHaveLength(0);

      // Accept only OpenBot agent 1; wait for next interval to sync only that agent
      const scannedAgents = (scanCalls[0]!.jsonBody as { agents: Array<{ agent_uid: string; display_name: string }> }).agents;
      const ob1Uid = scannedAgents.find((a) => a.display_name === "OpenBot agent 11111111")!.agent_uid;
      srv.setDecision(ob1Uid, "accepted");

      await vi.waitFor(() => expect(srv.latestByAgent.has(ob1Uid)).toBe(true), { timeout: 10_000, interval: 20 });
      const syncedSnapshotAgents = [...srv.latestByAgent.keys()];
      expect(syncedSnapshotAgents).toEqual([ob1Uid]);

      // Modify an excluded path (.secrets/token.txt) -> wait for 3 more decision polls so at least 2 full passes run after the write
      const snapshotsBeforeExcludedWrite = srv.latestByAgent.get(ob1Uid)!.manifest.snapshot_id;
      const decisionsBeforeExcluded = decisionCallsOf().length;
      writeFileSync(join(fx.obWs1, ".secrets", "token.txt"), "NEW_EXCLUDED_SECRET\n");
      await vi.waitFor(
        () => expect(decisionCallsOf().length).toBeGreaterThanOrEqual(decisionsBeforeExcluded + 3),
        { timeout: 10_000, interval: 20 },
      );
      expect(srv.latestByAgent.get(ob1Uid)!.manifest.snapshot_id).toBe(snapshotsBeforeExcludedWrite);
      // The agents that were not accepted had the same passes, and still sent nothing.
      expect([...srv.latestByAgent.keys()]).toEqual([ob1Uid]);

      // Modify an allowlisted OpenBot path (AGENTS.md) -> triggers watcher & pushes updated snapshot
      writeFileSync(join(fx.obWs1, "AGENTS.md"), "# OB1 Rules\nUpdated live.\n");
      await vi.waitFor(
        () => expect(srv.latestByAgent.get(ob1Uid)!.manifest.snapshot_id).not.toBe(snapshotsBeforeExcludedWrite),
        { timeout: 10_000, interval: 20 },
      );
    } finally {
      handle.close();
    }
  });

  it("reports held_back_files on added, blocked (secret_found) when all files hold secrets, unsupported buzz, and wait timeout", async () => {
    const root = makeTmp();
    const homeDir = join(root, "home");
    const arboryHome = join(root, "arbory-home");
    const openbotRoot = join(homeDir, "OpenBot");
    const obPartialWs = join(openbotRoot, "Agents", "agent-aaaa1111-1111-4111-8111-111111111111");
    const obAllSecretWs = join(openbotRoot, "Agents", "agent-bbbb2222-2222-4222-8222-222222222222");
    mkdirSync(obPartialWs, { recursive: true });
    mkdirSync(obAllSecretWs, { recursive: true });
    mkdirSync(join(homeDir, ".buzz"), { recursive: true });
    mkdirSync(arboryHome, { recursive: true });

    const fakeSecret = ["sk-ant-", "api03-", "TestSecretValueAbcd1234567890xyz"].join("");
    writeFileSync(join(obPartialWs, "AGENTS.md"), "# Safe instructions\n");
    writeFileSync(join(obPartialWs, "MEMORY.md"), `token=${fakeSecret}\n`);
    writeFileSync(join(obAllSecretWs, "AGENTS.md"), `token=${fakeSecret}\n`);

    const srv = await startRecordingScanServer({ initialDecision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_state_outcomes", arboryHome });

    const logs: string[] = [];
    const scanRes = await runScan({
      arboryHome,
      homeDir,
      env: { OPENCLAW_STATE_DIR: join(homeDir, ".openclaw"), OPENBOT_AGENTS_ROOT: openbotRoot },
      pollIntervalMs: 20,
      waitMinutes: 1,
      log: (m) => logs.push(m),
      warn: () => {},
    });

    const scanReq = srv.requests.find((r) => r.pathname === "/api/v1/machine/scan")!;
    expect((scanReq.jsonBody as { unsupported?: unknown[] }).unsupported).toEqual([{ platform: "buzz" }]);
    expect(scanReq.rawBody).not.toContain(fakeSecret);

    const agentsBody = (scanReq.jsonBody as { agents: Array<{ agent_uid: string; display_name: string }> }).agents;
    const partialUid = agentsBody.find((a) => a.display_name === "OpenBot agent aaaa1111")!.agent_uid;
    const allSecretUid = agentsBody.find((a) => a.display_name === "OpenBot agent bbbb2222")!.agent_uid;

    expect(scanRes.synced_uids).toEqual([partialUid]);
    expect(scanRes.blocked_uids).toEqual([allSecretUid]);

    const partialAdded = srv.stateUpdates.find((s) => s.agentUid === partialUid && s.body.state === "added");
    expect(partialAdded?.body.held_back_files).toBe(1);
    const allBlocked = srv.stateUpdates.find((s) => s.agentUid === allSecretUid && s.body.state === "blocked");
    expect(allBlocked?.body.reason_code).toBe("secret_found");

    // Verify timeout path on pending
    const srvPending = await startRecordingScanServer({ initialDecision: "pending" });
    loginWithToken({ server: srvPending.url, token: "ek_mach_timeout", arboryHome });
    const timeoutLogs: string[] = [];
    const timeoutRes = await runScan({
      arboryHome,
      homeDir,
      env: { OPENCLAW_STATE_DIR: join(homeDir, ".openclaw"), OPENBOT_AGENTS_ROOT: openbotRoot },
      pollIntervalMs: 15,
      waitMinutes: 0.0005, // ~30ms
      log: (m) => timeoutLogs.push(m),
      warn: () => {},
    });
    expect(timeoutRes.timed_out).toBe(true);
    expect(timeoutLogs.some((l) => l.includes("Timed out"))).toBe(true);
  });

  it("merges OpenBot Transfer export in mixed home (2 OpenClaw + 3 OpenBot + 1 legacy agent-1 = 6 entries), remembers export path, enforces v1.1 coverage, and blocks .secrets/ and item secrets", async () => {
    const root = makeTmp();
    const fx = buildMixedHomeFixture(root);
    const enc = new TextEncoder();

    const leakedMemSecret = ["ghp_", "MixedHomeMemSecret1234567890abcdef"].join("");
    const dotSecretsMarker = "FAKE_WORKSPACE_SECRET_MIXED_999";

    const exportZip1 = join(root, "openbot-export-v1.zip");
    const exportManifest1 = {
      format: OPENBOT_TRANSFER_FORMAT,
      version: OPENBOT_TRANSFER_VERSION,
      source: { appVersion: "0.94.0", exportedAt: "2026-12-22T09:07:39.651Z" },
      agents: [
        {
          key: `agent-${fx.obUuid1}`,
          name: "Atlas",
          title: "Research Lead",
          description: "Atlas export description SECRET_SHOULD_NOT_BE_IN_SCAN",
          avatarSeed: "atlas",
          avatarHue: null,
          avatar: null,
          provider: "codex",
          model: "gpt-5.4",
          reasoningEffort: "medium",
          notifications: true,
          skills: [`agents/agent-${fx.obUuid1}/skills/atlas-report`],
          files: `agents/agent-${fx.obUuid1}/workspace`,
          routines: [
            {
              key: "r-atlas-1",
              name: "Atlas Daily Digest",
              instruction: "UNIQUE_ROUTINE_INSTRUCTION_NEVER_IN_SCAN",
              active: true,
              timezone: "UTC",
              schedule: { kind: "daily", time: "09:00" },
              limitPolicy: "wait",
              missedPolicy: "skip",
              runIn: "chat",
            },
          ],
          oneTimeRoutines: [
            {
              key: "r-atlas-once",
              name: "Atlas One-Time",
              instruction: "Run once",
              active: true,
              timezone: "UTC",
              schedule: { kind: "once", date: "2026-12-28", time: "14:30" },
            },
          ],
          webhookRoutines: [
            {
              key: "r-atlas-wh",
              name: "Atlas Webhook",
              instruction: "Handle webhook",
              active: true,
              timezone: "UTC",
              eventType: "synthetic.alert",
              filters: [{ pointer: "/severity", value: "high" }],
            },
          ],
          memories: [
            { text: "UNIQUE_SAFE_MEMORY_NEVER_IN_SCAN", inclusion: "essential" },
            { text: `Secret memory item ${leakedMemSecret}`, inclusion: "searchable" },
          ],
          archivedMemories: ["UNIQUE_ARCHIVED_MEMORY_NEVER_IN_SCAN"],
        },
        {
          key: `agent-${fx.obUuid2}`,
          name: "Beacon",
          title: "Ops Engineer",
          description: "Beacon description",
          skills: [],
          files: null,
          routines: [],
          oneTimeRoutines: [],
          webhookRoutines: [],
          memories: [{ text: "Beacon safe memory", inclusion: "essential" }],
          archivedMemories: [],
        },
        {
          key: "agent-1",
          name: "Legacy Helper",
          title: "Legacy",
          description: "Legacy export agent",
          skills: [],
          files: null,
          routines: [
            {
              key: "r-legacy-1",
              name: "Legacy Routine",
              instruction: "Legacy routine instruction",
              active: true,
              timezone: "UTC",
              schedule: { kind: "daily", time: "08:00" },
            },
          ],
          oneTimeRoutines: [],
          webhookRoutines: [],
          memories: [{ text: "Legacy memory item" }],
          archivedMemories: [],
        },
      ],
      settings: { mcpServers: [{ name: "should-ignore" }] },
      shared: "shared",
      history: { messages: ["SHOULD_NEVER_DECOMPRESS"] },
    };

    writeFileSync(
      exportZip1,
      zipSync({
        [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(exportManifest1)),
        [`agents/agent-${fx.obUuid1}/skills/atlas-report/SKILL.md`]: enc.encode(
          "---\nname: Atlas Report\ndescription: Report\n---\nBody.\n",
        ),
        [`agents/agent-${fx.obUuid1}/workspace/.secrets/token.txt`]: enc.encode(`${dotSecretsMarker}\n`),
        [`agents/agent-${fx.obUuid1}/workspace/AGENTS.md`]: enc.encode("# Export Atlas Rules\n"),
        "history/chat.json": enc.encode("CHAT_HISTORY_NEVER_READ"),
      }),
    );

    // 1. `arbory discover --openbot-export <zip> --json` lists 6 entries, no duplicates, correct sources
    const discoverRes = await runCli(["discover", "--openbot-export", exportZip1, "--json"], {
      HOME: fx.homeDir,
      ARBORY_HOME: fx.arboryHome,
    });
    expect(discoverRes.exitCode, discoverRes.stderr).toBe(0);
    const discoveredList = JSON.parse(discoverRes.stdout) as DiscoveredAgent[];
    expect(discoveredList).toHaveLength(6);

    const atlasDisc = discoveredList.find((a) => a.runtime_agent_id === `agent-${fx.obUuid1}`)!;
    const beaconDisc = discoveredList.find((a) => a.runtime_agent_id === `agent-${fx.obUuid2}`)!;
    const folderOnlyDisc = discoveredList.find((a) => a.runtime_agent_id === `agent-${fx.obUuid3}`)!;
    const legacyDisc = discoveredList.find((a) => a.runtime_agent_id === "agent-1")!;
    expect(atlasDisc.sources).toEqual(["folder", "openbot_export"]);
    expect(atlasDisc.display_name).toBe("Atlas");
    expect(beaconDisc.sources).toEqual(["folder", "openbot_export"]);
    expect(beaconDisc.display_name).toBe("Beacon");
    expect(folderOnlyDisc.sources).toEqual(["folder"]);
    expect(folderOnlyDisc.display_name).toBe("OpenBot agent 33333333");
    expect(legacyDisc.sources).toEqual(["openbot_export"]);
    expect(legacyDisc.display_name).toBe("Legacy Helper");
    expect(legacyDisc.warnings).toEqual([formatUnmatchedOpenBotExportNote("Legacy Helper")]);

    // 2. `arbory scan --openbot-export <zip> --no-wait` sends only v1.1 scan body, prints coverage & note, remembers path
    const srv = await startRecordingScanServer({
      webUrl: "https://app.arbory.sh/w/demo",
      initialDecision: "pending",
    });
    loginWithToken({ server: srv.url, token: "ek_mach_mixed_export", arboryHome: fx.arboryHome });

    const scanLogs: string[] = [];
    const scanNoWait = await runScan({
      arboryHome: fx.arboryHome,
      homeDir: fx.homeDir,
      env: { OPENCLAW_STATE_DIR: fx.openclawDir, OPENBOT_AGENTS_ROOT: fx.openbotRoot },
      openbotExport: exportZip1,
      noWait: true,
      log: (m) => scanLogs.push(m),
      warn: () => {},
    });
    expect(scanNoWait.discovered_count).toBe(6);
    expect(srv.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual(["POST /api/v1/machine/scan"]);

    const scanReq = srv.requests[0]!;
    const scanBody = scanReq.jsonBody as {
      scan_id: string;
      host_name: string;
      agents: Array<{
        agent_uid: string;
        platform: string;
        display_name: string;
        sources: string[];
        coverage: Record<string, string>;
        stats: Record<string, unknown>;
      }>;
    };
    expect(scanBody.agents).toHaveLength(6);

    const byName = new Map(scanBody.agents.map((a) => [a.display_name, a]));
    expect(byName.get("Alpha Claw")?.sources).toEqual(["folder"]);
    expect(byName.get("Alpha Claw")?.coverage.routines).toBe("not_applicable");
    expect(byName.get("Atlas")?.sources).toEqual(["folder", "openbot_export"]);
    expect(byName.get("Atlas")?.coverage).toEqual({
      instructions: "included",
      // The folder has a git checkout skill and a link out of the workspace.
      skills: "partial",
      memories: "included",
      routines: "included",
      files: "not_applicable",
    });
    expect(byName.get("Atlas")?.stats.memory_items).toBe(3);
    expect(byName.get("Atlas")?.stats.routine_items).toBe(3);
    expect(byName.get("OpenBot agent 33333333")?.sources).toEqual(["folder"]);
    expect(byName.get("OpenBot agent 33333333")?.coverage).toEqual({
      instructions: "included",
      skills: "included",
      memories: "missing",
      routines: "missing",
      files: "not_applicable",
    });
    expect(byName.get("Legacy Helper")?.sources).toEqual(["openbot_export"]);
    expect(byName.get("Legacy Helper")?.coverage).toEqual({
      instructions: "missing",
      skills: "included",
      memories: "included",
      routines: "included",
      files: "not_applicable",
    });
    expect(byName.get("Legacy Helper")?.stats.memory_items).toBe(1);
    expect(byName.get("Legacy Helper")?.stats.routine_items).toBe(1);

    // Zero memory/routine text or secrets in pre-accept scan
    for (const forbidden of [
      "UNIQUE_ROUTINE_INSTRUCTION_NEVER_IN_SCAN",
      "UNIQUE_SAFE_MEMORY_NEVER_IN_SCAN",
      "UNIQUE_ARCHIVED_MEMORY_NEVER_IN_SCAN",
      "SECRET_SHOULD_NOT_BE_IN_SCAN",
      leakedMemSecret,
      dotSecretsMarker,
      "CHAT_HISTORY_NEVER_READ",
      "token.txt",
    ]) {
      expect(scanReq.rawBody).not.toContain(forbidden);
    }

    const joinedLogs = scanLogs.join("\n");
    expect(joinedLogs).toMatch(
      /Will include: instructions, skills, memories \(3\), routines \(3\); \d+ files, [^\n]+\. Not included: other workspace files\./,
    );
    expect(joinedLogs).toContain(formatUnmatchedOpenBotExportNote("Legacy Helper"));
    expect(joinedLogs).toContain("Partial copy: memories and routines missing (this agent is not in the export).");
    expect(joinedLogs).not.toMatch(/Partial copy:.*backup/i);

    // Remembered in $ARBORY_HOME/config.json
    expect(loadArboryConfig(fx.arboryHome)?.openbot_export_path).toBe(resolve(exportZip1));

    // 3. Reuses remembered export path in subsequent scan / sync --dry-run / daemon without passing --openbot-export
    const dryRunRes = await runCli(["sync", `agent-${fx.obUuid1}`, "--dry-run"], {
      HOME: fx.homeDir,
      ARBORY_HOME: fx.arboryHome,
    });
    expect(dryRunRes.exitCode, dryRunRes.stderr).toBe(0);
    expect(dryRunRes.stdout).toContain("openbot/memories/1");
    expect(dryRunRes.stdout).not.toContain(leakedMemSecret);
    expect(dryRunRes.stdout).not.toContain(dotSecretsMarker);

    // 4. Accept Atlas -> uploads safe items, holds back the second memory, never leaks .secrets/token.txt, sends final partial coverage
    srv.requests.length = 0;
    srv.stateUpdates.length = 0;
    srv.setDecision(atlasDisc.agent_uid, "accepted");
    for (const other of discoveredList.filter((a) => a.agent_uid !== atlasDisc.agent_uid)) {
      srv.setDecision(other.agent_uid, "declined");
    }

    const acceptLogs: string[] = [];
    const acceptRes = await runScan({
      arboryHome: fx.arboryHome,
      homeDir: fx.homeDir,
      env: { OPENCLAW_STATE_DIR: fx.openclawDir, OPENBOT_AGENTS_ROOT: fx.openbotRoot },
      pollIntervalMs: 20,
      waitMinutes: 1,
      log: (m) => acceptLogs.push(m),
      warn: () => {},
    });
    expect(acceptRes.synced_uids).toEqual([atlasDisc.agent_uid]);
    expect(acceptLogs.join("\n")).toMatch(/^ {2}memory 2 of \d+: line 1 \[/m);
    expect(acceptLogs.join("\n")).not.toContain("openbot/memories/1");
    expect(acceptLogs.join("\n")).not.toContain(leakedMemSecret);
    expect(acceptLogs.join("\n")).not.toContain(dotSecretsMarker);

    for (const req of srv.requests) {
      expect(req.rawBody).not.toContain(leakedMemSecret);
      expect(req.rawBody).not.toContain(dotSecretsMarker);
      expect(req.rawBody).not.toContain(".secrets/token.txt");
    }

    const atlasAddedState = srv.stateUpdates.find(
      (s) => s.agentUid === atlasDisc.agent_uid && s.body.state === "added",
    );
    expect(atlasAddedState?.body.held_back_files).toBe(1);
    expect(atlasAddedState?.body.coverage).toEqual({
      instructions: "included",
      skills: "partial",
      memories: "partial",
      routines: "included",
      files: "not_applicable",
    });

    const uploadedAtlas = srv.latestByAgent.get(atlasDisc.agent_uid)!;
    expect(uploadedAtlas.manifest.files.some((f) => f.bundle_path.includes(".secrets"))).toBe(false);
    const uploadedAgentJson = JSON.parse(
      Buffer.from(uploadedAtlas.blobs["openbot/agent.json"]!, "base64").toString("utf8"),
    ) as { memories: Array<{ text: string }>; archivedMemories: string[]; routines: unknown[] };
    expect(uploadedAgentJson.memories.map((m) => m.text)).toEqual(["UNIQUE_SAFE_MEMORY_NEVER_IN_SCAN"]);
    expect(uploadedAgentJson.archivedMemories).toEqual(["UNIQUE_ARCHIVED_MEMORY_NEVER_IN_SCAN"]);
    expect(uploadedAgentJson.routines).toHaveLength(1);

    // 5. A newer --openbot-export replaces the remembered export path, and daemon --once uses it
    const exportZip2 = join(root, "openbot-export-v2.zip");
    const exportManifest2 = {
      ...exportManifest1,
      agents: [
        {
          key: `agent-${fx.obUuid2}`,
          name: "Beacon V2",
          title: "Ops",
          description: "Updated",
          skills: [],
          files: null,
          routines: [],
          oneTimeRoutines: [],
          webhookRoutines: [],
          memories: [],
          archivedMemories: [],
        },
      ],
    };
    writeFileSync(
      exportZip2,
      zipSync({ [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(exportManifest2)) }),
    );
    await runScan({
      arboryHome: fx.arboryHome,
      homeDir: fx.homeDir,
      env: { OPENCLAW_STATE_DIR: fx.openclawDir, OPENBOT_AGENTS_ROOT: fx.openbotRoot },
      openbotExport: exportZip2,
      noWait: true,
      log: () => {},
      warn: () => {},
    });
    expect(loadArboryConfig(fx.arboryHome)?.openbot_export_path).toBe(resolve(exportZip2));

    srv.requests.length = 0;
    await startDaemon({
      stateDir: fx.openclawDir,
      openbotRoot: fx.openbotRoot,
      arboryHome: fx.arboryHome,
      homeDir: fx.homeDir,
      env: { OPENCLAW_STATE_DIR: fx.openclawDir, OPENBOT_AGENTS_ROOT: fx.openbotRoot },
      once: true,
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    const daemonScan = srv.requests.find((r) => r.pathname === "/api/v1/machine/scan")!;
    const daemonAgents = (daemonScan.jsonBody as { agents: Array<{ display_name: string; sources: string[] }> }).agents;
    expect(daemonAgents.find((a) => a.display_name === "Beacon V2")?.sources).toEqual(["folder", "openbot_export"]);
    expect(daemonAgents.some((a) => a.display_name === "Legacy Helper")).toBe(false);
  });

  it("never exposes .secrets/token.txt from openbot-0.94-transfer-files-on.zip in any bundle, outbound request, stats, or output", async () => {
    const root = makeTmp();
    const homeDir = join(root, "home");
    const arboryHome = join(root, "arbory-home");
    const openbotRoot = join(homeDir, "OpenBot");
    mkdirSync(arboryHome, { recursive: true });
    mkdirSync(join(openbotRoot, "Agents", "agent-84f82859-904f-4dc0-bb2d-e04af185a828"), { recursive: true });

    const fixtureZip = resolve(
      __dirname,
      "..",
      "..",
      "adapter-openbot",
      "test",
      "fixtures",
      "openbot-0.94-transfer-files-on.zip",
    );

    const srv = await startRecordingScanServer({ initialDecision: "accepted" });
    loginWithToken({ server: srv.url, token: "ek_mach_fixture_files_on", arboryHome });

    const logs: string[] = [];
    const warns: string[] = [];
    const scanRes = await runScan({
      arboryHome,
      homeDir,
      env: { OPENCLAW_STATE_DIR: join(homeDir, ".openclaw"), OPENBOT_AGENTS_ROOT: openbotRoot },
      openbotExport: fixtureZip,
      pollIntervalMs: 20,
      waitMinutes: 1,
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });

    expect(scanRes.discovered_count).toBe(3);
    expect(scanRes.synced_uids).toHaveLength(3);

    for (const req of srv.requests) {
      expect(req.rawBody).not.toContain("FAKE_WORKSPACE_SECRET_");
      expect(req.rawBody).not.toContain(".secrets");
      expect(req.rawBody).not.toContain("token.txt");
    }
    const allOutput = [...logs, ...warns].join("\n");
    expect(allOutput).not.toContain("FAKE_WORKSPACE_SECRET_");
    expect(allOutput).not.toContain("token.txt");

    for (const uploaded of srv.latestByAgent.values()) {
      expect(uploaded.manifest.files.some((f) => f.bundle_path.includes(".secrets"))).toBe(false);
      expect(uploaded.manifest.files.some((f) => f.bundle_path === "openbot/AGENTS.md" && f.slot === "instructions")).toBe(true);
      for (const b64 of Object.values(uploaded.blobs)) {
        const text = Buffer.from(b64, "base64").toString("utf8");
        expect(text).not.toContain("FAKE_WORKSPACE_SECRET_");
      }
    }
  });
});
