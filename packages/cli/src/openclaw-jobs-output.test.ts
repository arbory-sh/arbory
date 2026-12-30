import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  OPENCLAW_JOBS_BUNDLE_PATH,
  OPENCLAW_JOBS_FORMAT,
  OPENCLAW_JOBS_NOT_READ,
  OPENCLAW_JOBS_VERSION,
  type BundleManifest,
  type CollectionResult,
  type DiscoveredAgent,
} from "@arbory/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeScanAgentCoverage,
  computeScanAgentStats,
  describeHeldBackItem,
  describeIncluded,
  formatAgentCoverageSummary,
  reconcileDaemonOnce,
  runScan,
  type CloudSyncConfig,
} from "./index.js";

const execFileAsync = promisify(execFile);
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");
const enc = new TextEncoder();

const tmpDirs: string[] = [];
const openServers: Server[] = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-jobs-out-"));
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

const CRON_SCHEMA_SQL = `
CREATE TABLE cron_jobs (
  store_key TEXT NOT NULL,
  job_id TEXT NOT NULL,
  declaration_key TEXT,
  owner_agent_id TEXT,
  name TEXT NOT NULL,
  description TEXT,
  enabled INTEGER NOT NULL,
  agent_id TEXT,
  payload_kind TEXT NOT NULL,
  job_json TEXT NOT NULL,
  grant_definition_revision TEXT,
  grant_definition_generation INTEGER,
  grant_definition_updated_at INTEGER,
  state_json TEXT NOT NULL DEFAULT '{}',
  runtime_updated_at_ms INTEGER,
  schedule_identity TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (store_key, job_id)
) STRICT;
CREATE TABLE cron_job_scratch (
  store_key TEXT NOT NULL,
  job_id TEXT NOT NULL,
  content TEXT NULL,
  revision INTEGER,
  source_sha256 TEXT,
  updated_at_ms INTEGER
);
`;

interface FixtureJobRow {
  jobId: string;
  name: string;
  enabled: boolean;
  sortOrder?: number;
  updatedAt?: number;
  stateJson?: string;
  runtimeUpdatedAtMs?: number;
  jobJson: Record<string, unknown>;
}

function createOpenClawFixture(root: string, opts?: { withDb?: boolean; jobs?: FixtureJobRow[]; ignoreJobs?: boolean }) {
  const stateDir = join(root, "openclaw-state");
  const workspaceDir = join(stateDir, "agents", "maple", "workspace");
  const arboryHome = join(root, "arbory-home");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(arboryHome, { recursive: true });

  writeFileSync(join(workspaceDir, "AGENTS.md"), "# Maple\nYou are Maple.\n", "utf8");
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { list: [{ id: "maple", workspace: workspaceDir }] } }, null, 2),
    "utf8",
  );
  if (opts?.ignoreJobs) {
    writeFileSync(join(workspaceDir, ".arboryignore"), `${OPENCLAW_JOBS_BUNDLE_PATH}\n`, "utf8");
  }
  if (opts?.withDb !== false) {
    writeJobsDb(stateDir, opts?.jobs ?? []);
  }
  return { stateDir, workspaceDir, arboryHome };
}

function writeJobsDb(stateDir: string, jobs: FixtureJobRow[]) {
  mkdirSync(join(stateDir, "state"), { recursive: true });
  const dbPath = join(stateDir, "state", "openclaw.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(CRON_SCHEMA_SQL);
    const insert = db.prepare(
      `INSERT INTO cron_jobs
       (store_key, job_id, name, enabled, agent_id, payload_kind, job_json, state_json, runtime_updated_at_ms, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < jobs.length; i++) {
      const row = jobs[i]!;
      const payloadKind =
        row.jobJson.payload && typeof row.jobJson.payload === "object"
          ? String((row.jobJson.payload as Record<string, unknown>).kind ?? "unknown")
          : "unknown";
      insert.run(
        "default",
        row.jobId,
        row.name,
        row.enabled ? 1 : 0,
        "maple",
        payloadKind,
        JSON.stringify(row.jobJson),
        row.stateJson ?? "{}",
        row.runtimeUpdatedAtMs ?? 1700000000000,
        row.sortOrder ?? i,
        row.updatedAt ?? 1700000000000,
      );
    }
  } finally {
    db.close();
  }
}

function updateJobRuntimeFields(stateDir: string, jobId: string, opts: { updatedAt: number; stateJson: string; runtimeUpdatedAtMs: number; message?: string }) {
  const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
  try {
    const existing = db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?").get(jobId) as { job_json: string };
    const parsed = JSON.parse(existing.job_json) as Record<string, unknown>;
    if (opts.message !== undefined && parsed.payload && typeof parsed.payload === "object") {
      (parsed.payload as Record<string, unknown>).message = opts.message;
    }
    parsed.state = JSON.parse(opts.stateJson);
    db.prepare(
      "UPDATE cron_jobs SET job_json = ?, state_json = ?, runtime_updated_at_ms = ?, updated_at = ? WHERE job_id = ?",
    ).run(JSON.stringify(parsed), opts.stateJson, opts.runtimeUpdatedAtMs, opts.updatedAt, jobId);
  } finally {
    db.close();
  }
}

function promptJob(jobId: string, name: string, message: string, enabled = true, sortOrder = 0): FixtureJobRow {
  return {
    jobId,
    name,
    enabled,
    sortOrder,
    jobJson: {
      id: jobId,
      agentId: "maple",
      name,
      enabled,
      createdAtMs: 1700000000000,
      schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
      payload: { kind: "agentTurn", message },
    },
  };
}

function commandJob(jobId: string, name: string, enabled = false, sortOrder = 1): FixtureJobRow {
  return {
    jobId,
    name,
    enabled,
    sortOrder,
    jobJson: {
      id: jobId,
      agentId: "maple",
      name,
      enabled,
      schedule: { kind: "cron", expr: "0 2 * * *", tz: "UTC" },
      payload: { kind: "command", argv: ["/bin/echo", "hi"] },
    },
  };
}

async function runCli(
  args: string[],
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN_PATH, ...args], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: typeof e.code === "number" ? e.code : 1 };
  }
}

async function startFakeCloud() {
  const blobs = new Map<string, Buffer>();
  const snapshots: BundleManifest[] = [];
  const latestByAgent = new Map<string, { manifest: BundleManifest; blobs: Record<string, string> }>();
  const decisions = new Map<string, "pending" | "accepted" | "declined">();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    const body = Buffer.concat(chunks);
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "POST" && url.pathname === "/api/v1/machine/scan") {
      const payload = JSON.parse(body.toString("utf8")) as { agents: Array<{ agent_uid: string }> };
      send(200, {
        web_url: "http://127.0.0.1",
        discoveries: payload.agents.map((a) => {
          if (!decisions.has(a.agent_uid)) decisions.set(a.agent_uid, "accepted");
          return { agent_uid: a.agent_uid, decision: decisions.get(a.agent_uid)!, sync_state: "none" };
        }),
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
    if (req.method === "POST" && /^\/api\/v1\/machine\/discoveries\/[^/]+\/state$/.test(url.pathname)) {
      send(200, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/sync/blobs/check") {
      const { digests } = JSON.parse(body.toString("utf8")) as { digests: string[] };
      send(200, { missing: digests.filter((d) => !blobs.has(d)) });
      return;
    }
    const putBlob = /^\/api\/v1\/sync\/blobs\/([0-9a-f]{64})$/.exec(url.pathname);
    if (req.method === "PUT" && putBlob) {
      blobs.set(putBlob[1]!, body);
      send(201, { stored: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/sync/snapshots") {
      const payload = JSON.parse(body.toString("utf8")) as { manifest: BundleManifest };
      snapshots.push(payload.manifest);
      const encoded: Record<string, string> = {};
      for (const f of payload.manifest.files) {
        const b = blobs.get(f.sha256);
        if (b) encoded[f.bundle_path] = b.toString("base64");
      }
      latestByAgent.set(payload.manifest.agent_uid, { manifest: payload.manifest, blobs: encoded });
      send(201, { snapshot_id: payload.manifest.snapshot_id });
      return;
    }
    const latestMatch = /^\/api\/v1\/sync\/agents\/([^/]+)\/latest$/.exec(url.pathname);
    if (req.method === "GET" && latestMatch) {
      const found = latestByAgent.get(decodeURIComponent(latestMatch[1]!));
      if (!found) {
        send(404, { error: "Not found" });
        return;
      }
      send(200, found);
      return;
    }
    if (req.method === "POST" && /^\/api\/v1\/agents\/[^/]+\/host-status$/.test(url.pathname)) {
      send(200, { ok: true });
      return;
    }
    send(404, { error: "Unhandled" });
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  openServers.push(server);
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}`, snapshots, decisions };
}

function writeCloudConfig(arboryHome: string, serverUrl: string) {
  const cfg: CloudSyncConfig = {
    server_url: serverUrl,
    machine_token: ["ek", "mach", "test", "jobs", "output"].join("_"),
    host_id: "test-host",
    allow_remote_edits: false,
  };
  writeFileSync(join(arboryHome, "cloud.json"), JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

const NOT_READ_LINE =
  "Scheduled jobs are not in this copy. Arbory could not read them: OpenClaw's database was not found. This does not mean that there are none.";

function makeOpenClawCollection(jobs: unknown[], runtime: "openclaw" | "openbot" = "openclaw"): CollectionResult {
  const json = JSON.stringify({ format: OPENCLAW_JOBS_FORMAT, version: OPENCLAW_JOBS_VERSION, jobs }, null, 2) + "\n";
  return {
    source: { runtime, runtime_agent_id: "maple" },
    agent: { name: "maple", display_name: "Maple" },
    candidates: [
      {
        bundle_path: "workspace/AGENTS.md",
        runtime_path: "AGENTS.md",
        slot: "instructions",
        bytes: enc.encode("# Maple\n"),
        executable: false,
        mime_type: "text/markdown",
        trust_state: "trusted",
      },
      {
        bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
        runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
        slot: "runtime_asset",
        bytes: enc.encode(json),
        executable: false,
        mime_type: "application/json",
        trust_state: "trusted",
      },
    ],
    skipped: [],
    unrestorable: [],
  };
}

describe("scan-protocol scheduled jobs formatting", () => {
  const agent: DiscoveredAgent = {
    agent_uid: "01950000-0000-7000-8000-000000000001",
    runtime: "openclaw",
    runtime_agent_id: "maple",
    display_name: "Maple",
    workspace_path: "/tmp/maple",
    warnings: [],
    sources: ["folder"],
  };

  it("formats held-back scheduled jobs safely with up to 3 names and hides secret names", () => {
    const token = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("_");
    const collection = makeOpenClawCollection([
      { name: "Morning report", kind: "prompt", enabled: true },
      { name: `Key ${token}`, kind: "command", enabled: false },
      { name: "Evening check", kind: "prompt", enabled: true },
      { name: "Night audit", kind: "prompt", enabled: true },
    ]);

    const label = describeHeldBackItem(OPENCLAW_JOBS_BUNDLE_PATH, collection, [
      { path: OPENCLAW_JOBS_BUNDLE_PATH, description: "Secret detected (scheduled job 1 of 4)" },
      { path: OPENCLAW_JOBS_BUNDLE_PATH, description: "Secret detected (scheduled job 2 of 4)" },
      { path: OPENCLAW_JOBS_BUNDLE_PATH, description: "Secret detected (scheduled job 3 of 4)" },
      { path: OPENCLAW_JOBS_BUNDLE_PATH, description: "Secret detected (scheduled job 4 of 4)" },
    ]);
    expect(label).toBe('scheduled jobs (possible secret in "Morning report", job 2 of 4, "Evening check" and 1 more)');
    expect(label).not.toContain(token);

    const openbotLabel = describeHeldBackItem(
      OPENCLAW_JOBS_BUNDLE_PATH,
      makeOpenClawCollection([{ name: "Morning report", kind: "prompt", enabled: true }], "openbot"),
      [{ path: OPENCLAW_JOBS_BUNDLE_PATH, description: "Secret detected (scheduled job 1 of 1)" }],
    );
    expect(openbotLabel).toBe(OPENCLAW_JOBS_BUNDLE_PATH);
  });

  it("counts jobs as scheduled jobs instead of other files while keeping server stats/coverage unchanged", () => {
    const one = makeOpenClawCollection([{ name: "Only job", kind: "command", enabled: true }]);
    const oneStats = computeScanAgentStats(one);
    const oneCov = computeScanAgentCoverage({ agent, collection: one });
    expect(oneCov.routines).toBe("not_applicable");
    expect(oneStats.other.files).toBe(1);
    expect(formatAgentCoverageSummary({ agent, collection: one, stats: oneStats, coverage: oneCov })).toContain(
      "scheduled jobs (1)",
    );
    expect(formatAgentCoverageSummary({ agent, collection: one, stats: oneStats, coverage: oneCov })).not.toContain(
      "other workspace files",
    );
    expect(describeIncluded(one, one)).toBe("Included: instructions, 1 scheduled job");

    const three = makeOpenClawCollection([
      { name: "A", kind: "command", enabled: true },
      { name: "B", kind: "command", enabled: true },
      { name: "C", kind: "command", enabled: false },
    ]);
    expect(describeIncluded(three, three)).toBe("Included: instructions, 3 scheduled jobs");

    const zero = makeOpenClawCollection([]);
    const zeroStats = computeScanAgentStats(zero);
    const zeroCov = computeScanAgentCoverage({ agent, collection: zero });
    expect(zeroStats.other.files).toBe(1);
    const zeroSummary = formatAgentCoverageSummary({ agent, collection: zero, stats: zeroStats, coverage: zeroCov });
    expect(zeroSummary).not.toContain("scheduled job");
    expect(zeroSummary).not.toContain("other workspace files");
    expect(describeIncluded(zero, zero)).toBe("Included: instructions");
  });
});

describe("OpenClaw scheduled jobs CLI output", () => {
  it("dry-run text and JSON cover jobs, control chars, >64 cap, none, not read, ignored, and held back", async () => {
    const root = makeTmp();
    const { stateDir, arboryHome } = createOpenClawFixture(root, {
      jobs: [
        promptJob("j1", "Morning report", "Write the morning report.", true, 0),
        commandJob("j2", "Backup", false, 1),
        promptJob("j3", "Line\nBreak\u001b[31mJob", "Check logs.", true, 2),
      ],
    });
    const env = { ARBORY_HOME: arboryHome, HOME: root };

    const textRes = await runCli(["sync", "maple", "--state-dir", stateDir, "--dry-run"], env);
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stdout).toContain("Scheduled jobs (3). Their names, times and prompt texts are uploaded with this copy:");
    expect(textRes.stdout).toContain('  - "Morning report" (prompt, on)');
    expect(textRes.stdout).toContain('  - "Backup" (command, off): only its name, kind, and on or off');
    expect(textRes.stdout).toContain(
      `To leave the jobs out, add this line to .arboryignore in the workspace: ${OPENCLAW_JOBS_BUNDLE_PATH}`,
    );
    expect(textRes.stdout).not.toContain("\u001b[31m");
    expect(textRes.stdout).not.toContain("Line\nBreak");

    const jsonRes = await runCli(["sync", "maple", "--state-dir", stateDir, "--dry-run", "--json"], env);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      scheduled_jobs: {
        read: boolean;
        reason?: string;
        jobs: Array<{ name: string; kind: string; enabled: boolean }>;
        held_back: boolean;
        excluded_by_ignore: boolean;
      };
    };
    expect(parsed.scheduled_jobs.read).toBe(true);
    expect(parsed.scheduled_jobs.held_back).toBe(false);
    expect(parsed.scheduled_jobs.excluded_by_ignore).toBe(false);
    expect(parsed.scheduled_jobs.jobs).toHaveLength(3);
    expect(parsed.scheduled_jobs.jobs[0]).toEqual({ name: "Morning report", kind: "prompt", enabled: true });
    expect(parsed.scheduled_jobs.jobs[1]).toEqual({ name: "Backup", kind: "command", enabled: false });

    // >64 cap
    const capRoot = makeTmp();
    const manyJobs = Array.from({ length: 67 }, (_, i) => commandJob(`c${i}`, `Job ${i + 1}`, true, i));
    const capFix = createOpenClawFixture(capRoot, { jobs: manyJobs });
    const capRes = await runCli(["sync", "maple", "--state-dir", capFix.stateDir, "--dry-run"], {
      ARBORY_HOME: capFix.arboryHome,
      HOME: capRoot,
    });
    expect(capRes.exitCode).toBe(0);
    expect(capRes.stdout).toContain("Scheduled jobs (67).");
    expect(capRes.stdout).toContain("...and 3 more");
    expect(capRes.stdout).not.toContain('"Job 65"');

    // none
    const noneRoot = makeTmp();
    const noneFix = createOpenClawFixture(noneRoot, { jobs: [] });
    const noneText = await runCli(["sync", "maple", "--state-dir", noneFix.stateDir, "--dry-run"], {
      ARBORY_HOME: noneFix.arboryHome,
      HOME: noneRoot,
    });
    expect(noneText.exitCode).toBe(0);
    expect(noneText.stdout).toContain("Scheduled jobs: none.");
    const noneJson = await runCli(["sync", "maple", "--state-dir", noneFix.stateDir, "--dry-run", "--json"], {
      ARBORY_HOME: noneFix.arboryHome,
      HOME: noneRoot,
    });
    expect(JSON.parse(noneJson.stdout).scheduled_jobs).toEqual({
      read: true,
      jobs: [],
      held_back: false,
      excluded_by_ignore: false,
    });

    // not read
    const missingRoot = makeTmp();
    const missingFix = createOpenClawFixture(missingRoot, { withDb: false });
    const missingText = await runCli(["sync", "maple", "--state-dir", missingFix.stateDir, "--dry-run"], {
      ARBORY_HOME: missingFix.arboryHome,
      HOME: missingRoot,
    });
    expect(missingText.exitCode).toBe(0);
    expect(countOccurrences(missingText.stdout, NOT_READ_LINE)).toBe(1);
    expect(missingText.stdout).not.toContain("Scheduled jobs: none.");
    const missingJson = await runCli(["sync", "maple", "--state-dir", missingFix.stateDir, "--dry-run", "--json"], {
      ARBORY_HOME: missingFix.arboryHome,
      HOME: missingRoot,
    });
    expect(JSON.parse(missingJson.stdout).scheduled_jobs).toEqual({
      read: false,
      reason: "OpenClaw's database was not found",
      jobs: [],
      held_back: false,
      excluded_by_ignore: false,
    });

    // ignored
    const ignRoot = makeTmp();
    const ignFix = createOpenClawFixture(ignRoot, { withDb: false, ignoreJobs: true });
    const ignText = await runCli(["sync", "maple", "--state-dir", ignFix.stateDir, "--dry-run"], {
      ARBORY_HOME: ignFix.arboryHome,
      HOME: ignRoot,
    });
    expect(ignText.exitCode).toBe(0);
    expect(ignText.stdout).not.toContain(OPENCLAW_JOBS_NOT_READ);
    expect(ignText.stdout).not.toContain("Scheduled jobs: none.");
    const ignJson = await runCli(["sync", "maple", "--state-dir", ignFix.stateDir, "--dry-run", "--json"], {
      ARBORY_HOME: ignFix.arboryHome,
      HOME: ignRoot,
    });
    expect(JSON.parse(ignJson.stdout).scheduled_jobs).toEqual({
      read: false,
      jobs: [],
      held_back: false,
      excluded_by_ignore: true,
    });

    // held back (secret value nowhere in text or JSON)
    const secret = ["ghp", "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6"].join("_");
    const heldRoot = makeTmp();
    const heldFix = createOpenClawFixture(heldRoot, {
      jobs: [promptJob("h1", "Daily check", `Header\nToken: ${secret}`)],
    });
    const heldText = await runCli(["sync", "maple", "--state-dir", heldFix.stateDir, "--dry-run"], {
      ARBORY_HOME: heldFix.arboryHome,
      HOME: heldRoot,
    });
    expect(heldText.exitCode).toBe(0);
    expect(heldText.stdout).not.toContain(secret);
    expect(heldText.stdout).not.toContain("Scheduled jobs: none.");
    expect(heldText.stdout).toContain('scheduled jobs (possible secret in "Daily check")');
    const heldJson = await runCli(["sync", "maple", "--state-dir", heldFix.stateDir, "--dry-run", "--json"], {
      ARBORY_HOME: heldFix.arboryHome,
      HOME: heldRoot,
    });
    expect(heldJson.stdout).not.toContain(secret);
    const heldParsed = JSON.parse(heldJson.stdout) as {
      scheduled_jobs: { read: boolean; jobs: unknown[]; held_back: boolean; excluded_by_ignore: boolean };
    };
    expect(heldParsed.scheduled_jobs).toEqual({
      read: true,
      jobs: [],
      held_back: true,
      excluded_by_ignore: false,
    });
  });

  it("prints the not-read line exactly once in scan, sync, snapshot, and export, and does not repeat it in daemon", async () => {
    const cloud = await startFakeCloud();
    const root = makeTmp();
    const { stateDir, arboryHome } = createOpenClawFixture(root, { withDb: false });
    writeCloudConfig(arboryHome, cloud.url);
    const env = { ARBORY_HOME: arboryHome, HOME: root };

    const snap = await runCli(["snapshot", "maple", "--state-dir", stateDir], env);
    expect(snap.exitCode).toBe(0);
    expect(countOccurrences(snap.stdout + snap.stderr, NOT_READ_LINE)).toBe(1);

    const outZip = join(root, "maple.zip");
    const exp = await runCli(["export", "maple", "--state-dir", stateDir, "--out", outZip], env);
    expect(exp.exitCode).toBe(0);
    expect(countOccurrences(exp.stdout + exp.stderr, NOT_READ_LINE)).toBe(1);

    const scanNoWaitLines: string[] = [];
    await runScan({
      stateDir,
      arboryHome,
      homeDir: root,
      env,
      noWait: true,
      log: (m) => scanNoWaitLines.push(m),
      warn: (m) => scanNoWaitLines.push(m),
    });
    expect(countOccurrences(scanNoWaitLines.join("\n"), NOT_READ_LINE)).toBe(1);

    const scanLines: string[] = [];
    await runScan({
      stateDir,
      arboryHome,
      homeDir: root,
      env,
      pollIntervalMs: 10,
      waitMinutes: 0.1,
      log: (m) => scanLines.push(m),
      warn: (m) => scanLines.push(m),
    });
    expect(countOccurrences(scanLines.join("\n"), NOT_READ_LINE)).toBe(1);

    const syncRes = await runCli(["sync", "maple", "--state-dir", stateDir], env);
    expect(syncRes.exitCode).toBe(0);
    expect(countOccurrences(syncRes.stdout + syncRes.stderr, NOT_READ_LINE)).toBe(1);

    // Second daemon pass with no changes must not repeat the line.
    const daemonLogs: string[] = [];
    await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      homeDir: root,
      env,
      log: (m) => daemonLogs.push(m),
      warn: (m) => daemonLogs.push(m),
    });
    expect(daemonLogs.join("\n")).not.toContain(NOT_READ_LINE);
  });

  it("sync uploads one copy when only run times change and a second copy when a prompt changes", async () => {
    const cloud = await startFakeCloud();
    const root = makeTmp();
    const { stateDir, arboryHome } = createOpenClawFixture(root, {
      jobs: [promptJob("j1", "Morning report", "Write version one.")],
    });
    writeCloudConfig(arboryHome, cloud.url);
    const env = { ARBORY_HOME: arboryHome, HOME: root };

    const first = await runCli(["sync", "maple", "--state-dir", stateDir], env);
    expect(first.exitCode).toBe(0);
    expect(cloud.snapshots).toHaveLength(1);

    updateJobRuntimeFields(stateDir, "j1", {
      updatedAt: 1700000999000,
      runtimeUpdatedAtMs: 1700000999000,
      stateJson: JSON.stringify({ lastRunAtMs: 1700000998000, lastStatus: "ok" }),
    });
    const second = await runCli(["sync", "maple", "--state-dir", stateDir], env);
    expect(second.exitCode).toBe(0);
    expect(cloud.snapshots).toHaveLength(1);

    updateJobRuntimeFields(stateDir, "j1", {
      updatedAt: 1700001999000,
      runtimeUpdatedAtMs: 1700001999000,
      stateJson: JSON.stringify({ lastRunAtMs: 1700001998000, lastStatus: "ok" }),
      message: "Write version two.",
    });
    const third = await runCli(["sync", "maple", "--state-dir", stateDir], env);
    expect(third.exitCode).toBe(0);
    expect(cloud.snapshots).toHaveLength(2);
  });

  it("snapshot blocks on a secret in a scheduled job prompt without printing the secret", async () => {
    const secret = ["ghp", "L9k8J7h6G5f4D3s2A1p0O9i8U7y6T5r4"].join("_");
    const root = makeTmp();
    const { stateDir, arboryHome } = createOpenClawFixture(root, {
      jobs: [promptJob("s1", "Secret job", `Run check\nAuthorization: ${secret}`)],
    });
    const res = await runCli(["snapshot", "maple", "--state-dir", stateDir], {
      ARBORY_HOME: arboryHome,
      HOME: root,
    });
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("openclaw/automations.json");
    expect(res.stderr).toContain("(scheduled job 1 of 1)");
    expect(res.stdout + res.stderr).not.toContain(secret);
  });
});
