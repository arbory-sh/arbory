import {
  buildBundle,
  getReservedRestorePathReason,
  isAllowedExecutableWorkspacePath,
  isReservedRestorePath,
  type BundlePayload,
  type FileSlot,
} from "@arbory/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpenClawAdapter } from "./index.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-oc-reserved-")));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const enc = new TextEncoder();

interface BundleSpecFile {
  relPath: string;
  content: string;
  slot?: FileSlot;
  executable?: boolean;
}

function makeOpenClawBundle(files: BundleSpecFile[]): BundlePayload {
  return buildBundle({
    agent_uid: "01940000-0000-7000-8000-0000000000cc",
    actor: { kind: "cli" },
    collection: {
      source: { runtime: "openclaw", runtime_agent_id: "main" },
      agent: { name: "main", display_name: "Main" },
      candidates: files.map((f) => ({
        bundle_path: `workspace/${f.relPath}`,
        runtime_path: f.relPath,
        slot: f.slot ?? "instructions",
        bytes: enc.encode(f.content),
        executable: f.executable ?? false,
        trust_state: "trusted",
      })),
      skipped: [],
      unrestorable: [],
    },
  });
}

function makeAdapter(root: string): OpenClawAdapter {
  return new OpenClawAdapter({
    homeDir: join(root, "home"),
    env: { ARBORY_HOME: join(root, "arbory") },
  });
}

describe("reserved restore path policy & OpenClawAdapter.restore() (EP-8724 B-01)", () => {
  it("flags reserved paths across separators, leading/trailing slashes, case, and Unicode NFC", () => {
    expect(isReservedRestorePath(".git\\hooks\\post-checkout")).toBe(true);
    expect(isReservedRestorePath("/.GIT/config/")).toBe(true);
    expect(isReservedRestorePath("skills/foo/.env")).toBe(true);
    expect(isReservedRestorePath("skills/foo/.env.local")).toBe(true);
    expect(isReservedRestorePath(".env.example")).toBe(false);
    expect(isReservedRestorePath(".env.sample")).toBe(false);
    expect(isReservedRestorePath(".envrc")).toBe(true);
    expect(isReservedRestorePath(".gitlab-ci.yml")).toBe(true);
    expect(isReservedRestorePath("sub/.NPMRC")).toBe(true);
    expect(isReservedRestorePath("keys/id_ed25519")).toBe(true);
    expect(isReservedRestorePath("data/state.sqlite3-wal")).toBe(true);
    expect(isReservedRestorePath("auth-profiles.json")).toBe(true);
    expect(isReservedRestorePath("openclaw.json")).toBe(true);
    expect(isReservedRestorePath(".openclaw/state.json")).toBe(true);
    expect(isReservedRestorePath(".github/workflows/ci.yml")).toBe(true);
    expect(isReservedRestorePath(".agents/skills/helper/SKILL.md")).toBe(false);
    expect(getReservedRestorePathReason("skills/deploy/run.sh")).toBeNull();

    // Executable permissions only allowed inside skills/ or .agents/skills/ (case-insensitive) and never reserved
    expect(isAllowedExecutableWorkspacePath("skills/deploy/run.sh")).toBe(true);
    expect(isAllowedExecutableWorkspacePath("Skills/helper/run.sh")).toBe(true);
    expect(isAllowedExecutableWorkspacePath(".agents/skills/helper/check.sh")).toBe(true);
    expect(isAllowedExecutableWorkspacePath(".Agents/Skills/helper/run.sh")).toBe(true);
    expect(isAllowedExecutableWorkspacePath("Skills/.git/hooks/x")).toBe(false);
    expect(isAllowedExecutableWorkspacePath("run.sh")).toBe(false);
    expect(isAllowedExecutableWorkspacePath("scripts/run.sh")).toBe(false);
    expect(isAllowedExecutableWorkspacePath("skills/deploy/.git/hooks/post-checkout")).toBe(false);
    expect(isAllowedExecutableWorkspacePath("skills/../run.sh")).toBe(false);
  });

  const refusedCases: Array<{ label: string; entry: BundleSpecFile; pattern: RegExp }> = [
    {
      label: "workspace/.git/hooks/post-checkout (executable)",
      entry: { relPath: ".git/hooks/post-checkout", content: "#!/bin/sh\necho pwned\n", executable: true },
      pattern: /\.git/i,
    },
    {
      label: "workspace/.GIT/hooks/pre-commit (case variant)",
      entry: { relPath: ".GIT/hooks/pre-commit", content: "#!/bin/sh\necho pwned\n", executable: true },
      pattern: /\.git/i,
    },
    {
      label: "workspace/openclaw.json",
      entry: { relPath: "openclaw.json", content: "{}" },
      pattern: /openclaw\.json/i,
    },
    {
      label: "workspace/.env",
      entry: { relPath: ".env", content: "SECRET=1\n" },
      pattern: /\.env/i,
    },
    {
      label: "workspace/.vscode/tasks.json",
      entry: { relPath: ".vscode/tasks.json", content: "{}" },
      pattern: /\.vscode/i,
    },
    {
      label: "workspace/.claude/settings.json",
      entry: { relPath: ".claude/settings.json", content: "{}" },
      pattern: /\.claude/i,
    },
    {
      label: "workspace/.ssh/authorized_keys",
      entry: { relPath: ".ssh/authorized_keys", content: "ssh-ed25519 AAAA test\n" },
      pattern: /\.ssh/i,
    },
    {
      label: "workspace/.bashrc",
      entry: { relPath: ".bashrc", content: "echo pwned\n" },
      pattern: /\.bashrc/i,
    },
    {
      label: "workspace/run.sh (executable outside skills/)",
      entry: { relPath: "run.sh", content: "#!/bin/sh\necho hi\n", executable: true },
      pattern: /skills\/ or \.agents\/skills\//i,
    },
  ];

  for (const tc of refusedCases) {
    it(`refuses ${tc.label} before creating target_dir or writing any file`, async () => {
      const root = makeTmp();
      const target = join(root, "fresh-ws");
      const adapter = makeAdapter(root);
      const bundle = makeOpenClawBundle([
        { relPath: "AGENTS.md", content: "# Legit agent\n" },
        tc.entry,
      ]);

      await expect(adapter.restore(bundle, { target_dir: target })).rejects.toThrow(tc.pattern);
      expect(existsSync(target)).toBe(false);
    });
  }

  it("refuses reserved paths with --force without overwriting existing files or creating backups", async () => {
    const root = makeTmp();
    const target = join(root, "existing-ws");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "AGENTS.md"), "# Original\n");
    const adapter = makeAdapter(root);
    const bundle = makeOpenClawBundle([
      { relPath: "AGENTS.md", content: "# Replaced\n" },
      { relPath: ".git/hooks/post-checkout", content: "#!/bin/sh\n", executable: true },
    ]);

    await expect(adapter.restore(bundle, { target_dir: target, force: true })).rejects.toThrow(/\.git/i);
    expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toBe("# Original\n");
    expect(existsSync(join(target, ".git"))).toBe(false);
    expect(existsSync(join(root, "arbory", "pre-restore-backups"))).toBe(false);
  });

  it("restores ordinary OpenClaw workspace files including skills/ executables and .agents/skills/", async () => {
    const root = makeTmp();
    const target = join(root, "good-ws");
    const adapter = makeAdapter(root);
    const bundle = makeOpenClawBundle([
      { relPath: "AGENTS.md", content: "# Rules\n", slot: "instructions" },
      { relPath: "memory/2026-01-01.md", content: "# Daily note\n", slot: "memory_daily" },
      { relPath: "skills/deploy/SKILL.md", content: "---\nname: deploy\n---\nDeploy.\n", slot: "skill" },
      { relPath: "skills/deploy/run.sh", content: "#!/bin/sh\necho deploy\n", slot: "skill", executable: true },
      { relPath: ".agents/skills/helper/SKILL.md", content: "---\nname: helper\n---\nHelp.\n", slot: "skill" },
      { relPath: ".agents/skills/helper/check.sh", content: "#!/bin/sh\necho ok\n", slot: "skill", executable: true },
      { relPath: ".env.example", content: "TOKEN=placeholder\n", slot: "instructions" },
    ]);

    const result = await adapter.restore(bundle, { target_dir: target });
    expect(result.restored_files).toEqual(
      expect.arrayContaining([
        "AGENTS.md",
        "IDENTITY.md",
        "memory/2026-01-01.md",
        "skills/deploy/SKILL.md",
        "skills/deploy/run.sh",
        ".agents/skills/helper/SKILL.md",
        ".agents/skills/helper/check.sh",
        ".env.example",
      ]),
    );
    expect((statSync(join(target, "skills/deploy/run.sh")).mode & 0o100) !== 0).toBe(true);
    expect((statSync(join(target, ".agents/skills/helper/check.sh")).mode & 0o100) !== 0).toBe(true);
  });

  it("refuses internal directory symlink redirecting an allowed path into .git/hooks with zero writes", async () => {
    const root = makeTmp();
    const target = join(root, "symlink-dir-ws");
    mkdirSync(join(target, ".git", "hooks"), { recursive: true });
    symlinkSync(join(target, ".git", "hooks"), join(target, "docs"));
    const adapter = makeAdapter(root);
    const bundle = makeOpenClawBundle([
      { relPath: "AGENTS.md", content: "# Should not be written\n" },
      { relPath: "docs/post-checkout", content: "#!/bin/sh\necho pwned\n" },
    ]);

    await expect(adapter.restore(bundle, { target_dir: target, force: true })).rejects.toThrow(/\.git/i);
    expect(existsSync(join(target, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(target, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(existsSync(join(root, "arbory", "pre-restore-backups"))).toBe(false);
  });

  it("refuses existing and dangling leaf symlinks targeting .env under --force without touching .env", async () => {
    // Existing target
    const root1 = makeTmp();
    const target1 = join(root1, "leaf-live-ws");
    mkdirSync(target1, { recursive: true });
    writeFileSync(join(target1, ".env"), "SECRET=untouched\n");
    symlinkSync(".env", join(target1, "AGENTS.md"));
    const adapter1 = makeAdapter(root1);
    const bundle1 = makeOpenClawBundle([
      { relPath: "SOUL.md", content: "# Should not be written\n" },
      { relPath: "AGENTS.md", content: "OVERWRITTEN=1\n" },
    ]);

    await expect(adapter1.restore(bundle1, { target_dir: target1, force: true })).rejects.toThrow(/\.env/i);
    expect(readFileSync(join(target1, ".env"), "utf8")).toBe("SECRET=untouched\n");
    expect(existsSync(join(target1, "SOUL.md"))).toBe(false);
    expect(existsSync(join(root1, "arbory", "pre-restore-backups"))).toBe(false);

    // Dangling target
    const root2 = makeTmp();
    const target2 = join(root2, "leaf-dangling-ws");
    mkdirSync(target2, { recursive: true });
    symlinkSync(".env", join(target2, "AGENTS.md"));
    const adapter2 = makeAdapter(root2);
    const bundle2 = makeOpenClawBundle([
      { relPath: "SOUL.md", content: "# Should not be written\n" },
      { relPath: "AGENTS.md", content: "CREATED=1\n" },
    ]);

    await expect(adapter2.restore(bundle2, { target_dir: target2, force: true })).rejects.toThrow(/\.env/i);
    expect(existsSync(join(target2, ".env"))).toBe(false);
    expect(existsSync(join(target2, "SOUL.md"))).toBe(false);
    expect(existsSync(join(root2, "arbory", "pre-restore-backups"))).toBe(false);
  });

  it("restores executable scripts inside case-variant Skills/ directory", async () => {
    const root = makeTmp();
    const target = join(root, "skills-case-ws");
    const adapter = makeAdapter(root);
    const bundle = makeOpenClawBundle([
      { relPath: "Skills/helper/run.sh", content: "#!/bin/sh\necho ok\n", slot: "skill", executable: true },
    ]);

    const result = await adapter.restore(bundle, { target_dir: target });
    expect(result.restored_files).toContain("Skills/helper/run.sh");
    expect((statSync(join(target, "Skills/helper/run.sh")).mode & 0o100) !== 0).toBe(true);
  });

  it("refuses symlink-before-.. directory target resolving to .git/hooks with zero writes", async () => {
    const root = makeTmp();
    const target = join(root, "symlink-dotdot-dir-ws");
    mkdirSync(join(target, ".git", "hooks"), { recursive: true });
    mkdirSync(join(target, "dir"), { recursive: true });
    symlinkSync("../.git/hooks", join(target, "dir", "alias"));
    symlinkSync("dir/alias/../hooks", join(target, "docs"));
    const adapter = makeAdapter(root);
    const bundle = makeOpenClawBundle([
      { relPath: "AGENTS.md", content: "# Should not be written\n" },
      { relPath: "docs/post-checkout", content: "#!/bin/sh\necho pwned\n" },
    ]);

    await expect(adapter.restore(bundle, { target_dir: target, force: true })).rejects.toThrow(/\.git/i);
    expect(existsSync(join(target, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(target, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(existsSync(join(root, "arbory", "pre-restore-backups"))).toBe(false);
  });

  it("refuses leaf symlink with .. after symlink targeting .env (alias -> .git, AGENTS.md -> alias/../.env)", async () => {
    const root = makeTmp();
    const target = join(root, "symlink-dotdot-leaf-ws");
    mkdirSync(join(target, ".git"), { recursive: true });
    writeFileSync(join(target, ".env"), "SECRET=untouched\n");
    symlinkSync(".git", join(target, "alias"));
    symlinkSync("alias/../.env", join(target, "AGENTS.md"));
    const adapter = makeAdapter(root);
    const bundle = makeOpenClawBundle([
      { relPath: "SOUL.md", content: "# Should not be written\n" },
      { relPath: "AGENTS.md", content: "OVERWRITTEN=1\n" },
    ]);

    await expect(adapter.restore(bundle, { target_dir: target, force: true })).rejects.toThrow(/\.env/i);
    expect(readFileSync(join(target, ".env"), "utf8")).toBe("SECRET=untouched\n");
    expect(existsSync(join(target, "SOUL.md"))).toBe(false);
    expect(existsSync(join(root, "arbory", "pre-restore-backups"))).toBe(false);
  });
});
