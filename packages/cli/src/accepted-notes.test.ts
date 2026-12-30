import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AgentIdentityRegistry, buildBundle, LocalSnapshotStore, sha256Hex } from "@arbory/core";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  onLinkSync: null as null | ((existingPath: string, newPath: string) => void),
  onAfterLinkSync: null as null | ((existingPath: string, newPath: string) => void),
  onRenameSync: null as null | ((oldPath: string, newPath: string) => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync(existingPath: Parameters<typeof actual.linkSync>[0], newPath: Parameters<typeof actual.linkSync>[1]) {
      hooks.onLinkSync?.(String(existingPath), String(newPath));
      const res = actual.linkSync(existingPath, newPath);
      hooks.onAfterLinkSync?.(String(existingPath), String(newPath));
      return res;
    },
    renameSync(oldPath: Parameters<typeof actual.renameSync>[0], newPath: Parameters<typeof actual.renameSync>[1]) {
      hooks.onRenameSync?.(String(oldPath), String(newPath));
      return actual.renameSync(oldPath, newPath);
    },
  };
});

import { startFakeArbory, type FakeArboryServer, type NotesMode } from "../../../test/fake-arbory.js";
import {
  addKnownNotes,
  canTakeNotes,
  getSyncStatePath,
  isNotePath,
  loadKnownNotes,
  loadSyncState,
  loginWithToken,
  mayRemoveNote,
  mayWriteNote,
  reconcileDaemonOnce,
  reserveKnownNote,
  runApply,
  setAgentEditPermission,
  updateAgentSyncState,
} from "./index.js";

const tmpDirs: string[] = [];
const servers: FakeArboryServer[] = [];

function makeTmp(prefix = "arbory-notes-"): string {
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
  hooks.onLinkSync = null;
  hooks.onAfterLinkSync = null;
  hooks.onRenameSync = null;
  vi.restoreAllMocks();
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

interface Fixture {
  root: string;
  stateDir: string;
  ws: string;
  arboryHome: string;
  fake: FakeArboryServer;
  uid: string;
  initialSnapId: string;
}

async function setupSyncedAgent(opts?: { allowRemoteEdits?: boolean }): Promise<Fixture> {
  const root = makeTmp();
  const stateDir = join(root, ".openclaw");
  const ws = join(stateDir, "workspace");
  const arboryHome = join(root, ".arbory");
  mkdirSync(ws, { recursive: true });
  mkdirSync(arboryHome, { recursive: true });

  writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
  writeFileSync(join(ws, "SOUL.md"), "soul-v1\n");
  writeFileSync(join(ws, "MEMORY.md"), "memory-v1\n");

  const fake = await makeFake();
  loginWithToken({
    server: fake.url,
    token: "ek_mach_notes_test",
    allowRemoteEdits: opts?.allowRemoteEdits ?? true,
    hostId: "host-notes",
    arboryHome,
  });

  const adapter = new OpenClawAdapter({
    stateDir,
    identityRegistry: new AgentIdentityRegistry(join(arboryHome, "identities.json")),
  });
  const agents = await adapter.discover({ homeDir: root });
  for (const a of agents) fake.acceptAgent(a.agent_uid);

  const init = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
  expect(init).toHaveLength(1);
  expect(init[0]!.pushed_snapshot_id).toBeTruthy();
  return {
    root,
    stateDir,
    ws,
    arboryHome,
    fake,
    uid: init[0]!.agent_uid,
    initialSnapId: init[0]!.pushed_snapshot_id!,
  };
}

function notePath(hex: string, date = "2026-12-24"): string {
  return `memory/${date}-note-${hex}.md`;
}

describe("accepted notes", () => {
  it("writes an accepted note as a new 0600 file, keeps other files byte-equal, saves a safety copy, and reports in_sync", async () => {
    const f = await setupSyncedAgent();
    const text = "# Note\nRemember to check staging.\n";
    const { path, bundle } = f.fake.acceptNote(f.uid, text, { hex: "0a1b2c3d" });

    const beforeSouls = readFileSync(join(f.ws, "SOUL.md"));
    const beforeMem = readFileSync(join(f.ws, "MEMORY.md"));
    const logs: string[] = [];
    const warns: string[] = [];

    const pass = await reconcileDaemonOnce({
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });

    const absNote = join(f.ws, path);
    expect(existsSync(absNote)).toBe(true);
    expect(readFileSync(absNote, "utf8")).toBe(text);
    if (process.platform !== "win32") {
      expect(statSync(absNote).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(join(f.ws, "SOUL.md")).equals(beforeSouls)).toBe(true);
    expect(readFileSync(join(f.ws, "MEMORY.md")).equals(beforeMem)).toBe(true);

    // Safety copy exists in the local snapshot store.
    const store = new LocalSnapshotStore(join(f.arboryHome, "store"));
    const snapshots = store.listSnapshots(f.uid);
    expect(snapshots.length).toBeGreaterThanOrEqual(2);

    expect(pass[0]!.remote_applied).toContain(path);
    expect(pass[0]!.host_status_reported).toMatchObject({
      status: "in_sync",
      applied_snapshot_id: bundle.manifest.snapshot_id,
      can_take_notes: true,
      conflict_agreed: [],
    });

    // Note text is never printed to log or warn.
    expect(logs.concat(warns).join("\n")).not.toContain("Remember to check staging");
  });

  it("refuses note when confirmation is missing, digest mismatches, or action is undone", async () => {
    const cases: Array<{ label: string; setup: (f: Fixture) => { path: string; soulText: string } }> = [
      {
        label: "no confirmation entry",
        setup: (f) => {
          const { path } = f.fake.acceptNote(f.uid, "unconfirmed note\n", { hex: "11111111", confirm: false });
          f.fake.acceptText(f.uid, "SOUL.md", "soul-unconfirmed\n");
          return { path, soulText: "soul-unconfirmed\n" };
        },
      },
      {
        label: "wrong digest",
        setup: (f) => {
          const { path } = f.fake.acceptNote(f.uid, "wrong digest note\n", { hex: "22222222" });
          f.fake.setNoteConfirmation(f.uid, { path, sha256: "f".repeat(64), action: "accepted" });
          f.fake.acceptText(f.uid, "SOUL.md", "soul-wrong-digest\n");
          return { path, soulText: "soul-wrong-digest\n" };
        },
      },
      {
        label: "action undone for a new note",
        setup: (f) => {
          const { path, sha256 } = f.fake.acceptNote(f.uid, "undone new note\n", { hex: "33333333" });
          f.fake.setNoteConfirmation(f.uid, { path, sha256, action: "undone" });
          f.fake.acceptText(f.uid, "SOUL.md", "soul-undone\n");
          return { path, soulText: "soul-undone\n" };
        },
      },
    ];

    for (const tc of cases) {
      const f = await setupSyncedAgent();
      const { path, soulText } = tc.setup(f);
      const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      expect(existsSync(join(f.ws, path)), tc.label).toBe(false);
      // Other safe file of the same version still arrives.
      expect(readFileSync(join(f.ws, "SOUL.md"), "utf8"), tc.label).toBe(soulText);
      expect(pass[0]!.remote_pending_approval, tc.label).toContain(path);
    }
  });

  const badModes: NotesMode[] = [
    "404",
    "500",
    "bad_json",
    "html",
    "redirect",
    "wrong_agent",
    "wrong_format",
    "duplicate_path",
    "oversize",
    "missing_request",
    "old_request",
  ];

  it.each(badModes)("refuses note on bad /notes response mode '%s' without failing or logging server text", async (mode) => {
    const f = await setupSyncedAgent();
    const { path } = f.fake.acceptNote(f.uid, "note under bad api\n", { hex: "44444444" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-still-lands\n");
    f.fake.setNotesMode(mode);

    const logs: string[] = [];
    const warns: string[] = [];
    const pass = await reconcileDaemonOnce({
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });

    expect(existsSync(join(f.ws, path))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-still-lands\n");
    expect(pass[0]!.remote_pending_approval).toContain(path);
    const combined = logs.concat(warns).join("\n");
    expect(combined).not.toContain("SECRET_SERVER_TEXT");
    expect(combined).not.toContain("note under bad api");
  });

  it("refuses note when /notes hangs (timeout) without failing or writing the note", async () => {
    const f = await setupSyncedAgent();
    const { path } = f.fake.acceptNote(f.uid, "note under hang\n", { hex: "44445555" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-under-hang\n");
    f.fake.setNotesMode("hang");

    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-under-hang\n");
    expect(pass[0]!.remote_pending_approval).toContain(path);
  }, 20_000);

  it("refuses a 6 KiB note while applying other files", async () => {
    const f = await setupSyncedAgent();
    const big = f.fake.acceptNote(f.uid, "a".repeat(6 * 1024), { hex: "55555551" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-size\n");

    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, big.path))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-size\n");
    expect(pass[0]!.remote_pending_approval).toContain(big.path);
  });

  it("refuses an executable note with zero writes", async () => {
    const f = await setupSyncedAgent();
    const exec = f.fake.acceptNote(f.uid, "#!/bin/sh\necho hi\n", { hex: "55555552", executable: true });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-exec\n");

    await expect(
      reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} }),
    ).rejects.toThrow(/executable|skills\//i);
    expect(existsSync(join(f.ws, exec.path))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-v1\n");
  });

  it.each([
    ["upper-case hex", "memory/2026-12-24-note-0A1B2C3D.md"],
    ["7 hex chars", "memory/2026-12-24-note-0a1b2c3.md"],
    ["9 hex chars", "memory/2026-12-24-note-0a1b2c3d4.md"],
    ["upper-case extension", "memory/2026-12-24-note-0a1b2c3d.MD"],
    ["subfolder", "memory/sub/2026-12-24-note-0a1b2c3d.md"],
    ["impossible date", "memory/2026-02-30-note-0a1b2c3d.md"],
    ["other memory file", "memory/2026-12-24.md"],
  ])("refuses invalid note path (%s): %s", async (_label, badPath) => {
    const f = await setupSyncedAgent();
    const content = "invalid path note\n";
    f.fake.putFile(f.uid, badPath, content, {
      slot: "memory_daily",
      mimeType: "text/markdown",
      trustState: "unknown",
    });
    f.fake.setNoteConfirmation(f.uid, { path: badPath, sha256: sha256Hex(Buffer.from(content)), action: "accepted" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-bad-path\n");

    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, badPath))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-bad-path\n");
    expect(pass[0]!.remote_pending_approval).toContain(badPath);
  });

  it("refuses note when matched by .arboryignore and reports can_take_notes: false", async () => {
    const f = await setupSyncedAgent();
    writeFileSync(join(f.ws, ".arboryignore"), "memory/*.md\n");
    const { path } = f.fake.acceptNote(f.uid, "ignored note\n", { hex: "66666661" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-ignored\n");

    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-ignored\n");
    expect(pass[0]!.remote_pending_approval).toContain(path);
    expect(pass[0]!.host_status_reported?.can_take_notes).toBe(false);
  });

  it("refuses note when memory is a symlink and reports can_take_notes: false", async () => {
    const f = await setupSyncedAgent();
    const realTarget = join(f.ws, "alt-memory");
    mkdirSync(realTarget, { recursive: true });
    symlinkSync("alt-memory", join(f.ws, "memory"));

    const { path } = f.fake.acceptNote(f.uid, "symlink memory note\n", { hex: "66666662" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-symlink-mem\n");

    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(realTarget, "2026-12-24-note-66666662.md"))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-symlink-mem\n");
    expect(pass[0]!.host_status_reported?.can_take_notes).toBe(false);
    expect(pass[0]!.remote_pending_approval.includes(path) || pass[0]!.remote_conflicts.includes(path)).toBe(true);
  });

  it("refuses note when a dangling symlink exists with that name (path guard rejects version)", async () => {
    const f = await setupSyncedAgent();
    const rel = notePath("66666663");
    mkdirSync(join(f.ws, "memory"), { recursive: true });
    symlinkSync("missing-target", join(f.ws, rel));

    f.fake.acceptNote(f.uid, "dangling note\n", { hex: "66666663" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-dangling\n");

    await expect(
      reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} }),
    ).rejects.toThrow(/symlink/i);
    expect(lstatSync(join(f.ws, rel)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(f.ws, "memory", "missing-target"))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-v1\n");
  });

  it("reports a conflict and keeps local text when a file already exists with that name", async () => {
    const f = await setupSyncedAgent();
    const rel = notePath("66666664");
    mkdirSync(join(f.ws, "memory"), { recursive: true });
    writeFileSync(join(f.ws, rel), "existing local text\n");

    f.fake.acceptNote(f.uid, "remote note text\n", { hex: "66666664" });
    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(readFileSync(join(f.ws, rel), "utf8")).toBe("existing local text\n");
    expect(pass[0]!.remote_conflicts).toContain(rel);
    expect(pass[0]!.host_status_reported?.conflict_agreed).toEqual([{ path: rel, agreed_sha256: null }]);
  });

  it("refuses note when agreed state is unknown", async () => {
    const root = makeTmp();
    const stateDir = join(root, ".openclaw");
    const ws = join(stateDir, "workspace");
    const arboryHome = join(root, ".arbory");
    mkdirSync(ws, { recursive: true });
    mkdirSync(arboryHome, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "SOUL.md"), "soul-v1\n");

    const fake = await makeFake();
    loginWithToken({
      server: fake.url,
      token: "ek_mach_unknown_state",
      allowRemoteEdits: true,
      hostId: "host-unknown",
      arboryHome,
    });

    const adapter = new OpenClawAdapter({
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(arboryHome, "identities.json")),
    });
    const agent = (await adapter.discover({ homeDir: root }))[0]!;
    const col = await adapter.collect(agent);
    const seed = buildBundle({ agent_uid: agent.agent_uid, actor: { kind: "cli" }, collection: col });
    fake.acceptAgent(agent.agent_uid);
    fake.setRemoteLatest(agent.agent_uid, seed);
    const { path } = fake.acceptNote(agent.agent_uid, "note with unknown agreed state\n", { hex: "66666665" });

    // No sync-state.json exists on this machine yet.
    const pass = await reconcileDaemonOnce({ stateDir, arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(ws, path))).toBe(false);
    expect(pass[0]!.remote_pending_approval).toContain(path);
  });

  it("does not request /notes when edits are disabled or when version has no note candidate", async () => {
    // 1. Edits disabled.
    const fDisabled = await setupSyncedAgent({ allowRemoteEdits: false });
    fDisabled.fake.acceptNote(fDisabled.uid, "note while disabled\n", { hex: "77777771" });
    fDisabled.fake.clearNotesRequests();
    await reconcileDaemonOnce({ stateDir: fDisabled.stateDir, arboryHome: fDisabled.arboryHome, log: () => {}, warn: () => {} });
    expect(fDisabled.fake.notesRequestCount(fDisabled.uid)).toBe(0);

    // 2. Edits enabled, no note candidate in version.
    const fEnabled = await setupSyncedAgent({ allowRemoteEdits: true });
    fEnabled.fake.acceptText(fEnabled.uid, "SOUL.md", "soul-no-note\n");
    fEnabled.fake.clearNotesRequests();
    await reconcileDaemonOnce({ stateDir: fEnabled.stateDir, arboryHome: fEnabled.arboryHome, log: () => {}, warn: () => {} });
    expect(fEnabled.fake.notesRequestCount(fEnabled.uid)).toBe(0);
    expect(readFileSync(join(fEnabled.ws, "SOUL.md"), "utf8")).toBe("soul-no-note\n");
  });

  it("reports can_take_notes true when edits are disabled and memory is absent", async () => {
    const f = await setupSyncedAgent({ allowRemoteEdits: false });
    expect(existsSync(join(f.ws, "memory"))).toBe(false);
    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(pass[0]!.host_status_reported?.remote_edits_enabled).toBe(false);
    expect(pass[0]!.host_status_reported?.can_take_notes).toBe(true);
  });

  it("retries failed /notes check without a newer version, and also after a local memory upload", async () => {
    const f = await setupSyncedAgent();
    const { path } = f.fake.acceptNote(f.uid, "retry note\n", { hex: "88888881" });
    f.fake.setNotesMode("500");

    const warns1: string[] = [];
    const pass1 = await reconcileDaemonOnce({
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      log: () => {},
      warn: (m) => warns1.push(m),
    });
    expect(existsSync(join(f.ws, path))).toBe(false);
    expect(pass1[0]!.remote_pending_approval).toContain(path);

    // Second pass still fails: should not spam "could not check" on retry.
    const warns2: string[] = [];
    await reconcileDaemonOnce({
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      log: () => {},
      warn: (m) => warns2.push(m),
    });
    expect(warns2.join("\n")).not.toMatch(/could not check/i);

    // API recovers; NO newer remote version is created.
    f.fake.setNotesMode("ok");
    const pass3 = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(true);
    expect(readFileSync(join(f.ws, path), "utf8")).toBe("retry note\n");
    expect(pass3[0]!.host_status_reported?.status).toBe("in_sync");

    // Second case: API fails, then local MEMORY.md changes and uploads before API recovers.
    const note2 = f.fake.acceptNote(f.uid, "retry after upload\n", { hex: "88888882" });
    f.fake.setNotesMode("500");
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, note2.path))).toBe(false);

    writeFileSync(join(f.ws, "MEMORY.md"), "memory-v2\n");
    f.fake.setNotesMode("ok");
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, note2.path))).toBe(true);
    expect(readFileSync(join(f.ws, "MEMORY.md"), "utf8")).toBe("memory-v2\n");
  });

  it("handles note undo: confirmed removes it, unconfirmed keeps it, locally changed becomes conflict with conflict_agreed", async () => {
    // 1. Confirmed undo removes note and keeps later memories.
    const f = await setupSyncedAgent();
    const { path } = f.fake.acceptNote(f.uid, "undo me\n", { hex: "99999991" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(true);

    writeFileSync(join(f.ws, "MEMORY.md"), "later memory kept\n");
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

    f.fake.undoNote(f.uid, path, { confirm: true });
    const undoPass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(false);
    expect(readFileSync(join(f.ws, "MEMORY.md"), "utf8")).toBe("later memory kept\n");
    expect(undoPass[0]!.host_status_reported?.status).toBe("in_sync");

    // 2. Unconfirmed undo leaves note on disk.
    const n2 = f.fake.acceptNote(f.uid, "keep if unconfirmed\n", { hex: "99999992" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, n2.path))).toBe(true);

    f.fake.undoNote(f.uid, n2.path, { confirm: false });
    const unconfPass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, n2.path))).toBe(true);
    expect(unconfPass[0]!.remote_pending_approval).toContain(n2.path);

    // 3. Locally changed note + confirmed undo -> conflict with conflict_agreed = original digest.
    const n3 = f.fake.acceptNote(f.uid, "original note text\n", { hex: "99999993" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    writeFileSync(join(f.ws, n3.path), "agent edited this note\n");
    f.fake.undoNote(f.uid, n3.path, { confirm: true });

    const conflictPass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(readFileSync(join(f.ws, n3.path), "utf8")).toBe("agent edited this note\n");
    expect(conflictPass[0]!.remote_conflicts).toContain(n3.path);
    expect(conflictPass[0]!.host_status_reported?.conflict_agreed).toEqual([
      { path: n3.path, agreed_sha256: n3.sha256 },
    ]);
  });

  it("never brings back a deleted note, even on rollback while /notes still says accepted", async () => {
    const f = await setupSyncedAgent();
    const { path, bundle: snapWithNote } = f.fake.acceptNote(f.uid, "once agreed note\n", { hex: "aaaaaaa1" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(true);

    // Delete locally; a newer version arrives BEFORE the deletion is uploaded.
    rmSync(join(f.ws, path));
    f.fake.acceptText(f.uid, "SOUL.md", "soul-after-local-delete\n");
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(false);

    // Run another pass so the deletion is uploaded.
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

    // Roll back on server to snapshot that contains the note while /notes still says "accepted".
    f.fake.rollback(f.uid, snapWithNote.manifest.snapshot_id);
    const rbPass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(false);
    expect(rbPass[0]!.remote_applied).not.toContain(path);

    // Verify known_notes is stored in local sync-state.json only.
    const state = loadSyncState(f.arboryHome)[f.uid] as { known_notes?: string[] } | undefined;
    expect(state?.known_notes).toContain(path);
  });

  it("keeps a locally changed note when a newer version brings the original back", async () => {
    const f = await setupSyncedAgent();
    const { path, bundle: snapWithNote } = f.fake.acceptNote(f.uid, "v1 note\n", { hex: "aaaaaaa2" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

    writeFileSync(join(f.ws, path), "agent modified note\n");
    f.fake.acceptText(f.uid, "SOUL.md", "soul-during-edit\n");
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(readFileSync(join(f.ws, path), "utf8")).toBe("agent modified note\n");

    f.fake.rollback(f.uid, snapWithNote.manifest.snapshot_id);
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(readFileSync(join(f.ws, path), "utf8")).toBe("agent modified note\n");
  });

  it("filters invalid entries out of known_notes in loadSyncState", async () => {
    const f = await setupSyncedAgent();
    const statePath = getSyncStatePath(f.arboryHome);
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, Record<string, unknown>>;
    raw[f.uid]!.known_notes = [
      "memory/2026-12-24-note-0a1b2c3d.md",
      "memory/not-a-note.md",
      "../escape.md",
      "memory/2026-02-30-note-0a1b2c3d.md",
      123,
    ];
    writeFileSync(statePath, JSON.stringify(raw));

    const loaded = loadSyncState(f.arboryHome)[f.uid] as { known_notes?: string[] } | undefined;
    expect(loaded?.known_notes).toEqual(["memory/2026-12-24-note-0a1b2c3d.md"]);
  });

  it("does not write a note that contains a secret", async () => {
    const f = await setupSyncedAgent();
    const secretNote = "Here is a leaked token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\n";
    const { path } = f.fake.acceptNote(f.uid, secretNote, { hex: "bbbbbbb1" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-secret-test\n");

    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-secret-test\n");
    expect(pass[0]!.remote_pending_approval).toContain(path);
  });

  it("keeps the uploaded manifest top-level and file keys unchanged (no new fields)", async () => {
    const f = await setupSyncedAgent();
    const adapter = new OpenClawAdapter({ stateDir: f.stateDir });
    const agent = (await adapter.discover({ homeDir: f.root }))[0]!;
    const col = await adapter.collect(agent);
    const refBundle = buildBundle({ agent_uid: f.uid, actor: { kind: "cli" }, collection: col });
    const refTopKeys = Object.keys(refBundle.manifest).sort();
    const refFileKeys = Object.keys(refBundle.manifest.files[0]!).sort();

    // Accept a note so known_notes is populated locally, then upload a new version.
    const { path } = f.fake.acceptNote(f.uid, "manifest check note\n", { hex: "ccccccc1" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(true);

    writeFileSync(join(f.ws, "MEMORY.md"), "memory-manifest-check\n");
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

    const pushed = f.fake.pushedSnapshots.at(-1)!;
    expect(Object.keys(pushed.manifest).sort()).toEqual(refTopKeys);
    for (const fileEntry of pushed.manifest.files) {
      expect(Object.keys(fileEntry).sort()).toEqual(refFileKeys);
    }
  });

  it("sends conflict_agreed: [] when hostStatusPaths drops conflict paths (>500 or >512 chars)", async () => {
    // 1. 501 conflict paths -> conflict_paths capped at 500, conflict_agreed must be [].
    const f501 = await setupSyncedAgent();
    for (let i = 0; i < 501; i++) {
      const name = `skills/s${i}/SKILL.md`;
      mkdirSync(join(f501.ws, `skills/s${i}`), { recursive: true });
      writeFileSync(join(f501.ws, name), `---\nname: s${i}\n---\nlocal-${i}\n`);
    }
    // Upload base with 501 skill files.
    await reconcileDaemonOnce({ stateDir: f501.stateDir, arboryHome: f501.arboryHome, log: () => {}, warn: () => {} });
    const baseSnap = f501.fake.getLatest(f501.uid)!;
    const remoteCandidates = baseSnap.manifest.files.map((mf) => ({
      bundle_path: mf.bundle_path,
      runtime_path: mf.runtime_path,
      slot: mf.slot,
      bytes: mf.runtime_path.startsWith("skills/s")
        ? new TextEncoder().encode(`---\nname: remote\n---\nremote-${mf.runtime_path}\n`)
        : new Uint8Array(baseSnap.blobs.get(mf.bundle_path)!),
      executable: mf.executable,
      mime_type: mf.mime_type,
      trust_state: mf.trust_state,
    }));
    const remote501 = buildBundle({
      agent_uid: f501.uid,
      parent_snapshot_id: baseSnap.manifest.snapshot_id,
      actor: { kind: "web", user_id: "web-1" },
      collection: {
        source: baseSnap.manifest.source,
        agent: baseSnap.manifest.agent,
        candidates: remoteCandidates,
        skipped: [],
        unrestorable: [],
      },
    });
    f501.fake.setRemoteLatest(f501.uid, remote501);
    for (let i = 0; i < 501; i++) {
      writeFileSync(join(f501.ws, `skills/s${i}/SKILL.md`), `---\nname: s${i}\n---\nlocal-edit-${i}\n`);
    }
    await reconcileDaemonOnce({ stateDir: f501.stateDir, arboryHome: f501.arboryHome, log: () => {}, warn: () => {} });
    const report501 = f501.fake.hostStatusReports.at(-1)!.payload;
    expect(report501.conflict_paths.length).toBe(500);
    expect(report501.conflict_agreed).toEqual([]);

    // 2. Single conflict path longer than 512 characters -> dropped by hostStatusPaths -> conflict_agreed must be [].
    const fLong = await setupSyncedAgent();
    const longSeg = "a".repeat(200);
    const longRel = `skills/${longSeg}/${longSeg}/${"b".repeat(120)}/SKILL.md`;
    expect(longRel.length).toBeGreaterThan(512);
    const longDir = join(fLong.ws, `skills/${longSeg}/${longSeg}/${"b".repeat(120)}`);
    mkdirSync(longDir, { recursive: true });
    writeFileSync(join(longDir, "SKILL.md"), "local-long-v1\n");
    await reconcileDaemonOnce({ stateDir: fLong.stateDir, arboryHome: fLong.arboryHome, log: () => {}, warn: () => {} });

    fLong.fake.acceptText(fLong.uid, longRel, "remote-long-v2\n", { slot: "skill" });
    writeFileSync(join(longDir, "SKILL.md"), "local-long-edit\n");
    await reconcileDaemonOnce({ stateDir: fLong.stateDir, arboryHome: fLong.arboryHome, log: () => {}, warn: () => {} });
    const reportLong = fLong.fake.hostStatusReports.at(-1)!.payload;
    expect(reportLong.conflict_paths).toEqual([]);
    expect(reportLong.conflict_agreed).toEqual([]);
  });

  it("reports null in conflict_agreed for legacy unknown or ambiguous agreed keys", async () => {
    const f = await setupSyncedAgent();
    const statePath = getSyncStatePath(f.arboryHome);
    const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, { agreed_file_shas: Record<string, string> }>;
    // Ambiguous: both workspace/SOUL.md and SOUL.md exist.
    state[f.uid]!.agreed_file_shas["SOUL.md"] = "1".repeat(64);
    // Non-64-hex legacy marker.
    state[f.uid]!.agreed_file_shas["workspace/AGENTS.md"] = "__unknown_legacy_applied__";
    writeFileSync(statePath, JSON.stringify(state));

    f.fake.acceptText(f.uid, "SOUL.md", "remote-soul\n");
    f.fake.acceptText(f.uid, "AGENTS.md", "remote-agents\n");
    writeFileSync(join(f.ws, "SOUL.md"), "local-soul\n");
    writeFileSync(join(f.ws, "AGENTS.md"), "local-agents\n");

    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    const agreed = pass[0]!.host_status_reported?.conflict_agreed ?? [];
    expect(agreed).toEqual(
      expect.arrayContaining([
        { path: "SOUL.md", agreed_sha256: null },
        { path: "AGENTS.md", agreed_sha256: null },
      ]),
    );
  });

  it("canTakeNotes returns false for OpenBot and true for OpenClaw", () => {
    const root = makeTmp();
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    expect(canTakeNotes({ runtime: "openclaw", workspace_path: ws })).toBe(true);
    expect(canTakeNotes({ runtime: "openbot", workspace_path: ws })).toBe(false);
  });

  it("sends a fresh 32-hex request id and Cache-Control: no-store on each /notes request", async () => {
    const f = await setupSyncedAgent();
    f.fake.acceptNote(f.uid, "nonce check 1\n", { hex: "01020301" });
    f.fake.clearNotesRequests();
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

    f.fake.acceptNote(f.uid, "nonce check 2\n", { hex: "01020302" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

    expect(f.fake.notesRequests.length).toBeGreaterThanOrEqual(2);
    const req1 = f.fake.notesRequests[0]!;
    const req2 = f.fake.notesRequests[1]!;
    expect(req1.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(req2.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(req1.requestId).not.toBe(req2.requestId);
    expect(req1.cacheControl).toBe("no-store");
    expect(req2.cacheControl).toBe("no-store");
  });

  it("writes empty marker files in known-notes/<uid>/ (dirs 0700, files 0600) with no note text", async () => {
    const f = await setupSyncedAgent();
    const secretMarker = "UNIQUE_NOTE_BODY_SHOULD_NOT_BE_IN_KNOWN_NOTES";
    const { path } = f.fake.acceptNote(f.uid, `${secretMarker}\n`, { hex: "01020303" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

    const rootDir = join(f.arboryHome, "known-notes");
    const agentDir = join(rootDir, f.uid);
    const markerPath = join(agentDir, basename(path));
    expect(existsSync(markerPath)).toBe(true);
    expect(lstatSync(markerPath).isFile()).toBe(true);
    expect(readFileSync(markerPath).byteLength).toBe(0);
    if (process.platform !== "win32") {
      expect(statSync(rootDir).mode & 0o777).toBe(0o700);
      expect(statSync(agentDir).mode & 0o777).toBe(0o700);
      expect(statSync(markerPath).mode & 0o777).toBe(0o600);
    }
  });

  it("ignores non-note filenames like .DS_Store inside known-notes/ and known-notes/<uid>/", async () => {
    const f = await setupSyncedAgent();
    const rootDir = join(f.arboryHome, "known-notes");
    const agentDir = join(rootDir, f.uid);
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(rootDir, ".DS_Store"), "root junk", { mode: 0o600 });
    writeFileSync(join(agentDir, ".DS_Store"), "agent junk", { mode: 0o600 });

    const { path } = f.fake.acceptNote(f.uid, "ds store ignored\n", { hex: "0102030b" });
    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(true);
    expect(pass[0]!.host_status_reported?.can_take_notes).toBe(true);
  });

  it("does not let allow-edits for pairing B open an in-flight daemon pass captured with pairing A (host off)", async () => {
    const f = await setupSyncedAgent({ allowRemoteEdits: false });
    const fakeB = await makeFake();
    fakeB.acceptAgent(f.uid);

    // Prepare updates on A (must NOT be written) and B (must arrive on the next pass).
    const noteA = f.fake.acceptNote(f.uid, "note from server A\n", { hex: "aa000001" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-from-A\n");
    f.fake.clearNotesRequests();

    let switched = false;
    f.fake.setOnLatestRequest(async () => {
      if (switched) return;
      switched = true;
      loginWithToken({ server: fakeB.url, token: "ek_mach_server_b", allowRemoteEdits: false, arboryHome: f.arboryHome });
      await setAgentEditPermission({ agentSelector: "main", allowed: true, stateDir: f.stateDir, arboryHome: f.arboryHome });
    });

    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(switched).toBe(true);
    expect(existsSync(join(f.ws, noteA.path))).toBe(false);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-v1\n");
    expect(f.fake.notesRequestCount(f.uid)).toBe(0);

    // Next pass uses pairing B: seed B with the initial snapshot, then accept and receive B's note.
    fakeB.setRemoteLatest(f.uid, f.fake.getHistory(f.uid)[0]!);
    const noteB = fakeB.acceptNote(f.uid, "note from server B\n", { hex: "bb000001" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, noteB.path))).toBe(true);
    expect(readFileSync(join(f.ws, noteB.path), "utf8")).toBe("note from server B\n");
  });

  it("keeps the host-switch rule for an in-flight daemon pass captured with pairing A (host on) when pairing B gets allow-edits", async () => {
    const f = await setupSyncedAgent({ allowRemoteEdits: true });
    const fakeB = await makeFake();
    fakeB.acceptAgent(f.uid);

    const noteA = f.fake.acceptNote(f.uid, "host-on note from A\n", { hex: "aa000002" });
    f.fake.acceptText(f.uid, "SOUL.md", "soul-host-on-A\n");

    let switched = false;
    f.fake.setOnLatestRequest(async () => {
      if (switched) return;
      switched = true;
      loginWithToken({ server: fakeB.url, token: "ek_mach_server_b2", allowRemoteEdits: false, arboryHome: f.arboryHome });
      await setAgentEditPermission({ agentSelector: "main", allowed: true, stateDir: f.stateDir, arboryHome: f.arboryHome });
    });

    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(switched).toBe(true);
    // Pairing B's "on" entry counts as no entry for A, so A's own host switch (on) applies.
    expect(existsSync(join(f.ws, noteA.path))).toBe(true);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-host-on-A\n");
  });

  it("works when ARBORY_HOME itself is a symlink (note arrives, state loss still backs up MEMORY.md and keeps deleted note absent)", async () => {
    const f = await setupSyncedAgent();
    const linkedHome = join(f.root, "arbory-link");
    symlinkSync(f.arboryHome, linkedHome);

    const { path, bundle: snapWithNote } = f.fake.acceptNote(f.uid, "note under linked home\n", { hex: "0102030c" });
    const pass1 = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: linkedHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(true);
    expect(pass1[0]!.host_status_reported?.can_take_notes).toBe(true);

    // Delete the note locally, upload the deletion, then lose sync-state.json.
    rmSync(join(f.ws, path));
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: linkedHome, log: () => {}, warn: () => {} });
    rmSync(getSyncStatePath(linkedHome), { force: true });

    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: linkedHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(false);

    writeFileSync(join(f.ws, "MEMORY.md"), "updated after state loss\n");
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: linkedHome, log: () => {}, warn: () => {} });
    expect(Buffer.from(f.fake.getLatest(f.uid)!.blobs.get("workspace/MEMORY.md")!).toString("utf8")).toBe(
      "updated after state loss\n",
    );

    // Roll back on server to snapshot with the deleted note while /notes still says "accepted".
    f.fake.rollback(f.uid, snapWithNote.manifest.snapshot_id);
    for (let i = 0; i < 3; i++) {
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: linkedHome, log: () => {}, warn: () => {} });
      expect(existsSync(join(f.ws, path))).toBe(false);
    }
  });

  it("reserveKnownNote returns true once, then false, and never follows a symlink", () => {
    const home = makeTmp("arbory-reserve-");
    const uid = "openclaw_main_1234";
    const rel = "memory/2026-12-24-note-aabbccdd.md";
    expect(reserveKnownNote(home, uid, rel)).toBe(true);
    expect(reserveKnownNote(home, uid, rel)).toBe(false);

    const linkRel = "memory/2026-12-24-note-11223344.md";
    const target = join(home, "outside-target");
    const markerPath = join(home, "known-notes", uid, basename(linkRel));
    symlinkSync(target, markerPath);
    let outcome: boolean | "threw";
    try {
      outcome = reserveKnownNote(home, uid, linkRel);
    } catch {
      outcome = "threw";
    }
    expect(outcome === false || outcome === "threw").toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(loadKnownNotes(home).readable).toBe(true);
  });

  it.each([
    { label: "only sync-state.json deleted", deleteKnownNotes: false },
    { label: "both sync-state.json and known-notes/ deleted (local store proves it)", deleteKnownNotes: true },
  ])("does not bring back a deleted note after rollback when $label", async ({ deleteKnownNotes }) => {
    const f = await setupSyncedAgent();
    const { path, bundle: snapWithNote } = f.fake.acceptNote(f.uid, "once agreed forever\n", { hex: "01020304" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(true);

    // Delete locally and upload the deletion.
    rmSync(join(f.ws, path));
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

    // Lose local state file(s).
    rmSync(getSyncStatePath(f.arboryHome), { force: true });
    if (deleteKnownNotes) {
      rmSync(join(f.arboryHome, "known-notes"), { recursive: true, force: true });
    }

    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, path))).toBe(false);

    // Roll back on server to snapshot that contains the note while /notes still says "accepted".
    f.fake.rollback(f.uid, snapWithNote.manifest.snapshot_id);
    for (let i = 0; i < 3; i++) {
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      expect(existsSync(join(f.ws, path))).toBe(false);
    }
  });

  it.each([
    {
      label: "runApply({ yes: true })",
      recover: async (f: Awaited<ReturnType<typeof setupSyncedAgent>>) => {
        await runApply({
          agentSelector: f.uid,
          stateDir: f.stateDir,
          arboryHome: f.arboryHome,
          yes: true,
        });
      },
    },
    {
      label: "sync with replaceCopy",
      recover: async (f: Awaited<ReturnType<typeof setupSyncedAgent>>) => {
        await reconcileDaemonOnce(
          {
            stateDir: f.stateDir,
            arboryHome: f.arboryHome,
            agentSelector: f.uid,
            log: () => {},
            warn: () => {},
          },
          undefined,
          { replaceCopy: true },
        );
      },
    },
  ])(
    "does not bring back a deleted note after losing both state files and recovering with $label",
    async ({ recover }) => {
      const f = await setupSyncedAgent();
      const { path, bundle: snapWithNote } = f.fake.acceptNote(f.uid, "deleted before both files lost\n", {
        hex: "01020309",
      });
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      expect(existsSync(join(f.ws, path))).toBe(true);

      // Delete locally and upload the deletion.
      rmSync(join(f.ws, path));
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });

      // Lose both sync-state.json and known-notes/ while keeping the local store.
      rmSync(getSyncStatePath(f.arboryHome), { force: true });
      rmSync(join(f.arboryHome, "known-notes"), { recursive: true, force: true });

      // First agreed map is recreated via runApply --yes or sync --replace-copy.
      await recover(f);
      expect(existsSync(join(f.ws, path))).toBe(false);

      // Roll back on server to snapshot with the deleted note while /notes still says "accepted".
      f.fake.rollback(f.uid, snapWithNote.manifest.snapshot_id);
      for (let i = 0; i < 3; i++) {
        await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
        expect(existsSync(join(f.ws, path))).toBe(false);
      }

      // A genuinely new note with a different name still arrives.
      const { path: newPath } = f.fake.acceptNote(f.uid, "fresh note after recovery\n", { hex: "0102030a" });
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      expect(existsSync(join(f.ws, newPath))).toBe(true);
      expect(readFileSync(join(f.ws, newPath), "utf8")).toBe("fresh note after recovery\n");
    },
  );

  it.each([
    {
      label: "known-notes is a file",
      setup: (home: string) => writeFileSync(join(home, "known-notes"), "not a dir", { mode: 0o600 }),
      cleanup: () => {},
      skipRoot: false,
    },
    {
      label: "known-notes is a symlink",
      setup: (home: string) => {
        const target = join(home, "known-notes-target");
        mkdirSync(target, { mode: 0o700 });
        symlinkSync(target, join(home, "known-notes"));
      },
      cleanup: () => {},
      skipRoot: false,
    },
    {
      label: "agent folder is a symlink",
      setup: (home: string, uid: string) => {
        mkdirSync(join(home, "known-notes"), { recursive: true, mode: 0o700 });
        const target = join(home, "agent-target");
        mkdirSync(target, { mode: 0o700 });
        symlinkSync(target, join(home, "known-notes", uid));
      },
      cleanup: () => {},
      skipRoot: false,
    },
    {
      label: "agent folder has mode 0000",
      setup: (home: string, uid: string) => {
        const agentDir = join(home, "known-notes", uid);
        mkdirSync(agentDir, { recursive: true, mode: 0o700 });
        chmodSync(agentDir, 0o000);
      },
      cleanup: (home: string, uid: string) => {
        try {
          chmodSync(join(home, "known-notes", uid), 0o700);
        } catch {
          // ignore
        }
      },
      skipRoot: true,
    },
  ])("on damaged known-notes/ ($label): skips /notes, keeps note pending, reports can_take_notes false, warns, uploads MEMORY.md", async ({ setup, cleanup, skipRoot }) => {
    if (skipRoot && (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))) {
      return;
    }
    const f = await setupSyncedAgent();
    const knownDir = join(f.arboryHome, "known-notes");
    rmSync(knownDir, { recursive: true, force: true });
    setup(f.arboryHome, f.uid);
    try {
      const { path } = f.fake.acceptNote(f.uid, "blocked by damaged known-notes\n", { hex: "01020305" });
      writeFileSync(join(f.ws, "MEMORY.md"), "backup still works\n");
      f.fake.clearNotesRequests();

      const warns: string[] = [];
      const pass = await reconcileDaemonOnce({
        stateDir: f.stateDir,
        arboryHome: f.arboryHome,
        log: () => {},
        warn: (m) => warns.push(m),
      });

      expect(f.fake.notesRequestCount(f.uid)).toBe(0);
      expect(existsSync(join(f.ws, path))).toBe(false);
      expect(pass[0]!.remote_pending_approval).toContain(path);
      expect(pass[0]!.host_status_reported?.can_take_notes).toBe(false);
      expect(warns.join("\n")).toContain("known-notes");

      if (
        Buffer.from(f.fake.getLatest(f.uid)?.blobs.get("workspace/MEMORY.md") ?? []).toString("utf8") !==
        "backup still works\n"
      ) {
        await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      }
      expect(Buffer.from(f.fake.getLatest(f.uid)!.blobs.get("workspace/MEMORY.md")!).toString("utf8")).toBe(
        "backup still works\n",
      );
    } finally {
      cleanup(f.arboryHome, f.uid);
    }
  });

  it("runApply --yes refuses to overwrite a note created by the agent just before the final create", async () => {
    const f = await setupSyncedAgent();
    const { path } = f.fake.acceptNote(f.uid, "remote note\n", { hex: "f1000001" });
    const abs = join(f.ws, path);

    let raced = false;
    hooks.onLinkSync = (_existing, target) => {
      if (basename(target) === basename(abs) && !raced) {
        raced = true;
        mkdirSync(join(f.ws, "memory"), { recursive: true });
        writeFileSync(abs, "agent wrote first\n");
      }
    };

    const outcome = await runApply({
      agentSelector: f.uid,
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      yes: true,
    });
    expect(raced).toBe(true);
    expect(outcome.mode).toBe("applied");
    if (outcome.mode === "applied") {
      expect(outcome.result.conflicts).toContain(path);
    }
    expect(readFileSync(abs, "utf8")).toBe("agent wrote first\n");
  });

  it("runApply --yes refuses to delete a note modified by the agent just before removal", async () => {
    const f = await setupSyncedAgent();
    const { path } = f.fake.acceptNote(f.uid, "original agreed note\n", { hex: "f1000002" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    const abs = join(f.ws, path);
    expect(existsSync(abs)).toBe(true);

    f.fake.undoNote(f.uid, path);

    let raced = false;
    hooks.onRenameSync = (oldPath, _newPath) => {
      if (oldPath.endsWith(`/${basename(abs)}`) && !raced) {
        raced = true;
        writeFileSync(abs, "agent edited right before removal\n");
      }
    };

    const outcome = await runApply({
      agentSelector: f.uid,
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      yes: true,
    });
    expect(raced).toBe(true);
    expect(outcome.mode).toBe("applied");
    if (outcome.mode === "applied") {
      expect(outcome.result.conflicts).toContain(path);
    }
    expect(existsSync(abs)).toBe(true);
    expect(readFileSync(abs, "utf8")).toBe("agent edited right before removal\n");
  });

  it("backs up a -kept- file left after a crash as a normal memory file and does not treat it as a note", async () => {
    const f = await setupSyncedAgent();
    const keptRel = "memory/2026-12-24-note-12345678-kept-deadbeef.md";
    expect(isNotePath(keptRel)).toBe(false);

    mkdirSync(join(f.ws, "memory"), { recursive: true });
    writeFileSync(join(f.ws, keptRel), "rescued text after crash\n", { mode: 0o600 });

    const pass = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(pass[0]!.pushed_snapshot_id).not.toBeNull();
    expect(f.fake.notesRequestCount(f.uid)).toBe(0);
    expect(readFileSync(join(f.ws, keptRel), "utf8")).toBe("rescued text after crash\n");
    const uploaded = f.fake.getLatest(f.uid)?.blobs.get(`workspace/${keptRel}`);
    expect(uploaded ? Buffer.from(uploaded).toString("utf8") : null).toBe("rescued text after crash\n");
  });

  it("two concurrent reconcileDaemonOnce calls cannot bring back a note deleted after the first create", async () => {
    const f = await setupSyncedAgent();
    const { path } = f.fake.acceptNote(f.uid, "concurrent race note\n", { hex: "f2000001" });
    const abs = join(f.ws, path);

    const realFetch = globalThis.fetch;
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((res) => {
      releaseBarrier = res;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await realFetch(input, init);
      if (url.includes(`/api/v1/sync/agents/${encodeURIComponent(f.uid)}/notes`)) {
        arrived++;
        if (arrived >= 2) releaseBarrier();
        await barrier;
      }
      return res;
    });

    let deletedOnce = false;
    hooks.onAfterLinkSync = (_existing, target) => {
      if (basename(target) === basename(abs) && !deletedOnce) {
        deletedOnce = true;
        rmSync(abs);
      }
    };

    await Promise.all([
      reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} }),
      reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} }),
    ]);

    expect(arrived).toBe(2);
    expect(deletedOnce).toBe(true);
    expect(existsSync(abs)).toBe(false);

    vi.restoreAllMocks();
    hooks.onAfterLinkSync = null;
    for (let i = 0; i < 3; i++) {
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      expect(existsSync(abs)).toBe(false);
    }
  });

  it("runApply --yes concurrent with reconcileDaemonOnce cannot bring back a note deleted after create", async () => {
    const f = await setupSyncedAgent();
    const { path } = f.fake.acceptNote(f.uid, "apply plus daemon race\n", { hex: "f2000002" });
    const abs = join(f.ws, path);

    let deletedOnce = false;
    let releaseDaemon!: () => void;
    const daemonGate = new Promise<void>((res) => {
      releaseDaemon = res;
    });
    let daemonEntered = false;
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await realFetch(input, init);
      if (url.includes(`/api/v1/sync/agents/${encodeURIComponent(f.uid)}/notes`) && !daemonEntered) {
        daemonEntered = true;
        await daemonGate;
      }
      return res;
    });

    hooks.onAfterLinkSync = (_existing, target) => {
      if (basename(target) === basename(abs) && !deletedOnce) {
        deletedOnce = true;
        rmSync(abs);
        releaseDaemon();
      }
    };

    const daemonPromise = reconcileDaemonOnce({
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      log: () => {},
      warn: () => {},
    });
    await vi.waitFor(() => expect(daemonEntered).toBe(true), { timeout: 10_000, interval: 10 });
    await runApply({
      agentSelector: f.uid,
      stateDir: f.stateDir,
      arboryHome: f.arboryHome,
      yes: true,
    });
    releaseDaemon();
    await daemonPromise;

    expect(daemonEntered).toBe(true);
    expect(deletedOnce).toBe(true);
    expect(existsSync(abs)).toBe(false);

    vi.restoreAllMocks();
    hooks.onAfterLinkSync = null;
    for (let i = 0; i < 3; i++) {
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      expect(existsSync(abs)).toBe(false);
    }
  });

  it("keeps a deleted note from coming back even if sync-state.json is deleted, while a new note still arrives", async () => {
    const f = await setupSyncedAgent();
    const first = f.fake.acceptNote(f.uid, "deleted before state loss\n", { hex: "ddddddd1" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, first.path))).toBe(true);

    // Delete the note locally AND wipe sync-state.json.
    rmSync(join(f.ws, first.path));
    rmSync(getSyncStatePath(f.arboryHome), { force: true });

    for (let i = 0; i < 3; i++) {
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      expect(existsSync(join(f.ws, first.path))).toBe(false);
    }

    // A brand-new accepted note with a different name still arrives.
    const second = f.fake.acceptNote(f.uid, "brand new note after state loss\n", { hex: "ddddddd2" });
    await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
    expect(existsSync(join(f.ws, second.path))).toBe(true);
    expect(readFileSync(join(f.ws, second.path), "utf8")).toBe("brand new note after state loss\n");
  });

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))(
    "keeps note pending (not conflict) when memory/ is 0500, uploads other local edits, and writes after chmod 0700",
    async () => {
      const f = await setupSyncedAgent();
      const memDir = join(f.ws, "memory");
      mkdirSync(memDir, { mode: 0o700 });
      chmodSync(memDir, 0o500);
      try {
        const note = f.fake.acceptNote(f.uid, "note under read-only dir\n", { hex: "eeeeeee1" });
        writeFileSync(join(f.ws, "MEMORY.md"), "local edit while readonly\n");

        const pass1 = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
        expect(existsSync(join(f.ws, note.path))).toBe(false);
        expect(pass1[0]!.remote_pending_approval).toContain(note.path);
        expect(pass1[0]!.remote_conflicts).not.toContain(note.path);

        // Local change of another file is still uploaded (either in pass1 or next pass).
        if (!f.fake.getLatest(f.uid)?.blobs.get("workspace/MEMORY.md") || Buffer.from(f.fake.getLatest(f.uid)!.blobs.get("workspace/MEMORY.md")!).toString("utf8") !== "local edit while readonly\n") {
          await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
        }
        const remoteMem = f.fake.getLatest(f.uid)?.blobs.get("workspace/MEMORY.md");
        expect(remoteMem ? Buffer.from(remoteMem).toString("utf8") : null).toBe("local edit while readonly\n");

        // Restore write permission -> note arrives on a later pass.
        chmodSync(memDir, 0o700);
        await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
        expect(existsSync(join(f.ws, note.path))).toBe(true);
        expect(readFileSync(join(f.ws, note.path), "utf8")).toBe("note under read-only dir\n");
      } finally {
        try {
          chmodSync(memDir, 0o700);
        } catch {
          // ignore cleanup error
        }
      }
    },
  );

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))(
    "keeps note pending (not conflict) when undo hits 0500 memory/, applies SOUL.md, backs up MEMORY.md, and removes after chmod 0700",
    async () => {
      const f = await setupSyncedAgent();
      const note = f.fake.acceptNote(f.uid, "note to undo under readonly dir\n", { hex: "eeeeeee2" });
      await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
      expect(existsSync(join(f.ws, note.path))).toBe(true);

      const memDir = join(f.ws, "memory");
      chmodSync(memDir, 0o500);
      try {
        f.fake.undoNote(f.uid, note.path, { confirm: true });
        f.fake.acceptText(f.uid, "SOUL.md", "soul-during-readonly-undo\n");
        writeFileSync(join(f.ws, "MEMORY.md"), "memory-during-readonly-undo\n");

        const pass1 = await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
        expect(existsSync(join(f.ws, note.path))).toBe(true);
        expect(pass1[0]!.remote_pending_approval).toContain(note.path);
        expect(pass1[0]!.remote_conflicts).not.toContain(note.path);
        expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("soul-during-readonly-undo\n");

        // MEMORY.md is backed up in this or the next pass.
        if (
          Buffer.from(f.fake.getLatest(f.uid)?.blobs.get("workspace/MEMORY.md") ?? []).toString("utf8") !==
          "memory-during-readonly-undo\n"
        ) {
          await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
        }
        expect(Buffer.from(f.fake.getLatest(f.uid)!.blobs.get("workspace/MEMORY.md")!).toString("utf8")).toBe(
          "memory-during-readonly-undo\n",
        );

        // Restore write permission -> later pass with NO newer remote version removes the note.
        chmodSync(memDir, 0o700);
        await reconcileDaemonOnce({ stateDir: f.stateDir, arboryHome: f.arboryHome, log: () => {}, warn: () => {} });
        expect(existsSync(join(f.ws, note.path))).toBe(false);
      } finally {
        try {
          chmodSync(memDir, 0o700);
        } catch {
          // ignore cleanup error
        }
      }
    },
  );
});

describe("mayWriteNote and mayRemoveNote direct gates", () => {
  const validRel = "memory/2026-12-24-note-0a1b2c3d.md";
  const validBytes = new TextEncoder().encode("hello note\n");
  const validSha = sha256Hex(validBytes);

  const writeCases: Array<{
    label: string;
    expected: boolean;
    patch?: (base: {
      runtime: "openclaw" | "openbot";
      relPath: string;
      bytes: Uint8Array;
      remoteSha: string;
      executable: boolean;
      confirmations: Map<string, { sha256: string; action: "accepted" | "undone" }> | null;
      agreedFileShas: Record<string, string> | undefined;
      knownNotes: Set<string>;
    }) => void;
  }> = [
    { label: "positive control", expected: true },
    { label: "upper-case hex", expected: false, patch: (b) => { b.relPath = "memory/2026-12-24-note-0A1B2C3D.md"; } },
    { label: "7 hex chars", expected: false, patch: (b) => { b.relPath = "memory/2026-12-24-note-0a1b2c3.md"; } },
    { label: "9 hex chars", expected: false, patch: (b) => { b.relPath = "memory/2026-12-24-note-0a1b2c3d4.md"; } },
    { label: "upper-case .MD", expected: false, patch: (b) => { b.relPath = "memory/2026-12-24-note-0a1b2c3d.MD"; } },
    { label: "subfolder", expected: false, patch: (b) => { b.relPath = "memory/sub/2026-12-24-note-0a1b2c3d.md"; } },
    { label: "impossible date", expected: false, patch: (b) => { b.relPath = "memory/2026-02-30-note-0a1b2c3d.md"; } },
    { label: "other memory file", expected: false, patch: (b) => { b.relPath = "memory/2026-12-24.md"; } },
    {
      label: "wrong digest in map",
      expected: false,
      patch: (b) => { b.confirmations = new Map([[b.relPath, { sha256: "f".repeat(64), action: "accepted" }]]); },
    },
    { label: "wrong remoteSha", expected: false, patch: (b) => { b.remoteSha = "0".repeat(64); } },
    {
      label: "action undone",
      expected: false,
      patch: (b) => { b.confirmations = new Map([[b.relPath, { sha256: validSha, action: "undone" }]]); },
    },
    { label: "executable true", expected: false, patch: (b) => { b.executable = true; } },
    {
      label: "0 bytes",
      expected: false,
      patch: (b) => {
        b.bytes = new Uint8Array(0);
        const s = sha256Hex(b.bytes);
        b.remoteSha = s;
        b.confirmations = new Map([[b.relPath, { sha256: s, action: "accepted" }]]);
      },
    },
    {
      label: "5121 bytes",
      expected: false,
      patch: (b) => {
        b.bytes = new Uint8Array(5121).fill(0x61);
        const s = sha256Hex(b.bytes);
        b.remoteSha = s;
        b.confirmations = new Map([[b.relPath, { sha256: s, action: "accepted" }]]);
      },
    },
    {
      label: "exactly 5120 bytes (allowed)",
      expected: true,
      patch: (b) => {
        b.bytes = new Uint8Array(5120).fill(0x61);
        const s = sha256Hex(b.bytes);
        b.remoteSha = s;
        b.confirmations = new Map([[b.relPath, { sha256: s, action: "accepted" }]]);
      },
    },
    {
      label: "invalid UTF-8",
      expected: false,
      patch: (b) => {
        b.bytes = new Uint8Array([0xff, 0xfe, 0xfd]);
        const s = sha256Hex(b.bytes);
        b.remoteSha = s;
        b.confirmations = new Map([[b.relPath, { sha256: s, action: "accepted" }]]);
      },
    },
    { label: "agreedFileShas undefined", expected: false, patch: (b) => { b.agreedFileShas = undefined; } },
    {
      label: "agreed already has the path",
      expected: false,
      patch: (b) => { b.agreedFileShas = { [`workspace/${b.relPath}`]: validSha }; },
    },
    { label: "knownNotes has the path", expected: false, patch: (b) => { b.knownNotes = new Set([b.relPath]); } },
    { label: "confirmations null", expected: false, patch: (b) => { b.confirmations = null; } },
    { label: "runtime openbot", expected: false, patch: (b) => { b.runtime = "openbot"; } },
  ];

  it.each(writeCases)("mayWriteNote: $label -> $expected", ({ expected, patch }) => {
    const wsRoot = makeTmp("arbory-gate-write-");
    const state = {
      runtime: "openclaw" as "openclaw" | "openbot",
      relPath: validRel,
      bytes: validBytes,
      remoteSha: validSha,
      executable: false,
      confirmations: new Map<string, { sha256: string; action: "accepted" | "undone" }>([
        [validRel, { sha256: validSha, action: "accepted" }],
      ]) as Map<string, { sha256: string; action: "accepted" | "undone" }> | null,
      agreedFileShas: {} as Record<string, string> | undefined,
      knownNotes: new Set<string>(),
    };
    patch?.(state);
    // Keep map key synced if only relPath changed and patch didn't replace confirmations.
    if (state.confirmations && state.relPath !== validRel && state.confirmations.has(validRel)) {
      state.confirmations = new Map([[state.relPath, { sha256: state.remoteSha, action: "accepted" }]]);
    }
    const allowed = mayWriteNote({
      agent: { runtime: state.runtime },
      wsRoot,
      relPath: state.relPath,
      bundlePath: `workspace/${state.relPath}`,
      slot: "memory_daily",
      bytes: state.bytes,
      remoteSha: state.remoteSha,
      executable: state.executable,
      confirmations: state.confirmations,
      agreedFileShas: state.agreedFileShas,
      knownNotes: state.knownNotes,
    });
    expect(allowed).toBe(expected);
  });

  const removeCases: Array<{
    label: string;
    expected: boolean;
    setupDisk?: (wsRoot: string, abs: string) => void;
    action?: "accepted" | "undone";
    mapSha?: string;
    agreedUndefined?: boolean;
  }> = [
    { label: "positive control", expected: true },
    { label: "action accepted", expected: false, action: "accepted" },
    { label: "wrong digest in map", expected: false, mapSha: "f".repeat(64) },
    {
      label: "file changed on disk",
      expected: false,
      setupDisk: (_ws, abs) => { writeFileSync(abs, "changed by agent\n"); },
    },
    {
      label: "executable on disk",
      expected: false,
      setupDisk: (_ws, abs) => {
        if (process.platform !== "win32") chmodSync(abs, 0o700);
      },
    },
    {
      label: "symlink on disk",
      expected: false,
      setupDisk: (ws, abs) => {
        rmSync(abs);
        const target = join(ws, "other.md");
        writeFileSync(target, validBytes);
        symlinkSync(target, abs);
      },
    },
    { label: "agreedFileShas undefined", expected: false, agreedUndefined: true },
  ];

  it.each(removeCases)("mayRemoveNote: $label -> $expected", ({ expected, setupDisk, action, mapSha, agreedUndefined }) => {
    const wsRoot = makeTmp("arbory-gate-remove-");
    const abs = join(wsRoot, validRel);
    mkdirSync(join(wsRoot, "memory"), { recursive: true });
    writeFileSync(abs, validBytes, { mode: 0o600 });
    setupDisk?.(wsRoot, abs);

    const allowed = mayRemoveNote({
      agent: { runtime: "openclaw" },
      wsRoot,
      relPath: validRel,
      bundlePath: `workspace/${validRel}`,
      baseExecutable: false,
      confirmations: new Map([[validRel, { sha256: mapSha ?? validSha, action: action ?? "undone" }]]),
      agreedFileShas: agreedUndefined ? undefined : { [`workspace/${validRel}`]: validSha },
    });
    expect(allowed).toBe(expected);
  });

  it("skips collectLocalStoreNotePaths only when takesNotes is false, and keeps default safe", () => {
    const arboryHome = makeTmp("arbory-a1-");
    const store = new LocalSnapshotStore(join(arboryHome, "store"));
    const uid = "agt_0123456789abcdef0123456789";
    const notePath = "memory/2026-12-20-note-aaaa1111.md";
    const noteBytes = new TextEncoder().encode("old note\n");
    const agentsBytes = new TextEncoder().encode("# Agents\n");
    store.commit(
      buildBundle({
        agent_uid: uid,
        actor: { kind: "cli" },
        collection: {
          agent: { name: "main", display_name: "Main", id: "main" },
          source: { runtime: "openclaw", host_id: "test-host" },
          candidates: [
            { bundle_path: "workspace/AGENTS.md", runtime_path: "AGENTS.md", slot: "instructions", bytes: agentsBytes, executable: false, trust_state: "trusted" },
            { bundle_path: `workspace/${notePath}`, runtime_path: notePath, slot: "memory_daily", bytes: noteBytes, executable: false, trust_state: "trusted" },
          ],
          skipped: [],
          unrestorable: [],
        },
      }),
    );

    const listSpy = vi.spyOn(LocalSnapshotStore.prototype, "listSnapshots");
    try {
      const noNotes = updateAgentSyncState(
        arboryHome,
        uid,
        { agreed_file_shas: { "workspace/AGENTS.md": sha256Hex(agentsBytes) } },
        { takesNotes: false },
      );
      expect(listSpy).not.toHaveBeenCalled();
      expect(noNotes.known_notes).toBeUndefined();

      const uidDefault = "agt_fedcba9876543210fedcba9876";
      store.commit(
        buildBundle({
          agent_uid: uidDefault,
          actor: { kind: "cli" },
          collection: {
            agent: { name: "main2", display_name: "Main2", id: "main2" },
            source: { runtime: "openclaw", host_id: "test-host" },
            candidates: [
              { bundle_path: "workspace/AGENTS.md", runtime_path: "AGENTS.md", slot: "instructions", bytes: agentsBytes, executable: false, trust_state: "trusted" },
              { bundle_path: `workspace/${notePath}`, runtime_path: notePath, slot: "memory_daily", bytes: noteBytes, executable: false, trust_state: "trusted" },
            ],
            skipped: [],
            unrestorable: [],
          },
        }),
      );
      const withDefault = updateAgentSyncState(arboryHome, uidDefault, {
        agreed_file_shas: { "workspace/AGENTS.md": sha256Hex(agentsBytes) },
      });
      expect(listSpy).toHaveBeenCalled();
      expect(withDefault.known_notes).toEqual([notePath]);
    } finally {
      listSpy.mockRestore();
    }
  });

  it("addKnownNotes leaves existing markers untouched (bytes and mtime) while creating new ones", () => {
    const arboryHome = makeTmp("arbory-a2-");
    const uid = "agt_0123456789abcdef0123456789";
    const existingName = "2026-12-20-note-aaaa1111.md";
    const newName = "2026-12-21-note-bbbb2222.md";
    const existingRel = `memory/${existingName}`;
    const newRel = `memory/${newName}`;
    addKnownNotes(arboryHome, uid, [existingRel]);

    const existingMarker = join(arboryHome, "known-notes", uid, existingName);
    const newMarker = join(arboryHome, "known-notes", uid, newName);
    const markerBytes = Buffer.from("keep");
    writeFileSync(existingMarker, markerBytes);
    const oldTime = new Date("2025-01-01T00:00:00.000Z");
    utimesSync(existingMarker, oldTime, oldTime);
    const beforeStat = statSync(existingMarker);

    addKnownNotes(arboryHome, uid, [existingRel, newRel]);

    const afterStat = statSync(existingMarker);
    expect(readFileSync(existingMarker)).toEqual(markerBytes);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(existsSync(newMarker)).toBe(true);
    expect(loadKnownNotes(arboryHome).agents.get(uid)).toEqual(new Set([existingRel, newRel]));
  });
});
