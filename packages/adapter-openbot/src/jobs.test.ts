import {
  buildBundle,
  bundleSourceOf,
  formatMigrationReportMarkdown,
  OPENCLAW_JOBS_BUNDLE_PATH,
  OPENCLAW_JOBS_FORMAT,
  OPENCLAW_JOBS_VERSION,
  readOpenClawJobs,
  type BundlePayload,
  type CollectedCandidateFile,
  type OpenClawJobEntry,
  type RuntimeKind,
} from "@arbory/core";
import { zipSync, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  convertJobs,
  importBundleToOpenBotZip,
  OPENBOT_IMPORT_FORMAT,
  OPENBOT_IMPORT_MANIFEST,
  OPENBOT_IMPORT_VERSION,
  OPENBOT_MAX_ROUTINE_INSTRUCTION,
  OPENBOT_TRANSFER_MANIFEST,
  streamOpenBotZip,
  switchOffRoutines,
  validateOpenBotImportZip,
} from "./index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function promptJob(overrides: Partial<OpenClawJobEntry> & Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Sample Job",
    kind: "prompt",
    instruction: "Check the service.",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    delivery: null,
    own_model: false,
    tool_limits: false,
    private_notes: false,
    condition: false,
    active_hours: false,
    ...overrides,
  };
}

function jobsFileBytes(jobs: unknown[], overrides: Record<string, unknown> = {}): Uint8Array {
  return enc.encode(
    JSON.stringify({
      format: OPENCLAW_JOBS_FORMAT,
      version: OPENCLAW_JOBS_VERSION,
      jobs,
      ...overrides,
    }),
  );
}

function bundleWith(params: {
  runtime: RuntimeKind;
  candidates?: CollectedCandidateFile[];
  routines_metadata?: NonNullable<BundlePayload["manifest"]["agent"]["routines_metadata"]>;
}): BundlePayload {
  return buildBundle({
    agent_uid: "01940000-0000-7000-8000-0000000000ee",
    snapshot_id: "01940000-0000-7000-8000-0000000000ff",
    created_at: "2027-01-01T00:00:00.000Z",
    actor: { kind: "migration" },
    collection: {
      source: { runtime: params.runtime, runtime_agent_id: "demo-agent" },
      agent: {
        name: "demo-agent",
        display_name: "Demo Agent",
        ...(params.routines_metadata ? { routines_metadata: params.routines_metadata } : {}),
      },
      candidates: params.candidates ?? [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("Be helpful.\n"),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    },
  });
}

async function readStreamedZip(stream: AsyncGenerator<Uint8Array, void, void>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    parts.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function collectActiveValues(value: unknown, path = "$"): Array<{ path: string; value: unknown }> {
  const hits: Array<{ path: string; value: unknown }> = [];
  if (Array.isArray(value)) {
    value.forEach((item, i) => hits.push(...collectActiveValues(item, `${path}[${i}]`)));
  } else if (value && typeof value === "object") {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = `${path}.${key}`;
      if (key === "active") hits.push({ path: nextPath, value: val });
      hits.push(...collectActiveValues(val, nextPath));
    }
  }
  return hits;
}

function assertNoActiveTrueInZip(zipBytes: Uint8Array): Record<string, unknown> {
  const unpacked = unzipSync(zipBytes);
  const raw = unpacked[OPENBOT_TRANSFER_MANIFEST];
  expect(raw).toBeDefined();
  const parsed = JSON.parse(dec.decode(raw!)) as Record<string, unknown>;
  const actives = collectActiveValues(parsed);
  for (const hit of actives) {
    expect(hit.value, `${hit.path} must be false`).toBe(false);
  }
  return parsed;
}

// Small, independent, test-only evaluator: scans minute by minute using Intl local time.
const WEEKDAY_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localPartsForTest(instant: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const m = Object.fromEntries(fmt.formatToParts(instant).map((p) => [p.type, p.value]));
  return {
    year: Number(m.year),
    month: Number(m.month),
    day: Number(m.day),
    weekday: WEEKDAY_MAP[m.weekday ?? "Sun"] ?? 0,
    hour: Number(m.hour),
    minute: Number(m.minute),
    date: `${m.year}-${m.month}-${m.day}`,
    time: `${m.hour}:${m.minute}`,
  };
}

function matchNumericCronField(expr: string, value: number, min: number, max: number, isWeekday = false): boolean {
  for (const part of expr.split(",")) {
    const [range, stepStr] = part.split("/");
    const step = stepStr ? Number(stepStr) : 1;
    let start = min;
    let end = isWeekday ? 7 : max;
    if (range !== "*") {
      if (range!.includes("-")) {
        const [a, b] = range!.split("-").map(Number);
        start = a!;
        end = b!;
      } else {
        start = Number(range);
        end = start;
      }
    }
    for (let v = start; v <= end; v += step) {
      const normalized = isWeekday && v === 7 ? 0 : v;
      if (normalized === value) return true;
    }
  }
  return false;
}

function nextThreeRunsIndependent(
  schedule: Record<string, unknown>,
  timeZone: string,
  afterIso: string,
): string[] {
  const afterMs = Date.parse(afterIso);
  if (schedule.kind === "interval") {
    const anchor = Date.parse(String(schedule.anchorAt));
    const unitMs =
      schedule.unit === "days" ? 86_400_000 : schedule.unit === "hours" ? 3_600_000 : 60_000;
    const stepMs = Number(schedule.amount) * unitMs;
    const runs: string[] = [];
    let t = anchor <= afterMs ? anchor + (Math.floor((afterMs - anchor) / stepMs) + 1) * stepMs : anchor;
    while (runs.length < 3) {
      runs.push(new Date(t).toISOString());
      t += stepMs;
    }
    return runs;
  }

  const runs: string[] = [];
  const startMinute = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 60 * 24 * 370 && runs.length < (schedule.kind === "once" ? 1 : 3); i++) {
    const instant = new Date(startMinute + i * 60_000);
    const parts = localPartsForTest(instant, timeZone);
    if (schedule.kind === "once") {
      if (parts.date === schedule.date && parts.time === schedule.time) {
        runs.push(instant.toISOString());
      }
    } else if (schedule.kind === "custom") {
      const [minF, hourF, dayF, monthF, dowF] = String(schedule.expression).split(" ");
      const mOk = matchNumericCronField(minF!, parts.minute, 0, 59);
      const hOk = matchNumericCronField(hourF!, parts.hour, 0, 23);
      const monthOk = matchNumericCronField(monthF!, parts.month, 1, 12);
      const dayWild = dayF === "*";
      const dowWild = dowF === "*";
      const dOk = matchNumericCronField(dayF!, parts.day, 1, 31);
      const wOk = matchNumericCronField(dowF!, parts.weekday, 0, 6, true);
      const calOk = dayWild && dowWild ? true : dayWild ? wOk : dowWild ? dOk : dOk || wOk;
      if (mOk && hOk && monthOk && calOk) {
        runs.push(instant.toISOString());
      }
    }
  }
  return runs;
}

describe("OpenClaw scheduled jobs -> OpenBot (always switched off)", () => {
  const now = new Date("2027-03-01T00:00:00.000Z");

  it("never leaves any active job for non-openbot sources across reserved file, metadata, and agent.json (sync and stream)", async () => {
    for (const runtime of ["openclaw", "buzz", "generic"] as const) {
      // Case A: reserved file + routines_metadata
      const bundleA = bundleWith({
        runtime,
        routines_metadata: [
          {
            name: "Meta Active",
            instruction: "Run meta check",
            active: true,
            timezone: "UTC",
            schedule: { kind: "cron", expr: "0 6 * * *" },
          },
        ],
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("Rules.\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
            runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
            slot: "runtime_asset",
            bytes: jobsFileBytes([
              promptJob({ name: "File Cron", enabled: true }),
              promptJob({
                name: "File Once",
                enabled: true,
                schedule: { kind: "at", at: "2027-07-15T12:45:00Z" },
              }),
            ]),
            executable: false,
            trust_state: "trusted",
          },
        ],
      });

      const syncResA = importBundleToOpenBotZip(bundleA, { now });
      // Also count the jobs, so that this test cannot pass on a file without jobs.
      const jobNames = (manifest: Record<string, unknown>) => {
        const agent = (manifest.agents as Array<Record<string, unknown>>)[0]!;
        return [agent.routines, agent.oneTimeRoutines ?? []].map((list) =>
          (list as Array<{ name: string }>).map((job) => job.name).sort(),
        );
      };
      const expectedA = runtime === "openclaw" ? [["File Cron", "Meta Active"], ["File Once"]] : [["Meta Active"], []];
      expect(jobNames(assertNoActiveTrueInZip(syncResA.zipBytes))).toEqual(expectedA);
      const unpackedA = unzipSync(syncResA.zipBytes);
      expect(Object.keys(unpackedA).some((k) => k.includes("automations.json"))).toBe(false);

      const streamResA = await streamOpenBotZip(bundleSourceOf(bundleA), { now });
      const streamedBytesA = await readStreamedZip(streamResA.chunks);
      expect(jobNames(assertNoActiveTrueInZip(streamedBytesA))).toEqual(expectedA);
      expect(Object.keys(unzipSync(streamedBytesA)).some((k) => k.includes("automations.json"))).toBe(false);

      // Case B: openbot/agent.json inside a copy from another platform
      const canonicalRecord = {
        key: "demo-agent",
        name: "Demo Agent",
        provider: "codex",
        model: "test-model",
        routines: [{ key: "r1", name: "R1", instruction: "Go", active: true, timezone: "UTC", schedule: { kind: "daily", time: "08:00" } }],
        oneTimeRoutines: [{ key: "o1", name: "O1", instruction: "Once", active: true, timezone: "UTC", schedule: { kind: "once", date: "2027-08-01", time: "09:00" } }],
        webhookRoutines: [{ key: "w1", name: "W1", instruction: "Hook", active: true, eventType: "push" }],
        memories: [],
        archivedMemories: [],
      };
      const bundleB = bundleWith({
        runtime,
        candidates: [
          {
            bundle_path: "openbot/agent.json",
            runtime_path: "agents/demo-agent/agent.json",
            slot: "runtime_asset",
            bytes: enc.encode(JSON.stringify(canonicalRecord)),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
            runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
            slot: "runtime_asset",
            bytes: jobsFileBytes([promptJob({ name: "Ignored File Job", enabled: true })]),
            executable: false,
            trust_state: "trusted",
          },
        ],
      });

      const syncResB = importBundleToOpenBotZip(bundleB, { now });
      const manifestB = assertNoActiveTrueInZip(syncResB.zipBytes);
      const agentB = (manifestB.agents as Array<Record<string, unknown>>)[0]!;
      expect((agentB.routines as Array<{ active: boolean }>)[0]!.active).toBe(false);
      expect((agentB.oneTimeRoutines as Array<{ active: boolean }>)[0]!.active).toBe(false);
      expect((agentB.webhookRoutines as Array<{ active: boolean }>)[0]!.active).toBe(false);
      expect(Object.keys(unzipSync(syncResB.zipBytes)).some((k) => k.includes("automations.json"))).toBe(false);

      const streamResB = await streamOpenBotZip(bundleSourceOf(bundleB), { now });
      const streamedBytesB = await readStreamedZip(streamResB.chunks);
      expect(jobNames(assertNoActiveTrueInZip(streamedBytesB))).toEqual([["R1"], ["O1"]]);
    }

    // Source openbot: the on state stays on.
    const openbotRecord = {
      key: "demo-agent",
      name: "Demo Agent",
      provider: "codex",
      model: "test-model",
      routines: [{ key: "r1", name: "R1", instruction: "Go", active: true, timezone: "UTC", schedule: { kind: "daily", time: "08:00" } }],
      oneTimeRoutines: [{ key: "o1", name: "O1", instruction: "Once", active: true, timezone: "UTC", schedule: { kind: "once", date: "2027-08-01", time: "09:00" } }],
      webhookRoutines: [{ key: "w1", name: "W1", instruction: "Hook", active: true, eventType: "push" }],
      memories: [],
      archivedMemories: [],
    };
    const openbotBundle = bundleWith({
      runtime: "openbot",
      candidates: [
        {
          bundle_path: "openbot/agent.json",
          runtime_path: "agents/demo-agent/agent.json",
          slot: "runtime_asset",
          bytes: enc.encode(JSON.stringify(openbotRecord)),
          executable: false,
          trust_state: "trusted",
        },
      ],
    });
    const openbotRes = importBundleToOpenBotZip(openbotBundle, { now });
    expect(openbotRes.manifest.agents[0]!.routines[0]!.active).toBe(true);
    expect((openbotRes.manifest.agents[0]!.oneTimeRoutines as Array<{ active: boolean }>)[0]!.active).toBe(true);
    expect((openbotRes.manifest.agents[0]!.webhookRoutines as Array<{ active: boolean }>)[0]!.active).toBe(true);

    const openbotMetaBundle = bundleWith({
      runtime: "openbot",
      routines_metadata: [
        {
          name: "Stay On",
          instruction: "Keep running",
          active: true,
          timezone: "UTC",
          schedule: { kind: "cron", expr: "0 9 * * *" },
        },
      ],
    });
    const openbotMetaRes = importBundleToOpenBotZip(openbotMetaBundle, { now });
    expect(openbotMetaRes.manifest.agents[0]!.routines[0]!.active).toBe(true);
  });

  it("converts each schedule kind to exact OpenBot shapes and normalizes weekday/month names", () => {
    const rawInstruction = "  Keep leading and trailing spaces  \n";
    const longName = "VeryLongJobName".repeat(7);
    const res = convertJobs(
      [
        promptJob({
          name: longName,
          instruction: rawInstruction,
          schedule: { kind: "cron", expr: "30 9 * JAN MON-FRI", tz: "America/New_York" },
        }),
        promptJob({
          name: "Mon Wed",
          schedule: { kind: "cron", expr: "0 10 * * mon,wed", tz: "UTC" },
        }),
        promptJob({
          name: "Fri to Sun",
          schedule: { kind: "cron", expr: "0 12 * * FRI-SUN", tz: "UTC" },
        }),
        promptJob({
          name: "Only Sun",
          schedule: { kind: "cron", expr: "0 8 * * SUN", tz: "UTC" },
        }),
        promptJob({
          name: "Every 3 min",
          schedule: { kind: "every", every_ms: 180_000, anchor_at: "2027-03-28T00:00:00Z" },
        }),
        promptJob({
          name: "Every 6 hours",
          schedule: { kind: "every", every_ms: 6 * 3_600_000, anchor_at: "2027-03-28T02:00:00+02:00" },
        }),
        promptJob({
          name: "Every 2 days",
          schedule: { kind: "every", every_ms: 2 * 86_400_000, anchor_at: "2027-03-28T00:00:00Z" },
        }),
        promptJob({
          name: "Once NY",
          schedule: { kind: "at", at: "2027-07-15T12:45:00Z", tz: "America/New_York" },
        }),
        promptJob({
          name: "Once UTC default",
          schedule: { kind: "at", at: "2027-07-15T12:45:00Z" },
        }),
        promptJob({
          name: "Once DST second",
          // 2027-11-07 01:30 occurs twice in America/New_York: 05:30Z (EDT) and 06:30Z (EST).
          schedule: { kind: "at", at: "2027-11-07T06:30:00Z", tz: "America/New_York" },
        }),
      ],
      now,
    );

    expect(res.staysBehind).toEqual([]);
    expect(res.routines).toHaveLength(7);
    expect(res.oneTimeRoutines).toHaveLength(3);

    expect(res.routines[0]).toEqual({
      key: "routine-1",
      name: longName.slice(0, 80),
      instruction: rawInstruction,
      active: false,
      timezone: "America/New_York",
      schedule: { kind: "custom", expression: "30 9 * 1 1-5" },
    });
    expect(res.routines[1]!.schedule).toEqual({ kind: "custom", expression: "0 10 * * 1,3" });
    expect(res.routines[2]!.schedule).toEqual({ kind: "custom", expression: "0 12 * * 5-7" });
    expect(res.routines[3]!.schedule).toEqual({ kind: "custom", expression: "0 8 * * 0" });
    expect(res.routines[4]).toMatchObject({
      key: "routine-5",
      timezone: "UTC",
      active: false,
      schedule: { kind: "interval", amount: 3, unit: "minutes", anchorAt: "2027-03-28T00:00:00.000Z" },
    });
    expect(res.routines[5]).toMatchObject({
      key: "routine-6",
      timezone: "UTC",
      schedule: { kind: "interval", amount: 6, unit: "hours", anchorAt: "2027-03-28T00:00:00.000Z" },
    });
    expect(res.routines[6]).toMatchObject({
      key: "routine-7",
      timezone: "UTC",
      schedule: { kind: "interval", amount: 2, unit: "days", anchorAt: "2027-03-28T00:00:00.000Z" },
    });
    expect(res.oneTimeRoutines[0]).toMatchObject({
      key: "routine-8",
      timezone: "America/New_York",
      active: false,
      schedule: { kind: "once", date: "2027-07-15", time: "08:45" },
    });
    expect(res.oneTimeRoutines[1]).toMatchObject({
      key: "routine-9",
      timezone: "UTC",
      active: false,
      schedule: { kind: "once", date: "2027-07-15", time: "12:45" },
    });
    // Second occurrence of repeated local hour is written in UTC so the instant stays right.
    expect(res.oneTimeRoutines[2]).toMatchObject({
      key: "routine-10",
      timezone: "UTC",
      active: false,
      schedule: { kind: "once", date: "2027-11-07", time: "06:30" },
    });
    expect(res.notes.some((n) => n.includes("shortened to 80 characters"))).toBe(true);
  });

  it("matches the next three runs evaluated independently from the written schedules", () => {
    const res = convertJobs(
      [
        promptJob({
          name: "Stockholm Spring Skip",
          schedule: { kind: "cron", expr: "15 2 * * *", tz: "Europe/Stockholm" },
        }),
        promptJob({
          name: "NY Spring Forward",
          schedule: { kind: "cron", expr: "30 9 * * MON-FRI", tz: "America/New_York" },
        }),
        promptJob({
          name: "Stockholm Half Hourly",
          schedule: { kind: "cron", expr: "*/30 * * * *", tz: "Europe/Stockholm" },
        }),
        promptJob({
          name: "Every 6h",
          schedule: { kind: "every", every_ms: 6 * 3_600_000, anchor_at: "2027-03-28T00:00:00Z" },
        }),
        promptJob({
          name: "Every 2d",
          schedule: { kind: "every", every_ms: 2 * 86_400_000, anchor_at: "2027-03-28T00:00:00Z" },
        }),
        promptJob({
          name: "Once NY Summer",
          schedule: { kind: "at", at: "2027-07-15T12:45:00Z", tz: "America/New_York" },
        }),
      ],
      now,
    );

    const byName = (name: string) =>
      [...res.routines, ...res.oneTimeRoutines].find((r) => r.name === name)!;

    expect(
      nextThreeRunsIndependent(byName("Stockholm Spring Skip").schedule as Record<string, unknown>, byName("Stockholm Spring Skip").timezone!, "2027-03-26T12:00:00Z"),
    ).toEqual(["2027-03-27T01:15:00.000Z", "2027-03-29T00:15:00.000Z", "2027-03-30T00:15:00.000Z"]);

    expect(
      nextThreeRunsIndependent(byName("NY Spring Forward").schedule as Record<string, unknown>, byName("NY Spring Forward").timezone!, "2027-03-11T12:00:00Z"),
    ).toEqual(["2027-03-11T14:30:00.000Z", "2027-03-12T14:30:00.000Z", "2027-03-15T13:30:00.000Z"]);

    expect(
      nextThreeRunsIndependent(byName("Stockholm Half Hourly").schedule as Record<string, unknown>, byName("Stockholm Half Hourly").timezone!, "2027-03-28T00:10:00Z"),
    ).toEqual(["2027-03-28T00:30:00.000Z", "2027-03-28T01:00:00.000Z", "2027-03-28T01:30:00.000Z"]);

    expect(
      nextThreeRunsIndependent(byName("Every 6h").schedule as Record<string, unknown>, byName("Every 6h").timezone!, "2027-03-28T00:00:00Z"),
    ).toEqual(["2027-03-28T06:00:00.000Z", "2027-03-28T12:00:00.000Z", "2027-03-28T18:00:00.000Z"]);

    expect(
      nextThreeRunsIndependent(byName("Every 2d").schedule as Record<string, unknown>, byName("Every 2d").timezone!, "2027-03-28T00:00:00Z"),
    ).toEqual(["2027-03-30T00:00:00.000Z", "2027-04-01T00:00:00.000Z", "2027-04-03T00:00:00.000Z"]);

    expect(
      nextThreeRunsIndependent(byName("Once NY Summer").schedule as Record<string, unknown>, byName("Once NY Summer").timezone!, "2027-07-01T00:00:00Z"),
    ).toEqual(["2027-07-15T12:45:00.000Z"]);
  });

  it("keeps behind every unsupported job with its name and reason in report warnings, and emits loss notes", () => {
    const badJobs: unknown[] = [
      "not an object",
      promptJob({ name: "  " }),
      promptJob({ name: "Shell Job", kind: "command" }),
      promptJob({ name: "Script Job", kind: "script" }),
      promptJob({ name: "Event Job", kind: "event" }),
      promptJob({ name: "Watch Job", kind: "watch" }),
      promptJob({ name: "Blank Instruction", instruction: "   " }),
      promptJob({ name: "Too Long Instruction", instruction: "x".repeat(OPENBOT_MAX_ROUTINE_INSTRUCTION + 1) }),
      promptJob({ name: "Has Condition", condition: true }),
      promptJob({ name: "Missing Condition", condition: undefined }),
      promptJob({ name: "Has Active Hours", active_hours: true }),
      promptJob({ name: "Missing Active Hours", active_hours: undefined }),
      promptJob({ name: "No Timezone", schedule: { kind: "cron", expr: "0 9 * * *", tz: null } }),
      promptJob({ name: "Bad Timezone", schedule: { kind: "cron", expr: "0 9 * * *", tz: "Mars/Olympus_Mons" } }),
      promptJob({ name: "Has Seconds", schedule: { kind: "cron", expr: "0 0 9 * * *", tz: "UTC" } }),
      promptJob({ name: "Four Fields", schedule: { kind: "cron", expr: "0 9 * *", tz: "UTC" } }),
      promptJob({ name: "Question Token", schedule: { kind: "cron", expr: "0 9 ? * MON", tz: "UTC" } }),
      promptJob({ name: "Last Day Token", schedule: { kind: "cron", expr: "0 9 L * *", tz: "UTC" } }),
      promptJob({ name: "Step Offset Token", schedule: { kind: "cron", expr: "5/15 * * * *", tz: "UTC" } }),
      promptJob({ name: "Too Often Every 2m", schedule: { kind: "cron", expr: "*/2 * * * *", tz: "UTC" } }),
      promptJob({ name: "Too Often Wrap", schedule: { kind: "cron", expr: "0,59 * * * *", tz: "UTC" } }),
      promptJob({ name: "Too Often Midnight", schedule: { kind: "cron", expr: "0,59 23,0 * * *", tz: "UTC" } }),
      promptJob({ name: "Cron Too Long", schedule: { kind: "cron", expr: `${Array.from({ length: 130 }, () => "1").join(",")} 9 * * *`, tz: "UTC" } }),
      promptJob({ name: "Bad Interval Fraction", schedule: { kind: "every", every_ms: 90_000, anchor_at: "2027-03-28T00:00:00Z" } }),
      promptJob({ name: "Too Fast Interval", schedule: { kind: "every", every_ms: 120_000, anchor_at: "2027-03-28T00:00:00Z" } }),
      promptJob({ name: "Too Long Interval", schedule: { kind: "every", every_ms: 100_001 * 86_400_000, anchor_at: "2027-03-28T00:00:00Z" } }),
      promptJob({ name: "No Anchor", schedule: { kind: "every", every_ms: 300_000, anchor_at: null } }),
      promptJob({ name: "Once No Zone", schedule: { kind: "at", at: "2027-07-15T12:45:00" } }),
      promptJob({ name: "Once Passed", schedule: { kind: "at", at: "2027-02-01T12:00:00Z" } }),
      promptJob({ name: "Once Seconds", schedule: { kind: "at", at: "2027-07-15T12:45:30Z" } }),
      promptJob({ name: "Once Bad Tz", schedule: { kind: "at", at: "2027-07-15T12:45:00Z", tz: "Mars/Olympus_Mons" } }),
      promptJob({
        name: "Good With Losses",
        delivery: "telegram",
        own_model: true,
        private_notes: true,
        tool_limits: true,
      }),
      promptJob({ name: 'Tricky "Name"\nLine' }),
    ];

    const bundle = bundleWith({
      runtime: "openclaw",
      candidates: [
        {
          bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
          runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
          slot: "runtime_asset",
          bytes: jobsFileBytes(badJobs),
          executable: false,
          trust_state: "trusted",
        },
      ],
    });

    const res = importBundleToOpenBotZip(bundle, { now });
    expect(res.manifest.agents[0]!.routines).toHaveLength(2);
    expect(res.manifest.agents[0]!.oneTimeRoutines).toBeUndefined();

    const warnings = res.report.warnings;
    const movedNames = ["Good With Losses", 'Tricky "Name"\nLine'];
    for (const job of badJobs) {
      const name = (job as { name?: string }).name?.trim();
      if (!name || movedNames.includes(name)) continue;
      expect(
        warnings.filter((w) => w.startsWith(`Job "${name}" stays behind: `)),
        `${name} must stay behind with a reason`,
      ).toHaveLength(1);
    }
    expect(warnings.some((w) => w.includes('Job "(no name)" stays behind:'))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "Shell Job" stays behind:') && w.includes("command"))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "Bad Timezone" stays behind:') && w.includes('OpenBot does not know its time zone "Mars/Olympus_Mons"'))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "Has Seconds" stays behind:') && w.includes("seconds"))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "Has Condition" stays behind:') && w.includes("condition"))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "Missing Condition" stays behind:') && w.includes("condition"))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "Has Active Hours" stays behind:') && w.includes("hours"))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "Missing Active Hours" stays behind:') && w.includes("hours"))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "Once Passed" stays behind:') && w.includes("passed"))).toBe(true);
    expect(warnings.some((w) => w.includes('Job "No Anchor" stays behind:') && w.includes("start time"))).toBe(true);
    expect(warnings.some((w) => w.includes("Too Often Wrap") && w.includes("3 minutes"))).toBe(true);
    expect(warnings.some((w) => w.includes("Too Often Midnight") && w.includes("3 minutes"))).toBe(true);
    expect(warnings.some((w) => w.includes("In OpenBot it can use all tools of the agent."))).toBe(true);
    expect(warnings.some((w) => w.includes("telegram") && w.includes("its own model") && w.includes("its private notes"))).toBe(true);
    expect(warnings.some((w) => w.includes("All 2 jobs are switched off."))).toBe(true);
    expect(res.report.next_steps.some((s) => s.includes("First stop the jobs in the old agent"))).toBe(true);

    const mapping = res.report.mappings.find((m) => m.source_path === OPENCLAW_JOBS_BUNDLE_PATH);
    expect(mapping).toMatchObject({
      target_path: "openbot-transfer.json#agents[demo-agent].routines",
      fidelity: "lossy",
    });
  });

  it("handles unreadable, wrong-version, quarantined, and non-openclaw reserved files safely", () => {
    expect(readOpenClawJobs(enc.encode("{bad json"))).toBeNull();
    expect(readOpenClawJobs(jobsFileBytes([], { version: 2 }))).toBeNull();
    expect(readOpenClawJobs(jobsFileBytes([], { format: "other" }))).toBeNull();

    const unreadableBundle = bundleWith({
      runtime: "openclaw",
      candidates: [
        {
          bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
          runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
          slot: "runtime_asset",
          bytes: enc.encode("{ not json"),
          executable: false,
          trust_state: "trusted",
        },
      ],
    });
    const unreadableRes = importBundleToOpenBotZip(unreadableBundle, { now });
    expect(
      unreadableRes.report.warnings.includes(
        "Arbory could not read the scheduled jobs in this copy, so no job came along.",
      ),
    ).toBe(true);
    expect(unreadableRes.report.warnings.join("\n")).not.toContain("0 jobs");
    expect(unreadableRes.report.mappings.find((m) => m.source_path === OPENCLAW_JOBS_BUNDLE_PATH)).toMatchObject({
      target_path: null,
      fidelity: "omitted",
    });
    expect(Object.keys(unzipSync(unreadableRes.zipBytes)).some((k) => k.includes("automations.json"))).toBe(false);

    // Quarantined jobs file is dropped by withoutUntrustedFiles and never converted.
    const quarantinedBundle = bundleWith({
      runtime: "openclaw",
      candidates: [
        {
          bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
          runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
          slot: "runtime_asset",
          bytes: jobsFileBytes([promptJob({ name: "Untrusted Job" })]),
          executable: false,
          trust_state: "quarantined",
        },
      ],
    });
    const qRes = importBundleToOpenBotZip(quarantinedBundle, { now });
    expect(qRes.manifest.agents[0]!.routines).toEqual([]);
    expect(qRes.report.mappings.filter((m) => m.source_path === OPENCLAW_JOBS_BUNDLE_PATH)).toHaveLength(1);
    expect(qRes.report.mappings.find((m) => m.source_path === OPENCLAW_JOBS_BUNDLE_PATH)?.fidelity).toBe("omitted");
    expect(Object.keys(unzipSync(qRes.zipBytes)).some((k) => k.includes("automations.json"))).toBe(false);

    // Non-openclaw runtime with reserved file: ignored, omitted, never in archive.
    const buzzBundle = bundleWith({
      runtime: "buzz",
      candidates: [
        {
          bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
          runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
          slot: "runtime_asset",
          bytes: jobsFileBytes([promptJob({ name: "Should Be Ignored" })]),
          executable: false,
          trust_state: "trusted",
        },
      ],
    });
    const buzzRes = importBundleToOpenBotZip(buzzBundle, { now });
    expect(buzzRes.manifest.agents[0]!.routines).toEqual([]);
    expect(buzzRes.report.mappings.find((m) => m.source_path === OPENCLAW_JOBS_BUNDLE_PATH)).toMatchObject({
      target_path: null,
      fidelity: "omitted",
    });
    expect(Object.keys(unzipSync(buzzRes.zipBytes)).some((k) => k.includes("automations.json"))).toBe(false);
  });

  it("enforces the 64-job limit across recurring and one-time lists together with unique keys", () => {
    const jobs = [
      ...Array.from({ length: 40 }, (_, i) =>
        promptJob({
          name: `Recurring ${i + 1}`,
          schedule: { kind: "cron", expr: "0 8 * * *", tz: "UTC" },
        }),
      ),
      ...Array.from({ length: 26 }, (_, i) =>
        promptJob({
          name: `Once ${i + 1}`,
          schedule: { kind: "at", at: "2027-07-15T12:45:00Z" },
        }),
      ),
    ];

    const res = convertJobs(jobs, now);
    expect(res.routines).toHaveLength(40);
    expect(res.oneTimeRoutines).toHaveLength(24);
    expect(res.staysBehind.map((s) => s.name)).toEqual(["Once 25", "Once 26"]);

    const keys = [...res.routines, ...res.oneTimeRoutines].map((r) => r.key);
    expect(new Set(keys).size).toBe(64);
    expect(keys[0]).toBe("routine-1");
    expect(keys[63]).toBe("routine-64");
  });

  it("validates interval schedules (amount/unit/anchorAt) and oneTimeRoutines in validateOpenBotImportZip", () => {
    const validZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: enc.encode(
        JSON.stringify({
          format: OPENBOT_IMPORT_FORMAT,
          version: OPENBOT_IMPORT_VERSION,
          source: { app: "arbory", exportedAt: "2027-01-01T00:00:00.000Z" },
          agents: [
            {
              key: "demo",
              name: "Demo",
              title: "",
              description: "Desc",
              avatar: null,
              skills: [],
              files: null,
              routines: [
                {
                  name: "Interval Job",
                  instruction: "Check",
                  active: false,
                  timezone: "UTC",
                  schedule: { kind: "interval", amount: 6, unit: "hours", anchorAt: "2027-03-28T00:00:00.000Z" },
                },
              ],
              oneTimeRoutines: [
                {
                  name: "Once Job",
                  instruction: "Ping",
                  active: false,
                  timezone: "UTC",
                  schedule: { kind: "once", date: "2027-07-15", time: "12:45" },
                },
              ],
              memories: [],
            },
          ],
          channels: [],
        }),
      ),
    });
    expect(validateOpenBotImportZip(validZip)).toEqual({ valid: true, errors: [] });

    const invalidZip = zipSync({
      [OPENBOT_IMPORT_MANIFEST]: enc.encode(
        JSON.stringify({
          format: OPENBOT_IMPORT_FORMAT,
          version: OPENBOT_IMPORT_VERSION,
          source: { app: "arbory", exportedAt: "2027-01-01T00:00:00.000Z" },
          agents: [
            {
              key: "demo",
              name: "Demo",
              title: "",
              description: "Desc",
              avatar: null,
              skills: [],
              files: null,
              routines: [],
              oneTimeRoutines: [
                {
                  name: "",
                  instruction: "   ",
                  active: false,
                  timezone: "UTC",
                  schedule: { kind: "bogus" },
                },
              ],
              memories: [],
            },
          ],
          channels: [],
        }),
      ),
    });
    const check = validateOpenBotImportZip(invalidZip);
    expect(check.valid).toBe(false);
    expect(check.errors.some((e) => e.includes("oneTimeRoutine[0] has invalid name"))).toBe(true);
    expect(check.errors.some((e) => e.includes("oneTimeRoutine[0] has invalid instruction"))).toBe(true);
    expect(check.errors.some((e) => e.includes("oneTimeRoutine[0] has invalid schedule"))).toBe(true);
  });

  it("switchOffRoutines turns off all three routine lists without mutating the input", () => {
    const input = {
      routines: [{ key: "r1", active: true }],
      oneTimeRoutines: [{ key: "o1", active: true }],
      webhookRoutines: [{ key: "w1", active: true }],
    };
    const out = switchOffRoutines(input);
    expect(out.routines[0]!.active).toBe(false);
    expect(out.oneTimeRoutines[0]!.active).toBe(false);
    expect(out.webhookRoutines[0]!.active).toBe(false);
    expect(input.routines[0]!.active).toBe(true);
  });

  it("escapes HTML, control/bidi chars, and Markdown links in report text without changing job names", () => {
    const bundle = bundleWith({
      runtime: "openclaw",
      candidates: [
        {
          bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
          runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
          slot: "runtime_asset",
          bytes: jobsFileBytes([
            promptJob({ name: "<span hidden>", tool_limits: true }),
            promptJob({ name: "Q&A [link](https://example.com)", delivery: "<!--msg-->" }),
            promptJob({
              name: "Comment Tz",
              schedule: { kind: "cron", expr: "0 9 * * *", tz: "<!--bad-->" },
            }),
            promptJob({ name: "Bidi\u202EName\u007F\u2028End", tool_limits: true }),
          ]),
          executable: false,
          trust_state: "trusted",
        },
      ],
    });

    const res = importBundleToOpenBotZip(bundle, { now });
    const md = formatMigrationReportMarkdown(res.report);
    expect(md).not.toContain("<span");
    expect(md).not.toContain("<!--");
    expect(md).toContain("In OpenBot it can use all tools of the agent.");
    expect(md).toContain("Q&A");
    expect(md).toContain("[link] (https://example.com)");
    expect(md).toContain("\\u202E");
    expect(md).toContain("\\u007F");
    expect(md).toContain("\\u2028");
    // The name inside the OpenBot archive itself stays unchanged.
    expect(res.manifest.agents[0]!.routines[0]!.name).toBe("<span hidden>");
    expect(res.manifest.agents[0]!.routines[1]!.name).toBe("Q&A [link](https://example.com)");
  });

  it("rejects cron steps larger than the field size while allowing the exact field limit", () => {
    const res = convertJobs(
      [
        promptJob({ name: "Huge Step", schedule: { kind: "cron", expr: "*/1000000000000000000000 9 * * *", tz: "UTC" } }),
        promptJob({ name: "Giant Step", schedule: { kind: "cron", expr: `*/${"9".repeat(310)} 9 * * *`, tz: "UTC" } }),
        promptJob({ name: "Min Step 61", schedule: { kind: "cron", expr: "*/61 * * * *", tz: "UTC" } }),
        promptJob({ name: "Range Step 61", schedule: { kind: "cron", expr: "0-59/61 * * * *", tz: "UTC" } }),
        promptJob({ name: "Dow Step 8", schedule: { kind: "cron", expr: "0 9 * * */8", tz: "UTC" } }),
        promptJob({ name: "Min Step 60", schedule: { kind: "cron", expr: "*/60 * * * *", tz: "UTC" } }),
      ],
      now,
    );

    expect(res.routines.map((r) => r.name)).toEqual(["Min Step 60"]);
    expect(res.staysBehind.map((s) => s.name)).toEqual([
      "Huge Step",
      "Giant Step",
      "Min Step 61",
      "Range Step 61",
      "Dow Step 8",
    ]);
  });

  it("does not throw on non-string values with broken toString across job fields", () => {
    const poison = { toString: 0 } as never;

    const resTz = convertJobs(
      [
        promptJob({ name: "Poison Tz", schedule: { kind: "cron", expr: "0 9 * * *", tz: poison } }),
        promptJob({ name: "Valid After" }),
      ],
      now,
    );
    expect(resTz.staysBehind).toEqual([{ name: "Poison Tz", reason: "its time zone is not valid" }]);
    expect(resTz.routines.map((r) => r.name)).toEqual(["Valid After"]);

    const cases: unknown[] = [
      promptJob({ name: poison }),
      promptJob({ name: "Poison Kind", kind: poison }),
      promptJob({ name: "Poison Instruction", instruction: poison }),
      promptJob({ name: "Poison Schedule", schedule: poison }),
      promptJob({ name: "Poison Delivery", delivery: poison }),
      promptJob({ name: "Poison Expr", schedule: { kind: "cron", expr: poison, tz: "UTC" } }),
      promptJob({ name: "Poison Every", schedule: { kind: "every", every_ms: poison, anchor_at: "2027-03-28T00:00:00Z" } }),
      promptJob({ name: "Poison Anchor", schedule: { kind: "every", every_ms: 300_000, anchor_at: poison } }),
      promptJob({ name: "Poison At", schedule: { kind: "at", at: poison } }),
    ];
    for (const bad of cases) {
      expect(() => convertJobs([bad], now)).not.toThrow();
    }
  });

  it("keeps no_agent jobs behind with the fixed unclear-agent reason", () => {
    const res = convertJobs(
      [{ name: "Orphan Job", kind: "no_agent", enabled: true }],
      now,
    );
    expect(res.routines).toEqual([]);
    expect(res.oneTimeRoutines).toEqual([]);
    expect(res.staysBehind).toEqual([
      {
        name: "Orphan Job",
        reason: "OpenClaw does not say clearly which agent it belongs to",
      },
    ]);
  });
});
