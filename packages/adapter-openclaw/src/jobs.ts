import {
  OPENCLAW_JOBS_FORMAT,
  OPENCLAW_JOBS_VERSION,
  type OpenClawJobEntry,
  type OpenClawJobSchedule,
  type OpenClawJobsFile,
  type OpenClawOtherJobKind,
  type OpenClawPromptJobEntry,
} from "@arbory/core";
import type { DatabaseSync as SqliteDatabaseSync } from "node:sqlite";

export const OPENCLAW_JOBS_REASON_NOT_FOUND = "OpenClaw's database was not found" as const;
export const OPENCLAW_JOBS_REASON_UNREADABLE = "OpenClaw's database could not be read" as const;
export const OPENCLAW_JOBS_REASON_UNKNOWN_SCHEMA =
  "this version of OpenClaw keeps its jobs in a way that Arbory does not know" as const;
export const OPENCLAW_JOBS_REASON_MULTIPLE_STORES = "OpenClaw has more than one job store" as const;
export const OPENCLAW_JOBS_REASON_CHANGING = "OpenClaw was changing its database; try again" as const;

export type OpenClawJobsNotReadReason =
  | typeof OPENCLAW_JOBS_REASON_NOT_FOUND
  | typeof OPENCLAW_JOBS_REASON_UNREADABLE
  | typeof OPENCLAW_JOBS_REASON_UNKNOWN_SCHEMA
  | typeof OPENCLAW_JOBS_REASON_MULTIPLE_STORES
  | typeof OPENCLAW_JOBS_REASON_CHANGING;

export type OpenClawJobsReadResult =
  | { ok: true; jobs: OpenClawJobEntry[] }
  | { ok: false; reason: OpenClawJobsNotReadReason };

export interface OpenClawCronJobRow {
  store_key: unknown;
  job_id: unknown;
  name: unknown;
  enabled: unknown;
  job_json: unknown;
  sort_order: unknown;
}

export interface ConvertOpenClawJobRowsOptions {
  currentAgentId: string;
  knownAgentIds: ReadonlySet<string>;
  scratchJobKeys?: ReadonlySet<string>;
  hostTimeZone?: string;
}

const REQUIRED_CRON_JOB_COLUMNS = [
  "store_key",
  "job_id",
  "name",
  "enabled",
  "job_json",
  "sort_order",
] as const;

// OpenClaw's own housekeeping job for all agents, not a job of an agent.
const OPENCLAW_MEMORY_DREAMING_DECLARATION_KEY = "memory-core:memory-dreaming-promotion";
const OPENCLAW_MEMORY_DREAMING_MESSAGE = "__openclaw_memory_core_short_term_promotion_dream__";
const DREAMING_TOP_KEYS: ReadonlySet<string> = new Set([
  "id",
  "declarationKey",
  "name",
  "description",
  "enabled",
  "createdAtMs",
  "updatedAtMs",
  "schedule",
  "sessionTarget",
  "wakeMode",
  "payload",
  "delivery",
  "scheduledToolPolicy",
  "state",
]);
const DREAMING_SCHEDULE_KEYS: ReadonlySet<string> = new Set(["kind", "expr", "tz", "staggerMs"]);
const DREAMING_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "message",
  "lightContext",
  "toolsAllow",
  "timeoutSeconds",
]);

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(obj).every((key) => allowed.has(key));
}

// Strict allow-list so any non-housekeeping or newly added field stays visible instead of being hidden.
function isOpenClawMemoryDreamingJob(job: Record<string, unknown> | null): boolean {
  if (!job || job.declarationKey !== OPENCLAW_MEMORY_DREAMING_DECLARATION_KEY) return false;
  if (!hasOnlyKeys(job, DREAMING_TOP_KEYS)) return false;

  const schedule = isPlainObject(job.schedule) ? job.schedule : null;
  if (!schedule || schedule.kind !== "cron" || !hasOnlyKeys(schedule, DREAMING_SCHEDULE_KEYS)) {
    return false;
  }

  const payload = isPlainObject(job.payload) ? job.payload : null;
  if (
    !payload ||
    payload.kind !== "agentTurn" ||
    typeof payload.message !== "string" ||
    payload.message.trim() !== OPENCLAW_MEMORY_DREAMING_MESSAGE ||
    !hasOnlyKeys(payload, DREAMING_PAYLOAD_KEYS)
  ) {
    return false;
  }

  if (job.delivery !== undefined) {
    if (
      !isPlainObject(job.delivery) ||
      Object.keys(job.delivery).length !== 1 ||
      job.delivery.mode !== "none"
    ) {
      return false;
    }
  }

  if (
    job.sessionTarget !== undefined &&
    job.sessionTarget !== "isolated" &&
    job.sessionTarget !== "main"
  ) {
    return false;
  }

  return true;
}

const CRON_EXPR_RE = /^[A-Za-z0-9*,\-\/?#@ \t]{1,255}$/;
const ISO_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|([+-])(\d{2}):?(\d{2}))?)?$/i;

const KNOWN_DELIVERY_CHANNELS: ReadonlySet<string> = new Set([
  "telegram",
  "whatsapp",
  "discord",
  "slack",
  "signal",
  "imessage",
  "bluebubbles",
  "msteams",
  "matrix",
  "googlechat",
  "mattermost",
  "irc",
  "line",
  "feishu",
  "nostr",
  "zalo",
  "twitch",
  "webchat",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const VALID_AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function normalizeOpenClawAgentId(id: string): string {
  const trimmed = id.trim();
  const lower = trimmed.toLowerCase();
  if (VALID_AGENT_ID_RE.test(trimmed)) return lower;
  return lower
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
}

export function resolveKnownOpenClawAgentIds(
  config: {
    agents?: {
      entries?: Record<string, unknown>;
      list?: Array<{ id?: string }>;
    };
  } | null,
  currentAgentId: string,
): Set<string> {
  const entries = config?.agents?.entries;
  if (entries && Object.keys(entries).length > 0) {
    return new Set(Object.keys(entries).map(normalizeOpenClawAgentId).filter(Boolean));
  }
  const list = config?.agents?.list;
  if (Array.isArray(list) && list.length > 0) {
    return new Set(
      list
        .map((entry) =>
          normalizeOpenClawAgentId(typeof entry?.id === "string" && entry.id.trim() ? entry.id : "main"),
        )
        .filter(Boolean),
    );
  }
  const own = normalizeOpenClawAgentId(currentAgentId);
  return new Set(own ? [own] : []);
}

export function scratchJobKey(storeKey: string, jobId: string): string {
  return `${storeKey}\0${jobId}`;
}

function validateTimeZone(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return null;
  }
}

function safeIsoFromEpochMs(raw: unknown): string | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseAtToUtcIso(raw: unknown): string {
  if (typeof raw === "number") {
    return safeIsoFromEpochMs(raw) ?? "";
  }
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed);
    return Number.isFinite(ms) ? (safeIsoFromEpochMs(ms) ?? "") : "";
  }

  const match = ISO_DATE_TIME_RE.exec(trimmed);
  if (!match) return "";

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";

  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return "";
  }

  let normalized: string;
  if (match[4] === undefined) {
    normalized = `${match[1]}-${match[2]}-${match[3]}T00:00:00Z`;
  } else {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) return "";

    const zone = match[8];
    if (zone && zone.toUpperCase() !== "Z") {
      const offHour = Number(match[10]);
      const offMin = Number(match[11]);
      if (offHour > 23 || offMin > 59) return "";
    }

    // Replace space separator with T and default missing zone to UTC.
    const isoBody = trimmed.replace(" ", "T");
    normalized = zone ? isoBody : `${isoBody}Z`;
  }

  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? (safeIsoFromEpochMs(ms) ?? "") : "";
}

function convertSchedule(
  sched: Record<string, unknown>,
  job: Record<string, unknown>,
  hostTimeZone: string | undefined,
): OpenClawJobSchedule | null {
  const kind = sched.kind;
  if (kind === "cron") {
    const expr = typeof sched.expr === "string" && CRON_EXPR_RE.test(sched.expr) ? sched.expr : "";
    const rawTz =
      typeof sched.tz === "string" && sched.tz.trim().length > 0 ? sched.tz : hostTimeZone;
    return {
      kind: "cron",
      expr,
      tz: validateTimeZone(rawTz),
    };
  }
  if (kind === "every") {
    const everyMs =
      typeof sched.everyMs === "number" && Number.isSafeInteger(sched.everyMs) && sched.everyMs > 0
        ? sched.everyMs
        : 0;
    const rawAnchor =
      sched.anchorMs !== undefined && sched.anchorMs !== null ? sched.anchorMs : job.createdAtMs;
    return {
      kind: "every",
      every_ms: everyMs,
      anchor_at: safeIsoFromEpochMs(rawAnchor),
    };
  }
  if (kind === "at") {
    return {
      kind: "at",
      at: parseAtToUtcIso(sched.at),
    };
  }
  return null;
}

function extractDelivery(raw: unknown): string | null {
  if (!isPlainObject(raw)) return null;
  const mode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "";
  if (mode === "webhook") return "webhook";
  if (mode === "announce") {
    const channel = typeof raw.channel === "string" ? raw.channel.trim().toLowerCase() : "";
    return KNOWN_DELIVERY_CHANNELS.has(channel) ? channel : "chat";
  }
  const completion = isPlainObject(raw.completionDestination) ? raw.completionDestination : null;
  const completionMode =
    typeof completion?.mode === "string" ? completion.mode.trim().toLowerCase() : "";
  if (completionMode === "webhook") return "webhook";
  return null;
}

function extractJobAgentId(job: Record<string, unknown> | null): string | null {
  if (!job) return null;
  if (typeof job.agentId === "string" && job.agentId.trim().length > 0) {
    const normalized = normalizeOpenClawAgentId(job.agentId);
    if (normalized) return normalized;
  }
  if (typeof job.sessionKey === "string") {
    const match = /^agent:([^:]+):/.exec(job.sessionKey.trim());
    if (match?.[1] && match[1].trim().length > 0) {
      const normalized = normalizeOpenClawAgentId(match[1]);
      if (normalized) return normalized;
    }
  }
  return null;
}

function parseJobJson(raw: unknown): Record<string, unknown> | null {
  const text =
    typeof raw === "string"
      ? raw
      : Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : null;
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function otherJob(name: string, kind: OpenClawOtherJobKind, enabled: boolean): OpenClawJobEntry {
  return { name, kind, enabled };
}

/** Pure conversion from OpenClaw `cron_jobs` rows to sanitized bundle job entries. */
export function convertOpenClawJobRows(
  rows: readonly OpenClawCronJobRow[],
  options: ConvertOpenClawJobRowsOptions,
): OpenClawJobEntry[] {
  const thisAgentId = normalizeOpenClawAgentId(options.currentAgentId);
  const hostTimeZone =
    options.hostTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const entries: OpenClawJobEntry[] = [];

  for (const row of rows) {
    const storeKey = typeof row.store_key === "string" ? row.store_key : "";
    const jobId = typeof row.job_id === "string" ? row.job_id : "";
    const job = parseJobJson(row.job_json);
    if (isOpenClawMemoryDreamingJob(job)) {
      continue;
    }

    const colName = typeof row.name === "string" ? row.name : "";
    const name =
      job && typeof job.name === "string" && job.name.trim().length > 0 ? job.name : colName;
    const enabled =
      job && typeof job.enabled === "boolean"
        ? job.enabled
        : row.enabled === 1 || row.enabled === 1n;

    const jobAgentId = extractJobAgentId(job);
    let isNoAgent = false;
    if (jobAgentId === null) {
      if (!(options.knownAgentIds.size === 1 && options.knownAgentIds.has(thisAgentId))) {
        isNoAgent = true;
      }
    } else if (jobAgentId !== thisAgentId) {
      if (options.knownAgentIds.has(jobAgentId)) {
        continue;
      }
      isNoAgent = true;
    }

    if (isNoAgent) {
      entries.push(otherJob(name, "no_agent", enabled));
      continue;
    }

    if (!job) {
      entries.push(otherJob(name, "unknown", enabled));
      continue;
    }

    const sched = isPlainObject(job.schedule) ? job.schedule : null;
    const schedKind = typeof sched?.kind === "string" ? sched.kind : "";
    if (schedKind === "on-exit" || schedKind === "stream" || schedKind === "sandbox-stream") {
      entries.push(otherJob(name, "watch", enabled));
      continue;
    }
    if (schedKind === "event") {
      entries.push(otherJob(name, "event", enabled));
      continue;
    }

    if (job.pluginCommand !== undefined && job.pluginCommand !== null) {
      entries.push(otherJob(name, "command", enabled));
      continue;
    }

    const payload = isPlainObject(job.payload) ? job.payload : null;
    const payloadKind = typeof payload?.kind === "string" ? payload.kind : "";

    if (payloadKind === "command" || payloadKind === "pluginCommand") {
      entries.push(otherJob(name, "command", enabled));
      continue;
    }
    if (payloadKind === "script" || payloadKind === "operatorScript") {
      entries.push(otherJob(name, "script", enabled));
      continue;
    }
    if (payloadKind === "systemEvent") {
      entries.push(otherJob(name, "event", enabled));
      continue;
    }

    if ((payloadKind === "agentTurn" || payloadKind === "accessAgentTurn") && payload && sched) {
      const convertedSchedule = convertSchedule(sched, job, hostTimeZone);
      if (convertedSchedule) {
        const promptEntry: OpenClawPromptJobEntry = {
          name,
          kind: "prompt",
          instruction: typeof payload.message === "string" ? payload.message : "",
          enabled,
          schedule: convertedSchedule,
          delivery: extractDelivery(job.delivery),
          own_model:
            (typeof payload.model === "string" && payload.model.trim().length > 0) ||
            Array.isArray(payload.fallbacks),
          tool_limits: Array.isArray(payload.toolsAllow) && !payload.toolsAllow.includes("*"),
          private_notes: Boolean(options.scratchJobKeys?.has(scratchJobKey(storeKey, jobId))),
          condition:
            (job.trigger !== undefined && job.trigger !== null) ||
            job.idleOnly === true ||
            (job.pacing !== undefined && job.pacing !== null) ||
            payload.skipIfScratchEmpty === true,
          active_hours: job.activeHours !== undefined && job.activeHours !== null,
        };
        entries.push(promptEntry);
        continue;
      }
    }

    entries.push(otherJob(name, "unknown", enabled));
  }

  return entries;
}

export function encodeOpenClawJobsFile(jobs: OpenClawJobEntry[]): Uint8Array {
  const file: OpenClawJobsFile = {
    format: OPENCLAW_JOBS_FORMAT,
    version: OPENCLAW_JOBS_VERSION,
    jobs,
  };
  return new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`);
}

function readTableColumnNames(conn: SqliteDatabaseSync, tableName: string): Set<string> {
  const cols = conn.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>;
  const names = new Set<string>();
  if (!Array.isArray(cols)) return names;
  for (const col of cols) {
    if (typeof col.name === "string" && col.name.length > 0) {
      names.add(col.name);
    }
  }
  return names;
}

function readScratchJobKeys(conn: SqliteDatabaseSync): Set<string> {
  const keys = new Set<string>();
  try {
    const cols = readTableColumnNames(conn, "cron_job_scratch");
    if (!cols.has("store_key") || !cols.has("job_id") || !cols.has("content")) {
      return keys;
    }
    const rows = conn
      .prepare(
        `SELECT DISTINCT store_key, job_id
         FROM cron_job_scratch
         WHERE content IS NOT NULL
           AND length(trim(content, ' ' || char(9) || char(10) || char(13) || char(11) || char(12))) > 0`,
      )
      .all() as Array<{ store_key?: unknown; job_id?: unknown }>;
    for (const row of rows) {
      if (typeof row.store_key === "string" && typeof row.job_id === "string") {
        keys.add(scratchJobKey(row.store_key, row.job_id));
      }
    }
  } catch {
    // Missing or unreadable scratch table must not hide the jobs table.
  }
  return keys;
}

/** Reads scheduled jobs from an already-opened private copy of OpenClaw's SQLite database. */
export function readOpenClawJobsFromConnection(
  conn: SqliteDatabaseSync,
  options: {
    currentAgentId: string;
    knownAgentIds: ReadonlySet<string>;
    hostTimeZone?: string;
  },
): OpenClawJobsReadResult {
  try {
    const colNames = readTableColumnNames(conn, "cron_jobs");
    if (colNames.size === 0 || REQUIRED_CRON_JOB_COLUMNS.some((col) => !colNames.has(col))) {
      return { ok: false, reason: OPENCLAW_JOBS_REASON_UNKNOWN_SCHEMA };
    }

    const storeCountRow = conn
      .prepare("SELECT COUNT(DISTINCT store_key) AS cnt FROM cron_jobs")
      .get() as { cnt?: unknown } | undefined;
    const storeCount = Number(storeCountRow?.cnt ?? 0);
    if (storeCount > 1) {
      return { ok: false, reason: OPENCLAW_JOBS_REASON_MULTIPLE_STORES };
    }

    const rows = conn
      .prepare(
        "SELECT store_key, job_id, name, enabled, job_json, sort_order FROM cron_jobs ORDER BY sort_order, job_id",
      )
      .all() as unknown as OpenClawCronJobRow[];

    const scratchJobKeys = readScratchJobKeys(conn);
    const jobs = convertOpenClawJobRows(rows, {
      currentAgentId: options.currentAgentId,
      knownAgentIds: options.knownAgentIds,
      scratchJobKeys,
      hostTimeZone: options.hostTimeZone,
    });
    return { ok: true, jobs };
  } catch {
    return { ok: false, reason: OPENCLAW_JOBS_REASON_UNREADABLE };
  }
}
