import { formatJobSchedule, type MoveGroup, type MoveItem, type MoveItemKind, type MoveList } from "@arbory/move";
import { displayLine } from "./display.js";
import { printableName } from "./scan-protocol.js";

const MAX_ITEMS_PER_KIND = 100;

const GROUP_HEADINGS: ReadonlyArray<{ group: MoveGroup; label: string }> = [
  { group: "comes_along", label: "Comes along" },
  { group: "changes", label: "Changes" },
  { group: "stays_behind", label: "Stays behind" },
];

const KIND_LABELS: Readonly<Record<MoveItemKind, string>> = {
  name: "Name",
  avatar: "Avatar",
  instructions: "Instructions",
  memory: "Memories",
  day_note: "Daily notes",
  skill: "Skills",
  file: "Files",
  job: "Scheduled jobs",
  setting: "Settings",
  connection: "Connections",
  not_copied: "Not copied",
};

const KIND_ORDER: readonly MoveItemKind[] = [
  "name",
  "avatar",
  "instructions",
  "memory",
  "day_note",
  "skill",
  "file",
  "job",
  "setting",
  "connection",
  "not_copied",
];

const LOSS_LABELS: Readonly<Record<string, string>> = {
  full_name: "its full name",
  delivery: "where it sends the result",
  own_model: "its own model",
  private_notes: "its private notes",
  tool_limits: "its tool limits",
};

/** Notes that only repeat the group heading for plain `comes_along` items. */
const REDUNDANT_COMES_ALONG_NOTES = new Set([
  "Restored file",
  "Preserved agent avatar",
  "Packaged as OpenBot skill",
  "Agent-learned workshop skill packaged as portable OpenBot skill",
  "Portable Agent Skill",
  "OpenClaw learned skill exported as Buzz skill",
  "Lossless same-runtime restore",
  "Restored profile, memories, archived memories and routines from the agent record",
  "Restored the memories that were read from the OpenBot connection",
  "Memories read from the OpenBot connection",
  "Comes along from the copy.",
  "Restored from the OpenBot agent record.",
  "Agent display name comes along.",
  "Agent title comes along.",
  "Agent description comes along.",
]);

function safeName(raw: string): string {
  return displayLine(printableName(raw));
}

function safeNote(raw: string): string {
  return displayLine(raw);
}

function formatJobItem(item: MoveItem): string {
  const name = safeName(item.name);
  const details: string[] = [];

  if (item.job) {
    const scheduleText = formatJobSchedule(item.job.schedule, item.job.timezone);
    if (scheduleText) details.push(safeNote(scheduleText));

    const isMoved = item.group !== "stays_behind";
    const arrivesOff = isMoved && item.reasons.includes("switched_off");
    if (item.job.was_on === true && arrivesOff) {
      details.push("was on, arrives switched off");
    } else if (item.job.was_on === false && arrivesOff) {
      details.push("was off, arrives switched off");
    } else if (arrivesOff) {
      details.push("arrives switched off");
    } else if (item.job.was_on === true) {
      details.push("was on");
    } else if (item.job.was_on === false) {
      details.push("was off");
    }

    if (isMoved && item.job.loses.length > 0) {
      const lostText = item.job.loses.map((l) => LOSS_LABELS[l] ?? l).join(", ");
      const toolExtra = item.job.loses.includes("tool_limits")
        ? " (can use all tools of the agent)"
        : "";
      details.push(`loses ${lostText}${toolExtra}`);
    }

    if (!isMoved) {
      // Stays behind: show the reason once (strip "Stays behind: " prefix).
      for (const note of item.notes) {
        const cleaned = note.replace(/^Stays behind:\s*/i, "").replace(/\.$/, "");
        if (cleaned) details.push(safeNote(cleaned));
      }
    }
  } else {
    // Summary item (e.g. "Scheduled jobs" when not read / left out / not in copy).
    for (const note of item.notes) {
      if (note) details.push(safeNote(note));
    }
  }

  const suffix = details.length > 0 ? `: ${details.join("; ")}` : "";
  return displayLine(`    - ${name}${suffix}`);
}

function formatSingleItem(item: MoveItem): string {
  if (item.kind === "job") {
    return formatJobItem(item);
  }
  const name = safeName(item.name);
  const parts: string[] = [name];
  if (item.kind === "skill" && typeof item.files === "number") {
    parts.push(`(${item.files} ${item.files === 1 ? "file" : "files"})`);
  }
  if (item.memories) {
    const bits = [`${item.memories.total} ${item.memories.total === 1 ? "memory" : "memories"}`];
    if (item.memories.split > 0) bits.push(`${item.memories.split} split`);
    if (item.memories.to_file > 0) bits.push(`${item.memories.to_file} over limit`);
    parts.push(`(${bits.join(", ")})`);
  }
  const filteredNotes =
    item.group === "comes_along"
      ? item.notes.filter((n) => !REDUNDANT_COMES_ALONG_NOTES.has(n) && !/^Distilled into \d+ OpenBot memory entries$/.test(n))
      : item.notes;
  const suffix = filteredNotes.length > 0 ? `: ${filteredNotes.map(safeNote).join("; ")}` : "";
  return displayLine(`    - ${parts.join(" ")}${suffix}`);
}

/**
 * Formats a MoveList as plain terminal lines. Every untrusted name and note is passed through
 * `displayLine` (and names through `printableName`) so one item never makes a second line or a
 * terminal control sequence.
 */
export function formatMoveList(list: MoveList): string[] {
  const lines: string[] = [];
  const agentName = safeName(list.agent_name);
  lines.push(
    displayLine(`Move preview: ${agentName} (${list.source_runtime} -> ${list.target_runtime})`),
  );
  lines.push(displayLine(`Copy time: ${list.copied_at}`));

  if (!list.complete) {
    lines.push("Copy status: incomplete (some files were blocked by the secret scan).");
  }

  const c = list.counts;
  const countParts = [
    `${c.files} ${c.files === 1 ? "file" : "files"}`,
    `${c.skills} ${c.skills === 1 ? "skill" : "skills"}`,
    ...(c.more_skills > 0 ? [`${c.more_skills} more ${c.more_skills === 1 ? "skill" : "skills"}`] : []),
    `${c.memories} ${c.memories === 1 ? "memory" : "memories"}`,
    ...(c.memories_to_file > 0
      ? [`${c.memories_to_file} ${c.memories_to_file === 1 ? "memory" : "memories"} kept in a file`]
      : []),
    ...(c.archived_memories > 0 ? [`${c.archived_memories} archived memories`] : []),
  ];
  if (list.jobs.status === "read") {
    countParts.push(`${c.jobs} ${c.jobs === 1 ? "job" : "jobs"} (${c.jobs_on} on)`);
    if (c.jobs_stay_behind > 0) {
      countParts.push(`${c.jobs_stay_behind} ${c.jobs_stay_behind === 1 ? "job stays" : "jobs stay"} behind`);
    }
  } else if (list.jobs.status !== "not_applicable") {
    countParts.push("jobs unknown");
  }
  lines.push(displayLine(`Totals: ${countParts.join(", ")}`));

  if (list.jobs.status !== "read" && list.jobs.status !== "not_applicable") {
    const why = list.jobs.reason ? ` (${safeNote(list.jobs.reason)})` : "";
    lines.push(
      displayLine(
        `Scheduled jobs status: ${list.jobs.status.replaceAll("_", " ")}${why}. This does not mean that there are none.`,
      ),
    );
  }

  if (list.refused !== null) {
    lines.push(displayLine(`Refused: ${safeNote(list.refused)}`));
  }

  for (const { group, label } of GROUP_HEADINGS) {
    const groupItems = list.items.filter((i) => i.group === group);
    lines.push(displayLine(`${label} (${groupItems.length}):`));
    if (groupItems.length === 0) {
      lines.push("  (none)");
      continue;
    }
    const byKind = new Map<MoveItemKind, MoveItem[]>();
    for (const item of groupItems) {
      const bucket = byKind.get(item.kind);
      if (bucket) bucket.push(item);
      else byKind.set(item.kind, [item]);
    }
    for (const kind of KIND_ORDER) {
      const kindItems = byKind.get(kind);
      if (!kindItems || kindItems.length === 0) continue;
      lines.push(displayLine(`  ${KIND_LABELS[kind]} (${kindItems.length}):`));
      const shown = kindItems.slice(0, MAX_ITEMS_PER_KIND);
      for (const item of shown) {
        lines.push(formatSingleItem(item));
      }
      if (kindItems.length > MAX_ITEMS_PER_KIND) {
        lines.push(displayLine(`    ...and ${kindItems.length - MAX_ITEMS_PER_KIND} more`));
      }
    }
  }

  return lines;
}
