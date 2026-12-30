import { importBundleToOpenBotZip } from "@arbory/adapter-openbot";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { AgentIdentityRegistry, buildBundle } from "@arbory/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

const tmpDirs: string[] = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-cli-oc-jobs-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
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

describe("OpenClaw -> buildBundle -> OpenBot export scheduled jobs", () => {
  it("moves supported prompt jobs switched off and keeps every unsupported kind behind with a reason", async () => {
    const fixedNow = new Date("2027-03-01T12:00:00.000Z");
    const homeDir = makeTmp();
    const stateDir = join(homeDir, ".openclaw");
    const ws = join(stateDir, "workspace-maple");
    mkdirSync(join(stateDir, "state"), { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "SOUL.md"), "# Maple\n", "utf8");
    writeFileSync(
      join(stateDir, "openclaw.json"),
      JSON.stringify({
        agents: {
          entries: {
            maple: { workspace: ws },
            cedar: { workspace: join(stateDir, "workspace-cedar") },
          },
        },
      }),
      "utf8",
    );

    const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
    db.exec(CRON_JOBS_DDL);
    const add = (jobId: string, sortOrder: number, jobJson: Record<string, unknown>) => {
      db.prepare(
        `INSERT INTO cron_jobs (store_key, job_id, name, enabled, payload_kind, job_json, sort_order, updated_at)
         VALUES ('default', ?, ?, 1, 'agentTurn', ?, ?, 1798188472327)`,
      ).run(jobId, String(jobJson.name ?? ""), JSON.stringify(jobJson), sortOrder);
    };

    // Moving rows (all enabled=true in OpenClaw)
    add("01-cron", 1, {
      agentId: "maple",
      name: "Cron prompt",
      enabled: true,
      schedule: { kind: "cron", expr: "0 9 * * *", tz: "America/New_York" },
      payload: { kind: "agentTurn", message: "Write the daily digest." },
    });
    add("02-every", 2, {
      agentId: "maple",
      name: "Every 15m",
      enabled: true,
      schedule: { kind: "every", everyMs: 900_000, anchorMs: Date.parse("2027-03-01T00:00:00.000Z") },
      payload: { kind: "agentTurn", message: "Check queue." },
    });
    add("03-at-future", 3, {
      agentId: "maple",
      name: "At future",
      enabled: true,
      schedule: { kind: "at", at: "2027-06-01T15:30:00Z" },
      payload: { kind: "agentTurn", message: "Send reminder." },
    });

    // Staying rows
    add("04-at-past", 4, {
      agentId: "maple",
      name: "At past",
      enabled: true,
      schedule: { kind: "at", at: "2027-01-01T09:00:00Z" },
      payload: { kind: "agentTurn", message: "Old reminder." },
    });
    add("05-condition", 5, {
      agentId: "maple",
      name: "Conditioned",
      enabled: true,
      schedule: { kind: "cron", expr: "0 10 * * *", tz: "UTC" },
      payload: { kind: "agentTurn", message: "Conditional run." },
      trigger: { script: "return true" },
    });
    add("06-idle", 6, {
      agentId: "maple",
      name: "Idle only",
      enabled: true,
      schedule: { kind: "cron", expr: "0 11 * * *", tz: "UTC" },
      payload: { kind: "agentTurn", message: "Idle run." },
      idleOnly: true,
    });
    add("07-active-hours", 7, {
      agentId: "maple",
      name: "Active hours",
      enabled: true,
      schedule: { kind: "cron", expr: "0 12 * * *", tz: "UTC" },
      payload: { kind: "agentTurn", message: "Office hours run." },
      activeHours: { start: "09:00", end: "17:00", timezone: "UTC" },
    });
    add("08-command", 8, {
      agentId: "maple",
      name: "Command job",
      enabled: true,
      schedule: { kind: "cron", expr: "0 13 * * *", tz: "UTC" },
      payload: { kind: "command", argv: ["echo", "ok"] },
    });
    add("09-script", 9, {
      agentId: "maple",
      name: "Script job",
      enabled: true,
      schedule: { kind: "cron", expr: "0 14 * * *", tz: "UTC" },
      payload: { kind: "script", script: "print(1)" },
    });
    add("10-event", 10, {
      agentId: "maple",
      name: "Event job",
      enabled: true,
      schedule: { kind: "cron", expr: "0 15 * * *", tz: "UTC" },
      payload: { kind: "systemEvent", text: "ping" },
    });
    add("11-on-exit", 11, {
      agentId: "maple",
      name: "On exit watch",
      enabled: true,
      schedule: { kind: "on-exit", command: "true", cwd: "/tmp" },
      payload: { kind: "agentTurn", message: "After exit." },
    });
    add("12-stream", 12, {
      agentId: "maple",
      name: "Stream watch",
      enabled: true,
      schedule: { kind: "stream", command: ["tail"], cwd: "/tmp", match: "warn" },
      payload: { kind: "agentTurn", message: "On match." },
    });
    add("13-every-30s", 13, {
      agentId: "maple",
      name: "Every 30s",
      enabled: true,
      schedule: { kind: "every", everyMs: 30_000, anchorMs: Date.parse("2027-03-01T00:00:00.000Z") },
      payload: { kind: "agentTurn", message: "Too fast." },
    });
    add("14-no-agent", 14, {
      name: "Unclaimed job",
      enabled: true,
      schedule: { kind: "cron", expr: "0 16 * * *", tz: "UTC" },
      payload: { kind: "agentTurn", message: "Whose job?" },
    });
    db.close();

    const registry = new AgentIdentityRegistry(join(homeDir, ".arbory", "identities.json"));
    const adapter = new OpenClawAdapter({ homeDir, stateDir, identityRegistry: registry });
    const agents = await adapter.discover();
    const maple = agents.find((a) => a.runtime_agent_id === "maple")!;
    const collected = await adapter.collect(maple);
    const bundle = buildBundle({
      snapshot_id: "snap-jobs-1",
      parent_snapshot_id: null,
      agent_uid: maple.agent_uid,
      created_at: fixedNow.toISOString(),
      status: "complete",
      actor: { kind: "cli" },
      collection: collected,
    });

    const exported = importBundleToOpenBotZip(bundle, { now: fixedNow });
    const agent = exported.manifest.agents[0]!;

    // Recurring routines: cron prompt + every 15m, both switched off.
    expect(agent.routines).toHaveLength(2);
    const cronRoutine = agent.routines.find((r) => r.name === "Cron prompt")!;
    expect(cronRoutine).toMatchObject({
      active: false,
      timezone: "America/New_York",
      schedule: { kind: "custom", expression: "0 9 * * *" },
      instruction: "Write the daily digest.",
    });
    const everyRoutine = agent.routines.find((r) => r.name === "Every 15m")!;
    expect(everyRoutine).toMatchObject({
      active: false,
      timezone: "UTC",
      schedule: { kind: "interval", amount: 15, unit: "minutes", anchorAt: "2027-03-01T00:00:00.000Z" },
      instruction: "Check queue.",
    });

    // One-time routines: at in the future, switched off.
    expect(agent.oneTimeRoutines).toHaveLength(1);
    expect(agent.oneTimeRoutines![0]).toMatchObject({
      name: "At future",
      active: false,
      timezone: "UTC",
      schedule: { kind: "once", date: "2027-06-01", time: "15:30" },
      instruction: "Send reminder.",
    });

    // No routine is active although every job in OpenClaw was on.
    for (const r of [...agent.routines, ...(agent.oneTimeRoutines ?? [])]) {
      expect(r.active).toBe(false);
    }

    const warnings = exported.report.warnings;
    const expectStays = (name: string, expectedPart: string) => {
      const hit = warnings.find((w) => w.startsWith(`Job "${name}" stays behind: `));
      expect(hit, `expected ${name} to stay behind`).toBeDefined();
      expect(hit).toContain(expectedPart);
    };

    expectStays("At past", "passed");
    expectStays("Conditioned", "condition");
    expectStays("Idle only", "condition");
    expectStays("Active hours", "hours");
    expectStays("Command job", "command");
    expectStays("Script job", "script");
    expectStays("Event job", "event");
    expectStays("On exit watch", "watch");
    expectStays("Stream watch", "watch");
    expectStays("Every 30s", "whole number of minutes");
    expectStays("Unclaimed job", "OpenClaw does not say clearly which agent it belongs to");
  });
});
