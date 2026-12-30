import {
  AgentIdentityRegistry,
  OPENCLAW_JOBS_BUNDLE_PATH,
  OPENCLAW_JOBS_FORMAT,
  OPENCLAW_JOBS_NOT_READ,
  OPENCLAW_JOBS_VERSION,
  openClawJobsNotReadReason,
  type CollectionResult,
} from "@arbory/core";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenClawAdapter } from "./index.js";
import {
  convertOpenClawJobRows,
  OPENCLAW_JOBS_REASON_CHANGING,
  OPENCLAW_JOBS_REASON_MULTIPLE_STORES,
  OPENCLAW_JOBS_REASON_NOT_FOUND,
  OPENCLAW_JOBS_REASON_UNKNOWN_SCHEMA,
  OPENCLAW_JOBS_REASON_UNREADABLE,
} from "./jobs.js";
import { sha256Hex } from "@arbory/core";

let bumpMtimeOnCopyCount = 0;
let bumpMtimeOnCopyMax = 0;
let bumpMtimeStep = 1;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    copyFileSync: (src: Parameters<typeof actual.copyFileSync>[0], dest: Parameters<typeof actual.copyFileSync>[1], mode?: number) => {
      actual.copyFileSync(src, dest, mode);
      if (
        typeof src === "string" &&
        src.endsWith("openclaw.sqlite") &&
        bumpMtimeOnCopyCount < bumpMtimeOnCopyMax
      ) {
        bumpMtimeOnCopyCount++;
        const future = new Date(Date.now() + 10_000 + bumpMtimeStep++ * 1000);
        actual.utimesSync(src, future, future);
      }
    },
  };
});

const tmpDirs: string[] = [];
const openDbs: DatabaseSync[] = [];
const dec = new TextDecoder();

function makeTmp(prefix = "arbory-oc-jobs-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore already closed
    }
  }
  bumpMtimeOnCopyCount = 0;
  bumpMtimeOnCopyMax = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      // Restore permissions so temp cleanup works after chmod tests.
      chmodSync(join(dir, ".openclaw", "state", "openclaw.sqlite-wal"), 0o600);
    } catch {
      // ignore missing
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const CRON_JOBS_DDL = `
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
`;

const CRON_SCRATCH_DDL = `
  CREATE TABLE cron_job_scratch (
    store_key TEXT NOT NULL,
    job_id TEXT NOT NULL,
    content TEXT NULL,
    revision INTEGER,
    source_sha256 TEXT,
    updated_at_ms INTEGER,
    PRIMARY KEY (store_key, job_id)
  );
`;

interface FixtureAgent {
  id: string;
  workspace?: string;
}

function createFixture(options?: {
  agents?: FixtureAgent[];
  configStyle?: "entries" | "list" | "none";
  ignoreLines?: string[];
  createDb?: boolean;
  walMode?: boolean;
}): {
  homeDir: string;
  stateDir: string;
  sqlitePath: string;
  wsFor: (id: string) => string;
  adapter: OpenClawAdapter;
  registry: AgentIdentityRegistry;
  openDb: () => DatabaseSync;
} {
  const homeDir = makeTmp();
  const stateDir = join(homeDir, ".openclaw");
  mkdirSync(join(stateDir, "state"), { recursive: true });
  const agents = options?.agents ?? [{ id: "maple" }];
  const wsMap = new Map<string, string>();
  for (const a of agents) {
    const ws = a.workspace ?? join(stateDir, `workspace-${a.id}`);
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "SOUL.md"), `# ${a.id}\n`, "utf8");
    if (options?.ignoreLines) {
      writeFileSync(join(ws, ".arboryignore"), options.ignoreLines.join("\n") + "\n", "utf8");
    }
    wsMap.set(a.id, ws);
  }

  const configStyle = options?.configStyle ?? "entries";
  if (configStyle === "entries") {
    const entries: Record<string, { workspace: string }> = {};
    for (const a of agents) entries[a.id] = { workspace: wsMap.get(a.id)! };
    writeFileSync(join(stateDir, "openclaw.json"), JSON.stringify({ agents: { entries } }), "utf8");
  } else if (configStyle === "list") {
    const list = agents.map((a) => ({ id: a.id === "main" ? undefined : a.id, workspace: wsMap.get(a.id)! }));
    writeFileSync(join(stateDir, "openclaw.json"), JSON.stringify({ agents: { list } }), "utf8");
  } else {
    writeFileSync(join(stateDir, "openclaw.json"), JSON.stringify({}), "utf8");
  }

  const sqlitePath = join(stateDir, "state", "openclaw.sqlite");
  const openDb = () => {
    const db = new DatabaseSync(sqlitePath);
    openDbs.push(db);
    return db;
  };
  if (options?.createDb !== false) {
    const db = openDb();
    if (options?.walMode) {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec(CRON_JOBS_DDL);
    db.exec(CRON_SCRATCH_DDL);
    if (!options?.walMode) {
      db.close();
      openDbs.pop();
    }
  }

  const registry = new AgentIdentityRegistry(join(homeDir, ".arbory", "identities.json"));
  const adapter = new OpenClawAdapter({ homeDir, stateDir, identityRegistry: registry });
  return {
    homeDir,
    stateDir,
    sqlitePath,
    wsFor: (id: string) => wsMap.get(id)!,
    adapter,
    registry,
    openDb,
  };
}

function insertJob(
  db: DatabaseSync,
  row: {
    store_key?: string;
    job_id: string;
    owner_agent_id?: string | null;
    name?: string;
    description?: string | null;
    enabled?: number;
    agent_id?: string | null;
    payload_kind?: string;
    job_json: unknown;
    state_json?: string;
    runtime_updated_at_ms?: number | null;
    sort_order?: number;
    updated_at?: number;
  },
): void {
  const jsonText = typeof row.job_json === "string" ? row.job_json : JSON.stringify(row.job_json);
  db.prepare(
    `INSERT INTO cron_jobs (
      store_key, job_id, owner_agent_id, name, description, enabled, agent_id,
      payload_kind, job_json, state_json, runtime_updated_at_ms, sort_order, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.store_key ?? "default",
    row.job_id,
    row.owner_agent_id ?? null,
    row.name ?? "Column Name",
    row.description ?? null,
    row.enabled ?? 1,
    row.agent_id ?? null,
    row.payload_kind ?? "agentTurn",
    jsonText,
    row.state_json ?? "{}",
    row.runtime_updated_at_ms ?? null,
    row.sort_order ?? 0,
    row.updated_at ?? 1798188472327,
  );
}

function insertScratch(
  db: DatabaseSync,
  storeKey: string,
  jobId: string,
  content: string | null,
): void {
  db.prepare(
    `INSERT INTO cron_job_scratch (store_key, job_id, content, revision, source_sha256, updated_at_ms)
     VALUES (?, ?, ?, 1, 'abc', 1798188472327)`,
  ).run(storeKey, jobId, content);
}

function getJobsBytes(result: CollectionResult): Uint8Array | undefined {
  return result.candidates.find((c) => c.bundle_path === OPENCLAW_JOBS_BUNDLE_PATH)?.bytes;
}

function getJobsJson(result: CollectionResult): { format: string; version: number; jobs: Record<string, unknown>[] } {
  const bytes = getJobsBytes(result);
  expect(bytes, "expected openclaw/automations.json candidate").toBeDefined();
  return JSON.parse(dec.decode(bytes!)) as {
    format: string;
    version: number;
    jobs: Record<string, unknown>[];
  };
}

describe("OpenClaw scheduled jobs", () => {
  it("converts every kind, field rule, schedule validation, delivery rule, and ordering", async () => {
    const fx = createFixture({ agents: [{ id: "maple" }] });
    const db = fx.openDb();
    const hostTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

    // sort_order 10, job_id z -> comes after sort_order 10, job_id a
    insertJob(db, {
      job_id: "01-cron",
      sort_order: 1,
      job_json: {
        id: "01-cron",
        agentId: "  MAPLE ",
        name: "Morning report",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "America/New_York", staggerMs: 5000 },
        payload: {
          kind: "agentTurn",
          message: "Write the morning report.",
          model: "vendor/model-x",
          fallbacks: ["vendor/model-y"],
          toolsAllow: ["read"],
          skipIfScratchEmpty: false,
        },
        delivery: { mode: "announce", channel: "telegram", to: "123456789" },
      },
    });
    insertScratch(db, "default", "01-cron", "remember this private note");

    insertJob(db, {
      job_id: "02-cron-defaults",
      sort_order: 2,
      job_json: {
        name: "Access turn",
        enabled: false,
        schedule: { kind: "cron", expr: "30 8 * * 1-5" },
        payload: {
          kind: "accessAgentTurn",
          message: "Check inbox.",
          toolsAllow: ["*"],
          fallbacks: [],
        },
        delivery: { mode: "announce", channel: "last" },
      },
    });
    insertScratch(db, "default", "02-cron-defaults", "   \t\n  ");

    insertJob(db, {
      job_id: "03-every-created-anchor",
      sort_order: 3,
      job_json: {
        name: "Every ten minutes",
        enabled: true,
        createdAtMs: 1798188472327,
        schedule: { kind: "every", everyMs: 600_000 },
        payload: { kind: "agentTurn", message: "Ping status." },
        delivery: { mode: "none", completionDestination: { mode: "webhook", to: "https://example.invalid/hook" } },
        idleOnly: true,
      },
    });
    insertScratch(db, "default", "03-every-created-anchor", null);

    insertJob(db, {
      job_id: "04-at-digits-and-nozone",
      sort_order: 4,
      job_json: {
        name: "At epoch digits",
        enabled: true,
        schedule: { kind: "at", at: "1800000000000" },
        payload: { kind: "agentTurn", message: "Run once." },
        delivery: { mode: "webhook" },
        activeHours: { start: "09:00", end: "17:00", timezone: "UTC" },
      },
    });

    insertJob(db, {
      job_id: "05-at-no-zone",
      sort_order: 5,
      job_json: {
        name: "At UTC naive",
        enabled: true,
        schedule: { kind: "at", at: "2027-06-15T10:30:00" },
        payload: { kind: "agentTurn", message: "Remind later.", skipIfScratchEmpty: true },
        delivery: { mode: "none" },
      },
    });

    // Invalid schedule values become "" / null / 0, never raw.
    insertJob(db, {
      job_id: "06-invalid-sched",
      sort_order: 6,
      job_json: {
        name: "Bad schedule fields",
        enabled: true,
        schedule: { kind: "cron", expr: "bad;expr$here", tz: "Not/A_Zone" },
        payload: { kind: "agentTurn", message: "Attempt." },
      },
    });
    insertJob(db, {
      job_id: "07-invalid-every-at",
      sort_order: 7,
      job_json: {
        name: "Bad every",
        enabled: true,
        schedule: { kind: "every", everyMs: -10 },
        payload: { kind: "agentTurn", message: "Attempt." },
      },
    });
    insertJob(db, {
      job_id: "08-invalid-at",
      sort_order: 8,
      job_json: {
        name: "Bad at",
        enabled: true,
        schedule: { kind: "at", at: "2027-02-30T10:00:00Z" },
        payload: { kind: "agentTurn", message: "Attempt." },
      },
    });

    // Non-prompt kinds and precedence rules.
    insertJob(db, {
      job_id: "09-top-level-plugin",
      sort_order: 9,
      job_json: {
        name: "Top plugin command",
        enabled: true,
        pluginCommand: { name: "hidden-plugin" },
        schedule: { kind: "cron", expr: "0 1 * * *" },
        payload: { kind: "agentTurn", message: "Must become command." },
      },
    });
    insertJob(db, {
      job_id: "10-command-payload",
      sort_order: 10,
      job_json: {
        name: "Shell command",
        enabled: false,
        schedule: { kind: "cron", expr: "0 2 * * *" },
        payload: { kind: "command", argv: ["echo", "hi"] },
      },
    });
    insertJob(db, {
      job_id: "11-script-payload",
      sort_order: 11,
      job_json: {
        name: "Operator script",
        enabled: true,
        schedule: { kind: "cron", expr: "0 3 * * *" },
        payload: { kind: "operatorScript", script: "print(1)" },
      },
    });
    insertJob(db, {
      job_id: "12-event-payload",
      sort_order: 12,
      job_json: {
        name: "System event",
        enabled: true,
        schedule: { kind: "cron", expr: "0 4 * * *" },
        payload: { kind: "systemEvent", text: "wake" },
      },
    });
    insertJob(db, {
      job_id: "13-event-schedule",
      sort_order: 13,
      job_json: {
        name: "Event schedule",
        enabled: true,
        schedule: { kind: "event", source: "webhook", options: {} },
        payload: { kind: "agentTurn", message: "Should be event." },
      },
    });
    insertJob(db, {
      job_id: "14-watch-schedule",
      sort_order: 14,
      job_json: {
        name: "Stream watch",
        enabled: true,
        schedule: { kind: "sandbox-stream", command: ["tail"], cwd: "/tmp", match: "err" },
        payload: { kind: "agentTurn", message: "Should be watch." },
      },
    });
    insertJob(db, {
      job_id: "15-unknown-json",
      sort_order: 15,
      name: "Fallback column name",
      enabled: 0,
      job_json: "[not-an-object]",
    });
    insertJob(db, {
      job_id: "16-blank-name-nonbool",
      sort_order: 16,
      name: "Column name kept",
      enabled: 1,
      job_json: {
        name: "   ",
        enabled: "yes",
        schedule: { kind: "on-exit", command: "true", cwd: "/tmp" },
        payload: { kind: "script", script: "x" },
      },
    });
    insertJob(db, {
      job_id: "17-tie-b",
      sort_order: 17,
      job_json: { name: "Tie B", enabled: true, payload: { kind: "weird" } },
    });
    insertJob(db, {
      job_id: "17-tie-a",
      sort_order: 17,
      job_json: { name: "Tie A", enabled: false, payload: { kind: "command" } },
    });
    insertJob(db, {
      job_id: "18-trigger-pacing",
      sort_order: 18,
      job_json: {
        name: "Conditioned",
        enabled: true,
        sessionKey: "agent:maple:main",
        schedule: { kind: "every", everyMs: 300_000, anchorMs: 1798188472000 },
        payload: { kind: "agentTurn", message: "Check." },
        trigger: { script: "return false" },
      },
    });
    insertJob(db, {
      job_id: "19-pacing",
      sort_order: 19,
      job_json: {
        name: "Paced",
        enabled: true,
        schedule: { kind: "every", everyMs: 300_000, anchorMs: 1798188472000 },
        payload: { kind: "agentTurn", message: "Check." },
        pacing: { min: 1, max: 5 },
      },
    });
    db.close();
    openDbs.pop();

    const result = await fx.adapter.discover().then((agents) => fx.adapter.collect(agents[0]!));
    const cand = result.candidates.find((c) => c.bundle_path === OPENCLAW_JOBS_BUNDLE_PATH);
    expect(cand).toMatchObject({
      bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
      runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
      slot: "runtime_asset",
      executable: false,
      mime_type: "application/json",
      trust_state: "trusted",
    });
    expect(cand?.source_abs_path).toBeUndefined();

    const rawText = dec.decode(cand!.bytes);
    expect(rawText.endsWith("\n")).toBe(true);
    const parsed = getJobsJson(result);
    expect(parsed.format).toBe(OPENCLAW_JOBS_FORMAT);
    expect(parsed.version).toBe(OPENCLAW_JOBS_VERSION);
    expect(rawText).toBe(`${JSON.stringify(parsed, null, 2)}\n`);

    expect(parsed.jobs[0]).toEqual({
      name: "Morning report",
      kind: "prompt",
      instruction: "Write the morning report.",
      enabled: true,
      schedule: { kind: "cron", expr: "0 9 * * *", tz: "America/New_York" },
      delivery: "telegram",
      own_model: true,
      tool_limits: true,
      private_notes: true,
      condition: false,
      active_hours: false,
    });
    expect(Object.keys(parsed.jobs[0]!)).toEqual([
      "name",
      "kind",
      "instruction",
      "enabled",
      "schedule",
      "delivery",
      "own_model",
      "tool_limits",
      "private_notes",
      "condition",
      "active_hours",
    ]);

    expect(parsed.jobs[1]).toEqual({
      name: "Access turn",
      kind: "prompt",
      instruction: "Check inbox.",
      enabled: false,
      schedule: { kind: "cron", expr: "30 8 * * 1-5", tz: hostTz },
      delivery: "chat",
      own_model: true,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    });

    expect(parsed.jobs[2]).toEqual({
      name: "Every ten minutes",
      kind: "prompt",
      instruction: "Ping status.",
      enabled: true,
      schedule: { kind: "every", every_ms: 600_000, anchor_at: new Date(1798188472327).toISOString() },
      delivery: "webhook",
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: true,
      active_hours: false,
    });

    expect(parsed.jobs[3]).toEqual({
      name: "At epoch digits",
      kind: "prompt",
      instruction: "Run once.",
      enabled: true,
      schedule: { kind: "at", at: new Date(1800000000000).toISOString() },
      delivery: "webhook",
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: true,
    });

    expect(parsed.jobs[4]).toEqual({
      name: "At UTC naive",
      kind: "prompt",
      instruction: "Remind later.",
      enabled: true,
      schedule: { kind: "at", at: "2027-06-15T10:30:00.000Z" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: true,
      active_hours: false,
    });

    expect(parsed.jobs[5]!.schedule).toEqual({ kind: "cron", expr: "", tz: null });
    expect(parsed.jobs[6]!.schedule).toEqual({ kind: "every", every_ms: 0, anchor_at: null });
    expect(parsed.jobs[7]!.schedule).toEqual({ kind: "at", at: "" });

    expect(parsed.jobs.slice(8, 18)).toEqual([
      { name: "Top plugin command", kind: "command", enabled: true },
      { name: "Shell command", kind: "command", enabled: false },
      { name: "Operator script", kind: "script", enabled: true },
      { name: "System event", kind: "event", enabled: true },
      { name: "Event schedule", kind: "event", enabled: true },
      { name: "Stream watch", kind: "watch", enabled: true },
      { name: "Fallback column name", kind: "unknown", enabled: false },
      { name: "Column name kept", kind: "watch", enabled: true },
      { name: "Tie A", kind: "command", enabled: false },
      { name: "Tie B", kind: "unknown", enabled: true },
    ]);
    expect(parsed.jobs[18]!.condition).toBe(true);
    expect(parsed.jobs[19]!.condition).toBe(true);
  });

  it("handles two agents, sessionKey attribution, no_agent, and legacy agents.list", async () => {
    const fx = createFixture({ agents: [{ id: "maple" }, { id: "cedar" }] });
    const db = fx.openDb();
    insertJob(db, {
      job_id: "j1",
      sort_order: 1,
      job_json: {
        agentId: "maple",
        name: "Maple own",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "Maple prompt." },
      },
    });
    insertJob(db, {
      job_id: "j2",
      sort_order: 2,
      job_json: {
        sessionKey: "agent:Cedar:daily",
        name: "Cedar secret job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 10 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "CEDAR_PRIVATE_PROMPT" },
      },
    });
    insertJob(db, {
      job_id: "j3",
      sort_order: 3,
      job_json: {
        name: "Unassigned job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 11 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "UNASSIGNED_PROMPT" },
      },
    });
    insertJob(db, {
      job_id: "j4",
      sort_order: 4,
      job_json: {
        agentId: "ghost",
        name: "Unknown agent job",
        enabled: false,
        schedule: { kind: "cron", expr: "0 12 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "GHOST_PROMPT" },
      },
    });
    db.close();
    openDbs.pop();

    const agents = await fx.adapter.discover();
    const maple = agents.find((a) => a.runtime_agent_id === "maple")!;
    const cedar = agents.find((a) => a.runtime_agent_id === "cedar")!;
    const mapleRes = await fx.adapter.collect(maple);
    const cedarRes = await fx.adapter.collect(cedar);

    const mapleJobs = getJobsJson(mapleRes).jobs;
    expect(mapleJobs).toEqual([
      {
        name: "Maple own",
        kind: "prompt",
        instruction: "Maple prompt.",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        delivery: null,
        own_model: false,
        tool_limits: false,
        private_notes: false,
        condition: false,
        active_hours: false,
      },
      { name: "Unassigned job", kind: "no_agent", enabled: true },
      { name: "Unknown agent job", kind: "no_agent", enabled: false },
    ]);
    expect(dec.decode(getJobsBytes(mapleRes)!)).not.toContain("Cedar secret job");
    expect(dec.decode(getJobsBytes(mapleRes)!)).not.toContain("CEDAR_PRIVATE_PROMPT");
    expect(dec.decode(getJobsBytes(mapleRes)!)).not.toContain("UNASSIGNED_PROMPT");
    expect(dec.decode(getJobsBytes(mapleRes)!)).not.toContain("GHOST_PROMPT");

    const cedarJobs = getJobsJson(cedarRes).jobs;
    expect(cedarJobs.map((j) => [j.name, j.kind])).toEqual([
      ["Cedar secret job", "prompt"],
      ["Unassigned job", "no_agent"],
      ["Unknown agent job", "no_agent"],
    ]);

    // Legacy agents.list where missing id defaults to "main"
    const legacy = createFixture({ agents: [{ id: "main" }, { id: "helper" }], configStyle: "list" });
    const ldb = legacy.openDb();
    insertJob(ldb, {
      job_id: "l1",
      job_json: {
        agentId: "main",
        name: "Main job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "Run main." },
      },
    });
    ldb.close();
    openDbs.pop();
    const lAgents = await legacy.adapter.discover();
    const mainAgent = lAgents.find((a) => a.runtime_agent_id === "main")!;
    const helperAgent = lAgents.find((a) => a.runtime_agent_id === "helper")!;
    expect(getJobsJson(await legacy.adapter.collect(mainAgent)).jobs.map((j) => j.name)).toEqual(["Main job"]);
    expect(getJobsJson(await legacy.adapter.collect(helperAgent)).jobs).toEqual([]);
  });

  it("writes an empty jobs file when cron_jobs has zero rows and still reads jobs with an injected provenanceProber", async () => {
    const fx = createFixture({ agents: [{ id: "maple" }] });
    const agents = await fx.adapter.discover();
    const emptyRes = await fx.adapter.collect(agents[0]!);
    expect(getJobsJson(emptyRes)).toEqual({
      format: OPENCLAW_JOBS_FORMAT,
      version: OPENCLAW_JOBS_VERSION,
      jobs: [],
    });
    expect(openClawJobsNotReadReason(emptyRes.skipped)).toBeNull();

    const db = fx.openDb();
    insertJob(db, {
      job_id: "j1",
      job_json: {
        name: "Still read",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "Hello." },
      },
    });
    db.close();
    openDbs.pop();

    const withProber = await fx.adapter.collect(agents[0]!, {
      provenanceProber: () => new Set<string>(),
    });
    expect(getJobsJson(withProber).jobs.map((j) => j.name)).toEqual(["Still read"]);
  });

  it("reports every not-read case without writing a file", async () => {
    // 1. Not found
    const missing = createFixture({ createDb: false });
    const missingRes = await missing.adapter.collect((await missing.adapter.discover())[0]!);
    expect(getJobsBytes(missingRes)).toBeUndefined();
    expect(openClawJobsNotReadReason(missingRes.skipped)).toBe(OPENCLAW_JOBS_REASON_NOT_FOUND);
    expect(missingRes.skipped).toContainEqual({
      path: OPENCLAW_JOBS_BUNDLE_PATH,
      reason: "excluded_by_adapter",
      detail: `${OPENCLAW_JOBS_NOT_READ}: ${OPENCLAW_JOBS_REASON_NOT_FOUND}`,
    });

    // 2. Corrupt database
    const corrupt = createFixture({ createDb: false });
    writeFileSync(corrupt.sqlitePath, "not a sqlite file at all", "utf8");
    const corruptRes = await corrupt.adapter.collect((await corrupt.adapter.discover())[0]!);
    expect(getJobsBytes(corruptRes)).toBeUndefined();
    expect(openClawJobsNotReadReason(corruptRes.skipped)).toBe(OPENCLAW_JOBS_REASON_UNREADABLE);

    // 3. Forged database inside workspace
    const forged = createFixture({ createDb: false });
    const wsDb = join(forged.wsFor("maple"), "fake.sqlite");
    writeFileSync(wsDb, "placeholder", "utf8");
    symlinkSync(wsDb, forged.sqlitePath);
    const forgedRes = await forged.adapter.collect((await forged.adapter.discover())[0]!);
    expect(getJobsBytes(forgedRes)).toBeUndefined();
    expect(openClawJobsNotReadReason(forgedRes.skipped)).toBe(OPENCLAW_JOBS_REASON_UNREADABLE);

    // 4. Unknown schema (missing table)
    const noTable = createFixture({ createDb: false });
    const ndb = noTable.openDb();
    ndb.exec("CREATE TABLE other_table (id INTEGER PRIMARY KEY);");
    ndb.close();
    openDbs.pop();
    const noTableRes = await noTable.adapter.collect((await noTable.adapter.discover())[0]!);
    expect(getJobsBytes(noTableRes)).toBeUndefined();
    expect(openClawJobsNotReadReason(noTableRes.skipped)).toBe(OPENCLAW_JOBS_REASON_UNKNOWN_SCHEMA);

    // 5. Unknown schema (missing column)
    const badCols = createFixture({ createDb: false });
    const bdb = badCols.openDb();
    bdb.exec("CREATE TABLE cron_jobs (store_key TEXT, job_id TEXT, name TEXT);");
    bdb.close();
    openDbs.pop();
    const badColsRes = await badCols.adapter.collect((await badCols.adapter.discover())[0]!);
    expect(getJobsBytes(badColsRes)).toBeUndefined();
    expect(openClawJobsNotReadReason(badColsRes.skipped)).toBe(OPENCLAW_JOBS_REASON_UNKNOWN_SCHEMA);

    // 6. Multiple stores
    const multi = createFixture();
    const mdb = multi.openDb();
    insertJob(mdb, {
      store_key: "store-a",
      job_id: "j1",
      job_json: { name: "A", enabled: true, payload: { kind: "command" } },
    });
    insertJob(mdb, {
      store_key: "store-b",
      job_id: "j2",
      job_json: { name: "B", enabled: true, payload: { kind: "command" } },
    });
    mdb.close();
    openDbs.pop();
    const multiRes = await multi.adapter.collect((await multi.adapter.discover())[0]!);
    expect(getJobsBytes(multiRes)).toBeUndefined();
    expect(openClawJobsNotReadReason(multiRes.skipped)).toBe(OPENCLAW_JOBS_REASON_MULTIPLE_STORES);

    // 7. Unreadable -wal sibling (when running as non-root)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const badWal = createFixture({ walMode: true });
      const wdb = badWal.openDb();
      insertJob(wdb, {
        job_id: "w1",
        job_json: { name: "In WAL", enabled: true, payload: { kind: "command" } },
      });
      const walPath = `${badWal.sqlitePath}-wal`;
      expect(existsSync(walPath)).toBe(true);
      chmodSync(walPath, 0o000);
      const badWalRes = await badWal.adapter.collect((await badWal.adapter.discover())[0]!);
      expect(getJobsBytes(badWalRes)).toBeUndefined();
      expect(openClawJobsNotReadReason(badWalRes.skipped)).toBe(OPENCLAW_JOBS_REASON_UNREADABLE);
    }

    // 8. Pure function sanity for invalid json/non-object
    const converted = convertOpenClawJobRows(
      [{ store_key: "s", job_id: "1", name: "Col", enabled: 1, job_json: "null", sort_order: 0 }],
      { currentAgentId: "maple", knownAgentIds: new Set(["maple"]) },
    );
    expect(converted).toEqual([{ name: "Col", kind: "unknown", enabled: true }]);
  });

  it("ignores openclaw/automations.json when .arboryignore matches and does not read the table", async () => {
    const fx = createFixture({
      createDb: false,
      ignoreLines: [OPENCLAW_JOBS_BUNDLE_PATH],
    });
    // Even with a corrupt DB, ignore skips reading the job table completely.
    writeFileSync(fx.sqlitePath, "corrupt", "utf8");
    const res = await fx.adapter.collect((await fx.adapter.discover())[0]!);
    expect(getJobsBytes(res)).toBeUndefined();
    expect(openClawJobsNotReadReason(res.skipped)).toBeNull();
    expect(res.skipped).toContainEqual({
      path: OPENCLAW_JOBS_BUNDLE_PATH,
      reason: "excluded_by_ignore",
      detail: "Matched .arboryignore",
    });
  });

  it("produces identical bytes when only runtime/scratch text changes, and different bytes on meaningful edits", async () => {
    const fx = createFixture();
    const agent = (await fx.adapter.discover())[0]!;
    const writeState = (opts: {
      name: string;
      message: string;
      expr: string;
      enabled: boolean;
      stateJson: string;
      runtimeUpdatedAt: number;
      updatedAt: number;
      scratch: string;
    }) => {
      const db = fx.openDb();
      db.exec("DELETE FROM cron_jobs; DELETE FROM cron_job_scratch;");
      insertJob(db, {
        job_id: "stable-1",
        job_json: {
          name: opts.name,
          enabled: opts.enabled,
          createdAtMs: 1798188472000,
          schedule: { kind: "cron", expr: opts.expr, tz: "UTC" },
          payload: { kind: "agentTurn", message: opts.message },
          state: { lastRunAtMs: opts.runtimeUpdatedAt, consecutiveErrors: opts.updatedAt % 5 },
        },
        state_json: opts.stateJson,
        runtime_updated_at_ms: opts.runtimeUpdatedAt,
        updated_at: opts.updatedAt,
      });
      insertScratch(db, "default", "stable-1", opts.scratch);
      db.close();
      openDbs.pop();
    };

    const base = {
      name: "Daily check",
      message: "Check health.",
      expr: "0 9 * * *",
      enabled: true,
      stateJson: '{"lastRunAtMs":1}',
      runtimeUpdatedAt: 1000,
      updatedAt: 1000,
      scratch: "first private note",
    };
    writeState(base);
    const baseBytes = dec.decode(getJobsBytes(await fx.adapter.collect(agent))!);

    writeState({
      ...base,
      stateJson: '{"lastRunAtMs":999999,"runs":42}',
      runtimeUpdatedAt: 999999,
      updatedAt: 888888,
      scratch: "completely different private note",
    });
    expect(dec.decode(getJobsBytes(await fx.adapter.collect(agent))!)).toBe(baseBytes);

    writeState({ ...base, name: "Daily check v2" });
    expect(dec.decode(getJobsBytes(await fx.adapter.collect(agent))!)).not.toBe(baseBytes);

    writeState({ ...base, message: "Check health thoroughly." });
    expect(dec.decode(getJobsBytes(await fx.adapter.collect(agent))!)).not.toBe(baseBytes);

    writeState({ ...base, expr: "0 10 * * *" });
    expect(dec.decode(getJobsBytes(await fx.adapter.collect(agent))!)).not.toBe(baseBytes);

    writeState({ ...base, enabled: false });
    expect(dec.decode(getJobsBytes(await fx.adapter.collect(agent))!)).not.toBe(baseBytes);
  });

  it("never leaks any marker from forbidden fields into the collection result, bytes, or console", async () => {
    const markers = [
      "MKR_DESCRIPTION",
      "MKR_ARGV",
      "MKR_ENV",
      "MKR_CWD",
      "MKR_INPUT",
      "MKR_SCRIPT",
      "MKR_TRIGGER_SCRIPT",
      "MKR_SCHED_CMD",
      "MKR_SCHED_CWD",
      "MKR_SCHED_MATCH",
      "MKR_SCHED_SOURCE",
      "MKR_DELIVERY_TO",
      "MKR_ACCOUNT_ID",
      "MKR_THREAD_ID",
      "MKR_FAILURE_DEST",
      "MKR_COMPLETION_TO",
      "MKR_MODEL",
      "MKR_FALLBACK",
      "MKR_TOOL",
      "MKR_SCRATCH",
      "MKR_OPERATOR_SOURCE",
      "MKR_SESSION_KEY",
      "MKR_STATE_JSON",
      "MKR_OWNER",
      "MKR_EXTRA_TOP",
      "MKR_EXTRA_SCHED",
      "MKR_EXTRA_PAYLOAD",
      "MKR_EXTRA_DELIVERY",
      "MKR_OTHER_AGENT_ID",
      "MKR_OTHER_JOB_NAME",
      "MKR_OTHER_PROMPT",
    ];

    const fx = createFixture({ agents: [{ id: "maple" }, { id: "MKR_OTHER_AGENT_ID" }] });
    const db = fx.openDb();
    insertJob(db, {
      job_id: "leak-prompt",
      owner_agent_id: "MKR_OWNER",
      description: "MKR_DESCRIPTION",
      state_json: JSON.stringify({ lastError: "MKR_STATE_JSON" }),
      job_json: {
        name: "Safe prompt",
        description: "MKR_DESCRIPTION",
        enabled: true,
        sessionKey: "agent:maple:MKR_SESSION_KEY",
        operatorSource: { user: "MKR_OPERATOR_SOURCE" },
        unknownTop: "MKR_EXTRA_TOP",
        trigger: { script: "MKR_TRIGGER_SCRIPT" },
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC", extra: "MKR_EXTRA_SCHED" },
        payload: {
          kind: "agentTurn",
          message: "Normal instruction.",
          model: "MKR_MODEL",
          fallbacks: ["MKR_FALLBACK"],
          toolsAllow: ["MKR_TOOL"],
          extra: "MKR_EXTRA_PAYLOAD",
        },
        delivery: {
          mode: "announce",
          channel: "telegram",
          to: "MKR_DELIVERY_TO",
          accountId: "MKR_ACCOUNT_ID",
          threadId: "MKR_THREAD_ID",
          failureDestination: { to: "MKR_FAILURE_DEST" },
          completionDestination: { mode: "webhook", to: "MKR_COMPLETION_TO" },
          extra: "MKR_EXTRA_DELIVERY",
        },
      },
    });
    insertScratch(db, "default", "leak-prompt", "MKR_SCRATCH");
    insertJob(db, {
      job_id: "leak-cmd",
      job_json: {
        agentId: "maple",
        name: "Safe cmd",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        payload: {
          kind: "command",
          argv: ["MKR_ARGV"],
          env: { SECRET: "MKR_ENV" },
          cwd: "MKR_CWD",
          input: "MKR_INPUT",
        },
      },
    });
    insertJob(db, {
      job_id: "leak-script",
      job_json: {
        agentId: "maple",
        name: "Safe script",
        enabled: true,
        schedule: { kind: "event", source: "MKR_SCHED_SOURCE", options: {} },
        payload: { kind: "script", script: "MKR_SCRIPT" },
      },
    });
    insertJob(db, {
      job_id: "leak-watch",
      job_json: {
        agentId: "maple",
        name: "Safe watch",
        enabled: true,
        schedule: {
          kind: "stream",
          command: ["MKR_SCHED_CMD"],
          cwd: "MKR_SCHED_CWD",
          match: "MKR_SCHED_MATCH",
        },
        payload: { kind: "agentTurn", message: "Should stay watch" },
      },
    });
    insertJob(db, {
      job_id: "leak-other",
      job_json: {
        agentId: "MKR_OTHER_AGENT_ID",
        name: "MKR_OTHER_JOB_NAME",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "MKR_OTHER_PROMPT" },
      },
    });
    db.close();
    openDbs.pop();

    const consoleCalls: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => consoleCalls.push(args.join(" ")));
    vi.spyOn(console, "warn").mockImplementation((...args) => consoleCalls.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => consoleCalls.push(args.join(" ")));

    const agents = await fx.adapter.discover();
    const maple = agents.find((a) => a.runtime_agent_id === "maple")!;
    const result = await fx.adapter.collect(maple);

    const serialized = JSON.stringify({
      ...result,
      candidates: result.candidates.map((c) => ({ ...c, bytes: dec.decode(c.bytes) })),
    });
    const allConsole = consoleCalls.join("\n");

    for (const marker of markers) {
      expect(serialized, `marker leaked in result/bytes: ${marker}`).not.toContain(marker);
      expect(allConsole, `marker leaked in console: ${marker}`).not.toContain(marker);
    }
  });

  it("leaves database, -wal, -shm, and folder listing untouched while reading rows only in WAL", async () => {
    const fx = createFixture({ walMode: true });
    const db = fx.openDb();
    db.exec("PRAGMA wal_autocheckpoint = 0;");
    insertJob(db, {
      job_id: "wal-only-1",
      job_json: {
        name: "WAL job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "Read from WAL." },
      },
    });

    const stateSubdir = join(fx.stateDir, "state");
    const snapshotDir = () => {
      const names = readdirSync(stateSubdir).sort();
      const contents = new Map<string, Buffer>();
      for (const name of names) {
        contents.set(name, readFileSync(join(stateSubdir, name)));
      }
      return { names, contents };
    };

    const before = snapshotDir();
    expect(before.names).toContain("openclaw.sqlite-wal");

    const res = await fx.adapter.collect((await fx.adapter.discover())[0]!);
    expect(getJobsJson(res).jobs.map((j) => j.name)).toEqual(["WAL job"]);

    const after = snapshotDir();
    expect(after.names).toEqual(before.names);
    for (const name of before.names) {
      expect(after.contents.get(name)!.equals(before.contents.get(name)!), `${name} changed`).toBe(true);
    }
  });

  it("cleans TMPDIR after success, corrupt database, and unknown table", async () => {
    const okFx = createFixture();
    const okAgent = (await okFx.adapter.discover())[0]!;

    const badFx = createFixture({ createDb: false });
    writeFileSync(badFx.sqlitePath, "corrupt bytes", "utf8");
    const badAgent = (await badFx.adapter.discover())[0]!;

    const unkFx = createFixture({ createDb: false });
    const udb = unkFx.openDb();
    udb.exec("CREATE TABLE unrelated (x TEXT);");
    udb.close();
    openDbs.pop();
    const unkAgent = (await unkFx.adapter.discover())[0]!;

    const customTmp = makeTmp("arbory-oc-empty-tmp-");
    vi.stubEnv("TMPDIR", customTmp);

    // Success
    const okRes = await okFx.adapter.collect(okAgent);
    expect(getJobsJson(okRes).jobs).toEqual([]);
    expect(readdirSync(customTmp)).toEqual([]);

    // Corrupt
    const badRes = await badFx.adapter.collect(badAgent);
    expect(openClawJobsNotReadReason(badRes.skipped)).toBe(OPENCLAW_JOBS_REASON_UNREADABLE);
    expect(readdirSync(customTmp)).toEqual([]);

    // Unknown table
    const unkRes = await unkFx.adapter.collect(unkAgent);
    expect(openClawJobsNotReadReason(unkRes.skipped)).toBe(OPENCLAW_JOBS_REASON_UNKNOWN_SCHEMA);
    expect(readdirSync(customTmp)).toEqual([]);
  });

  it("retries up to 3 times on a changing database, reports changing for jobs, and keeps provenance working", async () => {
    const fx = createFixture();
    const ws = fx.wsFor("maple");
    const memContent = "Trusted memory.\n";
    writeFileSync(join(ws, "MEMORY.md"), memContent, "utf8");
    const wsKey = sha256Hex(ws);
    const relHash = sha256Hex("MEMORY.md");
    const fileHash = sha256Hex(memContent);

    const db = fx.openDb();
    db.exec(`
      CREATE TABLE plugin_state_entries (
        plugin_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        value_json TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
    ).run(
      "core:memory-artifact-provenance",
      "workspace-files",
      `${wsKey}:${relHash}`,
      JSON.stringify({
        workspaceKey: wsKey,
        relativePath: "MEMORY.md",
        originClass: "agent",
        fileHash,
      }),
    );
    insertJob(db, {
      job_id: "j1",
      job_json: {
        name: "Changing job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "Check." },
      },
    });
    db.close();
    openDbs.pop();

    const agent = (await fx.adapter.discover())[0]!;

    // Changing on all 3 tries -> jobs = changing, provenance still trusted.
    bumpMtimeOnCopyCount = 0;
    bumpMtimeOnCopyMax = 10;
    const stillChanging = await fx.adapter.collect(agent);
    expect(bumpMtimeOnCopyCount).toBe(3);
    expect(getJobsBytes(stillChanging)).toBeUndefined();
    expect(openClawJobsNotReadReason(stillChanging.skipped)).toBe(OPENCLAW_JOBS_REASON_CHANGING);
    expect(stillChanging.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe(
      "trusted",
    );

    // Changing once, then stable -> retries and succeeds on try 2.
    bumpMtimeOnCopyCount = 0;
    bumpMtimeOnCopyMax = 1;
    const recovered = await fx.adapter.collect(agent);
    expect(bumpMtimeOnCopyCount).toBe(1);
    expect(getJobsJson(recovered).jobs.map((j) => j.name)).toEqual(["Changing job"]);

    // Verify failure isolation: missing cron_jobs does not break provenance.
    const isoFx = createFixture({ createDb: false });
    const isoWs = isoFx.wsFor("maple");
    writeFileSync(join(isoWs, "MEMORY.md"), memContent, "utf8");
    const isoWsKey = sha256Hex(isoWs);
    const idb = isoFx.openDb();
    idb.exec(`
      CREATE TABLE plugin_state_entries (
        plugin_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        value_json TEXT NOT NULL
      );
    `);
    idb.prepare(
      "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
    ).run(
      "core:memory-artifact-provenance",
      "workspace-files",
      `${isoWsKey}:${relHash}`,
      JSON.stringify({
        workspaceKey: isoWsKey,
        relativePath: "MEMORY.md",
        originClass: "agent",
        fileHash,
      }),
    );
    idb.close();
    openDbs.pop();

    const isoRes = await isoFx.adapter.collect((await isoFx.adapter.discover())[0]!);
    expect(openClawJobsNotReadReason(isoRes.skipped)).toBe(OPENCLAW_JOBS_REASON_UNKNOWN_SCHEMA);
    expect(isoRes.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("trusted");
  });

  it("normalizes OpenClaw agent ids with spaces/punctuation and treats empty normalized ids as no_agent", async () => {
    const fx = createFixture({ agents: [{ id: "My Bot" }, { id: "Other" }] });
    const db = fx.openDb();
    insertJob(db, {
      job_id: "norm-1",
      sort_order: 1,
      job_json: {
        agentId: "my-bot",
        name: "My Bot job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "Run for My Bot." },
      },
    });
    insertJob(db, {
      job_id: "norm-2",
      sort_order: 2,
      job_json: {
        agentId: "!!!",
        name: "Punctuation agent job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 10 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "No valid agent." },
      },
    });
    db.close();
    openDbs.pop();

    const agents = await fx.adapter.discover();
    const myBot = agents.find((a) => a.runtime_agent_id === "My Bot")!;
    const other = agents.find((a) => a.runtime_agent_id === "Other")!;

    const myBotJobs = getJobsJson(await fx.adapter.collect(myBot)).jobs;
    const otherJobs = getJobsJson(await fx.adapter.collect(other)).jobs;

    expect(myBotJobs).toEqual([
      {
        name: "My Bot job",
        kind: "prompt",
        instruction: "Run for My Bot.",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        delivery: null,
        own_model: false,
        tool_limits: false,
        private_notes: false,
        condition: false,
        active_hours: false,
      },
      { name: "Punctuation agent job", kind: "no_agent", enabled: true },
    ]);
    expect(otherJobs).toEqual([
      { name: "Punctuation agent job", kind: "no_agent", enabled: true },
    ]);
  });

  it("leaves out OpenClaw's own Memory Dreaming Promotion housekeeping job while keeping partial matches and other jobs in order", () => {
    const dreamingRow = (jobId: string, enabled: boolean, message: string) => ({
      store_key: "default",
      job_id: jobId,
      name: "Memory Dreaming Promotion",
      enabled: enabled ? 1 : 0,
      sort_order: 2,
      job_json: JSON.stringify({
        id: jobId,
        declarationKey: "memory-core:memory-dreaming-promotion",
        name: "Memory Dreaming Promotion",
        description:
          "[managed-by=memory-core.short-term-promotion] Promote weighted short-term recalls into MEMORY.md (limit=10, ...).",
        enabled,
        createdAtMs: 1798227729431,
        schedule: { kind: "cron", expr: "0 3 * * *" },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: {
          kind: "agentTurn",
          message,
          lightContext: true,
          toolsAllow: ["*"],
        },
        delivery: { mode: "none" },
        scheduledToolPolicy: { version: 1, mode: "trusted" },
        state: {},
      }),
    });

    const firstJob = {
      store_key: "default",
      job_id: "first",
      name: "First job",
      enabled: 1,
      sort_order: 1,
      job_json: JSON.stringify({
        agentId: "maple",
        name: "First job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "Run first." },
      }),
    };
    const sameNameOnly = {
      store_key: "default",
      job_id: "same-name",
      name: "Memory Dreaming Promotion",
      enabled: 1,
      sort_order: 3,
      job_json: JSON.stringify({
        agentId: "maple",
        name: "Memory Dreaming Promotion",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "User prompt with the same name." },
      }),
    };
    const sameKeyOnly = {
      store_key: "default",
      job_id: "same-key",
      name: "Custom dreaming key",
      enabled: 1,
      sort_order: 4,
      job_json: JSON.stringify({
        agentId: "maple",
        declarationKey: "memory-core:memory-dreaming-promotion",
        name: "Custom dreaming key",
        enabled: true,
        schedule: { kind: "cron", expr: "0 10 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "User prompt with another message." },
      }),
    };
    const sameMessageOnly = {
      store_key: "default",
      job_id: "same-message",
      name: "Custom dreaming message",
      enabled: 0,
      sort_order: 5,
      job_json: JSON.stringify({
        agentId: "maple",
        name: "Custom dreaming message",
        enabled: false,
        schedule: { kind: "cron", expr: "0 11 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "__openclaw_memory_core_short_term_promotion_dream__" },
      }),
    };
    const lastJob = {
      store_key: "default",
      job_id: "last",
      name: "Last job",
      enabled: 1,
      sort_order: 6,
      job_json: JSON.stringify({
        name: "Last job",
        enabled: true,
        schedule: { kind: "cron", expr: "0 12 * * *", tz: "UTC" },
        payload: { kind: "agentTurn", message: "Run last." },
      }),
    };

    const rows = [
      firstJob,
      dreamingRow("dream-on", true, "__openclaw_memory_core_short_term_promotion_dream__"),
      dreamingRow("dream-off", false, "  __openclaw_memory_core_short_term_promotion_dream__  "),
      sameNameOnly,
      sameKeyOnly,
      sameMessageOnly,
      lastJob,
    ];

    const expectedKept = (lastKind: "prompt" | "no_agent") => [
      {
        name: "First job",
        kind: "prompt",
        instruction: "Run first.",
        enabled: true,
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        delivery: null,
        own_model: false,
        tool_limits: false,
        private_notes: false,
        condition: false,
        active_hours: false,
      },
      {
        name: "Memory Dreaming Promotion",
        kind: "prompt",
        instruction: "User prompt with the same name.",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        delivery: null,
        own_model: false,
        tool_limits: false,
        private_notes: false,
        condition: false,
        active_hours: false,
      },
      {
        name: "Custom dreaming key",
        kind: "prompt",
        instruction: "User prompt with another message.",
        enabled: true,
        schedule: { kind: "cron", expr: "0 10 * * *", tz: "UTC" },
        delivery: null,
        own_model: false,
        tool_limits: false,
        private_notes: false,
        condition: false,
        active_hours: false,
      },
      {
        name: "Custom dreaming message",
        kind: "prompt",
        instruction: "__openclaw_memory_core_short_term_promotion_dream__",
        enabled: false,
        schedule: { kind: "cron", expr: "0 11 * * *", tz: "UTC" },
        delivery: null,
        own_model: false,
        tool_limits: false,
        private_notes: false,
        condition: false,
        active_hours: false,
      },
      lastKind === "prompt"
        ? {
            name: "Last job",
            kind: "prompt",
            instruction: "Run last.",
            enabled: true,
            schedule: { kind: "cron", expr: "0 12 * * *", tz: "UTC" },
            delivery: null,
            own_model: false,
            tool_limits: false,
            private_notes: false,
            condition: false,
            active_hours: false,
          }
        : { name: "Last job", kind: "no_agent", enabled: true },
    ];

    // Single known agent: both enabled and disabled dreaming rows are omitted, others keep order and content.
    expect(
      convertOpenClawJobRows(rows, {
        currentAgentId: "maple",
        knownAgentIds: new Set(["maple"]),
      }),
    ).toEqual(expectedKept("prompt"));

    // Two known agents: both enabled and disabled dreaming rows are omitted for both agents.
    expect(
      convertOpenClawJobRows(rows, {
        currentAgentId: "maple",
        knownAgentIds: new Set(["maple", "cedar"]),
      }),
    ).toEqual(expectedKept("no_agent"));

    expect(
      convertOpenClawJobRows(rows, {
        currentAgentId: "cedar",
        knownAgentIds: new Set(["maple", "cedar"]),
      }),
    ).toEqual([{ name: "Last job", kind: "no_agent", enabled: true }]);
  });

  describe("strict shape check for OpenClaw's Memory Dreaming Promotion job", () => {
    const realDreamingJob = {
      id: "d3e800f7-191f-4ef9-b8e6-7fc96896cdbc",
      declarationKey: "memory-core:memory-dreaming-promotion",
      name: "Memory Dreaming Promotion",
      description:
        "[managed-by=memory-core.short-term-promotion] Promote weighted short-term recalls into MEMORY.md (limit=10, minScore=0.750, minRecallCount=3, minUniqueQueries=3, recencyHalfLifeDays=14, maxAgeDays=30).",
      enabled: false,
      createdAtMs: 1798227729431,
      schedule: { kind: "cron", expr: "0 3 * * *" },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: {
        kind: "agentTurn",
        message: "__openclaw_memory_core_short_term_promotion_dream__",
        lightContext: true,
        toolsAllow: ["*"],
      },
      delivery: { mode: "none" },
      scheduledToolPolicy: { version: 1, mode: "trusted" },
      state: {},
    };

    const rowFor = (jobId: string, job: Record<string, unknown>) => ({
      store_key: "default",
      job_id: jobId,
      name: "Memory Dreaming Promotion",
      enabled: job.enabled ? 1 : 0,
      sort_order: 1,
      job_json: JSON.stringify(job),
    });

    it.each([false, true])("skips the real OpenClaw 2026.12.20 row when enabled is %s", (enabled) => {
      const jobs = convertOpenClawJobRows([rowFor(`dream-${enabled}`, { ...realDreamingJob, enabled })], {
        currentAgentId: "maple",
        knownAgentIds: new Set(["maple"]),
      });
      expect(jobs).toEqual([]);
    });

    it.each([
      {
        label: "schedule stream with a command",
        patch: { schedule: { kind: "stream", command: ["tail", "-f", "/tmp/log"] } },
        expectedKind: "watch",
      },
      {
        label: "schedule on-exit with a command",
        patch: { schedule: { kind: "on-exit", command: "echo done" } },
        expectedKind: "watch",
      },
      {
        label: "extra unknown key in schedule",
        patch: { schedule: { kind: "cron", expr: "0 3 * * *", extraField: true } },
        expectedKind: "prompt",
      },
      {
        label: "top-level trigger",
        patch: { trigger: { script: "return true" } },
        expectedKind: "prompt",
      },
      {
        label: "top-level pluginCommand",
        patch: { pluginCommand: { name: "extra-plugin" } },
        expectedKind: "command",
      },
      {
        label: "top-level agentId of the agent",
        patch: { agentId: "maple" },
        expectedKind: "prompt",
      },
      {
        label: "delivery to a channel",
        patch: { delivery: { mode: "announce", channel: "telegram", to: "12345" } },
        expectedKind: "prompt",
      },
      {
        label: "payload.model",
        patch: { payload: { ...realDreamingJob.payload, model: "vendor/model-x" } },
        expectedKind: "prompt",
      },
    ])("does not skip variant ($label) and shows it as on", ({ label, patch, expectedKind }) => {
      const jobs = convertOpenClawJobRows(
        [rowFor(`variant-${label}`, { ...realDreamingJob, enabled: true, ...patch })],
        {
          currentAgentId: "maple",
          knownAgentIds: new Set(["maple"]),
        },
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        name: "Memory Dreaming Promotion",
        kind: expectedKind,
        enabled: true,
      });
    });
  });
});
