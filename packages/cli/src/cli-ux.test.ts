import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DENIED_PAIRING_CODE_MESSAGE,
  EXPIRED_PAIRING_CODE_MESSAGE,
  loginWithDeviceFlow,
  loginWithToken,
  previewSync,
  type SyncDryRunPreview,
} from "./index.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");

const tmpDirs: string[] = [];
const openServers: Server[] = [];

function makeTmp(prefix = "arbory-cli-ux-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function buildFakeAwsKey(): string {
  return ["AKIA", "Z7X9M4K2P8Q3R6T5"].join("");
}

function buildFakeAnthropicKey(): string {
  return ["sk-ant-", "api03-", "9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj5kLm"].join("");
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((res) => srv.close(() => res()));
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function runCli(
  args: string[],
  envOverrides: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN_PATH, ...args], {
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: "",
        OPENCLAW_WORKSPACE_DIR: "",
        OPENCLAW_CONFIG_PATH: "",
        OPENCLAW_PROFILE: "",
        OPENBOT_HOME: "",
        BUZZ_HOME: "",
        ...envOverrides,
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

function createWorkspace(root: string): {
  homeDir: string;
  stateDir: string;
  workspaceDir: string;
  arboryHome: string;
} {
  const homeDir = join(root, "home");
  const stateDir = join(homeDir, ".openclaw");
  const workspaceDir = join(stateDir, "workspace");
  const arboryHome = join(root, "arbory-home");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(arboryHome, { recursive: true });
  writeFileSync(join(workspaceDir, "AGENTS.md"), "# Rules\nStay helpful.\n");
  writeFileSync(join(workspaceDir, "SOUL.md"), "# Soul\nCalm.\n");
  return { homeDir, stateDir, workspaceDir, arboryHome };
}

describe("CLI UX, dry-run, and failure messages", () => {
  it("prints clear no-agent, OpenBot/Buzz detected, unknown-selector, and not-logged-in messages", async () => {
    const root = makeTmp();
    const homeDir = join(root, "empty-home");
    const arboryHome = join(root, "arbory");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(arboryHome, { recursive: true });

    // 1. Empty HOME -> discover exits 0 and prints state dir + --state-dir + OpenClaw-only note on stderr
    const emptyDiscover = await runCli(["discover"], { HOME: homeDir, ARBORY_HOME: arboryHome });
    expect(emptyDiscover.exitCode).toBe(0);
    expect(emptyDiscover.stderr).toContain(join(homeDir, ".openclaw"));
    expect(emptyDiscover.stderr).toContain("--state-dir");
    expect(emptyDiscover.stderr).toContain("OPENCLAW_STATE_DIR");
    expect(emptyDiscover.stderr).toContain("OpenClaw");

    // 2. OpenBot in ~/OpenBot/Agents/agent-<uuid> IS now discovered as a live runtime
    const openbotAgentDir = join(homeDir, "OpenBot", "Agents", "agent-12345678-1111-4222-8333-444455556666");
    mkdirSync(openbotAgentDir, { recursive: true });
    const openbotDiscover = await runCli(["discover"], { HOME: homeDir, ARBORY_HOME: arboryHome });
    expect(openbotDiscover.exitCode).toBe(0);
    expect(openbotDiscover.stdout).toContain("OpenBot agent 12345678");
    expect(openbotDiscover.stdout).toContain("openbot:agent-12345678-1111-4222-8333-444455556666");
    expect(openbotDiscover.stdout).toContain(openbotAgentDir);

    // 3. Buzz detected when no OpenClaw/OpenBot agents exist -> prints Buzz path + export syntax
    rmSync(join(homeDir, "OpenBot"), { recursive: true, force: true });
    const buzzDir = join(homeDir, ".buzz");
    mkdirSync(buzzDir, { recursive: true });
    const buzzDiscover = await runCli(["discover"], { HOME: homeDir, ARBORY_HOME: arboryHome });
    expect(buzzDiscover.exitCode).toBe(0);
    expect(buzzDiscover.stderr).toContain(`Found a Buzz installation at ${buzzDir}`);
    // `arbory` is not on the PATH here, so the command is the one that started the CLI.
    expect(buzzDiscover.stderr).toContain(`${CLI_BIN_PATH} export --from buzz --source ${buzzDir}`);

    // 4. Unknown selector when OpenClaw agent exists lists discovered agent IDs
    const ws = join(homeDir, ".openclaw", "workspace");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Agent\n");

    const unknownLink = await runCli(["link", "nonexistent"], { HOME: homeDir, ARBORY_HOME: arboryHome });
    expect(unknownLink.exitCode).toBe(1);
    expect(unknownLink.stderr).toContain("nonexistent");
    expect(unknownLink.stderr).toContain("main");

    const notLoggedInSync = await runCli(["sync", "main"], { HOME: homeDir, ARBORY_HOME: arboryHome });
    expect(notLoggedInSync.exitCode).toBe(1);
    expect(notLoggedInSync.stderr).toContain("Not logged into Arbory Cloud");
    expect(notLoggedInSync.stderr).toContain(`${CLI_BIN_PATH} login --server https://api.arbory.sh --device`);
  });

  it("supports sync --dry-run (human and --json) without login/network, holds back secrets without printing values, and writes nothing outside tmpdir", async () => {
    const root = makeTmp();
    const { homeDir, stateDir, workspaceDir, arboryHome } = createWorkspace(root);
    const fakeAws = buildFakeAwsKey();
    writeFileSync(join(workspaceDir, "MEMORY.md"), `# Notes\nAWS_ACCESS_KEY_ID=${fakeAws}\n`);
    writeFileSync(join(workspaceDir, ".arboryignore"), "SOUL.md\n");

    // Ensure ARBORY_HOME has no cloud.json, no identities.json, nothing
    expect(readdirSync(arboryHome)).toEqual([]);

    // 1. Human-readable dry-run
    const dryHuman = await runCli(["sync", "main", "--dry-run"], { HOME: homeDir, ARBORY_HOME: arboryHome });
    expect(dryHuman.exitCode, dryHuman.stderr).toBe(0);
    expect(dryHuman.stdout).toContain("main");
    expect(dryHuman.stdout).toContain(workspaceDir);
    expect(dryHuman.stdout).toContain("AGENTS.md");
    expect(dryHuman.stdout).toContain("Total size:");
    expect(dryHuman.stdout).toContain("Excluded by ignore rules: 1");
    expect(dryHuman.stdout).toContain("Remote edits: off");
    expect(dryHuman.stdout).toContain("MEMORY.md:2");
    expect(dryHuman.stdout).toContain("aws-access-key-id");
    expect(dryHuman.stdout).not.toContain(fakeAws);
    expect(dryHuman.stderr).not.toContain(fakeAws);

    // Must write nothing to ARBORY_HOME
    expect(readdirSync(arboryHome)).toEqual([]);

    // 2. JSON dry-run
    const dryJson = await runCli(["sync", "main", "--dry-run", "--json"], {
      HOME: homeDir,
      ARBORY_HOME: arboryHome,
    });
    expect(dryJson.exitCode, dryJson.stderr).toBe(0);
    const parsed = JSON.parse(dryJson.stdout) as SyncDryRunPreview;
    expect(parsed.dry_run).toBe(true);
    expect(parsed.agent.runtime_agent_id).toBe("main");
    expect(parsed.agent.workspace_path).toBe(workspaceDir);
    expect(parsed.files.map((f) => f.runtime_path)).toEqual(["AGENTS.md"]);
    expect(parsed.total_files).toBe(1);
    expect(parsed.total_bytes).toBeGreaterThan(0);
    expect(parsed.excluded_by_ignore_count).toBe(1);
    expect(parsed.excluded_by_ignore_paths).toEqual(["SOUL.md"]);
    expect(parsed.remote_edits_enabled).toBe(false);
    expect(parsed.held_back).toHaveLength(1);
    expect(parsed.held_back[0]!.path).toBe("MEMORY.md");
    expect(parsed.held_back[0]!.findings[0]!.line).toBe(2);
    expect(parsed.held_back[0]!.findings[0]!.rule_id).toBe("aws-access-key-id");
    expect(dryJson.stdout).not.toContain(fakeAws);
    expect(readdirSync(arboryHome)).toEqual([]);

    // Direct call also verifies stateDir override
    const direct = await previewSync({ agentSelector: "main", stateDir, arboryHome });
    expect(direct.total_files).toBe(1);
    expect(existsSync(join(arboryHome, "identities.json"))).toBe(false);
  });

  it("prints verification_uri_complete, user_code, expiry minutes, and clear expired/denied/unreachable login messages", async () => {
    const root = makeTmp();
    const { homeDir, arboryHome } = createWorkspace(root);

    let pollMode: "approve" | "expired" | "denied" = "approve";
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "POST" && url.pathname === "/api/v1/auth/device/start") {
        send(200, {
          device_code: "dev-123",
          user_code: "ABCD-5678",
          verification_uri: "https://api.arbory.sh/device",
          verification_uri_complete: "https://api.arbory.sh/device?code=ABCD-5678",
          expires_in: 600,
          interval: 0,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/auth/device/poll") {
        if (pollMode === "expired") {
          send(400, { error: "expired_token" });
          return;
        }
        if (pollMode === "denied") {
          send(200, { status: "denied" });
          return;
        }
        send(200, { status: "approved", machine_token: "ek_mach_ux_test" });
        return;
      }
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("<html><body>Not Arbory</body></html>");
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    openServers.push(server);
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Prints verification_uri_complete, user_code, and 10 minutes expiry
    const okLogin = await runCli(["login", "--server", baseUrl, "--device"], {
      HOME: homeDir,
      ARBORY_HOME: arboryHome,
    });
    expect(okLogin.exitCode, okLogin.stderr).toBe(0);
    expect(okLogin.stdout).toContain("https://api.arbory.sh/device?code=ABCD-5678");
    expect(okLogin.stdout).toContain("ABCD-5678");
    expect(okLogin.stdout).toContain("10 minutes");

    // 2. Expired from poll
    pollMode = "expired";
    await expect(
      loginWithDeviceFlow({ server: baseUrl, arboryHome, pollIntervalMs: 5 }),
    ).rejects.toThrow(EXPIRED_PAIRING_CODE_MESSAGE);

    // 3. Denied from poll
    pollMode = "denied";
    await expect(
      loginWithDeviceFlow({ server: baseUrl, arboryHome, pollIntervalMs: 5 }),
    ).rejects.toThrow(DENIED_PAIRING_CODE_MESSAGE);

    // 4. Non-Arbory URL (404 HTML at /wrong-prefix)
    await expect(
      loginWithDeviceFlow({ server: `${baseUrl}/wrong-prefix`, arboryHome }),
    ).rejects.toThrow(/--server https:\/\/api\.arbory\.sh/);

    // 5. Unreachable server names URL + network error + --server https://api.arbory.sh
    const closedSrv = createServer();
    await new Promise<void>((r) => closedSrv.listen(0, "127.0.0.1", () => r()));
    const deadPort = (closedSrv.address() as { port: number }).port;
    await new Promise<void>((r) => closedSrv.close(() => r()));
    const deadUrl = `http://127.0.0.1:${deadPort}`;

    const unreachable = await runCli(["login", "--server", deadUrl, "--device"], {
      HOME: homeDir,
      ARBORY_HOME: arboryHome,
    });
    expect(unreachable.exitCode).toBe(1);
    expect(unreachable.stderr).toContain(deadUrl);
    expect(unreachable.stderr).toContain("https://api.arbory.sh");
  });

  it("prints what was held back, its path and what to do at end of sync when secret is found (exit 0)", async () => {
    const root = makeTmp();
    const { homeDir, workspaceDir, arboryHome } = createWorkspace(root);
    const fakeSecret = buildFakeAnthropicKey();
    writeFileSync(join(workspaceDir, "USER.md"), `# User\nkey=${fakeSecret}\n`);

    const blobs = new Map<string, Buffer>();
    const decisions = new Map<string, "accepted" | "pending" | "declined">();
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      const raw = Buffer.concat(chunks);
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "POST" && url.pathname === "/api/v1/machine/scan") {
        const payload = JSON.parse(raw.toString("utf8")) as { agents: Array<{ agent_uid: string }> };
        const discoveries = (payload.agents ?? []).map((a) => {
          decisions.set(a.agent_uid, "accepted");
          return { agent_uid: a.agent_uid, decision: "accepted", sync_state: "none" };
        });
        send(200, { discoveries, web_url: "http://127.0.0.1" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/machine/decisions") {
        send(200, {
          decisions: [...decisions.entries()].map(([agent_uid, decision]) => ({
            agent_uid,
            decision,
            decided_at: new Date().toISOString(),
          })),
        });
        return;
      }
      if (req.method === "POST" && /^\/api\/v1\/machine\/discoveries\/[^/]+\/state$/.test(url.pathname)) {
        send(200, { ok: true });
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/latest")) {
        send(404, { error: "not found" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/sync/blobs/check") {
        const { digests } = JSON.parse(raw.toString("utf8")) as { digests: string[] };
        send(200, { missing: digests.filter((d) => !blobs.has(d)) });
        return;
      }
      const putBlob = /^\/api\/v1\/sync\/blobs\/([0-9a-f]{64})$/.exec(url.pathname);
      if (req.method === "PUT" && putBlob) {
        blobs.set(putBlob[1]!, raw);
        send(201, { stored: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/sync/snapshots") {
        const payload = JSON.parse(raw.toString("utf8")) as { manifest: { snapshot_id: string } };
        send(201, { snapshot_id: payload.manifest.snapshot_id });
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/host-status")) {
        send(200, { ok: true });
        return;
      }
      send(404, { error: "unhandled" });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    openServers.push(server);
    const addr = server.address() as { port: number };
    loginWithToken({ server: `http://127.0.0.1:${addr.port}`, token: "ek_mach_sync_warn", arboryHome });

    const syncRes = await runCli(["sync", "main"], { HOME: homeDir, ARBORY_HOME: arboryHome });
    expect(syncRes.exitCode, syncRes.stderr).toBe(0);
    expect(syncRes.stdout).toContain("Uploaded a new version of ");
    expect(syncRes.stderr).toContain("1 file of main was not uploaded, because it may contain a secret");
    expect(syncRes.stderr).toContain("The rest was added.");
    expect(syncRes.stderr).not.toContain("run the command again");
    expect(syncRes.stderr).toContain("USER.md");
    expect(syncRes.stderr).toContain(".arboryignore");
    expect(syncRes.stderr).not.toContain("allowlist hash");
    expect(syncRes.stderr).not.toContain(fakeSecret);
    expect(syncRes.stdout).not.toContain(fakeSecret);
  });
});
