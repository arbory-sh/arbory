import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AgentIdentityRegistry, sha256Hex } from "@arbory/core";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeArbory, type FakeArboryServer, type FakeHostStatusPayload } from "../../../test/fake-arbory.js";
import { loginWithToken } from "./index.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");

const tmpDirs: string[] = [];
const servers: FakeArboryServer[] = [];
const children: ChildProcess[] = [];

function makeTmp(prefix = "arbory-recovery-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

async function makeFake(): Promise<FakeArboryServer> {
  const fake = await startFakeArbory();
  servers.push(fake);
  return fake;
}

async function waitFor<T>(
  check: () => T | undefined | null | false,
  label: string,
  timeoutMs = 12_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already dead
      }
      resolveExit();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolveExit();
    }
  });
}

afterEach(async () => {
  while (children.length > 0) {
    await stopChild(children.pop()!);
  }
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function runCli(args: string[], arboryHome: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN_PATH, ...args], {
      env: {
        ...process.env,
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

interface DaemonEnv {
  root: string;
  stateDir: string;
  ws: string;
  arboryHome: string;
  fake: FakeArboryServer;
  child: ChildProcess;
  uid: string;
  initialSnapId: string;
  stderr: () => string;
}

async function startScenarioDaemon(opts?: {
  allowRemoteEdits?: boolean;
  initialFiles?: Record<string, string>;
}): Promise<DaemonEnv> {
  const root = makeTmp();
  const stateDir = join(root, ".openclaw");
  const ws = join(stateDir, "workspace");
  const arboryHome = join(root, ".arbory");
  mkdirSync(ws, { recursive: true });
  mkdirSync(arboryHome, { recursive: true });

  const files = opts?.initialFiles ?? {
    "AGENTS.md": "# Rules\n",
    "SOUL.md": "soul-A\n",
    "MEMORY.md": "memory-v1\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(ws, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }

  const fake = await makeFake();
  loginWithToken({
    server: fake.url,
    token: "ek_mach_recovery_daemon",
    allowRemoteEdits: opts?.allowRemoteEdits ?? true,
    hostId: "host-recovery",
    arboryHome,
  });

  const adapter = new OpenClawAdapter({
    stateDir,
    identityRegistry: new AgentIdentityRegistry(join(arboryHome, "identities.json")),
  });
  for (const a of await adapter.discover({ homeDir: root })) {
    fake.acceptAgent(a.agent_uid);
  }

  let stderrBuf = "";
  const child = spawn(
    process.execPath,
    [CLI_BIN_PATH, "daemon", "--state-dir", stateDir, "--interval-ms", "300", "--debounce-ms", "100"],
    {
      env: {
        ...process.env,
        ARBORY_HOME: arboryHome,
        HOME: root,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.push(child);
  child.stderr?.on("data", (chunk) => {
    stderrBuf += String(chunk);
  });

  const firstReport = await waitFor(
    () => fake.hostStatusReports.find((r) => r.payload.status === "in_sync" && r.payload.applied_snapshot_id),
    "initial daemon in_sync report",
  );

  return {
    root,
    stateDir,
    ws,
    arboryHome,
    fake,
    child,
    uid: firstReport.agentUid,
    initialSnapId: firstReport.payload.applied_snapshot_id!,
    stderr: () => stderrBuf,
  };
}

function latestReport(fake: FakeArboryServer, uid: string): FakeHostStatusPayload | undefined {
  for (let i = fake.hostStatusReports.length - 1; i >= 0; i--) {
    if (fake.hostStatusReports[i]!.agentUid === uid) return fake.hostStatusReports[i]!.payload;
  }
  return undefined;
}

describe("real daemon recovery scenarios", () => {
  it("1. conflict on one accept: keeps local text, reports agreed digest, and recovers when API keeps agreed text", async () => {
    const d = await startScenarioDaemon({ allowRemoteEdits: true });
    const agreedSha = sha256Hex(Buffer.from("soul-A\n"));

    // Local and remote diverge at the same time.
    d.fake.acceptText(d.uid, "SOUL.md", "soul-web\n");
    writeFileSync(join(d.ws, "SOUL.md"), "soul-local\n");

    const conflict = await waitFor(() => {
      const r = latestReport(d.fake, d.uid);
      return r?.status === "conflict" && r.conflict_paths.includes("SOUL.md") ? r : null;
    }, "SOUL.md conflict report");

    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-local\n");
    expect(conflict.conflict_agreed).toEqual([{ path: "SOUL.md", agreed_sha256: agreedSha }]);

    // "keep": API puts the agreed text in a new version -> machine's text is uploaded and later backups work.
    d.fake.acceptText(d.uid, "SOUL.md", "soul-A\n");
    await waitFor(() => {
      const r = latestReport(d.fake, d.uid);
      return r?.status === "in_sync" ? r : null;
    }, "in_sync after API keeps agreed text");

    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-local\n");
    const remoteSoul = d.fake.getLatest(d.uid)?.blobs.get("workspace/SOUL.md");
    expect(remoteSoul ? Buffer.from(remoteSoul).toString("utf8") : null).toBe("soul-local\n");

    // Later backup still works.
    writeFileSync(join(d.ws, "MEMORY.md"), "memory-after-recovery\n");
    await waitFor(() => {
      const mem = d.fake.getLatest(d.uid)?.blobs.get("workspace/MEMORY.md");
      return mem && Buffer.from(mem).toString("utf8") === "memory-after-recovery\n";
    }, "later backup uploaded after recovery");
  });

  it("2. two accepts in a row (A -> B -> C) while machine has D: API keeping B stays conflict, API keeping A solves it and uploads D", async () => {
    const d = await startScenarioDaemon({ allowRemoteEdits: true });
    const shaA = sha256Hex(Buffer.from("soul-A\n"));

    d.fake.acceptText(d.uid, "SOUL.md", "soul-B\n");
    d.fake.acceptText(d.uid, "SOUL.md", "soul-C\n");
    writeFileSync(join(d.ws, "SOUL.md"), "soul-D\n");

    const conflictD = await waitFor(() => {
      const r = latestReport(d.fake, d.uid);
      return r?.status === "conflict" && r.conflict_paths.includes("SOUL.md") ? r : null;
    }, "conflict with D");
    expect(conflictD.conflict_agreed).toEqual([{ path: "SOUL.md", agreed_sha256: shaA }]);
    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-D\n");

    // API "Keep" puts B in a new version (machine file stays D): must remain a conflict after 2 more passes.
    const latestPath = `/api/v1/sync/agents/${encodeURIComponent(d.uid)}/latest`;
    const pollsBeforeB = d.fake.requests.filter((r) => r.method === "GET" && r.path === latestPath).length;
    d.fake.acceptText(d.uid, "SOUL.md", "soul-B\n");
    await waitFor(
      () => d.fake.requests.filter((r) => r.method === "GET" && r.path === latestPath).length >= pollsBeforeB + 2,
      "two daemon polls after API accepts B",
    );
    const afterB = latestReport(d.fake, d.uid);
    expect(afterB?.status).toBe("conflict");
    expect(afterB?.conflict_agreed).toEqual([{ path: "SOUL.md", agreed_sha256: shaA }]);
    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-D\n");

    // API "Keep" puts A back in a new version: conflict is solved, disk stays D, D is uploaded, later backup works.
    d.fake.acceptText(d.uid, "SOUL.md", "soul-A\n");
    await waitFor(
      () => latestReport(d.fake, d.uid)?.status === "in_sync",
      "in_sync after API puts A back",
    );
    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-D\n");
    const remoteSoul = d.fake.getLatest(d.uid)?.blobs.get("workspace/SOUL.md");
    expect(remoteSoul ? Buffer.from(remoteSoul).toString("utf8") : null).toBe("soul-D\n");

    writeFileSync(join(d.ws, "MEMORY.md"), "memory-after-scenario-2\n");
    await waitFor(() => {
      const mem = d.fake.getLatest(d.uid)?.blobs.get("workspace/MEMORY.md");
      return mem && Buffer.from(mem).toString("utf8") === "memory-after-scenario-2\n";
    }, "later backup works after scenario 2 recovery");
  });

  it("3. undo that becomes a conflict for both a text and a note, solved when API puts the agreed content back", async () => {
    const d = await startScenarioDaemon({
      allowRemoteEdits: true,
      initialFiles: {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "soul-A\n",
        "MEMORY.md": "memory-v1\n",
      },
    });
    const shaB = sha256Hex(Buffer.from("soul-B\n"));

    // Text flow: agreed A -> accept B -> B is on the machine.
    d.fake.acceptText(d.uid, "SOUL.md", "soul-B\n");
    await waitFor(
      () => readFileSync(join(d.ws, "SOUL.md"), "utf8") === "soul-B\n" && latestReport(d.fake, d.uid)?.status === "in_sync",
      "SOUL.md updated to B",
    );

    // Note flow: accepted note is on the machine.
    const note = d.fake.acceptNote(d.uid, "note-agreed\n", { hex: "c0ffee01" });
    await waitFor(
      () => existsSync(join(d.ws, note.path)) && latestReport(d.fake, d.uid)?.status === "in_sync",
      "accepted note written by daemon",
    );

    // Undo text (puts old text A back) while machine changes B -> D;
    // Undo note (removes note, action "undone") while agent edits the note.
    d.fake.undoText(d.uid, "SOUL.md");
    expect(Buffer.from(d.fake.getLatest(d.uid)!.blobs.get("workspace/SOUL.md")!).toString("utf8")).toBe("soul-A\n");
    d.fake.undoNote(d.uid, note.path, { confirm: true });
    writeFileSync(join(d.ws, "SOUL.md"), "soul-D\n");
    writeFileSync(join(d.ws, note.path), "note-local-conflict\n");

    const conflict = await waitFor(() => {
      const r = latestReport(d.fake, d.uid);
      return r?.status === "conflict" &&
        r.conflict_paths.includes("SOUL.md") &&
        r.conflict_paths.includes(note.path)
        ? r
        : null;
    }, "undo conflict for text and note");

    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-D\n");
    expect(readFileSync(join(d.ws, note.path), "utf8")).toBe("note-local-conflict\n");
    expect(conflict.conflict_agreed).toEqual(
      expect.arrayContaining([
        { path: "SOUL.md", agreed_sha256: shaB },
        { path: note.path, agreed_sha256: note.sha256 },
      ]),
    );

    // API puts B back for text and puts agreed note text back (while /notes still says "undone").
    d.fake.acceptText(d.uid, "SOUL.md", "soul-B\n");
    d.fake.putFile(d.uid, note.path, "note-agreed\n", {
      slot: "memory_daily",
      mimeType: "text/markdown",
      trustState: "unknown",
      actor: { kind: "web", user_id: "web-user-1" },
    });
    expect(d.fake.getNoteConfirmations(d.uid).find((e) => e.path === note.path)?.action).toBe("undone");

    await waitFor(
      () => latestReport(d.fake, d.uid)?.status === "in_sync",
      "resolved after API puts B and agreed note back",
    );
    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-D\n");
    expect(readFileSync(join(d.ws, note.path), "utf8")).toBe("note-local-conflict\n");
    expect(Buffer.from(d.fake.getLatest(d.uid)!.blobs.get("workspace/SOUL.md")!).toString("utf8")).toBe("soul-D\n");
    expect(Buffer.from(d.fake.getLatest(d.uid)!.blobs.get(`workspace/${note.path}`)!).toString("utf8")).toBe(
      "note-local-conflict\n",
    );
  });

  it("4a. allow-edits --off stops writes; local conflict is solved with sync --replace-copy keeping local text", async () => {
    const d = await startScenarioDaemon({ allowRemoteEdits: true });

    const offRes = await runCli(["allow-edits", "main", "--off", "--state-dir", d.stateDir], d.arboryHome);
    expect(offRes.exitCode, offRes.stderr).toBe(0);

    d.fake.acceptText(d.uid, "SOUL.md", "soul-remote-blocked\n");
    await waitFor(() => latestReport(d.fake, d.uid)?.status === "remote_edits_disabled", "remote_edits_disabled after --off");
    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-A\n");

    writeFileSync(join(d.ws, "SOUL.md"), "soul-local-wins\n");
    await waitFor(() => latestReport(d.fake, d.uid)?.status === "conflict", "conflict after local change while off");

    const syncRes = await runCli(["sync", "main", "--replace-copy", "--state-dir", d.stateDir], d.arboryHome);
    expect(syncRes.exitCode, syncRes.stderr).toBe(0);
    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-local-wins\n");

    await waitFor(() => {
      const latest = d.fake.getLatest(d.uid)?.blobs.get("workspace/SOUL.md");
      return latest && Buffer.from(latest).toString("utf8") === "soul-local-wins\n";
    }, "local text uploaded via --replace-copy");
  });

  it("4b. allow-edits --off then re-enabling allow-edits solves divergence and keeps both changes", async () => {
    const d = await startScenarioDaemon({ allowRemoteEdits: true });

    const offRes = await runCli(["allow-edits", "main", "--off", "--state-dir", d.stateDir], d.arboryHome);
    expect(offRes.exitCode, offRes.stderr).toBe(0);

    d.fake.acceptText(d.uid, "SOUL.md", "soul-web-change\n");
    await waitFor(() => latestReport(d.fake, d.uid)?.status === "remote_edits_disabled", "disabled status after --off");
    expect(readFileSync(join(d.ws, "SOUL.md"), "utf8")).toBe("soul-A\n");

    writeFileSync(join(d.ws, "AGENTS.md"), "# Rules local change\n");
    await waitFor(() => latestReport(d.fake, d.uid)?.status === "conflict", "conflict after editing different file while off");

    const onRes = await runCli(["allow-edits", "main", "--state-dir", d.stateDir], d.arboryHome);
    expect(onRes.exitCode, onRes.stderr).toBe(0);

    await waitFor(() => {
      const soulDisk = readFileSync(join(d.ws, "SOUL.md"), "utf8");
      const agentsRemote = d.fake.getLatest(d.uid)?.blobs.get("workspace/AGENTS.md");
      return (
        soulDisk === "soul-web-change\n" &&
        agentsRemote !== undefined &&
        Buffer.from(agentsRemote).toString("utf8") === "# Rules local change\n"
      );
    }, "both web and local changes preserved after re-enabling allow-edits");
  });

  it("5. concurrent upload and accept: first upload gets 409, next pass resolves with nothing lost", async () => {
    const d = await startScenarioDaemon({ allowRemoteEdits: true });
    let injected = false;

    d.fake.setBeforeSnapshotPost((manifest) => {
      if (injected || manifest.agent_uid !== d.uid) return;
      injected = true;
      // Right as the daemon tries to upload MEMORY.md, the web app commits SOUL.md.
      d.fake.acceptText(d.uid, "SOUL.md", "soul-from-race\n");
    });

    writeFileSync(join(d.ws, "MEMORY.md"), "memory-from-race\n");

    await waitFor(() => {
      const soulDisk = readFileSync(join(d.ws, "SOUL.md"), "utf8");
      const memRemote = d.fake.getLatest(d.uid)?.blobs.get("workspace/MEMORY.md");
      const soulRemote = d.fake.getLatest(d.uid)?.blobs.get("workspace/SOUL.md");
      return (
        injected &&
        soulDisk === "soul-from-race\n" &&
        memRemote !== undefined &&
        Buffer.from(memRemote).toString("utf8") === "memory-from-race\n" &&
        soulRemote !== undefined &&
        Buffer.from(soulRemote).toString("utf8") === "soul-from-race\n" &&
        latestReport(d.fake, d.uid)?.status === "in_sync"
      );
    }, "race resolved with both SOUL.md and MEMORY.md intact");
  });
});
