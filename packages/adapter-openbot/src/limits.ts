/**
 * The settings that limit an OpenBot agent. A copy keeps only these from the export's `preferences`
 * (never key names or folders), and a restore never writes a value wider than the copy.
 */
const isBoolean = (value: unknown): boolean => typeof value === "boolean";

const LIMIT_FIELDS = {
  access: (value: unknown): boolean => value === "full" || value === "workspace",
  computerUse: isBoolean,
  hidden: isBoolean,
  hiddenWorks: isBoolean,
  autoApprove: isBoolean,
  allowAutomation: isBoolean,
  allowNewChat: isBoolean,
};

type LimitField = keyof typeof LIMIT_FIELDS;

/** OpenBot leaves these out for an agent that follows its server's default, which no export holds. */
const FOLLOWS_DEFAULT = "default";
const SERVER_DEFAULTS = new Set<string>(["allowAutomation", "allowNewChat"]);

/** The limit fields of `preferences`. A value that cannot be read stays as `null`. */
function pickAgentLimits(preferences: unknown): Record<string, unknown> | undefined {
  if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) return undefined;
  const given = preferences as Record<string, unknown>;
  const kept = Object.entries(LIMIT_FIELDS).flatMap(([field, valid]) =>
    given[field] === undefined
      ? []
      : [[field, valid(given[field]) || (SERVER_DEFAULTS.has(field) && given[field] === FOLLOWS_DEFAULT) ? given[field] : null]],
  );
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/**
 * What a copy keeps of an export's `preferences`. What OpenBot says by leaving a field out is written
 * down here, so that a field missing from a stored copy is never mistaken for it.
 */
export function readExportLimits(preferences: unknown): Record<string, unknown> | undefined {
  const kept = pickAgentLimits(preferences);
  // OpenBot writes these three for every agent. Without them, leaving a field out says nothing.
  const complete = kept && (["access", "computerUse", "autoApprove"] as const).every((f) => LIMIT_FIELDS[f](kept[f]));
  if (!complete) return kept;
  return {
    // Written only for a hidden agent.
    hidden: false,
    allowAutomation: FOLLOWS_DEFAULT,
    allowNewChat: FOLLOWS_DEFAULT,
    ...kept,
    // Written only while a hidden agent's routines keep running.
    ...(kept.hidden === true && kept.hiddenWorks === undefined ? { hiddenWorks: false } : {}),
  };
}

/** The limits a restore sets when the copy does not give them, in the order they are named. */
const STRICTEST = {
  access: { value: "workspace", text: 'Access "Workspace only"' },
  computerUse: { value: false, text: "Computer Use off" },
  autoApprove: { value: false, text: "no automatic approval" },
  allowAutomation: { value: false, text: "Local scripts off" },
  allowNewChat: { value: false, text: "no new chats" },
  hidden: { value: true, text: "hidden, with its routines off" },
  hiddenWorks: { value: false, text: "its routines off, as it is hidden" },
};

export interface RestoredLimits {
  /** The `preferences` of the restored agent, which OpenBot's Transfer import applies. */
  preferences: Record<string, unknown>;
  /** The limits that the copy did not give. */
  filled: Array<keyof typeof STRICTEST>;
}

/** Plain-English text for each filled limit field. */
export function limitFieldTexts(fields: readonly (keyof typeof STRICTEST)[]): string[] {
  return fields.map((f) => STRICTEST[f].text);
}

/** `canBeHidden` is false for an agent from a platform that cannot hide an agent. */
export function restoreAgentLimits(stored: unknown, canBeHidden: boolean): RestoredLimits {
  const copy = pickAgentLimits(stored) ?? {};
  const known = (field: LimitField) => LIMIT_FIELDS[field](copy[field]);
  const filled: RestoredLimits["filled"] = [];
  const take = (field: Exclude<keyof typeof STRICTEST, "hidden" | "hiddenWorks">) => {
    if (known(field)) return copy[field];
    filled.push(field);
    return STRICTEST[field].value;
  };
  const preferences: Record<string, unknown> = {
    // OpenBot writes these three for every agent, so a missing one is unknown.
    access: take("access"),
    computerUse: take("computerUse"),
    autoApprove: take("autoApprove"),
    allowAutomation: take("allowAutomation"),
    allowNewChat: take("allowNewChat"),
  };

  // Without `hiddenWorks`, OpenBot switches the routines of a hidden agent off.
  if (copy.hidden === true) {
    preferences.hidden = true;
    if (copy.hiddenWorks === true) preferences.hiddenWorks = true;
    else if (!known("hiddenWorks")) filled.push("hiddenWorks");
  } else if (canBeHidden && copy.hidden !== false) {
    filled.push("hidden");
    preferences.hidden = true;
  }
  return { preferences, filled };
}

/** The providers whose "Workspace only" OpenBot enforces on every system; others on macOS only. */
const WORKSPACE_EVERYWHERE = new Set(["codex", "claude"]);

/** What the restore result says about the limits of an agent. */
export function describeRestoredLimits(name: string, limits: RestoredLimits, provider: unknown): string[] {
  const { filled, preferences } = limits;
  const lines: string[] = [];
  if (filled.length > 0) {
    const where = [
      ...(filled.some((f) => f !== "allowNewChat" && f !== "hidden" && f !== "hiddenWorks")
        ? ['"Permissions" in the agent\'s settings has "Access", "Computer Use" and "Local scripts".']
        : []),
      ...(filled.includes("allowNewChat") ? ['"Advanced" in the agent\'s settings has "Agent starts new chats".'] : []),
      ...(filled.includes("hidden") || filled.includes("hiddenWorks")
        ? ['A hidden agent is under "Hidden" in the sidebar: right-click it, choose "Restore", then turn its routines on.']
        : []),
    ];
    lines.push(
      `This copy does not record every limit of "${name}", so the restore set the strictest value: ${filled.map((f) => STRICTEST[f].text).join(", ")}. To change this in OpenBot after the import: ${where.join(" ")}`,
    );
  }
  if (preferences.access === "workspace" && !WORKSPACE_EVERYWHERE.has(String(provider))) {
    lines.push(
      `OpenBot enforces "Workspace only" for the provider of "${name}" on macOS only. On Linux or Windows the import can leave it with full access: check "Access" in the agent's settings.`,
    );
  }
  return lines;
}
