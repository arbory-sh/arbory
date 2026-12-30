import type { MoveJobLoss } from "@arbory/core";
import type { RawTransferRoutine } from "./transfer.js";

const MAX_ROUTINES = 64;
const MAX_ROUTINE_NAME = 80;
const MAX_ROUTINE_INSTRUCTION = 100_000;
const MAX_ROUTINE_CRON = 255;
const MAX_TIMEZONE_LENGTH = 64;
const MAX_INTERVAL_AMOUNT = 100_000;
const MIN_INTERVAL_MINUTES = 3;
const MINUTE_MS = 60_000;
const MIN_INTERVAL_MS = MIN_INTERVAL_MINUTES * MINUTE_MS;

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const WEEKDAY_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const CRON_FIELD_DEFS = [
  { name: "minute", min: 0, max: 59, maxStep: 60, names: null as Readonly<Record<string, number>> | null, sundayIsSevenAtRangeEnd: false },
  { name: "hour", min: 0, max: 23, maxStep: 24, names: null, sundayIsSevenAtRangeEnd: false },
  { name: "day", min: 1, max: 31, maxStep: 31, names: null, sundayIsSevenAtRangeEnd: false },
  { name: "month", min: 1, max: 12, maxStep: 12, names: MONTH_NAMES, sundayIsSevenAtRangeEnd: false },
  { name: "weekday", min: 0, max: 7, maxStep: 7, names: WEEKDAY_NAMES, sundayIsSevenAtRangeEnd: true },
] as const;

const UNSAFE_MARKDOWN_CHAR_RE = /[<\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

const ISO_WITH_ZONE_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|([+-])(\d{2}):?(\d{2}))$/i;

const NO_NAME = "(no name)";

export interface StaysBehindJob {
  name: string;
  reason: string;
}

export type JobConversionOutcome =
  | {
      status: "moved";
      name: string;
      original_name: string;
      schedule: unknown;
      timezone: string;
      was_on: boolean | null;
      loses: MoveJobLoss[];
    }
  | {
      status: "stays";
      name: string;
      was_on: boolean | null;
      reason: string;
    };

export interface ConvertedJobsResult {
  routines: RawTransferRoutine[];
  oneTimeRoutines: RawTransferRoutine[];
  staysBehind: StaysBehindJob[];
  notes: string[];
  outcomes: JobConversionOutcome[];
}

/** Quotes untrusted text for Markdown reports without allowing raw HTML, bidi/control chars, or links. */
export function quoteUntrusted(text: string, max: number): string {
  return JSON.stringify(text.slice(0, max))
    .replace(UNSAFE_MARKDOWN_CHAR_RE, (ch) => `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)
    .replaceAll("](", "] (");
}

/** Formats an untrusted job name safely for warnings and notes. */
export function formatJobName(name: string): string {
  return quoteUntrusted(name, MAX_ROUTINE_NAME);
}

/** Switches off every routine list on an agent record without mutating the input. */
export function switchOffRoutines<
  T extends {
    routines?: unknown;
    oneTimeRoutines?: unknown;
    webhookRoutines?: unknown;
  },
>(agent: T): T {
  const off = (list: unknown[]) =>
    list.map((routine) =>
      routine && typeof routine === "object" && !Array.isArray(routine)
        ? { ...(routine as Record<string, unknown>), active: false }
        : routine,
    );

  const next = { ...agent } as Record<string, unknown>;
  if (Array.isArray(agent.routines)) next.routines = off(agent.routines);
  if (Array.isArray(agent.oneTimeRoutines)) next.oneTimeRoutines = off(agent.oneTimeRoutines);
  if (Array.isArray(agent.webhookRoutines)) next.webhookRoutines = off(agent.webhookRoutines);
  return next as T;
}

function checkTimeZone(tz: unknown): { ok: true; timeZone: string } | { ok: false; reason: string } {
  if (tz === undefined || tz === null || (typeof tz === "string" && tz.trim().length === 0)) {
    return { ok: false, reason: "its time zone is not known" };
  }
  if (typeof tz !== "string") {
    return { ok: false, reason: "its time zone is not valid" };
  }
  if (tz.length > MAX_TIMEZONE_LENGTH) {
    return { ok: false, reason: `OpenBot does not know its time zone ${quoteUntrusted(tz, MAX_TIMEZONE_LENGTH)}` };
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return { ok: true, timeZone: tz };
  } catch {
    return { ok: false, reason: `OpenBot does not know its time zone ${quoteUntrusted(tz, MAX_TIMEZONE_LENGTH)}` };
  }
}

interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function getLocalParts(date: Date, timeZone: string): LocalDateTimeParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const values = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
  };
}

function formatDateTime(parts: LocalDateTimeParts): { date: string; time: string } {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad4 = (n: number) => String(n).padStart(4, "0");
  return {
    date: `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}`,
    time: `${pad2(parts.hour)}:${pad2(parts.minute)}`,
  };
}

/** Finds all instants with the same wall-clock date/time in `timeZone` (matches OpenBot's DST lookup). */
function zonedDateTimeCandidates(parts: LocalDateTimeParts, timeZone: string): Date[] {
  const approximate = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  const offsets = new Set(
    [-18, 0, 18].map((hours) => {
      const instant = approximate + hours * 3_600_000;
      const local = getLocalParts(new Date(instant), timeZone);
      return Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - instant;
    }),
  );
  const result: Date[] = [];
  for (const offset of offsets) {
    const candidate = new Date(approximate - offset);
    const local = getLocalParts(candidate, timeZone);
    if (
      local.year === parts.year &&
      local.month === parts.month &&
      local.day === parts.day &&
      local.hour === parts.hour &&
      local.minute === parts.minute
    ) {
      result.push(candidate);
    }
  }
  return result.sort((left, right) => left.getTime() - right.getTime());
}

/** Parses an ISO timestamp that explicitly specifies Z or a numeric offset, rejecting rolled-over calendar dates. */
function parseIsoWithZone(raw: string): number | null {
  const match = ISO_WITH_ZONE_RE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }
  if (match[8]!.toUpperCase() !== "Z") {
    const offHour = Number(match[10]);
    const offMin = Number(match[11]);
    if (offHour > 23 || offMin > 59) return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function resolveCronAtom(
  atom: string,
  names: Readonly<Record<string, number>> | null,
  sundayIsSeven: boolean,
): number | null {
  if (/^\d+$/.test(atom)) return Number(atom);
  if (!names) return null;
  const upper = atom.toUpperCase();
  if (!(upper in names)) return null;
  if (sundayIsSeven && upper === "SUN") return 7;
  return names[upper]!;
}

function normalizeAndValidateCronField(
  rawField: string,
  def: (typeof CRON_FIELD_DEFS)[number],
): { ok: true; normalized: string; values: number[] } | { ok: false; reason: string } {
  const parts = rawField.split(",");
  const normalizedParts: string[] = [];
  const valueSet = new Set<number>();

  for (const part of parts) {
    if (!part) return { ok: false, reason: `its cron ${def.name} field is not valid` };

    if (part === "*") {
      normalizedParts.push("*");
      for (let v = def.min; v <= def.max; v++) valueSet.add(v);
      continue;
    }

    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      return { ok: false, reason: `its cron ${def.name} field is not supported by OpenBot` };
    }
    const base = slashParts[0]!;
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        return { ok: false, reason: `its cron ${def.name} step is not valid` };
      }
      step = Number(stepStr);
      if (step < 1) {
        return { ok: false, reason: `its cron ${def.name} step must be at least 1` };
      }
      if (!Number.isSafeInteger(step) || step > def.maxStep) {
        return { ok: false, reason: `its cron ${def.name} step must be at most ${def.maxStep}` };
      }
    }

    if (base === "*") {
      // Only `*` or `*/s`
      normalizedParts.push(stepStr === undefined ? "*" : `*/${step}`);
      for (let v = def.min; v <= def.max; v += step) valueSet.add(v);
      continue;
    }

    const dashParts = base.split("-");
    if (dashParts.length === 1) {
      // Plain `n` only; `5/15` is rejected by OpenBot's strict cron rules.
      if (stepStr !== undefined) {
        return { ok: false, reason: `its cron ${def.name} syntax is not supported by OpenBot` };
      }
      const n = resolveCronAtom(base, def.names, false);
      if (n === null || n < def.min || n > def.max) {
        return { ok: false, reason: `its cron ${def.name} value is not supported by OpenBot` };
      }
      normalizedParts.push(String(n));
      valueSet.add(n);
      continue;
    }

    if (dashParts.length === 2) {
      const start = resolveCronAtom(dashParts[0]!, def.names, false);
      const end = resolveCronAtom(dashParts[1]!, def.names, def.sundayIsSevenAtRangeEnd);
      if (
        start === null ||
        end === null ||
        start < def.min ||
        end > def.max ||
        start > end
      ) {
        return { ok: false, reason: `its cron ${def.name} range is not supported by OpenBot` };
      }
      normalizedParts.push(stepStr === undefined ? `${start}-${end}` : `${start}-${end}/${step}`);
      for (let v = start; v <= end; v += step) valueSet.add(v);
      continue;
    }

    return { ok: false, reason: `its cron ${def.name} syntax is not supported by OpenBot` };
  }

  if (valueSet.size === 0) {
    return { ok: false, reason: `its cron ${def.name} field is empty` };
  }
  return {
    ok: true,
    normalized: normalizedParts.join(","),
    values: [...valueSet].sort((a, b) => a - b),
  };
}

function hasMinimumCronSpacing(minutes: readonly number[], hours: readonly number[]): boolean {
  for (let i = 0; i < minutes.length - 1; i++) {
    if (minutes[i + 1]! - minutes[i]! < MIN_INTERVAL_MINUTES) return false;
  }
  if (hours.length > 1) {
    const firstMin = minutes[0]!;
    const lastMin = minutes[minutes.length - 1]!;
    for (let i = 0; i < hours.length; i++) {
      const h = hours[i]!;
      const nextH = hours[(i + 1) % hours.length]!;
      const hourGap = (nextH - h + 24) % 24;
      if (hourGap * 60 + firstMin - lastMin < MIN_INTERVAL_MINUTES) return false;
    }
  }
  return true;
}

type ScheduleResult =
  | { ok: true; bucket: "recurring"; timezone: string; schedule: Record<string, unknown> }
  | { ok: true; bucket: "once"; timezone: string; schedule: { kind: "once"; date: string; time: string } }
  | { ok: false; reason: string };

function convertSchedule(raw: unknown, now: Date): ScheduleResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "its schedule is missing" };
  }
  const sched = raw as Record<string, unknown>;
  const kind = typeof sched.kind === "string" ? sched.kind.trim() : "";

  if (kind === "cron") {
    const expr = typeof sched.expr === "string" ? sched.expr.trim() : "";
    if (!expr) return { ok: false, reason: "its cron schedule is empty" };
    const tzCheck = checkTimeZone(sched.tz);
    if (!tzCheck.ok) return tzCheck;

    const fields = expr.split(/\s+/);
    if (fields.length === 6) {
      return { ok: false, reason: "it has seconds, which OpenBot does not support" };
    }
    if (fields.length !== 5) {
      return { ok: false, reason: `its cron schedule has ${fields.length} fields instead of 5` };
    }

    const normalizedFields: string[] = [];
    let minutes: number[] = [];
    let hours: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = normalizeAndValidateCronField(fields[i]!, CRON_FIELD_DEFS[i]!);
      if (!res.ok) return res;
      normalizedFields.push(res.normalized);
      if (i === 0) minutes = res.values;
      if (i === 1) hours = res.values;
    }

    const expression = normalizedFields.join(" ");
    if (expression.length > MAX_ROUTINE_CRON) {
      return { ok: false, reason: `its cron expression is longer than ${MAX_ROUTINE_CRON} characters` };
    }
    if (!hasMinimumCronSpacing(minutes, hours)) {
      return { ok: false, reason: `it runs more often than every ${MIN_INTERVAL_MINUTES} minutes` };
    }
    return {
      ok: true,
      bucket: "recurring",
      timezone: tzCheck.timeZone,
      schedule: { kind: "custom", expression },
    };
  }

  if (kind === "every") {
    const everyMs = sched.every_ms;
    if (typeof everyMs !== "number" || !Number.isFinite(everyMs) || !Number.isInteger(everyMs) || everyMs <= 0) {
      return { ok: false, reason: "its interval is not a whole number of minutes" };
    }
    if (everyMs % MINUTE_MS !== 0) {
      return { ok: false, reason: "its interval is not a whole number of minutes" };
    }
    if (everyMs < MIN_INTERVAL_MS) {
      return { ok: false, reason: `it runs more often than every ${MIN_INTERVAL_MINUTES} minutes` };
    }

    const totalMinutes = everyMs / MINUTE_MS;
    let amount: number;
    let unit: "days" | "hours" | "minutes";
    if (totalMinutes % 1440 === 0) {
      amount = totalMinutes / 1440;
      unit = "days";
    } else if (totalMinutes % 60 === 0) {
      amount = totalMinutes / 60;
      unit = "hours";
    } else {
      amount = totalMinutes;
      unit = "minutes";
    }
    if (amount > MAX_INTERVAL_AMOUNT) {
      return { ok: false, reason: "its interval is too long for OpenBot" };
    }

    const anchorRaw = sched.anchor_at;
    if (typeof anchorRaw !== "string" || anchorRaw.trim().length === 0) {
      return { ok: false, reason: "its start time is not known" };
    }
    const anchorMs = anchorRaw.includes("T") || anchorRaw.includes(" ")
      ? parseIsoWithZone(anchorRaw.trim())
      : Date.parse(anchorRaw.trim());
    if (anchorMs === null || !Number.isFinite(anchorMs)) {
      return { ok: false, reason: "its start time is not known" };
    }
    return {
      ok: true,
      bucket: "recurring",
      timezone: "UTC",
      schedule: { kind: "interval", amount, unit, anchorAt: new Date(anchorMs).toISOString() },
    };
  }

  if (kind === "at") {
    const atRaw = sched.at;
    if (typeof atRaw !== "string" || atRaw.trim().length === 0) {
      return { ok: false, reason: "its time is not known" };
    }
    const ms = parseIsoWithZone(atRaw.trim());
    if (ms === null) {
      return { ok: false, reason: "its time is not certain (it has no UTC marker or offset)" };
    }
    if (ms <= now.getTime()) {
      return { ok: false, reason: "its time has passed" };
    }
    const instant = new Date(ms);
    if (instant.getUTCSeconds() !== 0 || instant.getUTCMilliseconds() !== 0) {
      return { ok: false, reason: "it has seconds, which OpenBot does not support" };
    }

    let timeZone = "UTC";
    if (sched.tz !== undefined && sched.tz !== null && sched.tz !== "") {
      const tzCheck = checkTimeZone(sched.tz);
      if (!tzCheck.ok) return tzCheck;
      timeZone = tzCheck.timeZone;
    }

    let localParts = getLocalParts(instant, timeZone);
    if (timeZone !== "UTC") {
      const candidates = zonedDateTimeCandidates(localParts, timeZone);
      // OpenBot picks the first occurrence of a repeated local time, so write the second one in UTC.
      if (candidates.length > 1 && candidates[0]!.getTime() < ms) {
        timeZone = "UTC";
        localParts = getLocalParts(instant, "UTC");
      }
    }

    const { date, time } = formatDateTime(localParts);
    return {
      ok: true,
      bucket: "once",
      timezone: timeZone,
      schedule: { kind: "once", date, time },
    };
  }

  return {
    ok: false,
    reason: kind
      ? `OpenBot cannot repeat its schedule kind ${quoteUntrusted(kind, 40)}`
      : "its schedule kind is not known",
  };
}

/**
 * Converts untrusted OpenClaw scheduled job records into switched-off OpenBot routines.
 * Every job either keeps its exact run times or stays behind with its name and a reason.
 */
export function convertJobs(jobs: readonly unknown[], now: Date): ConvertedJobsResult {
  const routines: RawTransferRoutine[] = [];
  const oneTimeRoutines: RawTransferRoutine[] = [];
  const staysBehind: StaysBehindJob[] = [];
  const notes: string[] = [];
  const outcomes: JobConversionOutcome[] = [];

  for (const raw of jobs) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      const reason = "it is not a valid job entry";
      staysBehind.push({ name: NO_NAME, reason });
      outcomes.push({ status: "stays", name: NO_NAME, was_on: null, reason });
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const wasOn = typeof obj.enabled === "boolean" ? obj.enabled : null;
    const rawName = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!rawName) {
      const reason = "it has no name";
      staysBehind.push({ name: NO_NAME, reason });
      outcomes.push({ status: "stays", name: NO_NAME, was_on: wasOn, reason });
      continue;
    }

    if (obj.kind === "no_agent") {
      const reason = "OpenClaw does not say clearly which agent it belongs to";
      staysBehind.push({ name: rawName, reason });
      outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason });
      continue;
    }

    if (obj.kind !== "prompt") {
      const kindText = typeof obj.kind === "string" && obj.kind.trim().length > 0
        ? ` (kind ${quoteUntrusted(obj.kind.trim(), 40)})`
        : "";
      const reason = `it is not a prompt job${kindText}`;
      staysBehind.push({ name: rawName, reason });
      outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason });
      continue;
    }

    if (typeof obj.instruction !== "string" || obj.instruction.trim().length === 0) {
      const reason = "it has no instruction";
      staysBehind.push({ name: rawName, reason });
      outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason });
      continue;
    }
    if (obj.instruction.length > MAX_ROUTINE_INSTRUCTION) {
      const reason = `its instruction is longer than ${MAX_ROUTINE_INSTRUCTION} characters`;
      staysBehind.push({ name: rawName, reason });
      outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason });
      continue;
    }

    if (obj.condition !== false) {
      const reason =
        obj.condition === true
          ? "it runs only under a condition, and OpenBot could run it too often"
          : "Arbory does not know whether it runs only under a condition";
      staysBehind.push({ name: rawName, reason });
      outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason });
      continue;
    }

    if (obj.active_hours !== false) {
      const reason =
        obj.active_hours === true
          ? "it runs only in some hours, and OpenBot could run it too often"
          : "Arbory does not know whether it runs only in some hours";
      staysBehind.push({ name: rawName, reason });
      outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason });
      continue;
    }

    const sched = convertSchedule(obj.schedule, now);
    if (!sched.ok) {
      staysBehind.push({ name: rawName, reason: sched.reason });
      outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason: sched.reason });
      continue;
    }

    const total = routines.length + oneTimeRoutines.length;
    if (total >= MAX_ROUTINES) {
      const reason = `OpenBot takes at most ${MAX_ROUTINES} jobs per agent`;
      staysBehind.push({ name: rawName, reason });
      outcomes.push({ status: "stays", name: rawName, was_on: wasOn, reason });
      continue;
    }

    const finalName = rawName.length > MAX_ROUTINE_NAME ? rawName.slice(0, MAX_ROUTINE_NAME) : rawName;
    const routine: RawTransferRoutine = {
      key: `routine-${total + 1}`,
      name: finalName,
      instruction: obj.instruction,
      active: false,
      timezone: sched.timezone,
      schedule: sched.schedule,
    };

    if (sched.bucket === "once") {
      oneTimeRoutines.push(routine);
    } else {
      routines.push(routine);
    }

    const lost: string[] = [];
    const loses: MoveJobLoss[] = [];
    if (rawName.length > MAX_ROUTINE_NAME) {
      lost.push(`its full name (shortened to ${MAX_ROUTINE_NAME} characters)`);
      loses.push("full_name");
    }
    if (typeof obj.delivery === "string" && obj.delivery.trim().length > 0) {
      lost.push(`where it sends the result (${quoteUntrusted(obj.delivery.trim(), 40)})`);
      loses.push("delivery");
    }
    if (obj.own_model === true) {
      lost.push("its own model");
      loses.push("own_model");
    }
    if (obj.private_notes === true) {
      lost.push("its private notes");
      loses.push("private_notes");
    }
    if (obj.tool_limits === true) {
      lost.push("its tool limits");
      loses.push("tool_limits");
    }
    if (lost.length > 0) {
      const toolSuffix = obj.tool_limits === true ? " In OpenBot it can use all tools of the agent." : "";
      notes.push(`Job ${formatJobName(finalName)} comes along without ${lost.join(", ")}.${toolSuffix}`);
    }
    outcomes.push({
      status: "moved",
      name: finalName,
      original_name: rawName,
      schedule: sched.schedule,
      timezone: sched.timezone,
      was_on: wasOn,
      loses,
    });
  }

  return { routines, oneTimeRoutines, staysBehind, notes, outcomes };
}
