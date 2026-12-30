import type { BundleFileEntry, SkippedEntry } from "./types.js";

/** Reserved bundle path for OpenClaw scheduled jobs. Never restored to a workspace. */
export const OPENCLAW_JOBS_BUNDLE_PATH = "openclaw/automations.json" as const;
export const OPENCLAW_JOBS_FORMAT = "arbory-openclaw-jobs" as const;
export const OPENCLAW_JOBS_VERSION = 1 as const;
export const OPENCLAW_JOBS_NOT_READ = "Arbory could not read the scheduled jobs" as const;

export type OpenClawJobSchedule =
  | { kind: "cron"; expr: string; tz: string | null }
  | { kind: "every"; every_ms: number; anchor_at: string | null }
  | { kind: "at"; at: string; tz?: string | null };

export type OpenClawOtherJobKind =
  | "command"
  | "script"
  | "event"
  | "watch"
  | "no_agent"
  | "unknown";

export interface OpenClawPromptJobEntry {
  name: string;
  kind: "prompt";
  instruction: string;
  enabled: boolean;
  schedule: OpenClawJobSchedule;
  /** Kind of delivery target only, for example "telegram". */
  delivery: string | null;
  own_model: boolean;
  tool_limits: boolean;
  private_notes: boolean;
  condition: boolean;
  active_hours: boolean;
}

export interface OpenClawOtherJobEntry {
  name: string;
  /** Fixed kind name; only "prompt" carries instructions and schedule details. */
  kind: OpenClawOtherJobKind;
  enabled: boolean;
}

export type OpenClawJobEntry = OpenClawPromptJobEntry | OpenClawOtherJobEntry;

export interface OpenClawJobsFile {
  format: typeof OPENCLAW_JOBS_FORMAT;
  version: typeof OPENCLAW_JOBS_VERSION;
  jobs: OpenClawJobEntry[];
}

/** Exact match on the reserved path so `workspace/openclaw/automations.json` stays a normal user file. */
export function isOpenClawJobsFile(entry: Pick<BundleFileEntry, "bundle_path">): boolean {
  return entry.bundle_path === OPENCLAW_JOBS_BUNDLE_PATH;
}

/** Why the jobs are not in the copy, or null when they were read or left out on purpose. */
export function openClawJobsNotReadReason(skipped: readonly SkippedEntry[]): string | null {
  const prefix = `${OPENCLAW_JOBS_NOT_READ}: `;
  for (const entry of skipped) {
    if (
      entry.path === OPENCLAW_JOBS_BUNDLE_PATH &&
      entry.reason === "excluded_by_adapter" &&
      typeof entry.detail === "string" &&
      entry.detail.startsWith(prefix)
    ) {
      const reason = entry.detail.slice(prefix.length).trim();
      return reason.length > 0 ? reason : null;
    }
  }
  return null;
}

/** Parses the outer container only; individual job entries are untrusted and checked one by one. */
export function readOpenClawJobs(bytes: Uint8Array): { jobs: unknown[] } | null {
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== OPENCLAW_JOBS_FORMAT) return null;
  if (obj.version !== OPENCLAW_JOBS_VERSION) return null;
  if (!Array.isArray(obj.jobs)) return null;
  return { jobs: obj.jobs };
}
