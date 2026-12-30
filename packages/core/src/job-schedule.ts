const MAX_SCHEDULE_TEXT_LENGTH = 80;

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, "0");
}

function cutSchedule(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= MAX_SCHEDULE_TEXT_LENGTH) return text;
  return `${chars.slice(0, MAX_SCHEDULE_TEXT_LENGTH - 3).join("")}...`;
}

function formatClockTime(obj: Record<string, unknown>): string | null {
  if (typeof obj.time === "string" && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(obj.time.trim())) {
    const [h, m] = obj.time.trim().split(":");
    return `${pad2(Number(h))}:${m}`;
  }
  if (
    typeof obj.hour === "number" &&
    Number.isInteger(obj.hour) &&
    obj.hour >= 0 &&
    obj.hour <= 23 &&
    typeof obj.minute === "number" &&
    Number.isInteger(obj.minute) &&
    obj.minute >= 0 &&
    obj.minute <= 59
  ) {
    return `${pad2(obj.hour)}:${pad2(obj.minute)}`;
  }
  return null;
}

function formatIsoInstant(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(trimmed);
  if (!match) return trimmed;
  const suffix = match[3] && match[3].toUpperCase() === "Z" ? " UTC" : match[3] ? ` ${match[3]}` : "";
  return `${match[1]} ${match[2]}${suffix}`;
}

function formatIntervalAmount(amount: number, unit: string): string | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const normalized = unit.toLowerCase();
  if (normalized === "minute" || normalized === "minutes") {
    return amount === 1 ? "every minute" : `every ${amount} minutes`;
  }
  if (normalized === "hour" || normalized === "hours") {
    return amount === 1 ? "every hour" : `every ${amount} hours`;
  }
  if (normalized === "day" || normalized === "days") {
    return amount === 1 ? "every day" : `every ${amount} days`;
  }
  if (normalized === "second" || normalized === "seconds") {
    return amount === 1 ? "every second" : `every ${amount} seconds`;
  }
  return null;
}

function formatDaysList(days: unknown): string | null {
  if (!Array.isArray(days) || days.length === 0) return null;
  const labels: string[] = [];
  for (const d of days) {
    if (typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6) {
      labels.push(DAY_NAMES[d]!);
    } else if (typeof d === "string" && d.trim().length > 0) {
      labels.push(d.trim().slice(0, 12));
    } else {
      return null;
    }
  }
  return labels.join(", ");
}

function withZone(text: string, tz: string | null | undefined, alreadyHasZone = false): string {
  if (alreadyHasZone) return text;
  if (typeof tz !== "string") return text;
  const trimmed = tz.trim();
  if (!trimmed) return text;
  return `${text} ${trimmed}`;
}

/**
 * Formats a known OpenClaw or OpenBot job schedule object into plain text (at most 80 characters).
 * Returns `null` for unknown or invalid shapes. Output is raw untrusted text: escape before display.
 */
export function formatJobSchedule(schedule: unknown, timezone?: string | null): string | null {
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) return null;
  const obj = schedule as Record<string, unknown>;
  const kind = typeof obj.kind === "string" ? obj.kind.trim() : "";
  const schedTz = typeof obj.tz === "string" && obj.tz.trim() ? obj.tz.trim() : timezone;

  if (kind === "cron" || kind === "custom") {
    const rawExpr =
      typeof obj.expression === "string" && obj.expression.trim()
        ? obj.expression.trim()
        : typeof obj.expr === "string" && obj.expr.trim()
          ? obj.expr.trim()
          : "";
    if (!rawExpr) return null;
    return cutSchedule(withZone(`cron ${rawExpr}`, schedTz));
  }

  if (kind === "every") {
    const ms = obj.every_ms;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
    let text: string;
    if (ms % 86_400_000 === 0) {
      const days = ms / 86_400_000;
      text = days === 1 ? "every day" : `every ${days} days`;
    } else if (ms % 3_600_000 === 0) {
      const hours = ms / 3_600_000;
      text = hours === 1 ? "every hour" : `every ${hours} hours`;
    } else if (ms % 60_000 === 0) {
      const mins = ms / 60_000;
      text = mins === 1 ? "every minute" : `every ${mins} minutes`;
    } else if (ms % 1_000 === 0) {
      const secs = ms / 1_000;
      text = secs === 1 ? "every second" : `every ${secs} seconds`;
    } else {
      text = `every ${ms} ms`;
    }
    return cutSchedule(text);
  }

  if (kind === "interval") {
    if (typeof obj.amount === "number" && typeof obj.unit === "string") {
      const text = formatIntervalAmount(obj.amount, obj.unit);
      return text ? cutSchedule(text) : null;
    }
    for (const [key, unit] of [
      ["everyMinutes", "minutes"],
      ["minutes", "minutes"],
      ["intervalMinutes", "minutes"],
      ["hours", "hours"],
      ["seconds", "seconds"],
    ] as const) {
      if (typeof obj[key] === "number") {
        const text = formatIntervalAmount(obj[key] as number, unit);
        return text ? cutSchedule(text) : null;
      }
    }
    if (typeof obj.intervalMs === "number" && Number.isFinite(obj.intervalMs) && obj.intervalMs > 0) {
      return formatJobSchedule({ kind: "every", every_ms: obj.intervalMs });
    }
    return null;
  }

  if (kind === "at") {
    if (typeof obj.at !== "string" || !obj.at.trim()) return null;
    const formatted = formatIsoInstant(obj.at);
    const hasZone = formatted.includes(" UTC") || /[+-]\d{2}:?\d{2}$/.test(formatted);
    return cutSchedule(withZone(`once at ${formatted}`, schedTz, hasZone));
  }

  if (kind === "once") {
    if (typeof obj.date === "string" && obj.date.trim() && typeof obj.time === "string" && obj.time.trim()) {
      return cutSchedule(withZone(`once on ${obj.date.trim()} at ${obj.time.trim()}`, schedTz));
    }
    const rawAt =
      typeof obj.at === "string" && obj.at.trim()
        ? obj.at
        : typeof obj.runAt === "string" && obj.runAt.trim()
          ? obj.runAt
          : "";
    if (!rawAt) return null;
    const formatted = formatIsoInstant(rawAt);
    const hasZone = formatted.includes(" UTC") || /[+-]\d{2}:?\d{2}$/.test(formatted);
    return cutSchedule(withZone(`once at ${formatted}`, schedTz, hasZone));
  }

  if (kind === "daily") {
    const time = formatClockTime(obj);
    if (!time) return null;
    return cutSchedule(withZone(`every day at ${time}`, schedTz));
  }

  if (kind === "weekly") {
    const time = formatClockTime(obj);
    const days = formatDaysList(obj.days ?? obj.weekdays);
    if (!time || !days) return null;
    return cutSchedule(withZone(`every ${days} at ${time}`, schedTz));
  }

  return null;
}
