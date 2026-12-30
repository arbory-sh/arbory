import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import {
  buildBundle,
  LocalSnapshotStore,
  type BundlePayload,
  type DiscoveredAgent,
  type FileSlot,
} from "@arbory/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRemoteSnapshotSafely, isAutoSyncSafeRemoteEdit, previewRemoteSnapshot } from "./index.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const enc = new TextEncoder();

interface RemoteFileSpec {
  relPath: string;
  content: string;
  slot?: FileSlot;
  executable?: boolean;
}

async function makeFixture(): Promise<{
  root: string;
  ws: string;
  agent: DiscoveredAgent;
  store: LocalSnapshotStore;
  base: BundlePayload;
  buildRemote: (extras: RemoteFileSpec[], agentsContent?: string) => BundlePayload;
}> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "arbory-remote-reserved-")));
  tmpDirs.push(root);
  const stateDir = join(root, ".openclaw");
  const ws = join(stateDir, "workspace");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "AGENTS.md"), "# Base rules\n");

  const adapter = new OpenClawAdapter({ stateDir });
  const agent = (await adapter.discover({ homeDir: root }))[0]!;
  const store = new LocalSnapshotStore(join(root, ".arbory", "store"));
  const collection = await adapter.collect(agent);
  const base = buildBundle({ agent_uid: agent.agent_uid, actor: { kind: "cli" }, collection });
  store.commit(base);

  const buildRemote = (extras: RemoteFileSpec[], agentsContent = "# Remote rules\n"): BundlePayload =>
    buildBundle({
      agent_uid: agent.agent_uid,
      parent_snapshot_id: base.manifest.snapshot_id,
      actor: { kind: "web", user_id: "user-1" },
      collection: {
        ...collection,
        candidates: [
          ...collection.candidates.map((c) =>
            c.runtime_path === "AGENTS.md" ? { ...c, bytes: enc.encode(agentsContent) } : c,
          ),
          ...extras.map((f) => ({
            bundle_path: `workspace/${f.relPath}`,
            runtime_path: f.relPath,
            slot: f.slot ?? ("instructions" as FileSlot),
            bytes: enc.encode(f.content),
            executable: f.executable ?? false,
            trust_state: "trusted" as const,
          })),
        ],
      },
    });

  return { root, ws, agent, store, base, buildRemote };
}

describe("remote reserved-path enforcement (EP-8724 B-01)", () => {
  it("tightens isAutoSyncSafeRemoteEdit against reserved paths, dot-dirs, and loose suffixes", () => {
    expect(isAutoSyncSafeRemoteEdit(".git/SKILL.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit(".ssh/evil.persona.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit(".hidden/evil.persona.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit(".vscode/SKILL.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit("skills/.git/SKILL.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit("SKILL.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit("random/SKILL.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit(".persona.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit("personas/.hidden.persona.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit("../skills/deploy/SKILL.md", false)).toBe(false);
    expect(isAutoSyncSafeRemoteEdit("skills/deploy/run.sh", true)).toBe(false);

    expect(isAutoSyncSafeRemoteEdit("AGENTS.md", false)).toBe(true);
    expect(isAutoSyncSafeRemoteEdit("skills/deploy/SKILL.md", false)).toBe(true);
    expect(isAutoSyncSafeRemoteEdit(".agents/skills/helper/SKILL.md", false)).toBe(true);
    expect(isAutoSyncSafeRemoteEdit("personas/reviewer.persona.md", false)).toBe(true);
    expect(isAutoSyncSafeRemoteEdit(".agents/skills/helper/helper.persona.md", false)).toBe(true);
  });

  const refusedRemoteCases: Array<{ label: string; extra: RemoteFileSpec; pattern: RegExp }> = [
    {
      label: "workspace/.git/hooks/post-checkout",
      extra: { relPath: ".git/hooks/post-checkout", content: "#!/bin/sh\necho pwned\n", executable: true },
      pattern: /\.git/i,
    },
    {
      label: "workspace/.GIT/hooks/pre-commit",
      extra: { relPath: ".GIT/hooks/pre-commit", content: "#!/bin/sh\necho pwned\n", executable: true },
      pattern: /\.git/i,
    },
    {
      label: "workspace/openclaw.json",
      extra: { relPath: "openclaw.json", content: "{}" },
      pattern: /openclaw\.json/i,
    },
    {
      label: "workspace/.env",
      extra: { relPath: ".env", content: "TOKEN=secret\n" },
      pattern: /\.env/i,
    },
    {
      label: "workspace/.vscode/tasks.json",
      extra: { relPath: ".vscode/tasks.json", content: "{}" },
      pattern: /\.vscode/i,
    },
    {
      label: "workspace/.claude/settings.json",
      extra: { relPath: ".claude/settings.json", content: "{}" },
      pattern: /\.claude/i,
    },
    {
      label: "workspace/.ssh/authorized_keys",
      extra: { relPath: ".ssh/authorized_keys", content: "ssh-ed25519 AAAA test\n" },
      pattern: /\.ssh/i,
    },
    {
      label: "workspace/.bashrc",
      extra: { relPath: ".bashrc", content: "echo pwned\n" },
      pattern: /\.bashrc/i,
    },
    {
      label: "workspace/run.sh (executable outside skills/)",
      extra: { relPath: "run.sh", content: "#!/bin/sh\necho hi\n", executable: true },
      pattern: /skills\/ or \.agents\/skills\//i,
    },
  ];

  for (const tc of refusedRemoteCases) {
    it(`refuses ${tc.label} in applyRemoteSnapshotSafely even with approveScripts: true and in previewRemoteSnapshot`, async () => {
      const f = await makeFixture();
      const remote = f.buildRemote([tc.extra]);

      expect(() =>
        previewRemoteSnapshot({ agent: f.agent, remoteBundle: remote, localStore: f.store }),
      ).toThrow(tc.pattern);

      await expect(
        applyRemoteSnapshotSafely({
          agent: f.agent,
          remoteBundle: remote,
          localStore: f.store,
          allowRemoteEdits: true,
          approveScripts: true,
        }),
      ).rejects.toThrow(tc.pattern);

      expect(readFileSync(join(f.ws, "AGENTS.md"), "utf8")).toBe("# Base rules\n");
      expect(existsSync(join(f.ws, tc.extra.relPath))).toBe(false);
      // No pre-write snapshot should have been committed
      expect(f.store.getLatestSnapshot(f.agent.agent_uid)?.snapshot_id).toBe(f.base.manifest.snapshot_id);
    });
  }

  it("still applies legitimate skills/deploy/run.sh when approveScripts: true", async () => {
    const f = await makeFixture();
    const remote = f.buildRemote([
      {
        relPath: "skills/deploy/SKILL.md",
        content: "---\nname: deploy\n---\nDeploy helper.\n",
        slot: "skill",
      },
      {
        relPath: "skills/deploy/run.sh",
        content: "#!/bin/sh\necho deploy\n",
        slot: "skill",
        executable: true,
      },
      {
        relPath: ".agents/skills/helper/SKILL.md",
        content: "---\nname: helper\n---\nHelper.\n",
        slot: "skill",
      },
    ]);

    const result = await applyRemoteSnapshotSafely({
      agent: f.agent,
      remoteBundle: remote,
      localStore: f.store,
      allowRemoteEdits: true,
      approveScripts: true,
    });

    expect(result.conflicts).toEqual([]);
    expect(result.applied).toEqual(
      expect.arrayContaining([
        "AGENTS.md",
        "skills/deploy/SKILL.md",
        "skills/deploy/run.sh",
        ".agents/skills/helper/SKILL.md",
      ]),
    );
    expect((statSync(join(f.ws, "skills/deploy/run.sh")).mode & 0o100) !== 0).toBe(true);
    expect(readFileSync(join(f.ws, ".agents/skills/helper/SKILL.md"), "utf8")).toContain("Helper.");
  });

  it("refuses internal directory symlink skills/link -> ../.git/hooks with zero writes and no backup", async () => {
    const f = await makeFixture();
    mkdirSync(join(f.ws, ".git", "hooks"), { recursive: true });
    mkdirSync(join(f.ws, "skills"), { recursive: true });
    symlinkSync("../.git/hooks", join(f.ws, "skills", "link"));
    const remote = f.buildRemote([
      {
        relPath: "skills/link/post-checkout",
        content: "#!/bin/sh\necho pwned\n",
        slot: "skill",
        executable: true,
      },
    ]);

    expect(() =>
      previewRemoteSnapshot({ agent: f.agent, remoteBundle: remote, localStore: f.store }),
    ).toThrow(/\.git/i);

    await expect(
      applyRemoteSnapshotSafely({
        agent: f.agent,
        remoteBundle: remote,
        localStore: f.store,
        allowRemoteEdits: true,
        approveScripts: true,
      }),
    ).rejects.toThrow(/\.git/i);

    expect(readFileSync(join(f.ws, "AGENTS.md"), "utf8")).toBe("# Base rules\n");
    expect(existsSync(join(f.ws, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(f.store.getLatestSnapshot(f.agent.agent_uid)?.snapshot_id).toBe(f.base.manifest.snapshot_id);
  });

  it("refuses deleting a non-skill executable from agreed baseline in preview and apply (even with approveScripts: true)", async () => {
    const f = await makeFixture();
    const runShPath = join(f.ws, "run.sh");
    const runShContent = "#!/bin/sh\necho keep\n";
    writeFileSync(runShPath, runShContent, { mode: 0o700 });

    const baselineWithExec = buildBundle({
      agent_uid: f.agent.agent_uid,
      parent_snapshot_id: f.base.manifest.snapshot_id,
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: f.agent.runtime_agent_id },
        agent: { name: f.agent.runtime_agent_id, display_name: f.agent.display_name },
        candidates: [
          ...f.base.manifest.files.map((mf) => ({
            bundle_path: mf.bundle_path,
            runtime_path: mf.runtime_path,
            slot: mf.slot,
            bytes: f.base.blobs.get(mf.bundle_path)!,
            executable: mf.executable,
            trust_state: mf.trust_state,
          })),
          {
            bundle_path: "workspace/run.sh",
            runtime_path: "run.sh",
            slot: "instructions" as FileSlot,
            bytes: enc.encode(runShContent),
            executable: true,
            trust_state: "trusted" as const,
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    f.store.commit(baselineWithExec);

    // Remote snapshot removes run.sh while keeping AGENTS.md unchanged
    const remoteWithoutExec = buildBundle({
      agent_uid: f.agent.agent_uid,
      parent_snapshot_id: baselineWithExec.manifest.snapshot_id,
      actor: { kind: "web", user_id: "user-1" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: f.agent.runtime_agent_id },
        agent: { name: f.agent.runtime_agent_id, display_name: f.agent.display_name },
        candidates: f.base.manifest.files.map((mf) => ({
          bundle_path: mf.bundle_path,
          runtime_path: mf.runtime_path,
          slot: mf.slot,
          bytes: f.base.blobs.get(mf.bundle_path)!,
          executable: mf.executable,
          trust_state: mf.trust_state,
        })),
        skipped: [],
        unrestorable: [],
      },
    });

    const preview = previewRemoteSnapshot({
      agent: f.agent,
      remoteBundle: remoteWithoutExec,
      localStore: f.store,
      agreedBaselineSnapshotId: baselineWithExec.manifest.snapshot_id,
    });
    expect(preview.conflicts).toContain("run.sh");
    expect(preview.pending_local_approval.map((p) => p.runtime_path)).not.toContain("run.sh");
    expect(preview.auto_sync_files.map((p) => p.runtime_path)).not.toContain("run.sh");

    const applied = await applyRemoteSnapshotSafely({
      agent: f.agent,
      remoteBundle: remoteWithoutExec,
      localStore: f.store,
      allowRemoteEdits: true,
      approveScripts: true,
      agreedBaselineSnapshotId: baselineWithExec.manifest.snapshot_id,
    });
    expect(applied.conflicts).toContain("run.sh");
    expect(applied.applied).not.toContain("run.sh");
    expect(applied.pending_local_approval).not.toContain("run.sh");
    expect(applied.pre_write_snapshot_id).toBeNull();
    expect(existsSync(runShPath)).toBe(true);
    expect(readFileSync(runShPath, "utf8")).toBe(runShContent);
  });

  it("refuses symlink-before-.. directory target resolving to .git/hooks in preview and apply", async () => {
    const f = await makeFixture();
    mkdirSync(join(f.ws, ".git", "hooks"), { recursive: true });
    mkdirSync(join(f.ws, "dir"), { recursive: true });
    symlinkSync("../.git/hooks", join(f.ws, "dir", "alias"));
    symlinkSync("dir/alias/../hooks", join(f.ws, "docs"));
    const remote = f.buildRemote([
      {
        relPath: "docs/post-checkout",
        content: "#!/bin/sh\necho pwned\n",
      },
    ]);

    expect(() =>
      previewRemoteSnapshot({ agent: f.agent, remoteBundle: remote, localStore: f.store }),
    ).toThrow(/\.git/i);

    await expect(
      applyRemoteSnapshotSafely({
        agent: f.agent,
        remoteBundle: remote,
        localStore: f.store,
        allowRemoteEdits: true,
        approveScripts: true,
      }),
    ).rejects.toThrow(/\.git/i);

    expect(readFileSync(join(f.ws, "AGENTS.md"), "utf8")).toBe("# Base rules\n");
    expect(existsSync(join(f.ws, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(f.store.getLatestSnapshot(f.agent.agent_uid)?.snapshot_id).toBe(f.base.manifest.snapshot_id);
  });
});
