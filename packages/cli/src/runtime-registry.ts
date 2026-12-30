import { AgentIdentityRegistry, shellWord, type DiscoveredAgent, type RuntimeAdapter, type RuntimeKind } from "@arbory/core";
import { OpenBotAdapter, resolveOpenBotRoot } from "@arbory/adapter-openbot";
import { OpenClawAdapter, resolveOpenClawStateDir } from "@arbory/adapter-openclaw";
import { existsSync } from "node:fs";
import { isSecretPath, shownPath, suggestCommand } from "./cli-command.js";
import { BlockError, displayLine } from "./display.js";
import { withSafeDisplayName } from "./outbound.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type LiveRuntimeKind = "openclaw" | "openbot";

export interface DetectedUnsupportedRuntime {
  runtime: "buzz";
  path: string;
}

/**
 * Checks default local data locations for unsupported runtimes (Buzz only; existence-only, reads nothing).
 */
export function detectUnsupportedRuntimeInstallations(
  homeDir = homedir(),
  env: Record<string, string | undefined> = process.env,
): DetectedUnsupportedRuntime[] {
  const found: DetectedUnsupportedRuntime[] = [];

  const buzzCandidates = [
    env.BUZZ_HOME ? resolve(env.BUZZ_HOME) : null,
    join(homeDir, ".buzz"),
    join(homeDir, ".config", "buzz"),
  ].filter((p): p is string => Boolean(p));
  const buzzHit = buzzCandidates.find((p) => existsSync(p));
  if (buzzHit) {
    found.push({ runtime: "buzz", path: buzzHit });
  }

  return found;
}

/** `command` runs this CLI; null when that is unknown, and then no command is suggested. */
export function formatUnsupportedRuntimeMessage(found: DetectedUnsupportedRuntime): string {
  const message = `Found a Buzz installation at ${displayLine(shownPath(found.path))}. Live sync supports OpenClaw and OpenBot agents today.`;
  if (isSecretPath(found.path)) {
    return `${message} To back it up, run export with --from buzz, and give that folder's path with --source.`;
  }
  const command = suggestCommand(`export --from buzz --source ${shellWord(found.path)} --out ./buzz-backup.zip`);
  return command ? `${message} To back it up, use: ${displayLine(command)}` : message;
}

export function formatNoAgentsMessage(params: {
  stateDir: string;
  openbotRoot: string;
  unsupported?: readonly DetectedUnsupportedRuntime[];
}): string {
  const lines = [
    `No OpenClaw or OpenBot agents found.`,
    `Checked OpenClaw state dir: ${displayLine(shownPath(params.stateDir))} (pass --state-dir <dir> or set OPENCLAW_STATE_DIR).`,
    `Checked OpenBot agents root: ${displayLine(shownPath(params.openbotRoot))} (pass --openbot-root <dir> or set OPENBOT_AGENTS_ROOT).`,
  ];
  if (params.unsupported && params.unsupported.length > 0) {
    for (const item of params.unsupported) {
      lines.push(formatUnsupportedRuntimeMessage(item));
    }
  } else {
    const command = suggestCommand("export --from buzz --source <path> --out <bundle.zip>");
    if (command) lines.push(`For Buzz, use \`${command}\`.`);
  }
  return lines.join("\n");
}

export function formatUnknownAgentMessage(
  agentSelector: string,
  discovered: readonly DiscoveredAgent[],
): string {
  const available = discovered
    .map((a) => `${a.runtime}:${displayLine(a.runtime_agent_id)} (uid=${displayLine(a.agent_uid)})`)
    .join(", ");
  return `Agent not found: "${displayLine(agentSelector)}". Discovered agents: ${available}.`;
}

export interface RuntimeRegistryOptions {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  stateDir?: string;
  openbotRoot?: string;
  openbotExport?: string;
  arboryHome?: string;
  identityRegistry?: AgentIdentityRegistry;
}

export class RuntimeRegistry {
  private readonly adapters: Map<LiveRuntimeKind, RuntimeAdapter>;
  private readonly stateDirResolved: string;
  private readonly openbotRootResolved: string;
  private readonly openbotExportResolved?: string;
  private readonly homeDir: string;
  private readonly env: Record<string, string | undefined>;

  constructor(options: RuntimeRegistryOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.env = options.env ?? process.env;
    const arboryHome = resolve(
      options.arboryHome ?? this.env.ARBORY_HOME ?? join(this.homeDir, ".arbory"),
    );
    const identityRegistry =
      "identityRegistry" in options
        ? options.identityRegistry
        : new AgentIdentityRegistry(join(arboryHome, "identities.json"));

    this.stateDirResolved = resolveOpenClawStateDir({
      homeDir: this.homeDir,
      env: this.env,
      stateDir: options.stateDir,
    });
    this.openbotRootResolved = resolveOpenBotRoot({
      homeDir: this.homeDir,
      env: this.env,
      openbotRoot: options.openbotRoot,
    });
    this.openbotExportResolved = options.openbotExport?.trim()
      ? resolve(options.openbotExport.trim())
      : undefined;

    this.adapters = new Map<LiveRuntimeKind, RuntimeAdapter>([
      [
        "openclaw",
        new OpenClawAdapter({
          homeDir: this.homeDir,
          env: this.env,
          stateDir: options.stateDir,
          identityRegistry,
        }),
      ],
      [
        "openbot",
        new OpenBotAdapter({
          homeDir: this.homeDir,
          env: this.env,
          openbotRoot: options.openbotRoot,
          openbotExport: this.openbotExportResolved,
          identityRegistry,
        }),
      ],
    ]);
  }

  getAdapter(runtime: RuntimeKind): RuntimeAdapter {
    const adapter = this.adapters.get(runtime as LiveRuntimeKind);
    if (!adapter) {
      throw new Error(`Unsupported live runtime: ${runtime}`);
    }
    return adapter;
  }

  listAdapters(): RuntimeAdapter[] {
    return [...this.adapters.values()];
  }

  getStateDir(): string {
    return this.stateDirResolved;
  }

  getOpenBotRoot(): string {
    return this.openbotRootResolved;
  }

  getOpenBotExport(): string | undefined {
    return this.openbotExportResolved;
  }

  async discoverAll(options?: { runtime?: LiveRuntimeKind }): Promise<DiscoveredAgent[]> {
    if (options?.runtime) {
      return (await this.getAdapter(options.runtime).discover()).map(withSafeDisplayName);
    }
    const results: DiscoveredAgent[] = [];
    for (const adapter of this.adapters.values()) {
      const agents = await adapter.discover();
      results.push(...agents.map(withSafeDisplayName));
    }
    return results;
  }

  matchSelector(discovered: readonly DiscoveredAgent[], selector: string): DiscoveredAgent[] {
    const byUid = discovered.filter((a) => a.agent_uid === selector);
    if (byUid.length > 0) {
      return byUid;
    }

    const colonIdx = selector.indexOf(":");
    if (colonIdx > 0) {
      const prefix = selector.slice(0, colonIdx);
      const rest = selector.slice(colonIdx + 1);
      if (prefix === "openclaw" || prefix === "openbot") {
        return discovered.filter(
          (a) => a.runtime === prefix && (a.runtime_agent_id === rest || a.agent_uid === rest),
        );
      }
    }

    return discovered.filter((a) => a.runtime_agent_id === selector);
  }

  async resolveAgent(selector: string): Promise<DiscoveredAgent> {
    const discovered = await this.discoverAll();
    const matches = this.matchSelector(discovered, selector);
    if (matches.length === 1) {
      return matches[0]!;
    }
    if (matches.length > 1) {
      const choices = matches
        .map((a) => `${a.runtime}:${a.runtime_agent_id} (uid=${a.agent_uid})`)
        .join(", ");
      throw new Error(`Ambiguous agent selector "${selector}". Specify one of: ${choices}.`);
    }
    if (discovered.length === 0) {
      const unsupported = detectUnsupportedRuntimeInstallations(this.homeDir, this.env);
      throw new BlockError(
        formatNoAgentsMessage({
          stateDir: this.stateDirResolved,
          openbotRoot: this.openbotRootResolved,
          unsupported,
        }),
      );
    }
    throw new BlockError(formatUnknownAgentMessage(selector, discovered));
  }
}
