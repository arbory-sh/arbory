/**
 * The optional OpenBot connection in one pass of a command: the one line that says how it is, and
 * the live memories that go into each agent's copy.
 */
import {
  applyOpenBotConnection,
  connectOpenBot,
  openBotFolderIgnores,
  readOpenBotConnectionKey,
  resolveOpenBotMcpDir,
  type MemoryMergeReport,
  type OpenBotConnection,
  type OpenBotConnectionState,
  type OpenBotMemoryList,
} from "@arbory/adapter-openbot";
import type { BundlePayload, CollectionResult, DiscoveredAgent } from "@arbory/core";
import type { ScanOpenBotConnection } from "./scan-protocol.js";

export const DEFAULT_OPENBOT_MAX_AGE_MS = 60_000;

export interface OpenBotSession {
  /** Null when the connection is not used: nothing is asked of OpenBot. Always the current one. */
  readonly connection: OpenBotConnection | null;
  /** When the session was opened: kept for callers that need a fallback or daemon refresh window. */
  openedAt: string;
  /** When the list held for this agent was asked for (taken just before the request). */
  readAt(agentId: string): string | null;
  /** The live memories of one agent, asked once until forgotten. Null when the connection is not used. */
  list(agentId: string): Promise<OpenBotMemoryList | null>;
  /** Checks or reopens the connection when stale or broken, before a pass uses the session again. */
  ready(): Promise<void>;
  /** Ends the current connection's socket. Safe to call more than once. */
  close(): void;
}

interface CachedList {
  at: string;
  atMs: number;
  value: Promise<OpenBotMemoryList>;
  settled?: OpenBotMemoryList;
}

export async function openOpenBotSession(options: {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  seenBefore?: boolean;
  /** `--no-openbot-connection`, or a command that makes no request. */
  skip?: boolean;
  /** How long a connection's answers are kept before checking again (default 60,000 ms). */
  maxAgeMs?: number;
  /** Called when the session connects, including on a later reopen. */
  onConnected?: () => void;
}): Promise<OpenBotSession> {
  const openedAt = new Date().toISOString();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_OPENBOT_MAX_AGE_MS;
  const dir = resolveOpenBotMcpDir({ env: options.env, homeDir: options.homeDir });
  const asked = new Map<string, CachedList>();
  let connection: OpenBotConnection | null = null;
  let everConnected = false;
  let lastOkAt: number | null = null;
  let lastAttemptAt = 0;
  let retryPending = false;
  let closed = false;

  const openAttempt = async (): Promise<OpenBotConnection> => {
    lastAttemptAt = Date.now();
    const next = await connectOpenBot({ dir, seenBefore: Boolean(options.seenBefore) || everConnected });
    if (next.state === "connected") {
      everConnected = true;
      lastOkAt = Date.now();
      options.onConnected?.();
    }
    return next;
  };

  if (options.skip) {
    // The key is still made known to the secret filter, so that it cannot leave in a file.
    readOpenBotConnectionKey(dir);
  } else {
    connection = await openAttempt();
  }

  const reopen = async (): Promise<void> => {
    connection?.close();
    retryPending = false;
    const next = await openAttempt();
    if (closed) {
      next.close();
      return;
    }
    connection = next;
    const now = Date.now();
    for (const [agentId, entry] of asked) {
      if (now - entry.atMs >= maxAgeMs || entry.settled?.kind === "unavailable") {
        asked.delete(agentId);
      }
    }
  };

  const ready = async (): Promise<void> => {
    if (options.skip || closed || !connection || connection.state === "not_available") return;
    const now = Date.now();
    if (connection.state === "connected") {
      if (lastOkAt !== null && now - lastOkAt < maxAgeMs) {
        for (const [agentId, entry] of asked) {
          if (now - entry.atMs >= maxAgeMs) asked.delete(agentId);
        }
        return;
      }
      asked.clear();
      await connection.check();
      if (closed) return;
      if (connection.state === "connected") {
        lastOkAt = Date.now();
        return;
      }
      await reopen();
      return;
    }
    if (retryPending || now - lastAttemptAt >= maxAgeMs) {
      await reopen();
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    connection?.close();
  };

  return {
    get connection() {
      return connection;
    },
    openedAt,
    readAt: (agentId) => asked.get(agentId)?.at ?? null,
    ready,
    close,
    list: async (agentId) => {
      if (closed || !connection) return null;
      let entry = asked.get(agentId);
      if (entry && entry.settled !== undefined && Date.now() - entry.atMs >= maxAgeMs) {
        asked.delete(agentId);
        entry = undefined;
      }
      if (!entry) {
        const atMs = Date.now();
        const at = new Date(atMs).toISOString();
        const current = connection;
        const wasConnected = current.state === "connected";
        const newEntry: CachedList = { at, atMs, value: Promise.resolve({ kind: "unavailable" }) };
        newEntry.value = current.listMemories(agentId).then((result) => {
          newEntry.settled = result;
          if (result.kind !== "unavailable") {
            if (current === connection && current.state === "connected") lastOkAt = Date.now();
          } else if (wasConnected && current === connection && current.state !== "connected") {
            retryPending = true;
          }
          return result;
        });
        asked.set(agentId, (entry = newEntry));
      }
      return entry.value;
    },
  };
}

const HOW_TO_CONNECT = 'add a connection named "arbory" in OpenBot (Server settings > MCP access)';

/** The line about the connection, and a second one when it allows more than Arbory needs. */
export function openBotStatusLines(connection: OpenBotConnection): string[] {
  const line = (text: string) => `OpenBot connection: ${text}`;
  switch (connection.state) {
    case "not_set_up":
      return [line(`not set up. To get new memories without a new export, ${HOW_TO_CONNECT}.`)];
    case "not_running":
      return [line("OpenBot is not running. The last memories are kept.")];
    case "revoked":
      return [line(`the key was revoked. The last memories are kept. To connect again, ${HOW_TO_CONNECT}.`)];
    case "disconnected":
      return [line(`disconnected, because ${connection.reason}. The last memories are kept.`)];
    case "not_available":
      // Not an error, and no hint to add a connection: there is none on Windows in this version.
      return [
        line(
          "not available on Windows yet. To get the memories of OpenBot there, use the OpenBot Transfer export (Server settings > Transfer > Export from this server).",
        ),
      ];
  }
  const first = connection.canListMemories
    ? line("connected. Active memories are read from OpenBot.")
    : line(
        'connected, but it has no Memory permission, so no memories are read. In OpenBot, revoke "arbory" and add it again with Memory ticked.',
      );
  const n = connection.otherTools;
  return n === 0
    ? [first]
    : [
        first,
        `The connection allows more than Arbory needs (${n} other ${n === 1 ? "tool" : "tools"}). For a smaller one, revoke it in OpenBot and add it again: under More options, clear the two task permissions and tick only Memory.`,
      ];
}

/**
 * What the web app is told about the connection, with no reason: connected, disconnected (there is
 * or was a connection and it does not work now, or it has no Memory permission), or never set up.
 * Nothing (null) where the connection is not available (Windows) or switched off.
 */
export function scanConnectionState(connection: OpenBotConnection | null): ScanOpenBotConnection | null {
  if (!connection) return null;
  switch (connection.state) {
    case "connected":
      return connection.canListMemories ? "connected" : "disconnected";
    case "not_set_up":
      return "not_set_up";
    case "not_running":
    case "revoked":
    case "disconnected":
      return "disconnected";
    case "not_available":
      return null;
  }
}

/** How a connection is, without the object that makes the requests. */
export interface OpenBotConnectionNow {
  state: OpenBotConnectionState;
  reason?: string;
}

/**
 * The line for a connection that was said to be working and is not any more. Nothing when it still
 * works, or when the person was told already that it does not. The caller keeps what it said last.
 */
export function openBotLossLine(told: OpenBotConnectionState | null, now: OpenBotConnectionNow): string | null {
  if (told !== "connected") return null;
  const line = (text: string) => `OpenBot connection: ${text} The last memories are kept.`;
  switch (now.state) {
    case "connected":
      return null;
    case "disconnected":
      return line(`failed during this run, because ${now.reason ?? "it broke off"}.`);
    case "revoked":
      return `${line("the key was revoked during this run.")} To connect again, ${HOW_TO_CONNECT}.`;
    case "not_running":
      return line("OpenBot stopped during this run.");
    case "not_set_up":
      return line("the connection was removed during this run.");
    case "not_available":
      return null;
  }
}

/** What the live list changed, in counts. Null when it changed nothing. */
export function describeMemoryReport(report: MemoryMergeReport, comparedWith: "export" | "last copy" | null): string | null {
  // Without an earlier list, every memory is "new": only what is hidden says something.
  if (comparedWith === null) return report.hidden ? `Memories: ${report.hidden} hidden by OpenBot.` : null;
  const parts = [
    ...(report.added ? [`${report.added} new`] : []),
    ...(report.hidden ? [`${report.hidden} hidden by OpenBot`] : []),
    ...(report.missing ? [`${report.missing} no longer listed (kept as archived)`] : []),
    ...(report.revived ? [`${report.revived} active again`] : []),
  ];
  return parts.length === 0 ? null : `Memories compared with the ${comparedWith}: ${parts.join(", ")}.`;
}

export interface RefreshedAgent {
  /** The agent with the sources of the copy that will be made. */
  agent: DiscoveredAgent;
  collected: CollectionResult;
  note: string | null;
  /** Whether the live list went into the copy. */
  read: boolean;
}

export async function refreshOpenBotAgent(params: {
  session: OpenBotSession;
  agent: DiscoveredAgent;
  collected: CollectionResult;
  /** The last uploaded copy of the agent. */
  previous: () => Promise<BundlePayload | null>;
  readAt: string | null;
  allowFolderOnly?: boolean;
}): Promise<RefreshedAgent> {
  const { session, agent, collected } = params;
  const unchanged = (note: string | null = null): RefreshedAgent => ({ agent, collected, note, read: false });
  if (agent.runtime !== "openbot") return unchanged();

  const list = await session.list(agent.runtime_agent_id);
  const listed = list?.kind === "memories" ? list.texts : null;
  const previous = await params.previous();
  const connection = session.connection;
  const kept = previous ? " The last ones are kept." : "";
  let note: string | null = null;
  if (connection && list?.kind === "not_shared") {
    note = `Memories: not in the connection.${kept}`;
  } else if (list?.kind === "unavailable" && connection?.state === "connected" && connection.canListMemories) {
    note = `Memories: OpenBot did not list them.${kept}`;
  }

  const applied = applyOpenBotConnection({
    agent,
    collected,
    previous,
    readAt: params.readAt,
    live: listed,
    carryExport: !params.allowFolderOnly,
    isIgnored: agent.sources?.includes("folder") ? openBotFolderIgnores(agent.workspace_path) : undefined,
  });
  if (!applied) return unchanged(note);
  const hasExportHere = collected.candidates.some((c) => c.bundle_path === "openbot/agent.json");
  const comparedWith = hasExportHere ? "export" : previous ? "last copy" : null;
  return {
    agent: { ...agent, sources: applied.sources, display_name: applied.collection.agent.display_name },
    collected: applied.collection,
    note: note ?? (listed ? describeMemoryReport(applied.report, comparedWith) : null),
    read: listed !== null,
  };
}
