import { buildBundle, encodeBundleZip, LocalSnapshotStore, type CollectionResult } from "@arbory/core";
import { execFile } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { formatSkippedSummary, printableName } from "./scan-protocol.js";
import { loginWithToken } from "./index.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");
const BIN_SOURCE_PATH = resolve(__dirname, "bin.ts");

// Any raw C0 (except \n, \t), DEL, C1, bidi, or U+2028/U+2029.
const RAW_UNSAFE_EXCEPT_NL_TAB_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;
// Any raw DEL, C1, bidi, or U+2028/U+2029 (allowed inside JSON text: none).
const RAW_JSON_UNSAFE_RE = /[\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;

const FORGED_LINE = "FORGED_STATUS: OK";
const HOSTILE_NAME = `Atlas \u001B[31mred\u001B[0m \u001B]0;evil\u0007 \u202Ebidi \u009B2J \u007F\n${FORGED_LINE}`;

function fakeSplitToken(): string {
  return ["sk-ant-ap", "\u001B[0m", "i03-9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"].join("");
}

const tmpDirs: string[] = [];
const openServers: Server[] = [];

function makeTmp(prefix = "arbory-display-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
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
        OPENBOT_AGENTS_ROOT: "",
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

function createHostileOpenClaw(root: string, displayName = HOSTILE_NAME): {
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
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({
      agents: {
        list: [{ id: "alpha", workspace: workspaceDir, name: displayName }],
      },
    }),
  );
  return { homeDir, stateDir, workspaceDir, arboryHome };
}

function expectNoRawUnsafeAndNoForgedLine(stdout: string, stderr: string): void {
  const combined = `${stdout}\n${stderr}`;
  expect(combined).not.toMatch(RAW_UNSAFE_EXCEPT_NL_TAB_RE);
  const lines = combined.split("\n");
  expect(lines).not.toContain(FORGED_LINE);
}

describe("CLI safe output, warnings, and skipped summary", () => {
  it("keeps console.* in bin.ts strictly inside the output helper functions", () => {
    const src = readFileSync(BIN_SOURCE_PATH, "utf8");
    const lines = src.split("\n");
    const hits = lines
      .map((line, i) => ({ line, num: i + 1 }))
      .filter(({ line }) => /\bconsole\./.test(line));
    // Expect only the 5 helper calls: out, outBlock, err, errBlock, warn.
    expect(hits).toHaveLength(5);
    for (const hit of hits) {
      expect(hit.line).toMatch(/console\.(log|error|warn)\(display(Line|Block)\(/);
    }
  });

  it("sanitizes hostile agent names, selectors, and forged lines in discover, inspect, and errors", async () => {
    const root = makeTmp();
    const { homeDir, stateDir, arboryHome } = createHostileOpenClaw(root);
    const env = { HOME: homeDir, ARBORY_HOME: arboryHome };

    const disc = await runCli(["discover", "--state-dir", stateDir, "--no-openbot-connection"], env);
    expect(disc.exitCode).toBe(0);
    expectNoRawUnsafeAndNoForgedLine(disc.stdout, disc.stderr);
    expect(disc.stdout).toContain("\\u001B[31m");
    expect(disc.stdout).toContain("\\u202E");
    expect(disc.stdout).toContain("\\u009B");
    expect(disc.stdout).toContain("\\u007F");

    const insp = await runCli(["inspect", "alpha", "--state-dir", stateDir], env);
    expect(insp.exitCode).toBe(0);
    expectNoRawUnsafeAndNoForgedLine(insp.stdout, insp.stderr);

    const badSel = await runCli(["inspect", HOSTILE_NAME, "--state-dir", stateDir], env);
    expect(badSel.exitCode).toBe(1);
    expectNoRawUnsafeAndNoForgedLine(badSel.stdout, badSel.stderr);
    expect(badSel.stderr).toContain("\\u001B[31m");
  });

  it("sanitizes hostile mock server error replies and redacts tokens split by controls in apply", async () => {
    const root = makeTmp();
    const { homeDir, stateDir, arboryHome } = createHostileOpenClaw(root);
    const env = { HOME: homeDir, ARBORY_HOME: arboryHome };

    const server = createServer((req, res) => {
      if (req.url?.endsWith("/latest")) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(`boom \u001B[31mred\u001B[0m \u202E \u009B2J \u007F ${fakeSplitToken()}\n${FORGED_LINE}`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    openServers.push(server);
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as { port: number }).port;
    const token = ["ek_mach_", "fake_token_123456"].join("");
    loginWithToken({ server: `http://127.0.0.1:${port}`, token, arboryHome });

    const res = await runCli(["apply", "alpha", "--state-dir", stateDir], env);
    expect(res.exitCode).toBe(1);
    expectNoRawUnsafeAndNoForgedLine(res.stdout, res.stderr);
    expect(res.stderr).not.toContain("9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj");
    expect(res.stderr).toContain("[line removed: possible secret]");
  });

  it("sanitizes hostile remote bundle paths in a successful apply preview without writing them to disk", async () => {
    const root = makeTmp();
    const { homeDir, stateDir, workspaceDir, arboryHome } = createHostileOpenClaw(root);
    const env = { HOME: homeDir, ARBORY_HOME: arboryHome };

    const discJson = await runCli(
      ["discover", "--state-dir", stateDir, "--no-openbot-connection", "--json"],
      env,
    );
    expect(discJson.exitCode).toBe(0);
    const discovered = JSON.parse(discJson.stdout) as Array<{ agent_uid: string; runtime: "openclaw" }>;
    expect(discovered).toHaveLength(1);
    const agentUid = discovered[0]!.agent_uid;

    const hostileRelPath = `skills/extra-\u001B[31mred\u001B[0m-\u001B]0;evil\u0007-\u202Ebidi\n${FORGED_LINE}/SKILL.md`;
    const hostileBundlePath = `workspace/${hostileRelPath}`;
    const collection: CollectionResult = {
      source: {
        runtime: "openclaw",
        runtime_version: "1.0.0",
        workspace_path: workspaceDir,
        collected_at: "2026-01-01T00:00:00.000Z",
      },
      agent: { name: "alpha", display_name: HOSTILE_NAME },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: new TextEncoder().encode("# Rules\nStay helpful.\n"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: hostileBundlePath,
          runtime_path: hostileRelPath,
          slot: "skill",
          bytes: new TextEncoder().encode("# Extra Skill\nBe concise.\n"),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };
    const remoteBundle = buildBundle({
      agent_uid: agentUid,
      status: "complete",
      actor: { kind: "web", user_id: "user-1" },
      message: "remote preview test",
      collection,
    });
    const blobs: Record<string, string> = {};
    for (const [bundlePath, bytes] of remoteBundle.blobs.entries()) {
      blobs[bundlePath] = Buffer.from(bytes).toString("base64");
    }

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (
        req.method === "GET" &&
        url.pathname === `/api/v1/sync/agents/${encodeURIComponent(agentUid)}/latest`
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ manifest: remoteBundle.manifest, blobs }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    openServers.push(server);
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as { port: number }).port;
    const token = ["ek_mach_", "fake_token_123456"].join("");
    loginWithToken({ server: `http://127.0.0.1:${port}`, token, arboryHome });

    const res = await runCli(["apply", "alpha", "--state-dir", stateDir], env);
    expect(res.exitCode, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("Remote snapshot");
    expect(res.stdout).toContain("Dry-run preview only");
    expect(res.stdout).toContain("\\u001B[31m");
    expect(res.stdout).toContain("\\u001B]0;evil\\u0007");
    expect(res.stdout).toContain("\\u202E");
    expect(res.stdout).toContain(`\\n${FORGED_LINE}`);
    expectNoRawUnsafeAndNoForgedLine(res.stdout, res.stderr);
    expect(existsSync(join(workspaceDir, "skills"))).toBe(false);
    expect(existsSync(join(workspaceDir, hostileRelPath))).toBe(false);
  });

  it("escapes hostile bundle paths as single-line diff headers in arbory diff", async () => {
    const root = makeTmp();
    const homeDir = join(root, "home");
    const arboryHome = join(root, "arbory-home");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(arboryHome, { recursive: true });

    const agentUid = "01950000-0000-7000-8000-000000000002";
    const hostileRelPath = `note-\u001B[31mred\u001B[0m.md\n${FORGED_LINE}`;
    const hostileBundlePath = `workspace/${hostileRelPath}`;
    const escapedBundlePath = `workspace/note-\\u001B[31mred\\u001B[0m.md\\n${FORGED_LINE}`;

    const makeCollection = (content: string): CollectionResult => ({
      source: {
        runtime: "openclaw",
        runtime_version: "1.0.0",
        workspace_path: join(root, "ws"),
        collected_at: "2026-01-01T00:00:00.000Z",
      },
      agent: { name: "diff-demo", display_name: "Diff Demo" },
      candidates: [
        {
          bundle_path: hostileBundlePath,
          runtime_path: hostileRelPath,
          slot: "memory_curated",
          bytes: new TextEncoder().encode(content),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    });

    const fromBundle = buildBundle({
      agent_uid: agentUid,
      snapshot_id: "snap-from-1",
      created_at: "2026-01-01T00:00:00.000Z",
      status: "complete",
      actor: { kind: "cli" },
      message: "first",
      collection: makeCollection("line one\n"),
    });
    const toBundle = buildBundle({
      agent_uid: agentUid,
      parent_snapshot_id: fromBundle.manifest.snapshot_id,
      snapshot_id: "snap-to-2",
      created_at: "2026-01-01T00:01:00.000Z",
      status: "complete",
      actor: { kind: "cli" },
      message: "second",
      collection: makeCollection("line two\n"),
    });

    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    store.commit(fromBundle);
    store.commit(toBundle);

    const res = await runCli(
      ["diff", agentUid, fromBundle.manifest.snapshot_id, toBundle.manifest.snapshot_id],
      { HOME: homeDir, ARBORY_HOME: arboryHome },
    );
    expect(res.exitCode, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
    expectNoRawUnsafeAndNoForgedLine(res.stdout, res.stderr);
    const stdoutLines = res.stdout.split("\n");
    expect(stdoutLines.filter((l) => l.startsWith("--- a/"))).toEqual([`--- a/${escapedBundlePath}`]);
    expect(stdoutLines.filter((l) => l.startsWith("+++ b/"))).toEqual([`+++ b/${escapedBundlePath}`]);
  });

  it("emits valid unchanged JSON without raw DEL/C1/bidi/U+2028/U+2029 for discover and sync --dry-run", async () => {
    const root = makeTmp();
    const hostile = `Atlas \u007F\u009B\u202E\u2028\u2029\u061C`;
    const { homeDir, stateDir, arboryHome } = createHostileOpenClaw(root, hostile);
    const env = { HOME: homeDir, ARBORY_HOME: arboryHome };

    const discJson = await runCli(["discover", "--state-dir", stateDir, "--no-openbot-connection", "--json"], env);
    expect(discJson.exitCode).toBe(0);
    expect(discJson.stdout).not.toMatch(RAW_JSON_UNSAFE_RE);
    const agents = JSON.parse(discJson.stdout) as Array<{ display_name: string }>;
    expect(agents).toHaveLength(1);
    expect(agents[0]!.display_name).toBe(hostile);

    const syncJson = await runCli(
      ["sync", "alpha", "--state-dir", stateDir, "--no-openbot-connection", "--dry-run", "--json"],
      env,
    );
    expect(syncJson.exitCode).toBe(0);
    expect(syncJson.stdout).not.toMatch(RAW_JSON_UNSAFE_RE);
    const preview = JSON.parse(syncJson.stdout) as { agent: { display_name: string } };
    expect(preview.agent.display_name).toBe(hostile);
  });

  it("warns on stderr (not stdout) when export writes over a hard-linked bundle file", async () => {
    const root = makeTmp();
    const { homeDir, stateDir, arboryHome } = createHostileOpenClaw(root, "Plain");
    const env = { HOME: homeDir, ARBORY_HOME: arboryHome };

    const outDir = join(root, "bundle-out");
    const outsideFile = join(root, "outside-keep.txt");
    mkdirSync(join(outDir, "files", "workspace"), { recursive: true });
    writeFileSync(outsideFile, "outside-original-content");
    linkSync(outsideFile, join(outDir, "files", "workspace", "AGENTS.md"));

    const res = await runCli(
      ["export", "--from", "openclaw", "--state-dir", stateDir, "--out", outDir],
      env,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toContain("Warning:");
    expect(res.stderr).toContain("hard link");
    expect(res.stdout).not.toContain("hard link");
    expect(readFileSync(outsideFile, "utf8")).toBe("outside-original-content");
  });

  it("warns on stderr (not stdout) when import --to buzz writes over a hard-linked target file", async () => {
    const root = makeTmp();
    const homeDir = join(root, "home");
    const arboryHome = join(root, "arbory-home");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(arboryHome, { recursive: true });

    const collection: CollectionResult = {
      source: {
        runtime: "openclaw",
        runtime_version: "1.0.0",
        workspace_path: join(root, "ws"),
        collected_at: "2026-01-01T00:00:00.000Z",
      },
      agent: { name: "demo", display_name: "Demo" },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: new TextEncoder().encode("# Demo\nBe brief.\n"),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };
    const bundle = buildBundle({
      agent_uid: "01950000-0000-7000-8000-000000000001",
      status: "complete",
      actor: { kind: "cli" },
      message: "test",
      collection,
    });
    const zipPath = join(root, "demo.zip");
    writeFileSync(zipPath, encodeBundleZip(bundle));

    const outDir = join(root, "buzz-out");
    const outsideFile = join(root, "outside-buzz.txt");
    mkdirSync(join(outDir, ".plugin"), { recursive: true });
    writeFileSync(outsideFile, "outside-buzz-content");
    linkSync(outsideFile, join(outDir, ".plugin", "plugin.json"));

    const res = await runCli(
      ["import", "--to", "buzz", "--bundle", zipPath, "--out", outDir],
      { HOME: homeDir, ARBORY_HOME: arboryHome },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toContain("Warning:");
    expect(res.stderr).toContain("hard link");
    expect(res.stdout).not.toContain("hard link");
    expect(readFileSync(outsideFile, "utf8")).toBe("outside-buzz-content");
  });

  it("prints a bounded skipped-files summary on stderr during export, not stdout", async () => {
    const root = makeTmp();
    const { homeDir, stateDir, workspaceDir, arboryHome } = createHostileOpenClaw(root, "Skippy");
    const env = { HOME: homeDir, ARBORY_HOME: arboryHome };

    // Add more than 10 files that OpenClaw skips (backups + a symlink escaping the workspace).
    for (let i = 1; i <= 12; i++) {
      writeFileSync(join(workspaceDir, `note-${String(i).padStart(2, "0")}.bak`), "old");
    }
    const outsideTarget = join(root, "outside-escape.md");
    writeFileSync(outsideTarget, "outside");
    mkdirSync(join(workspaceDir, "memory"), { recursive: true });
    symlinkSync(outsideTarget, join(workspaceDir, "memory", "escape.md"));

    const outZip = join(root, "skippy.zip");
    const res = await runCli(
      ["export", "--from", "openclaw", "--state-dir", stateDir, "--out", outZip],
      env,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toMatch(/^Left out \d+ items:$/m);
    expect(res.stderr).toContain("...and ");
    expect(res.stderr).toContain("symlink not followed");
    expect(res.stdout).not.toContain("Left out ");
    expectNoRawUnsafeAndNoForgedLine(res.stdout, res.stderr);
  });

  it("orders, bounds, and formats skipped summaries cleanly", () => {
    expect(formatSkippedSummary([])).toEqual([]);
    const single = formatSkippedSummary([
      { path: "notes.bin", reason: "excluded_by_adapter", detail: "Binary file excluded" },
    ]);
    expect(single).toEqual([
      "Left out 1 item:",
      "  notes.bin: excluded by adapter (Binary file excluded)",
    ]);

    const many = [
      ...Array.from({ length: 12 }, (_, i) => ({
        path: `dir/file-${String(i + 1).padStart(2, "0")}.txt`,
        reason: "outside_allowlist" as const,
      })),
      { path: "big.md", reason: "size_limit" as const, detail: "d".repeat(200) },
      { path: "link.md", reason: "symlink_escape" as const },
    ];
    const lines = formatSkippedSummary(many);
    expect(lines[0]).toBe("Left out 14 items:");
    expect(lines[1]).toMatch(/^  big\.md: too large \(d{120}\)$/);
    expect(lines[2]).toBe("  link.md: symlink not followed");
    // 1 header + 10 items + 1 overflow line = 12 lines total.
    expect(lines).toHaveLength(12);
    expect(lines[11]).toBe("  ...and 4 more: 4 not in the allowlist");
  });

  it("hides split credentials in printableName and formatSkippedSummary path and detail", () => {
    const split = fakeSplitToken();
    const tail = "9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj";

    expect(printableName(`notes-${split}.md`)).toBe("(name not shown)");
    expect(printableName(`notes-${split}.md`)).not.toContain(tail);

    const summary = formatSkippedSummary([
      { path: `path-${split}.md`, reason: "outside_allowlist", detail: `detail-${split}` },
      { path: "safe.md", reason: "excluded_by_adapter", detail: `bad-${split}` },
    ]);
    const joined = summary.join("\n");
    expect(joined).not.toContain(tail);
    expect(joined).toContain("(name not shown)");
  });

  it("redacts a split credential in a non-string mock /latest blob entry key during apply", async () => {
    const root = makeTmp();
    const { homeDir, stateDir, workspaceDir, arboryHome } = createHostileOpenClaw(root, "Plain");
    const env = { HOME: homeDir, ARBORY_HOME: arboryHome };

    const discJson = await runCli(
      ["discover", "--state-dir", stateDir, "--no-openbot-connection", "--json"],
      env,
    );
    expect(discJson.exitCode).toBe(0);
    const discovered = JSON.parse(discJson.stdout) as Array<{ agent_uid: string }>;
    const agentUid = discovered[0]!.agent_uid;

    const validBundle = buildBundle({
      agent_uid: agentUid,
      status: "complete",
      actor: { kind: "web", user_id: "user-1" },
      message: "bad blob entry test",
      collection: {
        source: {
          runtime: "openclaw",
          runtime_version: "1.0.0",
          workspace_path: workspaceDir,
          collected_at: "2026-01-01T00:00:00.000Z",
        },
        agent: { name: "alpha", display_name: "Plain" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: new TextEncoder().encode("# Rules\nStay helpful.\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const splitKey = fakeSplitToken();
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (
        req.method === "GET" &&
        url.pathname === `/api/v1/sync/agents/${encodeURIComponent(agentUid)}/latest`
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ manifest: validBundle.manifest, blobs: { [splitKey]: 123 } }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    openServers.push(server);
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as { port: number }).port;
    const token = ["ek_mach_", "fake_token_123456"].join("");
    loginWithToken({ server: `http://127.0.0.1:${port}`, token, arboryHome });

    const res = await runCli(["apply", "alpha", "--state-dir", stateDir], env);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).not.toContain("9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj");
    expect(res.stderr).toContain("[line removed: possible secret]");
    expectNoRawUnsafeAndNoForgedLine(res.stdout, res.stderr);
  });

  it("prevents forged lines in commander unknown-option errors while keeping suggestions", async () => {
    const root = makeTmp();
    const { homeDir, stateDir, arboryHome } = createHostileOpenClaw(root, "Plain");
    const env = { HOME: homeDir, ARBORY_HOME: arboryHome };

    const forged = await runCli(["discover", `--unknown\n${FORGED_LINE}\n`], env);
    expect(forged.exitCode).toBe(1);
    expectNoRawUnsafeAndNoForgedLine(forged.stdout, forged.stderr);
    expect(forged.stderr).toContain(`\\n${FORGED_LINE}\\n`);

    const typo = await runCli(["discover", "--state-dir", stateDir, "--jsno"], env);
    expect(typo.exitCode).toBe(1);
    expect(typo.stderr.split("\n")).toContain("(Did you mean --json?)");
  });
});
