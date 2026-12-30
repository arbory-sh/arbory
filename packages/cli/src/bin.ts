#!/usr/bin/env node
import {
  AgentIdentityRegistry,
  buildBundle,
  diffBundles,
  formatMigrationReportMarkdown,
  LocalSnapshotStore,
  OPENCLAW_JOBS_BUNDLE_PATH,
  verifyBundlePayload,
  type RuntimeKind,
} from "@arbory/core";
import { formatDefaultOpenBotDisplayName, OPENBOT_STAGE_B_APPLY_ERROR } from "@arbory/adapter-openbot";
import { formatSecretFindings, scanCollection } from "@arbory/scanner";
import { Command } from "commander";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { cliCommand, shownPath, suggestCommand, useCliCommand } from "./cli-command.js";
import { BlockError, displayBlock, displayError, displayFields, displayLine, safeJson } from "./display.js";
import { agentWord } from "./kept-copy.js";
import { runMigrate } from "./migrate.js";
import { formatMoveList } from "./move-output.js";
import { containsSecret, redactCredentials } from "./outbound.js";
import { formatNameSkips, jsonSafePath, printableName } from "./scan-protocol.js";
import {
  createRuntimeRegistryForHome,
  detectUnsupportedRuntimeInstallations,
  formatNoAgentsMessage,
  formatSkippedSummary,
  linkAgent,
  loadBundleAuto,
  loadEditPermissions,
  loadOptionalCloudConfig,
  loginWithDeviceFlow,
  loginWithToken,
  missingExportOnlyAgents,
  openBotStatusLines,
  openOpenBotSessionForHome,
  pairingIdOf,
  PERMISSIONS_UNREADABLE_WARNING,
  previewSync,
  describeNotCopied,
  formatHeldBackReport,
  renderDaemonServiceConfig,
  resolveRestoreIdentityRegistry,
  runApply,
  runExport,
  runImport,
  runScan,
  setAgentEditPermission,
  startDaemon,
  syncAgentWithApprovalGate,
} from "./index.js";

function readCliVersion(): string {
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(dir, "package.json"), join(dir, "..", "package.json")]) {
    try {
      if (!existsSync(candidate)) continue;
      const pkg = JSON.parse(readFileSync(candidate, "utf8")) as { name?: string; version?: string };
      if (pkg.name === "@arbory/cli" && typeof pkg.version === "string" && pkg.version) {
        return pkg.version;
      }
    } catch {
      // ignore unreadable package.json
    }
  }
  return "0.1.2";
}

// Every suggested command is written the way the user can run this CLI.
useCliCommand(cliCommand());

const ARBORY_HOME = process.env.ARBORY_HOME ?? join(homedir(), ".arbory");
const STORE_DIR = join(ARBORY_HOME, "store");
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_PREVIEW_JOBS = 64;

function redactCliSecrets(text: string): string {
  let out = redactCredentials(text);

  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--token" && i + 1 < argv.length) {
      const val = argv[i + 1]!;
      if (val.length >= 4) out = out.split(val).join("[REDACTED]");
    } else if (arg.startsWith("--token=")) {
      const val = arg.slice("--token=".length);
      if (val.length >= 4) out = out.split(val).join("[REDACTED]");
    } else if ((arg === "--owner-key-env" || arg === "--agent-key-env") && i + 1 < argv.length) {
      const envName = argv[i + 1]!;
      const envVal = ENV_NAME_RE.test(envName) ? process.env[envName]?.trim() : envName;
      if (envVal && envVal.length >= 8) {
        out = out.split(envVal).join("[REDACTED]");
      }
    }
  }
  return out;
}

function out(msg = ""): void {
  console.log(displayLine(msg, redactCliSecrets));
}

function outBlock(msg: string): void {
  console.log(displayBlock(msg, redactCliSecrets));
}

function err(msg = ""): void {
  console.error(displayLine(msg, redactCliSecrets));
}

function errBlock(msg: string): void {
  console.error(displayBlock(msg, redactCliSecrets));
}

function warn(msg: string): void {
  console.warn(displayLine(msg, redactCliSecrets));
}

/** The path in the two header lines can hold a newline, so the headers are replaced as a whole. */
function formatUnifiedDiffForDisplay(diff: string, path: string): string {
  const header = `--- a/${path}\n+++ b/${path}`;
  if (!diff.startsWith(header)) return diff;
  const shown = displayLine(path, redactCliSecrets);
  return `--- a/${shown}\n+++ b/${shown}${diff.slice(header.length)}`;
}

function readSecretFromEnv(envName: string | undefined, flagName: string): string {
  if (!envName || !envName.trim()) {
    throw new Error(`Missing ${flagName} <ENV> option.`);
  }
  const trimmedName = envName.trim();
  if (!ENV_NAME_RE.test(trimmedName)) {
    throw new Error(`Invalid environment variable name for ${flagName} (pass an env var name, not a raw key).`);
  }
  const secret = process.env[trimmedName]?.trim();
  if (!secret) {
    throw new Error(`Environment variable ${trimmedName} (for ${flagName}) is not set or empty.`);
  }
  return secret;
}

function createRegistry(stateDir?: string, openbotRoot?: string, openbotExport?: string) {
  return createRuntimeRegistryForHome({
    stateDir,
    openbotRoot,
    openbotExport,
    arboryHome: ARBORY_HOME,
  });
}

const program = new Command();
program
  .name("arbory")
  .description("Open-source CLI for discovering, preserving, restoring, and syncing persistent AI agents.")
  .version(readCliVersion())
  .configureOutput({
    writeErr: (str) => process.stderr.write(displayBlock(str, redactCliSecrets)),
    outputError: (str, write) => {
      const trimmed = str.endsWith("\n") ? str.slice(0, -1) : str;
      const match = /\n\(Did you mean [^\n]*\?\)$/.exec(trimmed);
      const body = match ? trimmed.slice(0, match.index) : trimmed;
      const suggestion = match ? trimmed.slice(match.index + 1) : "";
      const formatted = suggestion
        ? `${displayLine(body, redactCliSecrets)}\n${displayLine(suggestion, redactCliSecrets)}\n`
        : `${displayLine(body, redactCliSecrets)}\n`;
      write(formatted);
    },
  });

/** Names the agents that exist only in their last copy. Local records only: `discover` is offline. */
function printOnlyInLastCopy(discovered: Parameters<typeof missingExportOnlyAgents>[2]): void {
  const only = missingExportOnlyAgents(ARBORY_HOME, new LocalSnapshotStore(STORE_DIR), discovered);
  if (only.length === 0) return;
  const what = only.length === 1 ? "agent exists" : "agents exist";
  out(`${only.length} ${what} only in the last copy: ${only.map((a) => a.label).join(", ")}.`);
}

program
  .command("discover")
  .description("Discover persistent OpenClaw and OpenBot agents on this machine (read-only, nothing leaves it)")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("--openbot-export <zip>", "Path to an OpenBot Transfer export .zip archive")
  .option("--json", "Emit JSON output")
  .option("--no-openbot-connection", "Ask nothing of the OpenBot app, also when a connection named arbory is there")
  .action(async (opts: { stateDir?: string; openbotRoot?: string; openbotExport?: string; json?: boolean; openbotConnection: boolean }) => {
    const registry = createRegistry(opts.stateDir, opts.openbotRoot, opts.openbotExport);
    const agents = await registry.discoverAll();
    if (opts.json) {
      process.stdout.write(`${safeJson(agents)}\n`);
      return;
    }
    if (agents.length === 0) {
      const unsupported = detectUnsupportedRuntimeInstallations();
      errBlock(
        formatNoAgentsMessage({
          stateDir: registry.getStateDir(),
          openbotRoot: registry.getOpenBotRoot(),
          unsupported,
        }),
      );
      printOnlyInLastCopy(agents);
      return;
    }
    const count = (runtime: string) => agents.filter((a) => a.runtime === runtime).length;
    out(
      `Found ${agents.length} agent${agents.length === 1 ? "" : "s"}: ${count("openclaw")} OpenClaw, ${count("openbot")} OpenBot.`,
    );
    printOnlyInLastCopy(agents);
    const session = await openOpenBotSessionForHome(ARBORY_HOME, { skip: !opts.openbotConnection });
    const connection = session.connection;
    session.close();
    if (connection && ((connection.state !== "not_set_up" && connection.state !== "not_available") || count("openbot") > 0)) {
      for (const line of openBotStatusLines(connection)) out(line);
    }
    const hasUnnamed = agents.some(
      (a) =>
        a.runtime === "openbot" &&
        !a.sources?.includes("openbot_export") &&
        a.display_name === formatDefaultOpenBotDisplayName(a.runtime_agent_id),
    );
    if (hasUnnamed) {
      out("Some OpenBot folders have no name here. An OpenBot export adds the names.");
    }
    for (const a of agents) {
      const sourcesLabel = a.sources && a.sources.length > 0 ? `  sources=${a.sources.join("+")}` : "";
      out(`${a.display_name} (${a.runtime}:${a.runtime_agent_id})  uid=${a.agent_uid}${sourcesLabel}`);
      if (a.sources && !a.sources.includes("folder") && a.openbot_export_path) {
        out(`  export archive: ${shownPath(a.openbot_export_path)}`);
      } else {
        out(`  workspace path: ${shownPath(a.workspace_path)}`);
      }
      for (const w of a.warnings) out(`  warning: ${w}`);
    }
  });

program
  .command("inspect <agent>")
  .description("Inspect an agent's durable instructions, memory, skills, and skipped items (offline)")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("--openbot-export <zip>", "Path to an OpenBot Transfer export .zip archive")
  .option("--json", "Emit JSON output")
  .action(async (agentSelector: string, opts: { stateDir?: string; openbotRoot?: string; openbotExport?: string; json?: boolean }) => {
    const registry = createRegistry(opts.stateDir, opts.openbotRoot, opts.openbotExport);
    const target = await registry.resolveAgent(agentSelector);
    const adapter = registry.getAdapter(target.runtime);
    const collected = await adapter.collect(target);
    const shownName = containsSecret(collected.agent.display_name) ? target.display_name : collected.agent.display_name;
    const notCopied = describeNotCopied(collected);
    if (opts.json) {
      const payload = {
        agent: {
          agent_uid: target.agent_uid,
          runtime: target.runtime,
          runtime_agent_id: target.runtime_agent_id,
          display_name: shownName,
          model: collected.agent.model ?? null,
        },
        files: collected.candidates.map((c) => ({
          runtime_path: jsonSafePath(c.runtime_path),
          bundle_path: jsonSafePath(c.bundle_path),
          slot: c.slot,
          bytes: c.bytes.byteLength,
          trust_state: c.trust_state,
        })),
        skipped: collected.skipped.map((s) => ({
          path: jsonSafePath(s.path),
          reason: s.reason,
          detail: s.detail ?? null,
        })),
        not_copied: notCopied,
      };
      process.stdout.write(`${safeJson(payload)}\n`);
      return;
    }
    out(`Agent: ${shownName} (${target.agent_uid})`);
    out(`Model: ${collected.agent.model ?? "unspecified"}`);
    out(`Captured files (${collected.candidates.length}):`);
    const trustSlots = new Set([
      "user_model",
      "memory_curated",
      "memory_daily",
      "memory_engram",
      "skill",
      "skill_learned",
      "avatar",
    ]);
    for (const c of collected.candidates) {
      const trustTag = trustSlots.has(c.slot) ? ` [trust_state=${c.trust_state}]` : "";
      out(`  [${c.slot}] ${jsonSafePath(c.runtime_path)} (${c.bytes.byteLength} bytes)${trustTag}`);
    }
    out(`Skipped items (${collected.skipped.length}):`);
    for (const s of collected.skipped) {
      out(`  [${s.reason}] ${jsonSafePath(s.path)}${s.detail ? ` — ${s.detail}` : ""}`);
    }
    for (const note of notCopied) out(note);
  });

program
  .command("snapshot <agent>")
  .description("Create an immutable, secret-scanned local snapshot without Arbory Cloud")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("--openbot-export <zip>", "Path to an OpenBot Transfer export .zip archive")
  .option("-m, --message <msg>", "Snapshot message")
  .action(async (agentSelector: string, opts: { stateDir?: string; openbotRoot?: string; openbotExport?: string; message?: string }) => {
    const registry = createRegistry(opts.stateDir, opts.openbotRoot, opts.openbotExport);
    const target = await registry.resolveAgent(agentSelector);
    const adapter = registry.getAdapter(target.runtime);
    const collected = await adapter.collect(target);
    const scan = scanCollection(collected, { mode: "strict" });
    if (scan.blocked) {
      errBlock(formatSecretFindings(displayFields(scan.findings, redactCliSecrets)));
      process.exit(2);
    }
    const store = new LocalSnapshotStore(STORE_DIR);
    const latest = store.getLatestSnapshot(target.agent_uid);
    const bundle = buildBundle({
      agent_uid: target.agent_uid,
      parent_snapshot_id: latest?.snapshot_id ?? null,
      status: scan.status,
      message: opts.message ?? null,
      actor: { kind: "cli", host_id: hostname() },
      collection: scan.collection,
    });
    const committed = store.commit(bundle);
    out(`Committed snapshot ${committed.snapshot_id} (${committed.files.length} files, status=${committed.status})`);
    for (const note of describeNotCopied(collected)) out(note);
    for (const line of formatNameSkips(collected.skipped)) out(line);
  });

program
  .command("history <agentUid>")
  .description("List local snapshots for an agent UID")
  .action((agentUid: string) => {
    const store = new LocalSnapshotStore(STORE_DIR);
    const snaps = store.listSnapshots(agentUid);
    if (snaps.length === 0) {
      out("No local snapshots found.");
      return;
    }
    for (const s of snaps) {
      out(`${s.snapshot_id}  ${s.created_at}  [${s.status}]  files=${s.files.length}  ${s.message ?? ""}`);
    }
  });

program
  .command("diff <agentUid> <fromSnapshot> <toSnapshot>")
  .description("Show unified file diffs between two local snapshots")
  .action((agentUid: string, fromId: string, toId: string) => {
    const store = new LocalSnapshotStore(STORE_DIR);
    const fromB = store.loadBundle(agentUid, fromId);
    const toB = store.loadBundle(agentUid, toId);
    const diff = diffBundles(fromB, toB);
    out(`Diff ${fromId} -> ${toId}: +${diff.added} ~${diff.modified} -${diff.removed}`);
    for (const e of diff.entries) {
      out();
      out(`[${e.kind.toUpperCase()}] ${e.bundle_path}`);
      if (e.left_out) {
        out(
          `Not in the newer copy because of a file name, so it may still be on this machine: ${jsonSafePath(e.left_out.path)}. ${e.left_out.detail ?? e.left_out.reason}.`,
        );
      }
      if (e.unified_diff) outBlock(formatUnifiedDiffForDisplay(e.unified_diff, e.bundle_path));
    }
  });

program
  .command("verify <bundlePath>")
  .description("Verify SHA-256 integrity and trust flags of a local bundle directory or .zip")
  .action((bundlePath: string) => {
    const bundle = loadBundleAuto(bundlePath);
    const res = verifyBundlePayload(bundle);
    if (!res.valid) {
      err("VERIFICATION FAILED:");
      for (const e of res.errors) err(`  - ${e}`);
      process.exit(1);
    }
    out(`Verified ${res.checked_files} files cleanly (snapshot ${bundle.manifest.snapshot_id}).`);
    for (const w of res.warnings) warn(`Warning: ${w}`);
  });

program
  .command("restore <bundlePath>")
  .description("Restore an arbory-bundle offline into a fresh or existing OpenClaw workspace")
  .requiredOption("--target <dir>", "Destination workspace directory")
  .option("--runtime <runtime>", "Target runtime (openclaw)", "openclaw")
  .option("--force", "Allow restoring into a non-empty directory")
  .option("--allow-quarantined", "Explicitly acknowledge restoring untrusted (quarantined) files")
  .option("--existing-agent <id>", "Print config update instructions for an existing OpenClaw agent ID")
  .action(async (bundlePath: string, opts: { target: string; runtime?: RuntimeKind; force?: boolean; allowQuarantined?: boolean; existingAgent?: string }) => {
    const bundle = loadBundleAuto(bundlePath);
    const identityRegistry = new AgentIdentityRegistry(join(ARBORY_HOME, "identities.json"));
    const restoreRegistry = resolveRestoreIdentityRegistry(identityRegistry, bundle, opts.target);
    const registry = createRuntimeRegistryForHome({
      arboryHome: ARBORY_HOME,
      env: { ...process.env, ARBORY_HOME },
      identityRegistry: restoreRegistry,
    });
    const adapter = registry.getAdapter(opts.runtime ?? "openclaw");
    const res = (await adapter.restore(bundle, {
      target_dir: opts.target,
      force: opts.force,
      allow_quarantined: opts.allowQuarantined,
      existing_agent_id: opts.existingAgent,
      identity_registry: restoreRegistry,
    })) as Awaited<ReturnType<typeof adapter.restore>> & { backup_path?: string };
    out(`Restored ${res.restored_files.length} files to ${shownPath(res.target_dir)}`);
    if (res.backup_path) {
      out(`Pre-restore backup saved to: ${shownPath(res.backup_path)}`);
    }
    if (res.warnings.length > 0) {
      out();
      out("Warnings:");
      for (const w of res.warnings) out(`  - ${w}`);
    }
    if (res.not_restored.length > 0) {
      out();
      out("Not restored (manual or excluded by design):");
      for (const n of res.not_restored) out(`  - [${n.category}] ${n.summary}`);
    }
    out();
    out("Next steps:");
    for (const s of res.next_steps) out(`  ${s}`);
  });

program
  .command("purge <agentUid>")
  .description("Hard-delete local snapshot(s) and unreferenced blobs")
  .option("--snapshot <id>", "Purge only a specific snapshot ID")
  .action((agentUid: string, opts: { snapshot?: string }) => {
    const store = new LocalSnapshotStore(STORE_DIR);
    const res = store.purge(agentUid, opts.snapshot);
    out(`Purged ${res.purged_snapshots.length} snapshot(s) and ${res.purged_blobs} unreferenced blob(s).`);
    out(res.guidance);
  });

program
  .command("export [agent]")
  .description("Export an agent from OpenClaw, OpenBot, or Buzz into an arbory-bundle v0.1")
  .option("--from <runtime>", "Source runtime: openclaw | openbot | buzz (defaults to openclaw when <agent> is supplied)")
  .option("--source <path>", "Source directory or OpenBot .zip archive (required unless --relay or <agent> shorthand is used)")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .requiredOption("--out <path>", "Destination bundle directory or .zip file")
  .option("--agent <key>", "Select specific agent key / persona name")
  .option("--engrams <jsonl>", "Optional decrypted Buzz NIP-AE engrams JSONL file")
  .option("--relay <url>", "Buzz Nostr relay URL (ws:// or wss://) for relay export")
  .option("--owner-key-env <ENV>", "Environment variable holding owner Nostr secret key (hex)")
  .option("--agent-pubkey <hex>", "Buzz agent Nostr public key (hex) for relay export")
  .action(
    async (
      agentSelector: string | undefined,
      opts: {
        from?: RuntimeKind;
        source?: string;
        stateDir?: string;
        out: string;
        agent?: string;
        engrams?: string;
        relay?: string;
        ownerKeyEnv?: string;
        agentPubkey?: string;
      },
    ) => {
      const from = (opts.from ?? (agentSelector ? "openclaw" : undefined)) as RuntimeKind | undefined;
      if (!from) {
        throw new Error("Export requires --from <runtime> (or positional <agent> shorthand for OpenClaw).");
      }
      const agentKey = opts.agent ?? agentSelector;

      let ownerSecretKeyHex: string | undefined;
      if (opts.relay) {
        if (from !== "buzz") {
          throw new Error("--relay export is only supported with --from buzz.");
        }
        ownerSecretKeyHex = readSecretFromEnv(opts.ownerKeyEnv, "--owner-key-env");
        if (!opts.agentPubkey?.trim()) {
          throw new Error("Buzz relay export requires --agent-pubkey <hex>.");
        }
      } else if (!opts.source && !(from === "openclaw" && (agentKey || opts.stateDir))) {
        throw new Error("Export requires --source <path> (or --relay <url> with --from buzz).");
      }

      const res = await runExport({
        from,
        sourcePath: opts.source,
        stateDir: opts.stateDir,
        outPath: opts.out,
        agentKey,
        engramsPath: opts.engrams,
        arboryHome: ARBORY_HOME,
        relayUrl: opts.relay,
        ownerSecretKeyHex,
        agentPubkeyHex: opts.agentPubkey?.trim(),
        onWarning: (message) => warn(`Warning: ${message}`),
      });
      out(`Exported ${res.bundle.manifest.agent.display_name} (${res.bundle.manifest.files.length} files) to ${shownPath(opts.out)}`);
      for (const note of res.notes) out(note);
      for (const w of res.warnings) warn(`Warning: ${w}`);
      for (const line of formatSkippedSummary(res.bundle.manifest.skipped)) err(line);
    },
  );

program
  .command("import")
  .description("Import an arbory-bundle v0.1 into OpenClaw, OpenBot (.zip), or Buzz (Persona Pack + NIP-AP/NIP-AE)")
  .requiredOption("--to <runtime>", "Target runtime: openclaw | openbot | buzz")
  .requiredOption("--bundle <path>", "Input arbory-bundle directory or .zip")
  .option("--out <path>", "Output workspace directory, OpenBot .zip path, or Buzz pack directory (required unless --relay is used)")
  .option("--force", "Overwrite non-empty OpenClaw target")
  .option("--allow-quarantined", "OpenClaw target only: allow importing untrusted (quarantined) files (OpenBot and Buzz always leave them out)")
  .option("--relay <url>", "Buzz Nostr relay URL (ws:// or wss://) to publish NIP-AP/NIP-AE events")
  .option("--owner-key-env <ENV>", "Environment variable holding owner Nostr secret key (hex)")
  .option("--agent-key-env <ENV>", "Environment variable holding agent Nostr secret key (hex)")
  .action(
    async (opts: {
      to: RuntimeKind;
      bundle: string;
      out?: string;
      force?: boolean;
      allowQuarantined?: boolean;
      relay?: string;
      ownerKeyEnv?: string;
      agentKeyEnv?: string;
    }) => {
      let ownerSecretKeyHex: string | undefined;
      let agentSecretKeyHex: string | undefined;
      if (opts.relay) {
        if (opts.to !== "buzz") {
          throw new Error("--relay import is only supported with --to buzz.");
        }
        ownerSecretKeyHex = readSecretFromEnv(opts.ownerKeyEnv, "--owner-key-env");
        agentSecretKeyHex = readSecretFromEnv(opts.agentKeyEnv, "--agent-key-env");
      } else if (!opts.out) {
        throw new Error("Import requires --out <path> (or --relay <url> with --to buzz).");
      }

      const res = await runImport({
        to: opts.to,
        bundlePath: opts.bundle,
        outPath: opts.out,
        force: opts.force,
        allowQuarantined: opts.allowQuarantined,
        arboryHome: ARBORY_HOME,
        relayUrl: opts.relay,
        ownerSecretKeyHex,
        agentSecretKeyHex,
        onWarning: (message) => warn(`Warning: ${message}`),
      });
      out(`Imported into ${opts.to} at ${shownPath(res.outPath)}`);
      out();
      if (res.backup_path) {
        out(`Pre-restore backup saved to: ${shownPath(res.backup_path)}`);
        out();
      }
      if (res.relayResult) {
        out(
          `Published to Buzz relay ${res.relayResult.relayUrl}: NIP-AP=${res.relayResult.nipApEventId}, NIP-AE=${res.relayResult.nipAeEventIds.length} event(s)`,
        );
        out();
      }
      outBlock(formatMigrationReportMarkdown(displayFields(res.report, redactCliSecrets)));
    },
  );

async function askYesNo(prompt: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  rl.once("SIGINT", onAbort);
  rl.once("close", onAbort);
  try {
    const answer = await rl.question(prompt, { signal: controller.signal });
    return /^y(es)?$/i.test(answer.trim());
  } catch {
    // Ctrl-C or Ctrl-D counts as a no.
    return false;
  } finally {
    rl.removeListener("SIGINT", onAbort);
    rl.removeListener("close", onAbort);
    rl.close();
  }
}

async function confirmOverwrite(targetPath: string): Promise<boolean> {
  const shown = displayLine(shownPath(targetPath), redactCliSecrets);
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new BlockError(
      `Nothing was written: ${shown} already has files, and no terminal is available to ask before replacing them. Choose an empty folder or a new file name.`,
    );
  }
  return askYesNo(`${shown} already has files. Files with the same name are replaced. Continue? [y/N] `);
}

async function confirmMove(_list: unknown, targetPath: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    return true;
  }
  const shown = displayLine(shownPath(targetPath), redactCliSecrets);
  return askYesNo(`Write this copy to ${shown}? [y/N] `);
}

program
  .command("migrate", { hidden: true })
  .description("One-step secret-scanned migration between OpenClaw, OpenBot, and Buzz")
  .requiredOption("--from <runtime>", "Source runtime: openclaw | openbot | buzz")
  .requiredOption("--source <path>", "Source directory or archive")
  .requiredOption("--to <runtime>", "Target runtime: openclaw | openbot | buzz")
  .requiredOption("--out <path>", "Destination path")
  .option("--agent <key>", "Specific agent key / persona name")
  .option("--engrams <jsonl>", "Optional decrypted Buzz NIP-AE engrams JSONL")
  .action(async (opts: { from: RuntimeKind; source: string; to: RuntimeKind; out: string; agent?: string; engrams?: string }) => {
    const res = await runMigrate({
      from: opts.from,
      sourcePath: opts.source,
      to: opts.to,
      outPath: opts.out,
      agentKey: opts.agent,
      engramsPath: opts.engrams,
      arboryHome: ARBORY_HOME,
      onWarning: (message) => warn(`Warning: ${message}`),
      onList: (list) => {
        for (const line of formatMoveList(list)) out(line);
        out();
      },
      confirmMove,
      confirmOverwrite,
    });
    out(`Migrated ${opts.from} -> ${opts.to} at ${shownPath(res.outPath)}`);
    for (const note of res.notes) out(note);
    out();
    if (res.backup_path) {
      out(`Pre-restore backup saved to: ${shownPath(res.backup_path)}`);
      out();
    }
    outBlock(formatMigrationReportMarkdown(displayFields(res.report, redactCliSecrets)));
  });

program
  .command("login")
  .description("Pair this host with Arbory Cloud using a machine token or device code flow")
  .requiredOption("--server <url>", "Arbory Cloud API base URL")
  .option("--token <token>", "Scoped machine token issued by Arbory Cloud")
  .option("--device", "Authenticate interactively via device verification code flow")
  .option("--allow-remote-edits", "Explicitly opt this host into applying safe Markdown edits from Cloud")
  .action(async (opts: { server: string; token?: string; device?: boolean; allowRemoteEdits?: boolean }) => {
    if (opts.token && opts.device) {
      throw new Error("Specify either --token <token> or --device, not both.");
    }
    if (!opts.token && !opts.device) {
      throw new Error("Specify either --token <token> or --device.");
    }

    const res = opts.device
      ? await loginWithDeviceFlow({
          server: opts.server,
          allowRemoteEdits: opts.allowRemoteEdits,
          arboryHome: ARBORY_HOME,
          onPrompt: (info) => {
            const url = info.verification_uri_complete ?? info.verification_uri;
            const minutes = Math.max(1, Math.round((info.expires_in ?? 600) / 60));
            out(`Open verification URL: ${url}`);
            out(`Verification code: ${info.user_code}`);
            out(`Code expires in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
            out("Waiting for Cloud authorization...");
          },
        })
      : loginWithToken({
          server: opts.server,
          token: opts.token!,
          allowRemoteEdits: opts.allowRemoteEdits,
          arboryHome: ARBORY_HOME,
        });

    out(
      `Paired host "${res.config.host_id}" with ${res.config.server_url} (remote edits: ${res.config.allow_remote_edits ? "ENABLED" : "disabled"}) -> ${shownPath(res.configPath)}`,
    );
    if (res.closed_agents > 0) {
      out(
        `Turned off remote edits for ${res.closed_agents} agent${res.closed_agents === 1 ? "" : "s"} because this pairing changed.`,
      );
    }
    if (res.permissions_moved) {
      out(
        "Moved the unreadable edit-permissions.json aside because this pairing changed; remote edits are off until you allow them again.",
      );
    }
  });

program
  .command("link <agent>")
  .description("Record an explicit local agent-to-Cloud link in ~/.arbory/links.json")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("--allow-remote-edits", "Allow safe remote edits from Arbory Cloud for this agent")
  .option("--no-allow-remote-edits", "Disallow remote edits from Arbory Cloud for this agent")
  .action(async (agentSelector: string, opts: { stateDir?: string; openbotRoot?: string; allowRemoteEdits?: boolean }) => {
    const { linksPath, link } = await linkAgent({
      agentSelector,
      stateDir: opts.stateDir,
      openbotRoot: opts.openbotRoot,
      allowRemoteEdits: opts.allowRemoteEdits,
      arboryHome: ARBORY_HOME,
    });
    out(
      `Linked ${link.display_name} (${link.runtime}:${link.runtime_agent_id}, uid=${link.agent_uid}, remote_edits_allowed=${link.remote_edits_allowed}) -> ${shownPath(linksPath)}`,
    );
    const perms = loadEditPermissions(ARBORY_HOME);
    if (!perms.readable) {
      out(`Note: ${PERMISSIONS_UNREADABLE_WARNING}`);
    } else if (perms.agents.has(link.agent_uid)) {
      const entry = perms.agents.get(link.agent_uid)!;
      const cfg = loadOptionalCloudConfig(ARBORY_HOME);
      const currentPairingId = cfg ? pairingIdOf(cfg.server_url, cfg.machine_token) : null;
      const applies =
        entry.allowed === false || (currentPairingId !== null && entry.pairing === currentPairingId);
      if (applies) {
        const allowed = entry.allowed === true;
        const word = agentWord(link);
        const changeCmd = suggestCommand(allowed ? `allow-edits ${word} --off` : `allow-edits ${word}`);
        out(
          `Note: edit-permissions.json decides for this agent (${allowed ? "allowed" : "off"}).${changeCmd ? ` To change it: ${changeCmd}` : ""}`,
        );
      }
    }
  });

program
  .command("allow-edits <agent>")
  .description("Allow or stop automatic remote edits and accepted notes for one OpenClaw agent")
  .option("--off", "Stop automatic remote edits and accepted notes for this agent")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .action(async (agentSelector: string, opts: { off?: boolean; stateDir?: string; openbotRoot?: string }) => {
    const allowed = !opts.off;
    const { permissionsPath, agent } = await setAgentEditPermission({
      agentSelector,
      allowed,
      stateDir: opts.stateDir,
      openbotRoot: opts.openbotRoot,
      arboryHome: ARBORY_HOME,
    });
    const word = agentWord(agent);
    if (allowed) {
      out(
        `Remote edits and accepted notes are now allowed for ${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id}) -> ${shownPath(permissionsPath)}`,
      );
      out("Other agents did not change.");
      const stopCmd = suggestCommand(`allow-edits ${word} --off`);
      out(stopCmd ? `To stop: ${stopCmd}` : "To stop: run arbory allow-edits <agent> --off");
    } else {
      out(
        `Remote edits and accepted notes are now off for ${agent.display_name} (${agent.runtime}:${agent.runtime_agent_id}) -> ${shownPath(permissionsPath)}`,
      );
      out("Other agents did not change.");
      const allowCmd = suggestCommand(`allow-edits ${word}`);
      out(allowCmd ? `To allow again: ${allowCmd}` : "To allow again: run arbory allow-edits <agent>");
    }
  });

program
  .command("apply <agent>")
  .description("Preview or apply pending remote snapshot edits (including scripts) from Arbory Cloud")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("-y, --yes", "Explicitly approve and apply pending remote files and executable scripts")
  .action(async (agentSelector: string, opts: { stateDir?: string; openbotRoot?: string; yes?: boolean }) => {
    const outcome = await runApply({
      agentSelector,
      stateDir: opts.stateDir,
      openbotRoot: opts.openbotRoot,
      yes: opts.yes,
      arboryHome: ARBORY_HOME,
    });
    if (outcome.mode === "no_remote") {
      out(`No remote snapshots found for ${outcome.agent.display_name} (${outcome.agent.agent_uid}).`);
      return;
    }
    if (outcome.mode === "preview") {
      const p = outcome.preview;
      out(`Remote snapshot ${p.remote_snapshot_id} for ${outcome.agent.display_name} (${outcome.agent.agent_uid}):`);
      for (const item of p.pending_local_approval) {
        const tag = item.executable ? "EXECUTABLE" : "NON-AUTO-SYNC";
        out(`  [${tag} | ${item.action}] ${item.runtime_path} (${item.bytes} bytes)`);
      }
      for (const item of p.auto_sync_files) {
        out(`  [AUTO-SYNC-SAFE | ${item.action}] ${item.runtime_path} (${item.bytes} bytes)`);
      }
      for (const c of p.conflicts) {
        out(`  [CONFLICT] ${c}`);
      }
      for (const note of p.name_notes ?? []) out(`  ${note}`);
      for (const note of p.job_notes ?? []) out(`  ${note}`);
      if (p.pending_local_approval.length === 0 && p.auto_sync_files.length === 0 && p.conflicts.length === 0) {
        out("Workspace is already up to date with remote snapshot.");
      } else {
        out("Dry-run preview only (no files written). Re-run with --yes to apply.");
      }
      return;
    }

    const r = outcome.result;
    out(
      `Applied ${r.applied.length} file(s) from remote snapshot ${outcome.remote_snapshot_id} (pre-write backup: ${r.pre_write_snapshot_id ?? "none"}).`,
    );
    for (const f of r.applied) out(`  [APPLIED] ${f}`);
    for (const c of r.conflicts) out(`  [CONFLICT - kept local] ${c}`);
    for (const keptAs of r.note_kept_as ?? []) out(`  [KEPT MODIFIED] ${keptAs}`);
    for (const note of r.name_notes ?? []) out(`  ${note}`);
    for (const note of r.job_notes ?? []) out(`  ${note}`);
  });

function createAbortControllerForSignals(): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onSig = () => {
    controller.abort();
  };
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);
  return {
    controller,
    cleanup: () => {
      process.removeListener("SIGINT", onSig);
      process.removeListener("SIGTERM", onSig);
    },
  };
}

program
  .command("scan")
  .description("Scan local OpenClaw and OpenBot agents, send metadata-only inventory, and wait to sync accepted agents")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("--openbot-export <zip>", "Path to an OpenBot Transfer export .zip archive")
  .option("--allow-folder-only", "Upload OpenBot agents from their folders even when the last copy also had memories and routines")
  .option("--replace-copy", "Resolve a conflict, or upload an older or smaller OpenBot export, with this machine's version, in this scan only")
  .option("--no-wait", "Send the scan inventory and exit without waiting for web app decisions")
  .option("--no-openbot-connection", "Ask nothing of the OpenBot app, also when a connection named arbory is there")
  .option("--wait <minutes>", "Maximum minutes to wait for decisions in the web app", "30")
  .action(async (opts: { stateDir?: string; openbotRoot?: string; openbotExport?: string; allowFolderOnly?: boolean; replaceCopy?: boolean; wait: string | boolean; openbotConnection: boolean }) => {
    const noWait = opts.wait === false;
    const waitMinutes = typeof opts.wait === "string" ? Number(opts.wait) : 30;
    const { controller, cleanup } = createAbortControllerForSignals();
    try {
      const result = await runScan({
        stateDir: opts.stateDir,
        openbotRoot: opts.openbotRoot,
        openbotExport: opts.openbotExport,
        allowFolderOnly: opts.allowFolderOnly,
        noOpenBotConnection: !opts.openbotConnection,
        replaceCopy: opts.replaceCopy,
        noWait,
        waitMinutes,
        arboryHome: ARBORY_HOME,
        signal: controller.signal,
      });
      if (result.unconfirmed_uids.length > 0 || result.conflict_uids.length > 0) process.exitCode = 1;
    } finally {
      cleanup();
    }
  });

program
  .command("sync <agent>")
  .description("Sync an OpenClaw or OpenBot agent snapshot with Arbory Cloud")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("--openbot-export <zip>", "Path to an OpenBot Transfer export .zip archive")
  .option("--allow-remote-edits", "Override host opt-in for this sync run (OpenClaw only)")
  .option("--allow-folder-only", "Upload an OpenBot agent from its folder even when the last copy also had memories and routines")
  .option("--replace-copy", "Resolve a conflict, or upload an older or smaller OpenBot export, with this machine's version, this time only")
  .option("--dry-run", "Preview files, sizes, secret holdbacks, and ignore counts without login or network")
  .option("--json", "Emit JSON output (with --dry-run)")
  .option("--no-wait", "If waiting for web app approval, send one-agent scan and exit without waiting")
  .option("--no-openbot-connection", "Ask nothing of the OpenBot app, also when a connection named arbory is there")
  .option("--wait <minutes>", "Maximum minutes to wait for approval in the web app", "30")
  .action(async (agentSelector: string, opts: { stateDir?: string; openbotRoot?: string; openbotExport?: string; allowRemoteEdits?: boolean; allowFolderOnly?: boolean; replaceCopy?: boolean; dryRun?: boolean; json?: boolean; wait: string | boolean; openbotConnection: boolean }) => {
    if (opts.dryRun) {
      const preview = await previewSync({
        agentSelector,
        stateDir: opts.stateDir,
        openbotRoot: opts.openbotRoot,
        openbotExport: opts.openbotExport,
        allowRemoteEdits: opts.allowRemoteEdits,
        arboryHome: ARBORY_HOME,
      });
      if (preview.agent.runtime === "openbot" && opts.allowRemoteEdits) {
        warn(OPENBOT_STAGE_B_APPLY_ERROR);
      }
      if (opts.json) {
        process.stdout.write(`${safeJson(preview)}\n`);
        return;
      }
      out("Dry-run sync preview (no network requests, nothing uploaded or written):");
      if (preview.kept_copy) outBlock(preview.kept_copy);
      out(`Agent: ${preview.agent.display_name} (${preview.agent.runtime}:${preview.agent.runtime_agent_id}, uid=${preview.agent.agent_uid})`);
      out(`Workspace path: ${shownPath(preview.agent.workspace_path)}`);
      out(`Remote edits: ${preview.remote_edits_enabled ? "on" : "off"}`);
      out(`Files to upload (${preview.total_files}, ${preview.total_bytes} bytes total):`);
      for (const f of preview.files) {
        out(`  ${f.runtime_path} (${f.bytes} bytes)`);
      }
      out(`Total size: ${preview.total_bytes} bytes`);
      const sj = preview.scheduled_jobs;
      if (sj && sj.read && !sj.held_back && !sj.excluded_by_ignore) {
        if (sj.jobs.length === 0) {
          out("Scheduled jobs: none.");
        } else {
          out(`Scheduled jobs (${sj.jobs.length}). Their names, times and prompt texts are uploaded with this copy:`);
          for (const job of sj.jobs.slice(0, MAX_PREVIEW_JOBS)) {
            const name = displayLine(printableName(job.name));
            const kind = displayLine(job.kind);
            const onOff = job.enabled ? "on" : "off";
            const tail = job.kind === "prompt" ? "" : ": only its name, kind, and on or off";
            out(`  - "${name}" (${kind}, ${onOff})${tail}`);
          }
          if (sj.jobs.length > MAX_PREVIEW_JOBS) {
            out(`  ...and ${sj.jobs.length - MAX_PREVIEW_JOBS} more`);
          }
          out(`To leave the jobs out, add this line to .arboryignore in the workspace: ${OPENCLAW_JOBS_BUNDLE_PATH}`);
        }
      }
      out(`Excluded by ignore rules: ${preview.excluded_by_ignore_count}`);
      for (const line of formatNameSkips(preview.left_out)) out(line);
      for (const note of preview.not_copied) out(note);
      if (preview.held_back.length === 0) {
        out("Held back by secret scanner: 0");
      } else {
        out(`Held back by secret scanner (${preview.held_back.length} file(s), values never printed):`);
        for (const h of preview.held_back) {
          for (const finding of h.findings) {
            const loc = finding.line !== null ? `${h.path}:${finding.line}` : h.path;
            const where = h.label === h.path ? "" : ` (${h.label})`;
            out(`  - ${loc} [${finding.rule_id}] ${finding.description}${where}`);
          }
        }
      }
      return;
    }

    const noWait = opts.wait === false;
    const waitMinutes = typeof opts.wait === "string" ? Number(opts.wait) : 30;
    const { controller, cleanup } = createAbortControllerForSignals();
    let outcome: Awaited<ReturnType<typeof syncAgentWithApprovalGate>>;
    try {
      outcome = await syncAgentWithApprovalGate({
        agentSelector,
        stateDir: opts.stateDir,
        openbotRoot: opts.openbotRoot,
        openbotExport: opts.openbotExport,
        allowRemoteEdits: opts.allowRemoteEdits,
        allowFolderOnly: opts.allowFolderOnly,
        noOpenBotConnection: !opts.openbotConnection,
        replaceCopy: opts.replaceCopy,
        noWait,
        waitMinutes,
        arboryHome: ARBORY_HOME,
        signal: controller.signal,
      });
    } finally {
      cleanup();
    }
    if (outcome.status !== "synced") {
      return;
    }
    const res = outcome.result;
    if (res.unconfirmed) process.exitCode = 1;
    if (res.kept_copy) {
      errBlock(res.kept_copy);
      process.exitCode = 1;
      return;
    }
    if (res.pushed_snapshot_id) {
      out(`Uploaded a new version of ${res.display_name} to Arbory.`);
    }
    if (res.removed_since_last_copy) out(res.removed_since_last_copy);
    if (res.memory_note) out(res.memory_note);
    // With held-back items, the report below holds this line.
    if (res.newer_in_arbory && res.held_back_paths.length === 0) out(res.newer_in_arbory);
    if (res.remote_applied.length > 0) {
      out(`Applied ${res.remote_applied.length} remote file(s): ${res.remote_applied.join(", ")}.`);
    }
    if (res.remote_pending_approval.length > 0) {
      const apply = suggestCommand(`apply ${agentWord(outcome.agent)} --yes`);
      out(
        `Pending approval (${res.remote_pending_approval.length} file(s)): ${res.remote_pending_approval.join(", ")}.${apply ? ` Run \`${apply}\` to apply.` : ""}`,
      );
    }
    if (res.remote_conflict) {
      errBlock(res.conflict_message ?? "");
      process.exit(1);
    }
    const nothingChanged =
      !res.pushed_snapshot_id && res.remote_applied.length === 0 && res.remote_pending_approval.length === 0;
    if (nothingChanged && !res.unconfirmed && !res.newer_in_arbory) {
      if (res.held_back_paths.length > 0) {
        out(`Sync finished for ${res.display_name} (${res.agent_uid}): no new safe changes pushed.`);
      } else {
        out(`Sync complete for ${res.display_name} (${res.agent_uid}): no changes pushed.`);
      }
    }
    if (res.held_back_paths.length > 0) {
      const report = formatHeldBackReport({
        agent: outcome.agent,
        paths: res.held_back_paths,
        labels: res.held_back_labels,
        findings: res.secret_findings ?? [],
        verb: !res.previously_added ? "Added" : res.pushed_snapshot_id ? "Updated" : "Unchanged",
        outcome: res.safe_files_count === 0 ? "blocked" : res.unconfirmed ? "unconfirmed" : undefined,
        partialCopy: res.partial_copy,
        included: res.included,
        newerInArbory: res.newer_in_arbory,
      });
      errBlock(res.unconfirmed ? report.details : `${report.details}\n${report.finalLine}`);
      if (res.unconfirmed && res.included) outBlock(res.included);
      if (res.unconfirmed && res.newer_in_arbory) out(res.newer_in_arbory);
    } else {
      if (res.partial_copy) out(`${res.display_name}: ${res.partial_copy}`);
      if (res.included && !res.remote_conflict) outBlock(res.included);
    }
  });

program
  .command("daemon")
  .description("Run the foreground Arbory filesystem watcher and periodic Cloud sync daemon")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("--openbot-export <zip>", "Path to an OpenBot Transfer export .zip archive")
  .option("--agent <agent>", "Sync only a specific OpenClaw or OpenBot agent ID or UID")
  .option("--interval-ms <ms>", "Periodic reconciliation interval in milliseconds", "30000")
  .option("--debounce-ms <ms>", "Filesystem watcher debounce delay in milliseconds", "500")
  .option("--once", "Run one reconciliation pass and exit (deterministic testing mode)")
  .option("--allow-folder-only", "Upload OpenBot agents from their folders even when the last copy also had memories and routines")
  .option("--allow-remote-edits", "Override host opt-in for pulling safe remote Markdown edits (OpenClaw only)")
  .option("--no-openbot-connection", "Ask nothing of the OpenBot app, also when a connection named arbory is there")
  .action(
    async (opts: {
      stateDir?: string;
      openbotRoot?: string;
      openbotExport?: string;
      agent?: string;
      intervalMs: string;
      debounceMs: string;
      once?: boolean;
      allowRemoteEdits?: boolean;
      allowFolderOnly?: boolean;
      openbotConnection: boolean;
    }) => {
      const handle = await startDaemon({
        stateDir: opts.stateDir,
        openbotRoot: opts.openbotRoot,
        openbotExport: opts.openbotExport,
        agentSelector: opts.agent,
        intervalMs: Number(opts.intervalMs),
        debounceMs: Number(opts.debounceMs),
        once: Boolean(opts.once),
        allowRemoteEdits: opts.allowRemoteEdits,
        allowFolderOnly: opts.allowFolderOnly,
        noOpenBotConnection: !opts.openbotConnection,
        arboryHome: ARBORY_HOME,
      });
      if (opts.once) {
        if (handle.unconfirmed_uids?.length) process.exitCode = 1;
        return;
      }

      await new Promise<void>((resolveStop) => {
        const shutdown = () => {
          handle.close();
          resolveStop();
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
    },
  );

program
  .command("daemon-config")
  .description("Print a launchd (macOS) or systemd (Linux) service definition for the sync daemon")
  .requiredOption("--platform <macos|linux>", "Target OS")
  .option("--scope <user|system>", "Systemd unit scope on Linux (user or system)", "user")
  .option("--user <name>", "Service account user for Linux system scope")
  .option("--state-dir <dir>", "Override OpenClaw state directory")
  .option("--openbot-root <dir>", "Override OpenBot agents root directory")
  .option("--arbory-home <dir>", "Override Arbory home directory (ARBORY_HOME)")
  .option("--allow-remote-edits", "Enable safe remote Markdown edits in daemon arguments")
  .option("--bin-path <path>", "Explicit absolute path to the arbory executable")
  .option("--no-openbot-connection", "Ask nothing of the OpenBot app, also when a connection named arbory is there")
  .action(
    (opts: {
      platform: string;
      scope?: string;
      user?: string;
      stateDir?: string;
      openbotRoot?: string;
      arboryHome?: string;
      allowRemoteEdits?: boolean;
      binPath?: string;
      openbotConnection: boolean;
    }) => {
      if (opts.platform !== "macos" && opts.platform !== "linux") {
        throw new Error(`Unsupported platform: ${opts.platform}. Expected "macos" or "linux".`);
      }
      if (opts.scope && opts.scope !== "user" && opts.scope !== "system") {
        throw new Error(`Unsupported scope: ${opts.scope}. Expected "user" or "system".`);
      }
      // Machine-consumed service file: emit byte-exact.
      process.stdout.write(
        `${renderDaemonServiceConfig(opts.platform, {
          scope: opts.scope as "user" | "system" | undefined,
          user: opts.user,
          stateDir: opts.stateDir,
          openbotRoot: opts.openbotRoot,
          arboryHome: opts.arboryHome,
          allowRemoteEdits: opts.allowRemoteEdits,
          binPath: opts.binPath,
          noOpenBotConnection: !opts.openbotConnection,
        })}\n`,
      );
    },
  );

(async () => {
  await program.parseAsync(process.argv);
})().catch((e: unknown) => {
  errBlock(displayError(e, redactCliSecrets));
  process.exit(1);
});
