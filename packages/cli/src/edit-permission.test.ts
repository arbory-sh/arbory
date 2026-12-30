import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AgentIdentityRegistry } from "@arbory/core";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeArbory, type FakeArboryServer } from "../../../test/fake-arbory.js";
import {
  decideRemoteEdits,
  getEditPermissionsLockPath,
  getEditPermissionsPath,
  loadEditPermissions,
  loginWithToken,
  pairingIdOf,
  previewSync,
  reconcileDaemonOnce,
  runApply,
  saveLinksConfig,
  setAgentEditPermission,
  withEditPermissionsLock,
} from "./index.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");

const tmpDirs: string[] = [];
const servers: FakeArboryServer[] = [];

function makeTmp(prefix = "arbory-perm-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

async function makeFake(): Promise<FakeArboryServer> {
  const fake = await startFakeArbory();
  servers.push(fake);
  return fake;
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(
  args: string[],
  arboryHome: string,
  extraEnv?: Record<string, string>,
): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN_PATH, ...args], {
      env: {
        ...process.env,
        ...extraEnv,
        ARBORY_HOME: arboryHome,
        HOME: dirname(arboryHome),
      },
      timeout: 15_000,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

interface TwoAgentFixture {
  root: string;
  stateDir: string;
  arboryHome: string;
  wsAlpha: string;
  wsBeta: string;
  uidAlpha: string;
  uidBeta: string;
}

async function createTwoAgentFixture(root: string): Promise<TwoAgentFixture> {
  const stateDir = join(root, ".openclaw");
  const arboryHome = join(root, ".arbory");
  const wsAlpha = join(stateDir, "workspace-alpha");
  const wsBeta = join(stateDir, "workspace-beta");
  mkdirSync(wsAlpha, { recursive: true });
  mkdirSync(wsBeta, { recursive: true });
  mkdirSync(arboryHome, { recursive: true });

  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({
      agents: {
        entries: {
          alpha: { workspace: wsAlpha, identity: { name: "Alpha" } },
          beta: { workspace: wsBeta, identity: { name: "Beta" } },
        },
      },
    }),
  );

  writeFileSync(join(wsAlpha, "AGENTS.md"), "# Alpha\n");
  writeFileSync(join(wsAlpha, "SOUL.md"), "alpha-v1\n");
  writeFileSync(join(wsBeta, "AGENTS.md"), "# Beta\n");
  writeFileSync(join(wsBeta, "SOUL.md"), "beta-v1\n");

  const adapter = new OpenClawAdapter({
    stateDir,
    identityRegistry: new AgentIdentityRegistry(join(arboryHome, "identities.json")),
  });
  const agents = await adapter.discover({ homeDir: root });
  const alpha = agents.find((a) => a.runtime_agent_id === "alpha")!;
  const beta = agents.find((a) => a.runtime_agent_id === "beta")!;
  return { root, stateDir, arboryHome, wsAlpha, wsBeta, uidAlpha: alpha.agent_uid, uidBeta: beta.agent_uid };
}

async function acceptFixtureAgent(
  fake: FakeArboryServer,
  stateDir: string,
  arboryHome: string,
  homeDir: string,
): Promise<string> {
  const adapter = new OpenClawAdapter({
    stateDir,
    identityRegistry: new AgentIdentityRegistry(join(arboryHome, "identities.json")),
  });
  const agents = await adapter.discover({ homeDir });
  for (const a of agents) fake.acceptAgent(a.agent_uid);
  return agents[0]!.agent_uid;
}

function createSingleOpenClawFixture(root: string): { stateDir: string; ws: string; arboryHome: string } {
  const stateDir = join(root, ".openclaw");
  const ws = join(stateDir, "workspace");
  const arboryHome = join(root, ".arbory");
  mkdirSync(ws, { recursive: true });
  mkdirSync(arboryHome, { recursive: true });
  writeFileSync(join(ws, "AGENTS.md"), "# Main\n");
  writeFileSync(join(ws, "SOUL.md"), "main-v1\n");
  return { stateDir, ws, arboryHome };
}

function createOpenBotFixture(root: string): { openbotRoot: string; arboryHome: string; agentDir: string } {
  const openbotRoot = join(root, "OpenBot");
  const arboryHome = join(root, ".arbory");
  const agentDir = join(openbotRoot, "Agents", "agent-11111111-1111-1111-1111-111111111111");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(arboryHome, { recursive: true });
  writeFileSync(join(agentDir, "SOUL.md"), "# Bot soul\n");
  return { openbotRoot, arboryHome, agentDir };
}

function permissionsFile(arboryHome: string): string {
  return join(arboryHome, "edit-permissions.json");
}

function setLink(arboryHome: string, uid: string, runtimeAgentId: string, allowed: boolean): void {
  const now = new Date().toISOString();
  saveLinksConfig(
    {
      version: 1,
      links: {
        [uid]: {
          agent_uid: uid,
          runtime: "openclaw",
          runtime_agent_id: runtimeAgentId,
          remote_edits_allowed: allowed,
          linked_at: now,
          updated_at: now,
        },
      },
    },
    arboryHome,
  );
}

describe("per-agent edit permission", () => {
  it("opens only one agent when host remote edits are off, leaving the other closed", async () => {
    const root = makeTmp();
    const f = await createTwoAgentFixture(root);
    const fake = await makeFake();

    loginWithToken({
      server: fake.url,
      token: "ek_mach_perm_two",
      allowRemoteEdits: false,
      hostId: "host-two",
      arboryHome: f.arboryHome,
    });
    fake.acceptAgent(f.uidAlpha);
    fake.acceptAgent(f.uidBeta);

    // Initial sync uploads both agents.
    const pass1 = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(pass1).toHaveLength(2);

    const cloudBefore = readFileSync(join(f.arboryHome, "cloud.json"), "utf8");
    const linkRes = await runCli(["link", "alpha", "--state-dir", f.stateDir], f.arboryHome);
    expect(linkRes.exitCode, linkRes.stderr).toBe(0);
    const linksBefore = readFileSync(join(f.arboryHome, "links.json"), "utf8");

    // Allow edits for alpha only via real CLI binary.
    const allowRes = await runCli(["allow-edits", "alpha", "--state-dir", f.stateDir], f.arboryHome);
    expect(allowRes.exitCode, allowRes.stderr).toBe(0);
    expect(allowRes.stdout).toMatch(/alpha|allow/i);
    expect(allowRes.stdout).toMatch(/other/i);
    expect(allowRes.stdout).toContain("--off");

    // Does not touch cloud.json or links.json; writes edit-permissions.json mode 0600.
    expect(readFileSync(join(f.arboryHome, "cloud.json"), "utf8")).toBe(cloudBefore);
    expect(readFileSync(join(f.arboryHome, "links.json"), "utf8")).toBe(linksBefore);
    const permPath = permissionsFile(f.arboryHome);
    expect(existsSync(permPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(permPath).mode & 0o777).toBe(0o600);
    }

    // Remote edits arrive for both agents.
    fake.acceptText(f.uidAlpha, "SOUL.md", "alpha-v2\n");
    fake.acceptText(f.uidBeta, "SOUL.md", "beta-v2\n");

    const pass2 = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    const resAlpha = pass2.find((r) => r.agent_uid === f.uidAlpha)!;
    const resBeta = pass2.find((r) => r.agent_uid === f.uidBeta)!;

    expect(readFileSync(join(f.wsAlpha, "SOUL.md"), "utf8")).toBe("alpha-v2\n");
    expect(readFileSync(join(f.wsBeta, "SOUL.md"), "utf8")).toBe("beta-v1\n");
    expect(resAlpha.host_status_reported?.remote_edits_enabled).toBe(true);
    expect(resBeta.host_status_reported?.remote_edits_enabled).toBe(false);
    expect(resAlpha.remote_applied).toContain("SOUL.md");
    expect(resBeta.remote_applied).toEqual([]);

    // Re-running `arbory link` notes that edit-permissions.json decides.
    const relinkRes = await runCli(["link", "alpha", "--state-dir", f.stateDir], f.arboryHome);
    expect(relinkRes.exitCode, relinkRes.stderr).toBe(0);
    expect(relinkRes.stdout).toMatch(/allow-edits/);
  });

  it("closes an agent with --off even when host switch, link, and --allow-remote-edits are all on", async () => {
    const root = makeTmp();
    const { stateDir, ws, arboryHome } = createSingleOpenClawFixture(root);
    const fake = await makeFake();

    loginWithToken({
      server: fake.url,
      token: "ek_mach_perm_off",
      allowRemoteEdits: true,
      hostId: "host-off",
      arboryHome,
    });
    await acceptFixtureAgent(fake, stateDir, arboryHome, root);
    const init = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = init[0]!.agent_uid;
    setLink(arboryHome, uid, "main", true);

    const offRes = await runCli(["allow-edits", "main", "--off", "--state-dir", stateDir], arboryHome);
    expect(offRes.exitCode, offRes.stderr).toBe(0);
    expect(offRes.stdout).toMatch(/off|stop|not|closed/i);

    fake.acceptText(uid, "SOUL.md", "remote-should-not-land\n");

    const pass = await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      allowRemoteEdits: true,
      log: () => {},
      warn: () => {},
    });
    expect(readFileSync(join(ws, "SOUL.md"), "utf8")).toBe("main-v1\n");
    expect(pass[0]!.host_status_reported?.remote_edits_enabled).toBe(false);
    expect(pass[0]!.host_status_reported?.status).toBe("remote_edits_disabled");

    const preview = await previewSync({
      agentSelector: "main",
      stateDir,
      allowRemoteEdits: true,
      arboryHome,
    });
    expect(preview.remote_edits_enabled).toBe(false);

    // Preview (without --yes) stays possible while edits are off.
    const applyPreview = await runApply({ agentSelector: "main", stateDir, yes: false, arboryHome });
    expect(applyPreview.mode).toBe("preview");

    // Explicit `apply --yes` is refused when agent has an explicit --off entry, leaving disk unchanged.
    await expect(
      runApply({ agentSelector: "main", stateDir, yes: true, arboryHome }),
    ).rejects.toThrow(/off|allow-edits/i);
    expect(readFileSync(join(ws, "SOUL.md"), "utf8")).toBe("main-v1\n");
  });

  const matrix: Array<{
    hostOptIn: boolean;
    link: "none" | "true" | "false";
    entry: "none" | "true" | "false";
    expected: boolean;
  }> = [
    // No per-agent entry: exact old rule.
    { hostOptIn: false, link: "none", entry: "none", expected: false },
    { hostOptIn: false, link: "true", entry: "none", expected: false },
    { hostOptIn: false, link: "false", entry: "none", expected: false },
    { hostOptIn: true, link: "none", entry: "none", expected: true },
    { hostOptIn: true, link: "true", entry: "none", expected: true },
    { hostOptIn: true, link: "false", entry: "none", expected: false },
    // Explicit entry overrides host and link in both directions.
    { hostOptIn: false, link: "none", entry: "true", expected: true },
    { hostOptIn: false, link: "false", entry: "true", expected: true },
    { hostOptIn: true, link: "false", entry: "true", expected: true },
    { hostOptIn: true, link: "true", entry: "false", expected: false },
    { hostOptIn: true, link: "none", entry: "false", expected: false },
    { hostOptIn: false, link: "true", entry: "false", expected: false },
  ];

  it.each(matrix)(
    "matches across daemon, previewSync, and runApply (host=$hostOptIn link=$link entry=$entry -> $expected)",
    async ({ hostOptIn, link, entry, expected }) => {
      const root = makeTmp();
      const { stateDir, arboryHome } = createSingleOpenClawFixture(root);
      const fake = await makeFake();

      loginWithToken({
        server: fake.url,
        token: "ek_mach_matrix",
        allowRemoteEdits: hostOptIn,
        hostId: "host-matrix",
        arboryHome,
      });
      await acceptFixtureAgent(fake, stateDir, arboryHome, root);
      const init = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
      const uid = init[0]!.agent_uid;

      if (link !== "none") {
        setLink(arboryHome, uid, "main", link === "true");
      }
      if (entry !== "none") {
        writeFileSync(
          permissionsFile(arboryHome),
          JSON.stringify({
            version: 1,
            agents: {
              [uid]: {
                allowed: entry === "true",
                updated_at: new Date().toISOString(),
                ...(entry === "true" ? { pairing: pairingIdOf(fake.url, "ek_mach_matrix") } : {}),
              },
            },
          }),
          { mode: 0o600 },
        );
      }

      fake.acceptText(uid, "SOUL.md", "matrix-v2\n");

      const daemonPass = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
      const preview = await previewSync({ agentSelector: "main", stateDir, arboryHome });

      expect(daemonPass[0]!.host_status_reported?.remote_edits_enabled).toBe(expected);
      expect(preview.remote_edits_enabled).toBe(expected);

      if (entry === "false") {
        // Explicit agent_off refuses `apply --yes` and leaves disk unchanged.
        await expect(
          runApply({ agentSelector: "main", stateDir, yes: true, arboryHome }),
        ).rejects.toThrow(/off|allow-edits/i);
        expect(readFileSync(join(root, ".openclaw", "workspace", "SOUL.md"), "utf8")).toBe("main-v1\n");
      } else {
        const applyRes = await runApply({ agentSelector: "main", stateDir, yes: true, arboryHome });
        expect(applyRes.mode).toBe("applied");
        if (applyRes.mode === "applied") {
          expect(applyRes.host_status_reported?.remote_edits_enabled).toBe(expected);
        }
      }
    },
  );

  it.each([false, true])("refuses OpenBot for allow-edits (off=%s) and writes nothing", async (turnOff) => {
    const root = makeTmp();
    const { openbotRoot, arboryHome } = createOpenBotFixture(root);
    const args = ["allow-edits", "agent-11111111-1111-1111-1111-111111111111", "--openbot-root", openbotRoot];
    if (turnOff) args.push("--off");

    const res = await runCli(args, arboryHome);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr + res.stdout).toMatch(/openbot/i);
    expect(existsSync(permissionsFile(arboryHome))).toBe(false);
  });

  it.each([
    { label: "bad JSON", content: "{not json" },
    { label: "wrong shape (array)", content: "[]" },
    { label: "wrong version", content: JSON.stringify({ version: 2, agents: {} }) },
    {
      label: "non-boolean allowed",
      content: JSON.stringify({ version: 1, agents: { "agent-1": { allowed: "yes", updated_at: "2026-01-01T00:00:00Z" } } }),
    },
  ])("closes all agents when edit-permissions.json is damaged ($label) while backups keep running", async ({ content }) => {
    const root = makeTmp();
    const { stateDir, ws, arboryHome } = createSingleOpenClawFixture(root);
    const fake = await makeFake();

    loginWithToken({
      server: fake.url,
      token: "ek_mach_damaged",
      allowRemoteEdits: true,
      hostId: "host-damaged",
      arboryHome,
    });
    await acceptFixtureAgent(fake, stateDir, arboryHome, root);
    const init = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    const uid = init[0]!.agent_uid;

    writeFileSync(permissionsFile(arboryHome), content, { mode: 0o600 });

    // CLI refuses to overwrite the damaged file and names it.
    const cliRes = await runCli(["allow-edits", "main", "--state-dir", stateDir], arboryHome);
    expect(cliRes.exitCode).not.toBe(0);
    expect(cliRes.stderr + cliRes.stdout).toContain("edit-permissions.json");
    expect(readFileSync(permissionsFile(arboryHome), "utf8")).toBe(content);

    // Local backup still runs and remote edits are closed.
    writeFileSync(join(ws, "MEMORY.md"), "local backup still works\n");
    const warnings: string[] = [];
    const pass = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: (m) => warnings.push(m) });
    expect(pass[0]!.pushed_snapshot_id).toBeTruthy();
    expect(pass[0]!.host_status_reported?.remote_edits_enabled).toBe(false);
    expect(warnings.join("\n")).toMatch(/edit-permissions\.json|permission/i);

    // A later remote edit does not land while the file is damaged, and `apply --yes` is refused.
    fake.acceptText(uid, "SOUL.md", "must-not-land\n");
    const pass2 = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(readFileSync(join(ws, "SOUL.md"), "utf8")).toBe("main-v1\n");
    expect(pass2[0]!.host_status_reported?.remote_edits_enabled).toBe(false);

    await expect(
      runApply({ agentSelector: "main", stateDir, yes: true, arboryHome }),
    ).rejects.toThrow(/edit-permissions\.json/i);
    expect(readFileSync(join(ws, "SOUL.md"), "utf8")).toBe("main-v1\n");
  });

  it("drops allowed:true on new token or server in loginWithToken, keeps allowed:false, and preserves all for same pairing", () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    mkdirSync(arboryHome, { recursive: true });
    const now = new Date().toISOString();

    // First pairing (no previous cloud.json): drops pre-existing allowed:true, keeps allowed:false.
    writeFileSync(
      permissionsFile(arboryHome),
      JSON.stringify({
        version: 1,
        agents: {
          "agent-on": { allowed: true, updated_at: now },
          "agent-off": { allowed: false, updated_at: now },
        },
      }),
      { mode: 0o600 },
    );

    const first = loginWithToken({ server: "https://one.example.test", token: "tok-1", arboryHome });
    expect((first as { closed_agents?: number }).closed_agents).toBe(1);
    let saved = JSON.parse(readFileSync(permissionsFile(arboryHome), "utf8")) as {
      agents: Record<string, { allowed: boolean }>;
    };
    expect(saved.agents["agent-on"]).toBeUndefined();
    expect(saved.agents["agent-off"]?.allowed).toBe(false);

    // Re-add an allowed:true entry and re-login with the EXACT same server + token -> kept.
    saved.agents["agent-on"] = { allowed: true, updated_at: now };
    writeFileSync(permissionsFile(arboryHome), JSON.stringify({ version: 1, agents: saved.agents }), { mode: 0o600 });

    const same = loginWithToken({ server: "https://one.example.test", token: "tok-1", arboryHome });
    expect((same as { closed_agents?: number }).closed_agents ?? 0).toBe(0);
    saved = JSON.parse(readFileSync(permissionsFile(arboryHome), "utf8"));
    expect(saved.agents["agent-on"]?.allowed).toBe(true);
    expect(saved.agents["agent-off"]?.allowed).toBe(false);

    // Different token -> drops allowed:true, keeps allowed:false.
    const diffToken = loginWithToken({ server: "https://one.example.test", token: "tok-2", arboryHome });
    expect((diffToken as { closed_agents?: number }).closed_agents).toBe(1);
    saved = JSON.parse(readFileSync(permissionsFile(arboryHome), "utf8"));
    expect(saved.agents["agent-on"]).toBeUndefined();
    expect(saved.agents["agent-off"]?.allowed).toBe(false);

    // Re-add allowed:true and change server -> drops allowed:true, keeps allowed:false.
    saved.agents["agent-on"] = { allowed: true, updated_at: now };
    writeFileSync(permissionsFile(arboryHome), JSON.stringify({ version: 1, agents: saved.agents }), { mode: 0o600 });

    const diffServer = loginWithToken({ server: "https://two.example.test", token: "tok-2", arboryHome });
    expect((diffServer as { closed_agents?: number }).closed_agents).toBe(1);
    saved = JSON.parse(readFileSync(permissionsFile(arboryHome), "utf8"));
    expect(saved.agents["agent-on"]).toBeUndefined();
    expect(saved.agents["agent-off"]?.allowed).toBe(false);

    // Damaged edit-permissions.json with the SAME pairing stays where it is.
    writeFileSync(permissionsFile(arboryHome), "{broken", { mode: 0o600 });
    loginWithToken({ server: "https://two.example.test", token: "tok-2", arboryHome });
    expect(readFileSync(permissionsFile(arboryHome), "utf8")).toBe("{broken");
    expect(readdirSync(arboryHome).filter((n) => n.startsWith("edit-permissions.json.damaged-"))).toEqual([]);

    // Damaged edit-permissions.json on a NEW pairing is renamed to edit-permissions.json.damaged-*.
    loginWithToken({ server: "https://three.example.test", token: "tok-3", arboryHome });
    expect(existsSync(permissionsFile(arboryHome))).toBe(false);
    const damagedBackups = readdirSync(arboryHome).filter((n) => n.startsWith("edit-permissions.json.damaged-"));
    expect(damagedBackups).toHaveLength(1);
    expect(readFileSync(join(arboryHome, damagedBackups[0]!), "utf8")).toBe("{broken");

    // Damaged previous cloud.json counts as a new pairing (drops allowed:true, keeps allowed:false) and login works.
    writeFileSync(join(arboryHome, "cloud.json"), "{corrupt-cloud", { mode: 0o600 });
    writeFileSync(
      permissionsFile(arboryHome),
      JSON.stringify({
        version: 1,
        agents: {
          "agent-on": { allowed: true, updated_at: now },
          "agent-off": { allowed: false, updated_at: now },
        },
      }),
      { mode: 0o600 },
    );
    const afterCorruptCloud = loginWithToken({ server: "https://four.example.test", token: "tok-4", arboryHome });
    expect((afterCorruptCloud as { closed_agents?: number }).closed_agents).toBe(1);
    saved = JSON.parse(readFileSync(permissionsFile(arboryHome), "utf8"));
    expect(saved.agents["agent-on"]).toBeUndefined();
    expect(saved.agents["agent-off"]?.allowed).toBe(false);
  });

  it("re-reads edit-permissions.json per agent so --off during a pass blocks the second agent in that same pass", async () => {
    const root = makeTmp();
    const f = await createTwoAgentFixture(root);
    const fake = await makeFake();

    loginWithToken({
      server: fake.url,
      token: "ek_mach_perm_midpass",
      allowRemoteEdits: false,
      hostId: "host-midpass",
      arboryHome: f.arboryHome,
    });
    fake.acceptAgent(f.uidAlpha);
    fake.acceptAgent(f.uidBeta);

    await setAgentEditPermission({
      agentSelector: "alpha",
      allowed: true,
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
    });
    await setAgentEditPermission({
      agentSelector: "beta",
      allowed: true,
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
    });

    const pass1 = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(pass1).toHaveLength(2);
    const firstUid = pass1[0]!.agent_uid;
    const secondUid = pass1[1]!.agent_uid;
    const secondSelector = secondUid === f.uidAlpha ? "alpha" : "beta";
    const firstWs = firstUid === f.uidAlpha ? f.wsAlpha : f.wsBeta;
    const secondWs = secondUid === f.uidAlpha ? f.wsAlpha : f.wsBeta;
    const secondOrig = readFileSync(join(secondWs, "SOUL.md"), "utf8");

    fake.acceptText(firstUid, "SOUL.md", "first-updated\n");
    fake.acceptText(secondUid, "SOUL.md", "second-must-not-land\n");

    let turnedOff = false;
    fake.setOnLatestRequest(async (uid) => {
      if (uid === firstUid && !turnedOff) {
        turnedOff = true;
        await setAgentEditPermission({
          agentSelector: secondSelector,
          allowed: false,
          stateDir: f.stateDir,
          arboryHome: f.arboryHome,
        });
      }
    });

    const pass2 = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(turnedOff).toBe(true);
    expect(readFileSync(join(firstWs, "SOUL.md"), "utf8")).toBe("first-updated\n");
    expect(readFileSync(join(secondWs, "SOUL.md"), "utf8")).toBe(secondOrig);
    const resFirst = pass2.find((r) => r.agent_uid === firstUid)!;
    const resSecond = pass2.find((r) => r.agent_uid === secondUid)!;
    expect(resFirst.host_status_reported?.remote_edits_enabled).toBe(true);
    expect(resSecond.host_status_reported?.remote_edits_enabled).toBe(false);
  });

  it("serializes two concurrent CLI processes (allow-edits alpha --off and allow-edits beta) without losing --off", async () => {
    const f = await createTwoAgentFixture(makeTmp());
    const permPath = getEditPermissionsPath(f.arboryHome);
    const lockPath = getEditPermissionsLockPath(f.arboryHome);
    const token = "ek_mach_concurrent_lock";
    const server = "https://lock.example.test";
    loginWithToken({ server, token, allowRemoteEdits: false, arboryHome: f.arboryHome });
    const pairing = pairingIdOf(server, token);

    for (let i = 0; i < 10; i++) {
      writeFileSync(
        permPath,
        JSON.stringify({
          version: 1,
          agents: { [f.uidAlpha]: { allowed: true, updated_at: "2026-01-01T00:00:00.000Z", pairing } },
        }),
        { mode: 0o600 },
      );

      const [resOff, resOn] = await Promise.all([
        runCli(["allow-edits", "alpha", "--off", "--state-dir", f.stateDir], f.arboryHome),
        runCli(["allow-edits", "beta", "--state-dir", f.stateDir], f.arboryHome),
      ]);
      expect(resOff.exitCode, resOff.stderr).toBe(0);
      expect(resOn.exitCode, resOn.stderr).toBe(0);

      const saved = JSON.parse(readFileSync(permPath, "utf8")) as {
        agents: Record<string, { allowed: boolean; pairing?: string }>;
      };
      expect(saved.agents[f.uidAlpha]?.allowed).toBe(false);
      expect(saved.agents[f.uidBeta]?.allowed).toBe(true);
      expect(saved.agents[f.uidBeta]?.pairing).toBe(pairing);
      expect(existsSync(lockPath)).toBe(false);
    }
  });

  it("fails closed when edit-permissions.lock is held, leaves files intact, and succeeds once removed", async () => {
    const f = await createTwoAgentFixture(makeTmp());
    const permPath = getEditPermissionsPath(f.arboryHome);
    const lockPath = getEditPermissionsLockPath(f.arboryHome);
    const initial = JSON.stringify({
      version: 1,
      agents: { [f.uidAlpha]: { allowed: true, updated_at: "2026-01-01T00:00:00.000Z" } },
    });
    writeFileSync(permPath, initial, { mode: 0o600 });
    writeFileSync(lockPath, "99999", { mode: 0o600 });

    await expect(
      setAgentEditPermission({
        agentSelector: "alpha",
        allowed: false,
        stateDir: f.stateDir,
        arboryHome: f.arboryHome,
        lockWaitMs: 80,
      }),
    ).rejects.toThrow(lockPath);
    expect(readFileSync(permPath, "utf8")).toBe(initial);
    expect(existsSync(lockPath)).toBe(true);

    rmSync(lockPath);
    await setAgentEditPermission({
      agentSelector: "alpha",
      allowed: false,
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      lockWaitMs: 80,
    });
    const updated = JSON.parse(readFileSync(permPath, "utf8")) as {
      agents: Record<string, { allowed: boolean }>;
    };
    expect(updated.agents[f.uidAlpha]?.allowed).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("loginWithToken fails closed when edit-permissions.lock is held and leaves cloud.json and edit-permissions.json unchanged", async () => {
    const f = await createTwoAgentFixture(makeTmp());
    const cloudPath = join(f.arboryHome, "cloud.json");
    const permPath = getEditPermissionsPath(f.arboryHome);
    const lockPath = getEditPermissionsLockPath(f.arboryHome);
    const initialCloud = JSON.stringify({
      server_url: "https://old.example",
      machine_token: "old-tok",
      host_id: "h1",
      allow_remote_edits: false,
    });
    const initialPerm = JSON.stringify({
      version: 1,
      agents: { [f.uidAlpha]: { allowed: true, updated_at: "2026-01-01T00:00:00.000Z" } },
    });
    writeFileSync(cloudPath, initialCloud, { mode: 0o600 });
    writeFileSync(permPath, initialPerm, { mode: 0o600 });
    writeFileSync(lockPath, "99999", { mode: 0o600 });

    expect(() =>
      loginWithToken({
        server: "https://new.example",
        token: "new-tok",
        arboryHome: f.arboryHome,
        lockWaitMs: 80,
      }),
    ).toThrow(lockPath);
    expect(readFileSync(cloudPath, "utf8")).toBe(initialCloud);
    expect(readFileSync(permPath, "utf8")).toBe(initialPerm);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("removes edit-permissions.lock when edit-permissions.json is damaged or write fails", async () => {
    const f = await createTwoAgentFixture(makeTmp());
    const permPath = getEditPermissionsPath(f.arboryHome);
    const lockPath = getEditPermissionsLockPath(f.arboryHome);
    loginWithToken({ server: "https://damaged.example.test", token: "tok-damaged", arboryHome: f.arboryHome });
    writeFileSync(permPath, "{damaged", { mode: 0o600 });

    await expect(
      setAgentEditPermission({
        agentSelector: "alpha",
        allowed: true,
        stateDir: f.stateDir,
        arboryHome: f.arboryHome,
        lockWaitMs: 80,
      }),
    ).rejects.toThrow(/damaged|unreadable/i);
    expect(existsSync(lockPath)).toBe(false);

    // Also verify the lock is released when the callback itself throws (e.g. write failure).
    expect(() =>
      withEditPermissionsLock(
        f.arboryHome,
        () => {
          throw new Error("simulated write failure");
        },
        80,
      ),
    ).toThrow("simulated write failure");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("decideRemoteEdits table enforces pairing binding on allowed:true entries", () => {
    const agent = { runtime: "openclaw" as const, agent_uid: "u1" };
    const pA = pairingIdOf("https://a.example", "tok-a");
    const pB = pairingIdOf("https://b.example", "tok-b");
    const perms = (entry: { allowed: boolean; pairing?: string }) => ({
      readable: true as const,
      agents: new Map([["u1", entry]]),
    });

    // on + same pairing -> allowed
    expect(decideRemoteEdits({ agent, hostOptedIn: false, permissions: perms({ allowed: true, pairing: pA }), pairingId: pA })).toEqual({
      allowed: true,
      reason: "agent_on",
    });
    // on + other pairing (host off) -> treated as no entry -> host_off
    expect(decideRemoteEdits({ agent, hostOptedIn: false, permissions: perms({ allowed: true, pairing: pB }), pairingId: pA })).toEqual({
      allowed: false,
      reason: "host_off",
    });
    // on + other pairing (host on) -> treated as no entry -> host_on_no_link
    expect(decideRemoteEdits({ agent, hostOptedIn: true, permissions: perms({ allowed: true, pairing: pB }), pairingId: pA })).toEqual({
      allowed: true,
      reason: "host_on_no_link",
    });
    // on without pairing -> treated as no entry
    expect(decideRemoteEdits({ agent, hostOptedIn: false, permissions: perms({ allowed: true }), pairingId: pA })).toEqual({
      allowed: false,
      reason: "host_off",
    });
    // off with any pairing or null -> always closed
    expect(decideRemoteEdits({ agent, hostOptedIn: true, permissions: perms({ allowed: false, pairing: pB }), pairingId: pA })).toEqual({
      allowed: false,
      reason: "agent_off",
    });
    expect(decideRemoteEdits({ agent, hostOptedIn: true, permissions: perms({ allowed: false }), pairingId: null })).toEqual({
      allowed: false,
      reason: "agent_off",
    });
    // on + pairingId null -> treated as no entry
    expect(decideRemoteEdits({ agent, hostOptedIn: false, permissions: perms({ allowed: true, pairing: pA }), pairingId: null })).toEqual({
      allowed: false,
      reason: "host_off",
    });
  });

  it("rejects allow-edits without a pairing (no file), allows --off without a pairing, normalizes trailing slash, and never stores raw token", async () => {
    const root = makeTmp();
    const { stateDir, arboryHome } = createSingleOpenClawFixture(root);

    const noPairOn = await runCli(["allow-edits", "main", "--state-dir", stateDir], arboryHome);
    expect(noPairOn.exitCode).not.toBe(0);
    expect(noPairOn.stderr + noPairOn.stdout).toMatch(/login/i);
    expect(existsSync(permissionsFile(arboryHome))).toBe(false);

    const noPairOff = await runCli(["allow-edits", "main", "--off", "--state-dir", stateDir], arboryHome);
    expect(noPairOff.exitCode, noPairOff.stderr).toBe(0);
    expect(existsSync(permissionsFile(arboryHome))).toBe(true);

    const rawToken = "ek_secret_token_must_not_appear_in_perms";
    expect(pairingIdOf("https://api.example.test", rawToken)).toBe(pairingIdOf("https://api.example.test///", rawToken));

    loginWithToken({ server: "https://api.example.test/", token: rawToken, arboryHome });
    await setAgentEditPermission({ agentSelector: "main", allowed: true, stateDir, arboryHome });
    const rawPerms = readFileSync(permissionsFile(arboryHome), "utf8");
    expect(rawPerms).not.toContain(rawToken);
    expect(rawPerms).toContain(pairingIdOf("https://api.example.test", rawToken));

    // Invalid pairing field makes edit-permissions.json unreadable.
    writeFileSync(
      permissionsFile(arboryHome),
      JSON.stringify({ version: 1, agents: { u1: { allowed: true, updated_at: "", pairing: "not-64-hex" } } }),
      { mode: 0o600 },
    );
    expect(loadEditPermissions(arboryHome).readable).toBe(false);
  });
});
