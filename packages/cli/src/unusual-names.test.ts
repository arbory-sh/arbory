import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AgentIdentityRegistry,
  BACKSLASH_NAME_DETAIL,
  buildBundle,
  LINK_THROUGH_NOT_UTF8_DETAIL,
  LocalSnapshotStore,
  MEMORY_SLUG_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  quarantinedFilesRefusalMessage,
  type CollectionResult,
  type DiscoveredAgent,
  type FileSlot,
} from "@arbory/core";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeScanAgentCoverage,
  previewSync,
  reconcileDaemonOnce,
  runImport,
  syncAgentWithApprovalGate,
  type SyncDryRunPreview,
} from "./index.js";
import { displayLine } from "./display.js";
import { describePartialCopy } from "./scan-protocol.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAKE_KEY = ["AKIA", "Z7X9M4K2P8Q3R6T5"].join("");
const isWin = process.platform === "win32";
const itPosix = isWin ? it.skip : it;
const itLinux = process.platform === "linux" ? it : it.skip;

const tmpDirs: string[] = [];
const openServers: Server[] = [];

function makeTmp(prefix = "arbory-cli-unusual-"): string {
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

function makeFixture() {
  const root = makeTmp();
  const stateDir = join(root, ".openclaw");
  const ws = join(stateDir, "workspace");
  const agentDir = join(stateDir, "agents", "main", "agent");
  const arboryHome = join(root, ".arbory");
  mkdirSync(ws, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(arboryHome, { recursive: true });
  writeFileSync(join(ws, "AGENTS.md"), "# Agent\nHello\n");
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { list: [{ id: "main", workspace: ws, agentDir }] } }),
  );
  return { root, stateDir, ws, agentDir, arboryHome };
}

describe("CLI unusual names, inspect --json, diff, and untrusted messages", () => {
  it("describePartialCopy names singular, plural, avatar, workshop-skills, and caps at 10 + more", () => {
    const agent: DiscoveredAgent = {
      agent_uid: "01940000-0000-7000-8000-000000000011",
      runtime: "openclaw",
      runtime_agent_id: "main",
      display_name: "Scout",
      workspace_path: "/tmp/ws",
      warnings: [],
    };
    const collection: CollectionResult = {
      source: { runtime: "openclaw", runtime_agent_id: "main" },
      agent: { name: "main", display_name: "Scout" },
      candidates: [
        {
          bundle_path: "workspace/memory/ok.md",
          runtime_path: "memory/ok.md",
          slot: "memory_daily",
          bytes: Buffer.from("ok"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/skills/good/SKILL.md",
          runtime_path: "skills/good/SKILL.md",
          slot: "skill",
          bytes: Buffer.from("ok"),
          executable: false,
          trust_state: "trusted",
          skill_name: "good",
        },
      ],
      skipped: [
        { path: "memory/a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
        { path: "workshop-skills/bad\\skill", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
        { path: "a\\avatar.png", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
      ],
      unrestorable: [],
    };
    const cov = computeScanAgentCoverage({ agent, collection });
    expect(cov.memories).toBe("partial");
    expect(cov.skills).toBe("partial");
    expect(cov.files).toBe("partial");
    const desc = describePartialCopy({ agent, collection, coverage: cov, exportConfigured: false });
    expect(desc).toContain("1 item in memories left out (its name cannot be backed up safely; rename it): memory/a\\b.md");
    expect(desc).toContain('1 skill left out (its name cannot be backed up safely; rename it): "bad\\skill"');
    expect(desc).toContain("1 item in other workspace files left out (its name cannot be backed up safely; rename it): a\\avatar.png");

    // 12 memory items -> plural wording + "and 2 more"
    const many: CollectionResult = {
      ...collection,
      skipped: Array.from({ length: 12 }, (_, i) => ({
        path: `memory/m${i}\\x.md`,
        reason: "excluded_by_adapter" as const,
        detail: BACKSLASH_NAME_DETAIL,
      })),
    };
    const manyCov = computeScanAgentCoverage({ agent, collection: many });
    const manyDesc = describePartialCopy({ agent, collection: many, coverage: manyCov, exportConfigured: false });
    expect(manyDesc).toContain("12 items in memories left out (their names cannot be backed up safely; rename them):");
    expect(manyDesc).toContain("and 2 more");

    // git and symlink reasons keep space replacement (unchanged)
    const gitAndLink: CollectionResult = {
      ...collection,
      skipped: [
        { path: "skills/g\x1bn", reason: "excluded_by_adapter", detail: "Directory contains .git (nested repository)" },
        { path: "memory/l\x1bn.md", reason: "symlink_escape", detail: "Symlink not followed" },
      ],
    };
    const glCov = computeScanAgentCoverage({ agent, collection: gitAndLink });
    const glDesc = describePartialCopy({ agent, collection: gitAndLink, coverage: glCov, exportConfigured: false });
    expect(glDesc).toContain('"g n"');
    expect(glDesc).toContain("memory/l n.md");
    expect(glDesc).not.toContain("\\u001B");
  });

  itPosix("sync --dry-run (text + JSON) lists all name skips, hides secret names, escapes hostile names, and stays empty when none", async () => {
    // Clean workspace: no left-out section in text, empty array in JSON
    {
      const { stateDir, arboryHome } = makeFixture();
      const dryJson = await runCli(
        ["sync", "main", "--dry-run", "--json", "--state-dir", stateDir],
        { ARBORY_HOME: arboryHome },
      );
      expect(dryJson.exitCode).toBe(0);
      const parsed = JSON.parse(dryJson.stdout) as SyncDryRunPreview;
      expect(parsed.left_out).toEqual([]);

      const dryText = await runCli(
        ["sync", "main", "--dry-run", "--state-dir", stateDir],
        { ARBORY_HOME: arboryHome },
      );
      expect(dryText.exitCode).toBe(0);
      expect(dryText.stdout).not.toContain("Left out because of their names");
    }

    // 12 name-skips including a secret name and a hostile name (ESC + newline + bidi)
    const { stateDir, ws, arboryHome } = makeFixture();
    mkdirSync(join(ws, "memory"), { recursive: true });
    for (let i = 0; i < 10; i++) {
      writeFileSync(join(ws, "memory", `bad${i}\\n.md`), "x");
    }
    const secretFile = `${FAKE_KEY}\\s.md`;
    writeFileSync(join(ws, "memory", secretFile), "x");
    const hostileFile = "h\\x\x1b[31m\n\u202e.md";
    writeFileSync(join(ws, "memory", hostileFile), "x");
    writeFileSync(join(ws, "memory", "ignored.md"), "x");
    writeFileSync(join(ws, ".arboryignore"), "memory/ignored.md\n");

    const preview = await previewSync({ agentSelector: "main", stateDir, arboryHome });
    expect(preview.left_out).toHaveLength(12);
    expect(preview.left_out.some((i) => i.path === "(name not shown)")).toBe(true);
    expect(preview.left_out.some((i) => i.path.includes(FAKE_KEY))).toBe(false);
    expect(preview.left_out.some((i) => i.path === "memory/ignored.md")).toBe(false);

    const dryJson = await runCli(
      ["sync", "main", "--dry-run", "--json", "--state-dir", stateDir],
      { ARBORY_HOME: arboryHome },
    );
    expect(dryJson.exitCode).toBe(0);
    expect(dryJson.stdout).not.toContain(FAKE_KEY);
    expect(dryJson.stdout).not.toContain("\u001b");
    expect(dryJson.stdout).not.toContain("\u202e");
    const parsed = JSON.parse(dryJson.stdout) as SyncDryRunPreview;
    expect(parsed.left_out).toHaveLength(12);
    expect(parsed.left_out.some((i) => i.path === `memory/${hostileFile}`)).toBe(true);

    const dryText = await runCli(
      ["sync", "main", "--dry-run", "--state-dir", stateDir],
      { ARBORY_HOME: arboryHome },
    );
    expect(dryText.exitCode).toBe(0);
    expect(dryText.stdout).toContain("Left out because of their names (12):");
    expect(dryText.stdout).toContain("(name not shown)");
    expect(dryText.stdout).not.toContain(FAKE_KEY);
    expect(dryText.stdout).not.toContain("\u001b");
    expect(dryText.stdout).not.toContain("\u202e");
    expect(dryText.stdout).toContain("\\u001B");
    expect(dryText.stdout).toContain("\\u202E");
  });

  itPosix("real sync reports partial_copy with visible escapes for hostile names, and daemon logs name-skips only on upload", async () => {
    const { stateDir, ws, arboryHome } = makeFixture();
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(join(ws, "memory", "good.md"), "good\n");
    writeFileSync(join(ws, "memory", "a\\b.md"), "bad\n");
    writeFileSync(join(ws, "memory", "h\\x\x1b[31m\n\u202e.md"), "hostile\n");

    const idReg = new AgentIdentityRegistry(join(arboryHome, "identities.json"));
    const knownUid = idReg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "main",
      workspace_path: ws,
    }).agent_uid;

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const url = req.url ?? "";
        res.setHeader("content-type", "application/json");
        if (url === "/api/v1/machine/decisions") {
          res.end(
            JSON.stringify({
              decisions: [{ agent_uid: knownUid, decision: "accepted", decided_at: new Date().toISOString() }],
            }),
          );
          return;
        }
        if (url === "/api/v1/machine/scan") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { agents: Array<{ agent_uid: string }> };
          res.end(
            JSON.stringify({
              discoveries: body.agents.map((a) => ({
                agent_uid: a.agent_uid,
                decision: "accepted",
                sync_state: "added",
              })),
            }),
          );
          return;
        }
        if (url === "/api/v1/sync/blobs/check") {
          res.end(JSON.stringify({ missing: [] }));
          return;
        }
        if (url.startsWith("/api/v1/sync/blobs/")) {
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (url === "/api/v1/sync/snapshots") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            manifest?: { snapshot_id?: string };
          };
          res.end(
            JSON.stringify({
              snapshot_id: body.manifest?.snapshot_id ?? "01940000-0000-7000-8000-000000009999",
              deduped: false,
            }),
          );
          return;
        }
        if (url.endsWith("/latest")) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    openServers.push(server);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address() as { port: number };
    writeFileSync(
      join(arboryHome, "cloud.json"),
      JSON.stringify({
        server_url: `http://127.0.0.1:${addr.port}`,
        machine_token: "tok-test-123456",
        host_id: "host-test",
        allow_remote_edits: false,
      }),
    );

    // 1. Daemon pass 1 (uploads): prints name-skip lines
    const pass1Logs: string[] = [];
    await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      log: (msg) => pass1Logs.push(msg),
    });
    expect(pass1Logs.some((l) => l.includes("Left out because of their names (2):"))).toBe(true);
    expect(pass1Logs.some((l) => l.includes("memory/a\\b.md"))).toBe(true);
    expect(pass1Logs.some((l) => l.includes("memory/h\\x\\u001B[31m\\n\\u202E.md"))).toBe(true);

    // 2. Daemon pass 2 (no change): prints no name-skip lines
    const pass2Logs: string[] = [];
    await reconcileDaemonOnce({
      stateDir,
      arboryHome,
      log: (msg) => pass2Logs.push(msg),
    });
    expect(pass2Logs.some((l) => l.includes("Left out because of their names"))).toBe(false);

    // 3. Real sync partial_copy escapes controls/bidi instead of turning them into spaces, without double-escaping
    const outcome = await syncAgentWithApprovalGate({
      agentSelector: "main",
      stateDir,
      arboryHome,
      noWait: true,
    });
    expect(outcome.status).toBe("synced");
    if (outcome.status === "synced") {
      const partial = outcome.result.partial_copy ?? "";
      expect(partial).toContain("memory/a\\b.md");
      expect(partial).toContain("memory/h\\x\\u001B[31m\\n\\u202E.md");
      expect(partial).not.toContain("\u001b");
      expect(partial).not.toContain("\u202e");
      const printed = displayLine(partial);
      expect(printed).toContain("memory/h\\x\\u001B[31m\\n\\u202E.md");
      expect(printed).not.toContain("\\\\u001B");
      expect(printed).not.toContain("\\\\n");
    }
  });

  itPosix("inspect shows trust_state for skill, skill_learned, and avatar in text and emits clean --json", async () => {
    const { stateDir, ws, agentDir, arboryHome } = makeFixture();
    writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** avatar.png\n");
    writeFileSync(join(ws, "avatar.png"), PNG_BYTES);
    mkdirSync(join(ws, "skills", "s"), { recursive: true });
    writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    mkdirSync(join(agentDir, "workshop-skills", "w"), { recursive: true });
    writeFileSync(join(agentDir, "workshop-skills", "w", "SKILL.md"), "---\nname: w\n---\n");
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(join(ws, "memory", `${FAKE_KEY}\\m.md`), "x");

    const text = await runCli(["inspect", "main", "--state-dir", stateDir], { ARBORY_HOME: arboryHome });
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toMatch(/\[skill\] skills\/s\/SKILL\.md .* \[trust_state=\w+\]/);
    expect(text.stdout).toMatch(/\[skill_learned\] workshop-skills\/w\/SKILL\.md .* \[trust_state=\w+\]/);
    expect(text.stdout).toMatch(/\[avatar\] avatar\.png .* \[trust_state=\w+\]/);
    expect(text.stdout).not.toContain(FAKE_KEY);

    const jsonRes = await runCli(
      ["inspect", "main", "--json", "--state-dir", stateDir],
      { ARBORY_HOME: arboryHome },
    );
    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.stdout).not.toContain(FAKE_KEY);
    const parsed = JSON.parse(jsonRes.stdout) as {
      agent: Record<string, unknown>;
      files: Array<{ runtime_path: string; bundle_path: string; slot: string; bytes: number; trust_state: string }>;
      skipped: Array<{ path: string; reason: string; detail: string | null }>;
      not_copied: string[];
    };
    expect(Object.keys(parsed).sort()).toEqual(["agent", "files", "not_copied", "skipped"]);
    expect(parsed.agent).toMatchObject({
      runtime: "openclaw",
      runtime_agent_id: "main",
      display_name: "Scout",
      model: null,
    });
    expect(parsed.files.find((f) => f.slot === "skill")?.trust_state).toBeTruthy();
    expect(parsed.files.find((f) => f.slot === "skill_learned")?.trust_state).toBeTruthy();
    expect(parsed.files.find((f) => f.slot === "avatar")?.trust_state).toBeTruthy();
    expect(parsed.skipped.some((s) => s.path === "(name not shown)")).toBe(true);
    expect(Array.isArray(parsed.not_copied)).toBe(true);
  });

  it("arbory diff prints left-out explanation only for name-skip-covered removals", async () => {
    const arboryHome = makeTmp();
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const uid = "01940000-0000-7000-8000-0000000000ee";
    const s1 = buildBundle({
      agent_uid: uid,
      snapshot_id: "01940000-0000-7000-8000-000000000001",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: [
          {
            bundle_path: "workspace/skills/s/a/b.md",
            runtime_path: "skills/s/a/b.md",
            slot: "skill",
            bytes: Buffer.from("legacy\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "s",
          },
          {
            bundle_path: "workspace/memory/real-delete.md",
            runtime_path: "memory/real-delete.md",
            slot: "memory_daily",
            bytes: Buffer.from("deleted\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const s2 = buildBundle({
      agent_uid: uid,
      snapshot_id: "01940000-0000-7000-8000-000000000002",
      parent_snapshot_id: s1.manifest.snapshot_id,
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: [],
        skipped: [
          { path: "skills/s/a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
        ],
        unrestorable: [],
      },
    });
    store.commit(s1);
    store.commit(s2);

    const res = await runCli(
      ["diff", uid, s1.manifest.snapshot_id, s2.manifest.snapshot_id],
      { ARBORY_HOME: arboryHome },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("-2");
    const expectedLine = `Not in the newer copy because of a file name, so it may still be on this machine: skills/s/a\\b.md. ${BACKSLASH_NAME_DETAIL}.`;
    expect(res.stdout).toContain(expectedLine);
    const lines = res.stdout.split("\n");
    expect(
      lines.filter((l) => l.startsWith("Not in the newer copy because of a file name, so it may still be on this machine:")),
    ).toHaveLength(1);

    // Secret-bearing skip path is hidden in diff output too
    const sSecret = buildBundle({
      agent_uid: uid,
      snapshot_id: "01940000-0000-7000-8000-000000000003",
      parent_snapshot_id: s1.manifest.snapshot_id,
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: [],
        skipped: [
          { path: `skills/s/a\\b.md`, reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
          { path: `memory/${FAKE_KEY}\\gone.md`, reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
        ],
        unrestorable: [],
      },
    });
    const sWithSecret = buildBundle({
      agent_uid: uid,
      snapshot_id: "01940000-0000-7000-8000-000000000004",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: [
          {
            bundle_path: `workspace/memory/${FAKE_KEY}/gone.md`,
            runtime_path: `memory/${FAKE_KEY}/gone.md`,
            slot: "memory_daily",
            bytes: Buffer.from("x\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    store.commit(sWithSecret);
    store.commit(sSecret);
    const secDiff = await runCli(
      ["diff", uid, sWithSecret.manifest.snapshot_id, sSecret.manifest.snapshot_id],
      { ARBORY_HOME: arboryHome },
    );
    expect(secDiff.exitCode).toBe(0);
    expect(secDiff.stdout).toContain(
      `Not in the newer copy because of a file name, so it may still be on this machine: (name not shown). ${BACKSLASH_NAME_DETAIL}.`,
    );
  });

  itPosix("snapshot, export, and migrate print all name-skips via the shared formatter (and nothing when none)", async () => {
    // Clean workspace: nothing printed
    {
      const { root, stateDir, arboryHome } = makeFixture();
      const snap = await runCli(["snapshot", "main", "--state-dir", stateDir], { ARBORY_HOME: arboryHome });
      expect(snap.exitCode).toBe(0);
      expect(snap.stdout).not.toContain("Left out because of their names");

      const exp = await runCli(
        ["export", "main", "--state-dir", stateDir, "--out", join(root, "clean.zip")],
        { ARBORY_HOME: arboryHome },
      );
      expect(exp.exitCode).toBe(0);
      expect(exp.stdout).not.toContain("Left out because of their names");
    }

    // 12 name-skips -> all 12 listed in snapshot, export, and migrate
    const { root, stateDir, ws, arboryHome } = makeFixture();
    mkdirSync(join(ws, "memory"), { recursive: true });
    for (let i = 0; i < 12; i++) {
      writeFileSync(join(ws, "memory", `m${i}\\x.md`), "x");
    }

    const snap = await runCli(["snapshot", "main", "--state-dir", stateDir], { ARBORY_HOME: arboryHome });
    expect(snap.exitCode).toBe(0);
    expect(snap.stdout).toContain("Left out because of their names (12):");
    expect(snap.stdout).toContain("memory/m11\\x.md");

    const exp = await runCli(
      ["export", "main", "--state-dir", stateDir, "--out", join(root, "bad.zip")],
      { ARBORY_HOME: arboryHome },
    );
    expect(exp.exitCode).toBe(0);
    expect(exp.stdout).toContain("Left out because of their names (12):");
    expect(exp.stdout).toContain("memory/m11\\x.md");

    const mig = await runCli(
      ["migrate", "--from", "openclaw", "--source", ws, "--to", "openbot", "--out", join(root, "out.zip")],
      { ARBORY_HOME: arboryHome },
    );
    expect(mig.exitCode).toBe(0);
    expect(mig.stdout).toContain("Left out because of their names (12):");
    expect(mig.stdout).toContain("memory/m11\\x.md");
  });

  it("runImport refuses untrusted memory, skill, and avatar with shared wording", async () => {
    const cases: Array<[FileSlot, string, string]> = [
      ["memory_daily", "workspace/memory/note.md", "memory/note.md"],
      ["skill", "workspace/skills/s/copy.md", "skills/s/copy.md"],
      ["avatar", "workspace/avatar.png", "avatar.png"],
    ];
    for (const [slot, bundlePath, runtimePath] of cases) {
      const root = makeTmp();
      const bundle = buildBundle({
        agent_uid: "01940000-0000-7000-8000-0000000000ff",
        actor: { kind: "cli" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "main" },
          agent: { name: "main", display_name: "Main" },
          candidates: [
            {
              bundle_path: bundlePath,
              runtime_path: runtimePath,
              slot,
              bytes: slot === "avatar" ? PNG_BYTES : Buffer.from("x\n"),
              executable: false,
              trust_state: "quarantined",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });
      const expected = quarantinedFilesRefusalMessage("import", [bundlePath]);
      expect(expected).toContain("untrusted (quarantined) file(s)");
      expect(expected).not.toContain("quarantined memory file");
      await expect(
        runImport({
          to: "openclaw",
          bundle,
          outPath: join(root, "out"),
          arboryHome: join(root, ".arbory"),
          identityRegistry: new AgentIdentityRegistry(join(root, "id.json")),
        }),
      ).rejects.toThrow(expected);
    }
  });

  it("describePartialCopy keeps a skill name-skip even when the same skill is copied from the export", () => {
    const key = "agent-11111111-2222-4333-8444-555555555555";
    const agent: DiscoveredAgent = {
      agent_uid: "01940000-0000-7000-8000-0000000000aa",
      runtime: "openbot",
      runtime_agent_id: key,
      display_name: "OpenBot Test",
      workspace_path: "/tmp/openbot-ws",
      sources: ["folder", "openbot_export"],
      warnings: [],
    };
    const collection: CollectionResult = {
      source: { runtime: "openbot", runtime_agent_id: key },
      agent: { name: key, display_name: "OpenBot Test" },
      candidates: [
        {
          bundle_path: "openbot/skills/notes/SKILL.md",
          runtime_path: `agents/${key}/skills/notes/SKILL.md`,
          slot: "skill",
          bytes: Buffer.from("---\nname: notes\n---\n"),
          executable: false,
          trust_state: "trusted",
          skill_name: "notes",
        },
      ],
      skipped: [
        {
          path: ".agents/skills/notes/a\\b.md",
          reason: "excluded_by_adapter",
          detail: BACKSLASH_NAME_DETAIL,
        },
        {
          path: `agents/${key}/skills/notes/e\uFFFD.md`,
          reason: "excluded_by_adapter",
          detail: NOT_UTF8_NAME_DETAIL,
        },
      ],
      unrestorable: [],
    };
    const cov = computeScanAgentCoverage({ agent, collection });
    expect(cov.skills).toBe("partial");
    const desc = describePartialCopy({ agent, collection, coverage: cov, exportConfigured: true });
    expect(desc).toContain(".agents/skills/notes/a\\b.md");
    expect(desc).toContain("skills/notes/e\uFFFD.md");
  });

  itPosix("OpenBot built CLI reports name-skips in sync --dry-run, inspect (text + JSON), and real sync", async () => {
    const root = makeTmp("arbory-cli-openbot-unusual-");
    const key = "agent-11111111-2222-4333-8444-555555555555";
    const openbotRoot = join(root, "OpenBot");
    const ws = join(openbotRoot, "Agents", key);
    const arboryHome = join(root, ".arbory");
    mkdirSync(join(ws, "memory"), { recursive: true });
    mkdirSync(join(ws, ".agents", "skills", "notes"), { recursive: true });
    mkdirSync(arboryHome, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Agent\nHello\n");
    writeFileSync(join(ws, "memory", "good.md"), "ok\n");
    writeFileSync(join(ws, "memory", "a\\b.md"), "bad\n");
    writeFileSync(join(ws, ".agents", "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: d\n---\n");
    writeFileSync(join(ws, ".agents", "skills", "notes", "s\\x.md"), "bad skill file\n");

    const exportZip = join(root, "export.zip");
    writeFileSync(
      exportZip,
      zipSync({
        "openbot-transfer.json": Buffer.from(
          JSON.stringify({
            format: "openbot-instance-transfer",
            version: 1,
            source: { app: "openbot", appVersion: "0.95.0", exportedAt: "2026-12-01T00:00:00.000Z" },
            agents: [{ key, name: "OpenBot Fixture" }],
          }),
        ),
        [`agents/${key}/skills/notes/SKILL.md`]: Buffer.from("---\nname: notes\ndescription: d\n---\n"),
      }),
    );

    const env = {
      ARBORY_HOME: arboryHome,
      OPENBOT_AGENTS_ROOT: openbotRoot,
      OPENBOT_EXPORT: exportZip,
    };

    const dryText = await runCli(["sync", key, "--dry-run", "--openbot-root", openbotRoot], env);
    expect(dryText.exitCode).toBe(0);
    expect(dryText.stdout).toContain("Left out because of their names (2):");
    expect(dryText.stdout).toContain("memory/a\\b.md");
    expect(dryText.stdout).toContain(".agents/skills/notes/s\\x.md");

    const dryJson = await runCli(
      ["sync", key, "--dry-run", "--json", "--openbot-root", openbotRoot],
      env,
    );
    expect(dryJson.exitCode).toBe(0);
    const parsedDry = JSON.parse(dryJson.stdout) as SyncDryRunPreview;
    expect(parsedDry.left_out).toHaveLength(2);
    expect(parsedDry.left_out.map((i) => i.path)).toEqual(
      expect.arrayContaining(["memory/a\\b.md", ".agents/skills/notes/s\\x.md"]),
    );

    const inspText = await runCli(["inspect", key, "--openbot-root", openbotRoot], env);
    expect(inspText.exitCode).toBe(0);
    expect(inspText.stdout).toContain("memory/a\\b.md");
    expect(inspText.stdout).toContain(".agents/skills/notes/s\\x.md");

    const inspJson = await runCli(
      ["inspect", key, "--json", "--openbot-root", openbotRoot],
      env,
    );
    expect(inspJson.exitCode).toBe(0);
    const parsedInsp = JSON.parse(inspJson.stdout) as {
      skipped: Array<{ path: string; reason: string; detail: string | null }>;
    };
    expect(parsedInsp.skipped).toContainEqual({
      path: "memory/a\\b.md",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_NAME_DETAIL,
    });
    expect(parsedInsp.skipped).toContainEqual({
      path: ".agents/skills/notes/s\\x.md",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_NAME_DETAIL,
    });

    // Real sync against mock server
    const idReg = new AgentIdentityRegistry(join(arboryHome, "identities.json"));
    const knownUid = idReg.resolveOrCreate({
      runtime: "openbot",
      runtime_agent_id: key,
      workspace_path: ws,
    }).agent_uid;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const url = req.url ?? "";
        res.setHeader("content-type", "application/json");
        if (url === "/api/v1/machine/decisions") {
          res.end(
            JSON.stringify({
              decisions: [{ agent_uid: knownUid, decision: "accepted", decided_at: new Date().toISOString() }],
            }),
          );
          return;
        }
        if (url === "/api/v1/machine/scan") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { agents: Array<{ agent_uid: string }> };
          res.end(
            JSON.stringify({
              discoveries: body.agents.map((a) => ({
                agent_uid: a.agent_uid,
                decision: "accepted",
                sync_state: "added",
              })),
            }),
          );
          return;
        }
        if (url === "/api/v1/sync/blobs/check") {
          res.end(JSON.stringify({ missing: [] }));
          return;
        }
        if (url === "/api/v1/sync/snapshots") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            manifest?: { snapshot_id?: string };
          };
          res.end(
            JSON.stringify({
              snapshot_id: body.manifest?.snapshot_id ?? "01940000-0000-7000-8000-000000009998",
              deduped: false,
            }),
          );
          return;
        }
        if (url.endsWith("/latest")) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    openServers.push(server);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address() as { port: number };
    writeFileSync(
      join(arboryHome, "cloud.json"),
      JSON.stringify({
        server_url: `http://127.0.0.1:${addr.port}`,
        machine_token: "tok-test-123456",
        host_id: "host-test",
        allow_remote_edits: false,
      }),
    );

    const syncRes = await runCli(
      ["sync", key, "--no-wait", "--openbot-root", openbotRoot],
      env,
    );
    expect(syncRes.exitCode).toBe(0);
    expect(syncRes.stdout).toContain("memory/a\\b.md");
    expect(syncRes.stdout).toContain(".agents/skills/notes/s\\x.md");
  });

  itLinux("export and migrate from Buzz exit 0 and print each left-out name with its reason", async () => {
    const root = makeTmp("arbory-cli-buzz-unusual-");
    const pack = join(root, "pack");
    const outside = join(root, "outside");
    const arboryHome = join(root, ".arbory");
    for (const d of [".plugin", "personas", "skills/good", "assets/imported"]) {
      mkdirSync(join(pack, d), { recursive: true });
    }
    mkdirSync(outside, { recursive: true });
    mkdirSync(arboryHome, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE\n");
    writeFileSync(
      join(pack, ".plugin/plugin.json"),
      JSON.stringify({ id: "p", name: "P", version: "1", personas: ["personas/a.persona.md"] }),
    );
    writeFileSync(
      join(pack, "personas/a.persona.md"),
      "---\nname: a\ndisplay_name: A\ndescription: d\n---\nhi\n",
    );
    writeFileSync(join(pack, "skills/good/SKILL.md"), "---\nname: good\n---\n");
    writeFileSync(join(pack, "skills/good/a\\b.md"), "x\n");
    writeFileSync(Buffer.concat([Buffer.from(join(pack, "assets/imported/b")), Buffer.from([0xff]), Buffer.from(".md")]), "x\n");
    symlinkSync("/etc", Buffer.concat([Buffer.from(join(pack, "skills/good/l")), Buffer.from([0xff])]));
    writeFileSync(join(pack, "skills/good/t\uFFFD"), "twin\n");
    symlinkSync(join(outside, "secret.txt"), Buffer.concat([Buffer.from(join(pack, "skills/good/t")), Buffer.from([0xff])]));
    symlinkSync(Buffer.concat([Buffer.from("t"), Buffer.from([0xff])]), join(pack, "skills/good/thru.md"));
    const engramsPath = join(root, "engrams.jsonl");
    writeFileSync(engramsPath, '{"slug":"mem/ok","value":"1"}\n{"slug":"mem/caf\u00e9","value":"2"}\n');

    const bundlePath = join(root, "buzz.zip");
    const exportRes = await runCli(
      ["export", "--from", "buzz", "--source", pack, "--engrams", engramsPath, "--out", bundlePath],
      { ARBORY_HOME: arboryHome },
    );
    expect(exportRes.exitCode, exportRes.stderr).toBe(0);
    for (const expected of [
      `skills/good/a\\b.md — ${BACKSLASH_NAME_DETAIL}`,
      `assets/imported/b\uFFFD.md — ${NOT_UTF8_NAME_DETAIL}`,
      `skills/good/l\uFFFD — ${NOT_UTF8_LINK_DETAIL}`,
      `skills/good/t\uFFFD — ${NOT_UTF8_LINK_DETAIL}`,
      `skills/good/thru.md — ${LINK_THROUGH_NOT_UTF8_DETAIL}`,
      `nip-ae:mem/caf\u00e9 — ${MEMORY_SLUG_DETAIL}`,
    ]) {
      expect(exportRes.stdout).toContain(expected);
    }

    const migrateOut = join(root, "migrated.zip");
    const migrateRes = await runCli(
      ["migrate", "--from", "buzz", "--source", pack, "--engrams", engramsPath, "--to", "openclaw", "--out", migrateOut],
      { ARBORY_HOME: arboryHome },
    );
    expect(migrateRes.exitCode, migrateRes.stderr).toBe(0);
    for (const expected of [
      `skills/good/a\\b.md — ${BACKSLASH_NAME_DETAIL}`,
      `assets/imported/b\uFFFD.md — ${NOT_UTF8_NAME_DETAIL}`,
      `skills/good/l\uFFFD — ${NOT_UTF8_LINK_DETAIL}`,
      `skills/good/t\uFFFD — ${NOT_UTF8_LINK_DETAIL}`,
      `skills/good/thru.md — ${LINK_THROUGH_NOT_UTF8_DETAIL}`,
      `nip-ae:mem/caf\u00e9 — ${MEMORY_SLUG_DETAIL}`,
    ]) {
      expect(migrateRes.stdout).toContain(expected);
    }
  });
});
