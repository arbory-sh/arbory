import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { unzipSync, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPENBOT_TRANSFER_FORMAT, OPENBOT_TRANSFER_MANIFEST } from "@arbory/adapter-openbot";
import {
  AgentIdentityRegistry,
  LocalSnapshotStore,
  buildBundle,
  type BundlePayload,
  type RuntimeKind,
} from "@arbory/core";
import { startFakeArbory, type FakeArboryServer } from "../../../test/fake-arbory.js";
import {
  createRuntimeRegistryForHome,
  loadSyncState,
  loginWithToken,
  reconcileDaemonOnce,
  runExport,
  runImport,
  runScan,
  updateAgentSyncState,
} from "./index.js";
import { formatConflict, formatPlatformName, formatReplacing, type Conflict } from "./kept-copy.js";
import { runMigrate } from "./migrate.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");
const enc = new TextEncoder();
const dec = new TextDecoder();

const tmpDirs: string[] = [];
const servers: FakeArboryServer[] = [];

function makeTmp(prefix = "arbory-mig-id-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function assertNoTmpFiles(arboryHome: string): void {
  const tmpDir = join(arboryHome, "tmp");
  if (!existsSync(tmpDir)) return;
  expect(readdirSync(tmpDir)).toEqual([]);
}

function createOpenClawSource(root: string, id: string, marker: string): { stateDir: string; workspaceDir: string } {
  const stateDir = join(root, `openclaw-${id}`);
  const workspaceDir = join(stateDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { list: [{ id, workspace: workspaceDir, default: true }] } }, null, 2),
  );
  writeFileSync(join(workspaceDir, "AGENTS.md"), `# ${id}\n${marker}\n`);
  writeFileSync(join(workspaceDir, "IDENTITY.md"), `- Name: ${id}\n`);
  return { stateDir, workspaceDir };
}

function createOpenBotAgentFolder(
  openbotRoot: string,
  uuid: string,
  marker: string,
): { agentDir: string } {
  const agentDir = join(openbotRoot, `agent-${uuid}`);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "AGENTS.md"), `# OpenBot ${uuid}\n${marker}\n`);
  return { agentDir };
}

function createOpenBotTransferZip(root: string, key: string, marker: string): string {
  const manifest = {
    format: OPENBOT_TRANSFER_FORMAT,
    version: 1,
    source: { appVersion: "1.4.0", exportedAt: "2026-12-15T12:00:00.000Z" },
    agents: [
      {
        key,
        name: key,
        title: "Assistant",
        description: `You are ${key}. ${marker}`,
        avatarSeed: key,
        avatarHue: null,
        avatar: null,
        provider: "anthropic",
        model: "claude-opus-5-5",
        reasoningEffort: "high",
        notifications: false,
        skills: [],
        files: `agents/${key}/files`,
        routines: [],
        memories: [{ text: marker, inclusion: "essential" }],
      },
    ],
    settings: { mcpServers: [], customProviders: [], customAgents: [], sidebarSections: [], routineFlows: [] },
    shared: null,
    signedIn: ["anthropic"],
  };
  const zipPath = join(root, `${key}-transfer.zip`);
  writeFileSync(
    zipPath,
    zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(manifest, null, 2)),
      [`agents/${key}/files/AGENTS.md`]: enc.encode(`# ${key}\n${marker}\n`),
    }),
  );
  return zipPath;
}

function createBuzzPack(root: string, name: string, marker: string): string {
  const packDir = join(root, `buzz-${name}`);
  mkdirSync(join(packDir, ".plugin"), { recursive: true });
  mkdirSync(join(packDir, "personas"), { recursive: true });
  writeFileSync(
    join(packDir, ".plugin", "plugin.json"),
    JSON.stringify({
      id: `${name}-pack`,
      name: `${name} Pack`,
      version: "1.0.0",
      personas: [`personas/${name}.persona.md`],
      pack_instructions: "instructions.md",
    }),
  );
  writeFileSync(
    join(packDir, "personas", `${name}.persona.md`),
    `---\nname: ${name}\ndisplay_name: ${name}\ndescription: ${marker}\nmodel: anthropic:claude-opus-5-5\nruntime: claude\n---\n${marker}\n`,
  );
  writeFileSync(join(packDir, "instructions.md"), `${marker}\n`);
  return packDir;
}

function unpackOpenBotZipIntoAgentDir(zipPath: string, openbotRoot: string, uuid: string): string {
  const entries = unzipSync(new Uint8Array(readFileSync(zipPath)));
  const agentDir = join(openbotRoot, `agent-${uuid}`);
  mkdirSync(agentDir, { recursive: true });
  for (const [entryPath, bytes] of Object.entries(entries)) {
    const fileMatch = /^agents\/[^/]+\/files\/(.+)$/.exec(entryPath);
    if (!fileMatch) continue;
    const rel = fileMatch[1]!;
    if (rel.includes("..") || rel.startsWith("/")) continue;
    const dest = join(agentDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
  }
  if (!existsSync(join(agentDir, "AGENTS.md"))) {
    writeFileSync(join(agentDir, "AGENTS.md"), "# Imported OpenBot agent\n");
  }
  return agentDir;
}

function bundleText(bundle: BundlePayload): string {
  return [...bundle.blobs.values()].map((b) => dec.decode(b)).join("\n");
}

async function runCli(
  args: string[],
  env: { arboryHome: string; home: string },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [CLI_BIN_PATH, ...args], {
      env: { ...process.env, ARBORY_HOME: env.arboryHome, HOME: env.home },
      timeout: 20_000,
    });
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const DIRECTIONS: ReadonlyArray<[RuntimeKind, RuntimeKind]> = [
  ["openclaw", "openbot"],
  ["openclaw", "buzz"],
  ["openbot", "openclaw"],
  ["openbot", "buzz"],
  ["buzz", "openclaw"],
  ["buzz", "openbot"],
];

describe("Cross-platform copy identities (all six directions)", () => {
  // "copy first" starts from a home where the original was never synced, so the copy gets the first upload.
  const RUNS = DIRECTIONS.flatMap(([from, to]) => [
    [from, to, "original"] as const,
    [from, to, "copy"] as const,
  ]);
  it.each(RUNS)("keeps separate identities and histories for %s -> %s, %s synced first", async (from, to, first) => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const openbotRoot = join(root, "OpenBot");
    const openbotAgentsDir = join(openbotRoot, "Agents");
    const openclawTargetState = join(root, "openclaw-target");
    const openclawTargetWs = join(openclawTargetState, "workspace");
    mkdirSync(openbotAgentsDir, { recursive: true });

    const fake = await startFakeArbory();
    servers.push(fake);
    loginWithToken({
      server: fake.url,
      token: "ek_mach_mig_id_test",
      allowRemoteEdits: false,
      hostId: "test-host",
      arboryHome,
    });

    const sourceMarker = `SOURCE_MARKER_${from}_TO_${to}`;
    let sourcePath: string;
    let sourceStateDir: string | undefined;
    let sourceWorkspaceFile: string | undefined;
    let sourceUid: string;
    let sourceSelector: string | undefined;

    if (from === "openclaw") {
      const oc = createOpenClawSource(root, "orig-oc", sourceMarker);
      sourcePath = oc.stateDir;
      sourceStateDir = oc.stateDir;
      sourceWorkspaceFile = join(oc.workspaceDir, "AGENTS.md");
      const discovered = await createRuntimeRegistryForHome({ stateDir: oc.stateDir, openbotRoot, arboryHome }).discoverAll();
      expect(discovered).toHaveLength(1);
      sourceUid = discovered[0]!.agent_uid;
      sourceSelector = `openclaw:${discovered[0]!.runtime_agent_id}`;
    } else if (from === "openbot") {
      const uuid = "11111111-1111-4111-8111-111111111111";
      const ob = createOpenBotAgentFolder(openbotAgentsDir, uuid, sourceMarker);
      sourcePath = ob.agentDir;
      sourceWorkspaceFile = join(ob.agentDir, "AGENTS.md");
      const discovered = await createRuntimeRegistryForHome({ openbotRoot, arboryHome }).discoverAll();
      expect(discovered).toHaveLength(1);
      sourceUid = discovered[0]!.agent_uid;
      sourceSelector = `openbot:${discovered[0]!.runtime_agent_id}`;
    } else {
      sourcePath = createBuzzPack(root, "orig-buzz", sourceMarker);
      const exp = await runExport({ from: "buzz", sourcePath, arboryHome });
      sourceUid = exp.bundle.manifest.agent_uid;
    }

    const identityRegistry = new AgentIdentityRegistry(join(arboryHome, "identities.json"));
    const originalRecordBefore = identityRegistry.findByUid(sourceUid)!;
    expect(originalRecordBefore).toBeTruthy();

    // Sync source if its platform can sync
    if (from !== "buzz") fake.acceptAgent(sourceUid);
    if (from !== "buzz" && first === "original") {
      const pass = await reconcileDaemonOnce({
        stateDir: sourceStateDir,
        openbotRoot,
        arboryHome,
        agentSelector: sourceSelector,
        log: () => {},
        warn: () => {},
      });
      expect(pass).toHaveLength(1);
      expect(pass[0]!.pushed_snapshot_id).toBeTruthy();
    }

    // Migrate into target
    const outPath =
      to === "openclaw"
        ? openclawTargetWs
        : to === "openbot"
          ? join(root, "migrated-openbot.zip")
          : join(root, "migrated-buzz-pack");

    const migrateRes = await runMigrate({
      from,
      sourcePath,
      to,
      outPath,
      stateDir: sourceStateDir,
      openbotRoot,
      arboryHome,
    });
    assertNoTmpFiles(arboryHome);

    // Prepare discoverable target and determine targetUid
    let targetUid: string;
    let targetStateDir: string | undefined;
    let targetSelector: string | undefined;
    const copyMarker = `COPY_MARKER_${from}_TO_${to}`;

    if (to === "openclaw") {
      targetStateDir = openclawTargetState;
      writeFileSync(
        join(openclawTargetState, "openclaw.json"),
        JSON.stringify({ agents: { list: [{ id: "copy-oc", workspace: openclawTargetWs, default: true }] } }, null, 2),
      );
      writeFileSync(join(openclawTargetWs, "AGENTS.md"), `# copy-oc\n${copyMarker}\n`);
      const discovered = await createRuntimeRegistryForHome({ stateDir: targetStateDir, openbotRoot, arboryHome }).discoverAll();
      const target = discovered.find((d) => d.runtime === "openclaw" && d.workspace_path === openclawTargetWs)!;
      expect(target).toBeTruthy();
      targetUid = target.agent_uid;
      targetSelector = `openclaw:${target.runtime_agent_id}`;
      expect(migrateRes.report.agent_uid).toBe(targetUid);
      expect(migrateRes.report.warnings.some((w) => w.includes("own identity"))).toBe(true);
    } else if (to === "openbot") {
      const uuid = "22222222-2222-4222-8222-222222222222";
      const agentDir = unpackOpenBotZipIntoAgentDir(migrateRes.outPath, openbotAgentsDir, uuid);
      writeFileSync(join(agentDir, "AGENTS.md"), `# copy-ob\n${copyMarker}\n`);
      const discovered = await createRuntimeRegistryForHome({ openbotRoot, arboryHome }).discoverAll();
      const target = discovered.find((d) => d.runtime === "openbot" && d.workspace_path === agentDir)!;
      expect(target).toBeTruthy();
      targetUid = target.agent_uid;
      targetSelector = `openbot:${target.runtime_agent_id}`;
    } else {
      // Buzz cannot be synced: verify stable distinct uid across two exports
      const b1 = await runExport({ from: "buzz", sourcePath: outPath, arboryHome });
      const b2 = await runExport({ from: "buzz", sourcePath: outPath, arboryHome });
      expect(b1.bundle.manifest.agent_uid).toBe(b2.bundle.manifest.agent_uid);
      targetUid = b1.bundle.manifest.agent_uid;
    }

    expect(targetUid).not.toBe(sourceUid);
    expect(identityRegistry.findByUid(sourceUid)).toEqual(originalRecordBefore);

    const syncOne = async (selector: string, stateDir?: string) =>
      reconcileDaemonOnce({
        stateDir,
        openbotRoot,
        arboryHome,
        agentSelector: selector,
        log: () => {},
        warn: () => {},
      });

    if (from !== "buzz" && to !== "buzz") {
      fake.acceptAgent(targetUid);
      const syncBoth = async () => {
        const original = () => syncOne(sourceSelector!, sourceStateDir);
        const copy = () => syncOne(targetSelector!, targetStateDir);
        for (const run of first === "original" ? [original, copy] : [copy, original]) {
          const [res] = await run();
          expect(res!.remote_conflict).toBe(false);
        }
      };
      await syncBoth();
      expect(fake.getHistory(sourceUid)).toHaveLength(1);
      expect(fake.getHistory(targetUid)).toHaveLength(1);
      await syncBoth();
      expect(fake.getHistory(sourceUid)).toHaveLength(1);
      expect(fake.getHistory(targetUid)).toHaveLength(1);

      const historyB = fake.getHistory(targetUid);
      expect(historyB.length).toBeGreaterThan(0);
      expect(historyB.every((b) => b.manifest.source.runtime === to)).toBe(true);
      expect(historyB.every((b) => bundleText(b).includes(copyMarker) && !bundleText(b).includes(sourceMarker))).toBe(true);
    } else if (from !== "buzz" && to === "buzz") {
      // Sync original twice; Buzz uid must stay empty
      await syncOne(sourceSelector!, sourceStateDir);
      await syncOne(sourceSelector!, sourceStateDir);
      expect(fake.getHistory(targetUid)).toEqual([]);
    } else if (from === "buzz" && to !== "buzz") {
      // Sync target twice; Buzz uid must stay empty
      fake.acceptAgent(targetUid);
      await syncOne(targetSelector!, targetStateDir);
      await syncOne(targetSelector!, targetStateDir);
      await syncOne(targetSelector!, targetStateDir);
      expect(fake.getHistory(sourceUid)).toEqual([]);
      const historyB = fake.getHistory(targetUid);
      expect(historyB.length).toBeGreaterThan(0);
      expect(historyB.every((b) => b.manifest.source.runtime === to)).toBe(true);
      expect(historyB.every((b) => bundleText(b).includes(copyMarker))).toBe(true);
    }

    if (from !== "buzz") {
      // Original history only holds its own runtime and content
      const beforeEditCount = fake.getHistory(sourceUid).length;
      const historyA = fake.getHistory(sourceUid);
      expect(historyA.length).toBeGreaterThan(0);
      expect(historyA.every((b) => b.manifest.source.runtime === from)).toBe(true);
      expect(historyA.every((b) => bundleText(b).includes(sourceMarker) && !bundleText(b).includes(copyMarker))).toBe(true);

      // A later change to the original still uploads to its own uid
      const updatedMarker = `UPDATED_${sourceMarker}`;
      writeFileSync(sourceWorkspaceFile!, `# updated\n${updatedMarker}\n`);
      const afterEdit = await syncOne(sourceSelector!, sourceStateDir);
      expect(afterEdit[0]!.pushed_snapshot_id).toBeTruthy();
      expect(fake.getHistory(sourceUid)).toHaveLength(beforeEditCount + 1);
      expect(bundleText(fake.getLatest(sourceUid)!)).toContain(updatedMarker);
      if (to !== "buzz") {
        expect(fake.getHistory(targetUid).every((b) => !bundleText(b).includes(updatedMarker))).toBe(true);
      }
    }

    expect(identityRegistry.findByUid(sourceUid)).toEqual(originalRecordBefore);
  });
});

describe("Cross-platform sync conflicts", () => {
  const CASES: ReadonlyArray<{
    localRuntime: "openclaw" | "openbot";
    remoteRuntime: RuntimeKind;
    allowRemoteEdits: boolean;
    localChanged: boolean;
    lostSyncState: boolean;
  }> = [
    { localRuntime: "openclaw", remoteRuntime: "openbot", allowRemoteEdits: false, localChanged: false, lostSyncState: false },
    { localRuntime: "openclaw", remoteRuntime: "openbot", allowRemoteEdits: true, localChanged: false, lostSyncState: false },
    { localRuntime: "openclaw", remoteRuntime: "openbot", allowRemoteEdits: false, localChanged: true, lostSyncState: false },
    { localRuntime: "openclaw", remoteRuntime: "openbot", allowRemoteEdits: true, localChanged: true, lostSyncState: true },
    { localRuntime: "openbot", remoteRuntime: "openclaw", allowRemoteEdits: false, localChanged: false, lostSyncState: false },
    { localRuntime: "openbot", remoteRuntime: "openclaw", allowRemoteEdits: false, localChanged: true, lostSyncState: false },
    { localRuntime: "openbot", remoteRuntime: "openclaw", allowRemoteEdits: true, localChanged: true, lostSyncState: true },
  ];

  it.each(CASES)(
    "stops with other_platform conflict for $localRuntime vs $remoteRuntime (edits=$allowRemoteEdits, changed=$localChanged, lost=$lostSyncState)",
    async ({ localRuntime, remoteRuntime, allowRemoteEdits, localChanged, lostSyncState }) => {
      const root = makeTmp();
      const arboryHome = join(root, ".arbory");
      const openbotRoot = join(root, "OpenBot");
      const openbotAgentsDir = join(openbotRoot, "Agents");
      mkdirSync(openbotAgentsDir, { recursive: true });

      let stateDir: string | undefined;
      let agentDir: string;
      if (localRuntime === "openclaw") {
        const oc = createOpenClawSource(root, "alpha", "LOCAL_INIT");
        stateDir = oc.stateDir;
        agentDir = oc.workspaceDir;
      } else {
        agentDir = createOpenBotAgentFolder(openbotAgentsDir, "33333333-3333-4333-8333-333333333333", "LOCAL_INIT").agentDir;
      }

      const fake = await startFakeArbory();
      servers.push(fake);
      loginWithToken({
        server: fake.url,
        token: "ek_mach_conflict_test",
        allowRemoteEdits,
        hostId: "conflict-host",
        arboryHome,
      });

      const discovered = await createRuntimeRegistryForHome({ stateDir, openbotRoot, arboryHome }).discoverAll();
      const agent = discovered[0]!;
      fake.acceptAgent(agent.agent_uid);

      // Put a remote bundle from another platform under the same agent_uid
      const foreignBundle = buildBundle({
        agent_uid: agent.agent_uid,
        created_at: "2026-12-20T00:00:00.000Z",
        actor: { kind: "daemon", host_id: "other-host" },
        collection: {
          source: { runtime: remoteRuntime, runtime_agent_id: "foreign" },
          agent: { name: "foreign", display_name: "Foreign" },
          candidates: [
            {
              bundle_path: "workspace/AGENTS.md",
              runtime_path: "AGENTS.md",
              slot: "instructions",
              bytes: enc.encode("FOREIGN_CONTENT\n"),
              mime_type: "text/markdown",
              executable: false,
              trust_state: "trusted",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });
      fake.setRemoteLatest(agent.agent_uid, foreignBundle);

      if (!lostSyncState) {
        updateAgentSyncState(arboryHome, agent.agent_uid, {
          last_uploaded_snapshot_id: "snap-local-before",
          last_agreed_snapshot_id: "snap-local-before",
        });
      }
      if (localChanged) {
        writeFileSync(join(agentDir, "AGENTS.md"), "LOCAL_CHANGED\n");
      }

      const beforeFile = readFileSync(join(agentDir, "AGENTS.md"));
      const beforeSyncState = loadSyncState(arboryHome);
      const beforeHistory = fake.getHistory(agent.agent_uid).map((b) => b.manifest.snapshot_id);

      const results = await reconcileDaemonOnce({
        stateDir,
        openbotRoot,
        arboryHome,
        allowRemoteEdits,
        log: () => {},
        warn: () => {},
      });

      expect(results).toHaveLength(1);
      const res = results[0]!;
      expect(res.remote_conflict).toBe(true);
      expect(res.pushed_snapshot_id).toBeNull();
      expect(fake.getHistory(agent.agent_uid).map((b) => b.manifest.snapshot_id)).toEqual(beforeHistory);
      expect(loadSyncState(arboryHome)).toEqual(beforeSyncState);
      expect(readFileSync(join(agentDir, "AGENTS.md")).equals(beforeFile)).toBe(true);

      const msg = res.conflict_message ?? "";
      const platform = formatPlatformName(remoteRuntime);
      const idxPlatform = msg.indexOf(platform);
      const idxMigrate = msg.indexOf("migrate");
      const idxReplace = msg.indexOf("--replace-copy");
      expect(idxPlatform).toBeGreaterThan(-1);
      expect(idxMigrate).toBeGreaterThan(idxPlatform);
      expect(idxReplace).toBeGreaterThan(idxMigrate);
      expect(msg).toContain("Nothing was uploaded");
      expect(msg).toContain("deletes nothing");

      const report = fake.hostStatusReports.at(-1)!;
      expect(report.payload.status).toBe("conflict");
      expect(report.payload.detail).toBe("This identity belongs to an agent on another platform.");
    },
  );

  it("reports other_platform conflict instead of kept-copy hint when OpenBot folder agent has uploaded_with_export and OpenClaw head", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const openbotRoot = join(root, "OpenBot");
    const openbotAgentsDir = join(openbotRoot, "Agents");
    mkdirSync(openbotAgentsDir, { recursive: true });
    const { agentDir } = createOpenBotAgentFolder(
      openbotAgentsDir,
      "44444444-4444-4444-8444-444444444444",
      "LOCAL_FOLDER_ONLY",
    );

    const fake = await startFakeArbory();
    servers.push(fake);
    loginWithToken({
      server: fake.url,
      token: "ek_mach_ob_export_conflict",
      allowRemoteEdits: false,
      hostId: "ob-conflict-host",
      arboryHome,
    });

    const discovered = await createRuntimeRegistryForHome({ openbotRoot, arboryHome }).discoverAll();
    const agent = discovered[0]!;
    fake.acceptAgent(agent.agent_uid);

    const foreignBundle = buildBundle({
      agent_uid: agent.agent_uid,
      created_at: "2026-12-20T00:00:00.000Z",
      actor: { kind: "daemon", host_id: "other-host" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "foreign-claw" },
        agent: { name: "foreign-claw", display_name: "Foreign Claw" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("OPENCLAW_REMOTE\n"),
            mime_type: "text/markdown",
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    fake.setRemoteLatest(agent.agent_uid, foreignBundle);

    updateAgentSyncState(arboryHome, agent.agent_uid, {
      last_uploaded_snapshot_id: "snap-openbot-export-1",
      last_agreed_snapshot_id: "snap-openbot-export-1",
      uploaded_with_export: true,
    });

    const beforeFile = readFileSync(join(agentDir, "AGENTS.md"));
    const beforeSyncState = loadSyncState(arboryHome);
    const beforeHistory = fake.getHistory(agent.agent_uid).map((b) => b.manifest.snapshot_id);

    // Scan summary must not claim the agent's copy is kept when the head is from another platform.
    const scanLogs: string[] = [];
    await runScan({
      openbotRoot,
      arboryHome,
      log: (line) => scanLogs.push(line),
      warn: () => {},
    });
    expect(scanLogs.join("\n")).not.toMatch(/kept/i);

    const results = await reconcileDaemonOnce({
      openbotRoot,
      arboryHome,
      allowRemoteEdits: false,
      log: () => {},
      warn: () => {},
    });
    expect(results).toHaveLength(1);
    const res = results[0]!;
    expect(res.remote_conflict).toBe(true);
    expect(res.kept_copy).toBeUndefined();
    expect(res.pushed_snapshot_id).toBeNull();
    expect(res.conflict_message).toContain("OpenClaw");
    expect(res.conflict_message).not.toContain("Make another export");
    expect(fake.getHistory(agent.agent_uid).map((b) => b.manifest.snapshot_id)).toEqual(beforeHistory);
    expect(loadSyncState(arboryHome)).toEqual(beforeSyncState);
    expect(readFileSync(join(agentDir, "AGENTS.md")).equals(beforeFile)).toBe(true);

    // With --replace-copy and agentSelector, the folder-only keep guard stays protected.
    const protectedResults = await reconcileDaemonOnce(
      {
        openbotRoot,
        arboryHome,
        agentSelector: agent.agent_uid,
        allowRemoteEdits: false,
        log: () => {},
        warn: () => {},
      },
      undefined,
      { replaceCopy: true },
    );
    expect(protectedResults).toHaveLength(1);
    expect(protectedResults[0]!.kept_copy).toBeTruthy();
    expect(protectedResults[0]!.pushed_snapshot_id).toBeNull();
    expect(loadSyncState(arboryHome)).toEqual(beforeSyncState);
  });

  it("reports other_platform conflict instead of verdict.keep when OpenBot export agent has an OpenClaw head", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const openbotRoot = join(root, "OpenBot");
    mkdirSync(join(openbotRoot, "Agents"), { recursive: true });
    const exportKey = "alpha-exp";
    const exportZip = createOpenBotTransferZip(root, exportKey, "OLDER_EXPORT");

    const fake = await startFakeArbory();
    servers.push(fake);
    loginWithToken({
      server: fake.url,
      token: "ek_mach_ob_verdict_conflict",
      allowRemoteEdits: false,
      hostId: "ob-verdict-host",
      arboryHome,
    });

    const discovered = await createRuntimeRegistryForHome({
      openbotRoot,
      openbotExport: exportZip,
      arboryHome,
    }).discoverAll();
    const agent = discovered[0]!;
    fake.acceptAgent(agent.agent_uid);

    // Store a richer local last copy with a newer exported_at so judgeAgainstLastCopy would return keep.
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const richerLast = buildBundle({
      agent_uid: agent.agent_uid,
      created_at: "2026-12-19T00:00:00.000Z",
      actor: { kind: "daemon", host_id: "ob-verdict-host" },
      collection: {
        source: {
          runtime: "openbot",
          runtime_agent_id: exportKey,
          exported_at: "2026-12-18T12:00:00.000Z",
        },
        agent: { name: exportKey, display_name: exportKey },
        candidates: [
          {
            bundle_path: `workspace/agents/${exportKey}/instructions.md`,
            runtime_path: `agents/${exportKey}/instructions.md`,
            slot: "instructions",
            bytes: enc.encode("RICHER_INSTRUCTIONS\n"),
            mime_type: "text/markdown",
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: `workspace/agents/${exportKey}/memories.json`,
            runtime_path: `agents/${exportKey}/memories.json`,
            slot: "memory_long",
            bytes: enc.encode(JSON.stringify([{ text: "m1" }, { text: "m2" }, { text: "m3" }])),
            mime_type: "application/json",
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    store.commit(richerLast);

    const foreignBundle = buildBundle({
      agent_uid: agent.agent_uid,
      created_at: "2026-12-20T00:00:00.000Z",
      actor: { kind: "daemon", host_id: "other-host" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "foreign-claw" },
        agent: { name: "foreign-claw", display_name: "Foreign Claw" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("OPENCLAW_REMOTE\n"),
            mime_type: "text/markdown",
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    fake.setRemoteLatest(agent.agent_uid, foreignBundle);

    updateAgentSyncState(arboryHome, agent.agent_uid, {
      last_uploaded_snapshot_id: richerLast.manifest.snapshot_id,
      last_agreed_snapshot_id: richerLast.manifest.snapshot_id,
      uploaded_with_export: true,
    });

    const beforeSyncState = loadSyncState(arboryHome);
    const beforeHistory = fake.getHistory(agent.agent_uid).map((b) => b.manifest.snapshot_id);

    const results = await reconcileDaemonOnce({
      openbotRoot,
      openbotExport: exportZip,
      arboryHome,
      allowRemoteEdits: false,
      log: () => {},
      warn: () => {},
    });

    expect(results).toHaveLength(1);
    const res = results[0]!;
    expect(res.remote_conflict).toBe(true);
    expect(res.kept_copy).toBeUndefined();
    expect(res.pushed_snapshot_id).toBeNull();
    expect(res.conflict_message).toContain("OpenClaw");
    expect(fake.getHistory(agent.agent_uid).map((b) => b.manifest.snapshot_id)).toEqual(beforeHistory);
    expect(loadSyncState(arboryHome)).toEqual(beforeSyncState);
  });

  it("still keeps the last copy for an OpenBot agent when the remote head is from openbot", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const openbotRoot = join(root, "OpenBot");
    const openbotAgentsDir = join(openbotRoot, "Agents");
    mkdirSync(openbotAgentsDir, { recursive: true });
    createOpenBotAgentFolder(
      openbotAgentsDir,
      "55555555-5555-4555-8555-555555555555",
      "LOCAL_FOLDER_ONLY",
    );

    const fake = await startFakeArbory();
    servers.push(fake);
    loginWithToken({
      server: fake.url,
      token: "ek_mach_ob_normal_keep",
      allowRemoteEdits: false,
      hostId: "ob-keep-host",
      arboryHome,
    });

    const discovered = await createRuntimeRegistryForHome({ openbotRoot, arboryHome }).discoverAll();
    const agent = discovered[0]!;
    fake.acceptAgent(agent.agent_uid);

    const normalOpenBot = buildBundle({
      agent_uid: agent.agent_uid,
      created_at: "2026-12-19T00:00:00.000Z",
      actor: { kind: "daemon", host_id: "ob-keep-host" },
      collection: {
        source: {
          runtime: "openbot",
          runtime_agent_id: agent.runtime_agent_id,
          exported_at: "2026-12-19T00:00:00.000Z",
        },
        agent: { name: agent.runtime_agent_id, display_name: agent.display_name },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("OPENBOT_REMOTE\n"),
            mime_type: "text/markdown",
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    fake.setRemoteLatest(agent.agent_uid, normalOpenBot);

    updateAgentSyncState(arboryHome, agent.agent_uid, {
      last_uploaded_snapshot_id: normalOpenBot.manifest.snapshot_id,
      last_agreed_snapshot_id: normalOpenBot.manifest.snapshot_id,
      uploaded_with_export: true,
    });

    const results = await reconcileDaemonOnce({
      openbotRoot,
      arboryHome,
      allowRemoteEdits: false,
      log: () => {},
      warn: () => {},
    });
    expect(results).toHaveLength(1);
    const res = results[0]!;
    expect(res.remote_conflict).toBe(false);
    expect(res.kept_copy).toBeTruthy();
    expect(res.pushed_snapshot_id).toBeNull();
  });

  it("sanitizes unknown remote runtimes in conflict and replacing messages", () => {
    const evilRuntime = "weird\x1b[31m\n\u202eplatform";
    const conflict = {
      label: "Alpha (openclaw:alpha)",
      agent: { runtime: "openclaw", runtime_agent_id: "alpha", agent_uid: "uid-1" },
      cause: "other_platform",
      remote: { source: { runtime: evilRuntime }, files: [] },
      local: { source: { runtime: "openclaw" }, candidates: [], skipped: [], unrestorable: [] },
    } as unknown as Conflict;

    const msg = formatConflict(conflict, {});
    expect(msg).not.toContain("\x1b");
    expect(msg).not.toContain("\u202e");
    expect(msg).toMatch(/\\u001[bB]/);
    expect(msg).toContain("\\u202E");
    expect(msg).toContain("\\n");

    const replacing = formatReplacing(conflict);
    expect(replacing).not.toContain("\x1b");
    expect(replacing).not.toContain("\u202e");
    expect(replacing).toContain("deletes nothing");
  });

  it("does not delete or modify existing versions in a legacy shared-uid home", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const openbotRoot = join(root, "OpenBot");
    const openbotAgentsDir = join(openbotRoot, "Agents");
    mkdirSync(openbotAgentsDir, { recursive: true });
    mkdirSync(arboryHome, { recursive: true });

    const sharedUid = "01940000-0000-7000-8000-00000000abcd";
    const oc = createOpenClawSource(root, "legacy-oc", "LEGACY_OPENCLAW");
    const ob = createOpenBotAgentFolder(openbotAgentsDir, "44444444-4444-4444-8444-444444444444", "LEGACY_OPENBOT");

    // Simulate an identities.json left by an earlier version where the OpenClaw copy took the shared uid
    writeFileSync(
      join(arboryHome, "identities.json"),
      JSON.stringify({
        version: 1,
        records: [
          {
            agent_uid: sharedUid,
            runtime: "openclaw",
            runtime_agent_id: "legacy-oc",
            canonical_workspace: resolve(oc.workspaceDir),
            created_at: "2026-12-01T00:00:00.000Z",
            updated_at: "2026-12-01T00:00:00.000Z",
          },
        ],
      }),
    );

    const fake = await startFakeArbory();
    servers.push(fake);
    loginWithToken({
      server: fake.url,
      token: "ek_mach_legacy_test",
      allowRemoteEdits: false,
      hostId: "legacy-host",
      arboryHome,
    });

    // Existing remote version belongs to OpenBot
    const existingOpenBotVersion = buildBundle({
      agent_uid: sharedUid,
      created_at: "2026-12-01T01:00:00.000Z",
      actor: { kind: "daemon", host_id: "legacy-host" },
      collection: {
        source: { runtime: "openbot", runtime_agent_id: "agent-4444" },
        agent: { name: "legacy-ob", display_name: "Legacy OB" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("LEGACY_OPENBOT_ORIGINAL\n"),
            mime_type: "text/markdown",
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    fake.acceptAgent(sharedUid);
    fake.setRemoteLatest(sharedUid, existingOpenBotVersion);

    const results = await reconcileDaemonOnce({
      stateDir: oc.stateDir,
      openbotRoot,
      arboryHome,
      agentSelector: "openclaw:legacy-oc",
      log: () => {},
      warn: () => {},
    });

    expect(results).toHaveLength(1);
    expect(results[0]!.remote_conflict).toBe(true);
    expect(results[0]!.pushed_snapshot_id).toBeNull();
    expect(fake.getHistory(sharedUid).map((b) => b.manifest.snapshot_id)).toEqual([
      existingOpenBotVersion.manifest.snapshot_id,
    ]);
    expect(bundleText(fake.getLatest(sharedUid)!)).toContain("LEGACY_OPENBOT_ORIGINAL");
    // OpenBot folder was untouched
    expect(readFileSync(join(ob.agentDir, "AGENTS.md"), "utf8")).toContain("LEGACY_OPENBOT");
  });
});

describe("runMigrate overwrite protection and in-memory operation", () => {
  it("refuses to overwrite existing targets without a terminal across all target runtimes", async () => {
    const root = makeTmp();
    const home = join(root, "home");
    const arboryHome = join(home, ".arbory");
    mkdirSync(home, { recursive: true });
    const oc = createOpenClawSource(root, "src", "SRC_CONTENT");

    // 1. OpenClaw non-empty folder
    const ocTarget = join(root, "oc-existing");
    mkdirSync(ocTarget, { recursive: true });
    writeFileSync(join(ocTarget, "AGENTS.md"), "KEEP_OC\n");
    const ocRes = await runCli(
      ["migrate", "--from", "openclaw", "--source", oc.stateDir, "--to", "openclaw", "--out", ocTarget],
      { arboryHome, home },
    );
    expect(ocRes.exitCode).toBe(1);
    expect(ocRes.stderr).toContain("no terminal");
    expect(readFileSync(join(ocTarget, "AGENTS.md"), "utf8")).toBe("KEEP_OC\n");
    assertNoTmpFiles(arboryHome);

    // 2. OpenClaw symlink to an empty folder counts as existing
    const emptyDir = join(root, "empty-real");
    mkdirSync(emptyDir, { recursive: true });
    const linkTarget = join(root, "oc-link");
    symlinkSync(emptyDir, linkTarget);
    const linkRes = await runCli(
      ["migrate", "--from", "openclaw", "--source", oc.stateDir, "--to", "openclaw", "--out", linkTarget],
      { arboryHome, home },
    );
    expect(linkRes.exitCode).toBe(1);
    expect(linkRes.stderr).toContain("no terminal");
    expect(readdirSync(emptyDir)).toEqual([]);
    assertNoTmpFiles(arboryHome);

    // 3. OpenBot explicit .zip path
    const zipTarget = join(root, "existing.zip");
    const zipBytes = Buffer.from("KEEP_ZIP_BYTES");
    writeFileSync(zipTarget, zipBytes);
    const obZipRes = await runCli(
      ["migrate", "--from", "openclaw", "--source", oc.stateDir, "--to", "openbot", "--out", zipTarget],
      { arboryHome, home },
    );
    expect(obZipRes.exitCode).toBe(1);
    expect(obZipRes.stderr).toContain("no terminal");
    expect(readFileSync(zipTarget).equals(zipBytes)).toBe(true);
    assertNoTmpFiles(arboryHome);

    // 4. OpenBot folder path where derived <name>-openbot-import.zip exists
    const obDir = join(root, "ob-dir");
    mkdirSync(obDir, { recursive: true });
    const derivedZip = join(obDir, "src-openbot-import.zip");
    writeFileSync(derivedZip, zipBytes);
    const obDirRes = await runCli(
      ["migrate", "--from", "openclaw", "--source", oc.stateDir, "--to", "openbot", "--out", obDir],
      { arboryHome, home },
    );
    expect(obDirRes.exitCode).toBe(1);
    expect(obDirRes.stderr).toContain("no terminal");
    expect(readFileSync(derivedZip).equals(zipBytes)).toBe(true);
    assertNoTmpFiles(arboryHome);

    // 5. Buzz non-empty folder
    const buzzTarget = join(root, "buzz-existing");
    mkdirSync(buzzTarget, { recursive: true });
    writeFileSync(join(buzzTarget, "keep.txt"), "KEEP_BUZZ\n");
    const buzzRes = await runCli(
      ["migrate", "--from", "openclaw", "--source", oc.stateDir, "--to", "buzz", "--out", buzzTarget],
      { arboryHome, home },
    );
    expect(buzzRes.exitCode).toBe(1);
    expect(buzzRes.stderr).toContain("no terminal");
    expect(readFileSync(join(buzzTarget, "keep.txt"), "utf8")).toBe("KEEP_BUZZ\n");
    assertNoTmpFiles(arboryHome);
  });

  it("handles yes, no, and empty target folder, and leaves nothing in tmp after errors", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const oc = createOpenClawSource(root, "src", "SRC_CONTENT");

    // Empty folder needs no question
    const emptyTarget = join(root, "empty-oc");
    mkdirSync(emptyTarget, { recursive: true });
    let asked = 0;
    await runMigrate({
      from: "openclaw",
      sourcePath: oc.stateDir,
      to: "openclaw",
      outPath: emptyTarget,
      arboryHome,
      confirmOverwrite: async () => {
        asked += 1;
        return false;
      },
    });
    expect(asked).toBe(0);
    expect(existsSync(join(emptyTarget, "AGENTS.md"))).toBe(true);
    assertNoTmpFiles(arboryHome);

    // Non-empty folder with no writes nothing
    const existingTarget = join(root, "existing-oc");
    mkdirSync(existingTarget, { recursive: true });
    writeFileSync(join(existingTarget, "AGENTS.md"), "ORIGINAL\n");
    await expect(
      runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        to: "openclaw",
        outPath: existingTarget,
        arboryHome,
        confirmOverwrite: async () => false,
      }),
    ).rejects.toThrow(/Nothing was written/);
    expect(readFileSync(join(existingTarget, "AGENTS.md"), "utf8")).toBe("ORIGINAL\n");

    // Non-empty folder with yes creates OpenClaw backup and overwrites
    const migrated = await runMigrate({
      from: "openclaw",
      sourcePath: oc.stateDir,
      to: "openclaw",
      outPath: existingTarget,
      arboryHome,
      confirmOverwrite: async () => true,
    });
    expect(migrated.backup_path).toBeTruthy();
    expect(readFileSync(join(migrated.backup_path!, "AGENTS.md"), "utf8")).toBe("ORIGINAL\n");
    expect(readFileSync(join(existingTarget, "AGENTS.md"), "utf8")).toContain("SRC_CONTENT");

    // Export error leaves no tmp files
    await expect(
      runMigrate({
        from: "openclaw",
        sourcePath: join(root, "missing-dir"),
        to: "buzz",
        outPath: join(root, "never-created"),
        arboryHome,
      }),
    ).rejects.toThrow();
    assertNoTmpFiles(arboryHome);

    // Import error (unconfirmed overwrite on missing folder via unsupported target) leaves no tmp files
    const badZipTarget = join(root, "bad-target-dir");
    mkdirSync(badZipTarget, { recursive: true });
    const badZipPath = join(root, "target-is-dir.zip");
    mkdirSync(badZipPath, { recursive: true });
    await expect(
      runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        to: "openbot",
        outPath: badZipPath,
        arboryHome,
        confirmOverwrite: async () => true,
      }),
    ).rejects.toThrow();
    assertNoTmpFiles(arboryHome);

    // Secret block leaves no tmp files and creates no output folder
    const secretOc = createOpenClawSource(root, "sec", "normal");
    const fakeToken = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    writeFileSync(join(secretOc.workspaceDir, "AGENTS.md"), `token=${fakeToken}\n`);
    const blockedOut = join(root, "blocked-out");
    await expect(
      runMigrate({
        from: "openclaw",
        sourcePath: secretOc.stateDir,
        to: "buzz",
        outPath: blockedOut,
        arboryHome,
      }),
    ).rejects.toThrow();
    expect(existsSync(blockedOut)).toBe(false);
    assertNoTmpFiles(arboryHome);
  });

  it("updates tracked openbot/buzz path identity on cross-runtime import and writes nothing when untracked", async () => {
    const root = makeTmp();
    const oc = createOpenClawSource(root, "origin-oc", "ORIGIN_OC");

    // 1. Untracked output path: identities.json is not even created
    const untrackedHome = join(root, "untracked-home");
    const exp = await runExport({ from: "openclaw", sourcePath: oc.stateDir, arboryHome: join(root, "src-home") });
    await runImport({ to: "buzz", bundle: exp.bundle, outPath: join(root, "fresh-buzz"), arboryHome: untrackedHome });
    expect(existsSync(join(untrackedHome, "identities.json"))).toBe(false);

    // 2. Tracked OpenBot zip path: cross-runtime import rotates identity via resolveCopyIdentity
    const trackedHome = join(root, "tracked-home");
    const registry = new AgentIdentityRegistry(join(trackedHome, "identities.json"));
    const obZip = createOpenBotTransferZip(root, "old-ob", "OLD_OB");
    const oldObRec = registry.resolveOrCreate({
      runtime: "openbot",
      runtime_agent_id: "old-ob",
      workspace_path: obZip,
    });
    await runImport({ to: "openbot", bundle: exp.bundle, outPath: obZip, arboryHome: trackedHome });
    const reExportOb = await runExport({ from: "openbot", sourcePath: obZip, arboryHome: trackedHome });
    expect(reExportOb.bundle.manifest.agent_uid).not.toBe(oldObRec.agent_uid);
    expect(reExportOb.bundle.manifest.agent_uid).not.toBe(exp.bundle.manifest.agent_uid);

    // 3. Tracked Buzz pack path: cross-runtime import rotates identity via resolveCopyIdentity
    const buzzPack = createBuzzPack(root, "old-buzz", "OLD_BUZZ");
    const oldBuzzRec = registry.resolveOrCreate({
      runtime: "buzz",
      runtime_agent_id: "old-buzz",
      workspace_path: buzzPack,
    });
    await runImport({ to: "buzz", bundle: exp.bundle, outPath: buzzPack, arboryHome: trackedHome });
    const reExportBuzz = await runExport({ from: "buzz", sourcePath: buzzPack, arboryHome: trackedHome });
    expect(reExportBuzz.bundle.manifest.agent_uid).not.toBe(oldBuzzRec.agent_uid);
    expect(reExportBuzz.bundle.manifest.agent_uid).not.toBe(exp.bundle.manifest.agent_uid);
  });

  it("enforces exactly one of bundle or bundlePath on runImport", async () => {
    const root = makeTmp();
    const oc = createOpenClawSource(root, "one", "ONE");
    const exp = await runExport({ from: "openclaw", sourcePath: oc.stateDir, arboryHome: join(root, "h") });

    await expect(runImport({ to: "buzz", outPath: join(root, "a") })).rejects.toThrow(/exactly one/);
    await expect(
      runImport({
        to: "buzz",
        bundle: exp.bundle,
        bundlePath: join(root, "x.zip"),
        outPath: join(root, "b"),
      }),
    ).rejects.toThrow(/exactly one/);
  });
});
