import { AgentIdentityRegistry, buildBundle, verifyBundlePayload } from "@arbory/core";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatUnmatchedOpenBotExportNote,
  getOpenBotAllowlistedWatchRoots,
  isOpenBotStageAHardDeniedPath,
  OPENBOT_MAX_FILE_BYTES,
  OPENBOT_STAGE_B_RESTORE_ERROR,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  OpenBotAdapter,
  type OpenBotNameSource,
} from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(__dirname, "..", "test", "fixtures");

const tmpDirs: string[] = [];
function makeTmp(prefix = "arbory-openbot-live-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    // Restore permissions on unreadable app-data fixtures before cleanup
    try {
      chmodSync(join(dir, "Library", "Application Support", "OpenBot", "agent-api-keys", "x"), 0o600);
    } catch {
      // ignore
    }
    try {
      chmodSync(join(dir, "Library", "Application Support", "OpenBot"), 0o700);
    } catch {
      // ignore
    }
    try {
      chmodSync(join(dir, ".config", "OpenBot"), 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("OpenBot Stage A live adapter", () => {
  it("discovers Agents/agent-<uuid> and legacy Bots/*, ignores Shared/Downloads, and never accesses app data", async () => {
    const home = makeTmp();
    const openbotRoot = join(home, "OpenBot");
    const uuid1 = "a1b2c3d4-1111-4222-8333-444455556666";
    const uuid2 = "deadbeef-9999-4000-8000-111122223333";

    mkdirSync(join(openbotRoot, "Agents", `agent-${uuid1}`), { recursive: true });
    mkdirSync(join(openbotRoot, "Agents", `agent-${uuid2}`), { recursive: true });
    mkdirSync(join(openbotRoot, "Agents", "not-an-agent"), { recursive: true });
    mkdirSync(join(openbotRoot, "Bots", "legacy-bot-1"), { recursive: true });
    mkdirSync(join(openbotRoot, "Shared"), { recursive: true });
    mkdirSync(join(openbotRoot, "Downloads"), { recursive: true });

    // Create unreadable OpenBot app data directories & secret files that must NEVER be opened
    const appSupport = join(home, "Library", "Application Support", "OpenBot");
    mkdirSync(join(appSupport, "agent-api-keys"), { recursive: true });
    const appKeyFile = join(appSupport, "agent-api-keys", "x");
    writeFileSync(appKeyFile, "APP_DATA_SECRET_NEVER_OPEN\n");
    chmodSync(appKeyFile, 0o000);
    chmodSync(appSupport, 0o000);

    const linuxConfig = join(home, ".config", "OpenBot");
    mkdirSync(linuxConfig, { recursive: true });
    writeFileSync(join(linuxConfig, "openbot.db"), "sqlite-never-open");
    chmodSync(linuxConfig, 0o000);

    // Symlinked agent directory must be ignored
    const outsideDir = makeTmp("outside-");
    symlinkSync(outsideDir, join(openbotRoot, "Agents", "agent-00000000-0000-4000-8000-000000000000"));

    const registry = new AgentIdentityRegistry(join(home, ".arbory", "identities.json"));
    const adapter = new OpenBotAdapter({
      homeDir: home,
      env: { OPENBOT_DATA_DIR: appSupport },
      identityRegistry: registry,
    });

    const agents = await adapter.discover();
    expect(agents).toHaveLength(3);
    expect(agents.map((a) => [a.runtime_agent_id, a.display_name])).toEqual([
      [`agent-${uuid1}`, "OpenBot agent a1b2c3d4"],
      [`agent-${uuid2}`, "OpenBot agent deadbeef"],
      ["legacy-bot-1", "OpenBot agent legacy-bot-1"],
    ]);
    expect(agents.every((a) => a.runtime === "openbot")).toBe(true);

    // Pluggable name source
    const customSource: OpenBotNameSource = {
      resolveName: (id) => (id === `agent-${uuid1}` ? "Custom Name" : undefined),
    };
    const customAgents = await adapter.discover({ nameSource: customSource });
    expect(customAgents.find((a) => a.runtime_agent_id === `agent-${uuid1}`)?.display_name).toBe("Custom Name");
    expect(customAgents.find((a) => a.runtime_agent_id === `agent-${uuid2}`)?.display_name).toBe(
      "OpenBot agent deadbeef",
    );

    // OPENBOT_AGENTS_ROOT and explicit openbotRoot overrides
    const altRoot = makeTmp("alt-openbot-");
    mkdirSync(join(altRoot, "Agents", `agent-${uuid1}`), { recursive: true });
    const envDiscovered = await new OpenBotAdapter({
      homeDir: home,
      env: { OPENBOT_AGENTS_ROOT: altRoot },
      identityRegistry: registry,
    }).discover();
    expect(envDiscovered).toHaveLength(1);
    expect(envDiscovered[0]!.workspace_path).toBe(join(altRoot, "Agents", `agent-${uuid1}`));
  });

  it("enforces strict stage-A allowlist, hard-deny rules, nested .git exclusion, size limit, binary exclusion, and no-symlink policy", async () => {
    const home = makeTmp();
    const outside = makeTmp("outside-");
    writeFileSync(join(outside, "leak.md"), "OUTSIDE_SYMLINK_SECRET\n");

    const uuid = "12345678-1111-4222-8333-444455556666";
    const ws = join(home, "OpenBot", "Agents", `agent-${uuid}`);
    mkdirSync(join(ws, ".secrets"), { recursive: true });
    mkdirSync(join(ws, "tmp"), { recursive: true });
    mkdirSync(join(ws, "browser-screenshots"), { recursive: true });
    mkdirSync(join(ws, "scripts"), { recursive: true });
    mkdirSync(join(ws, ".openbot"), { recursive: true });
    mkdirSync(join(ws, "memory", "notes"), { recursive: true });
    mkdirSync(join(ws, ".agents", "skills", "foo"), { recursive: true });
    mkdirSync(join(ws, ".agents", "skills", "nested-repo", ".git"), { recursive: true });
    mkdirSync(join(ws, ".claude", "skills", "bar"), { recursive: true });

    const secretMarker = "OPENBOT_TEST_SECRET_MARKER_DO_NOT_LEAK";
    writeFileSync(join(ws, "AGENTS.md"), "# Agent Rules\nBe careful.\n");
    writeFileSync(join(ws, "CLAUDE.md"), "# Claude Instructions\n");
    writeFileSync(join(ws, "MEMORY.md"), "- Remember TypeScript.\n");
    writeFileSync(join(ws, "AGENTS.md.bak-1"), "backup content");
    writeFileSync(join(ws, ".secrets", "token.txt"), `${secretMarker}\n`);
    writeFileSync(join(ws, "tmp", "scratch.md"), "temp file");
    writeFileSync(join(ws, "browser-screenshots", "x.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(join(ws, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
    writeFileSync(join(ws, ".openbot", "skills-lock.json"), "{}\n");
    writeFileSync(join(ws, "memory", "2026-12-22.md"), "# Daily note\n");
    writeFileSync(join(ws, "memory", "notes", "not-md.txt"), "skip me");
    writeFileSync(join(ws, ".agents", "skills", "foo", "SKILL.md"), "---\nname: foo\ndescription: Foo\n---\nFoo skill.\n");
    writeFileSync(join(ws, ".agents", "skills", "foo", "notes.txt"), "helper text\n");
    writeFileSync(join(ws, ".agents", "skills", "foo", "icon.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]));
    writeFileSync(join(ws, ".agents", "skills", "foo", "huge.txt"), "a".repeat(OPENBOT_MAX_FILE_BYTES + 1));
    writeFileSync(join(ws, ".agents", "skills", "foo", ".env.local"), "SECRET=bad\n");
    writeFileSync(join(ws, ".agents", "skills", "nested-repo", "SKILL.md"), "nested git repo skill");
    writeFileSync(join(ws, ".claude", "skills", "bar", "SKILL.md"), "---\nname: bar\ndescription: Bar\n---\nBar skill.\n");
    symlinkSync(join(outside, "leak.md"), join(ws, ".claude", "skills", "bar", "outside.md"));

    const registry = new AgentIdentityRegistry(join(home, ".arbory", "identities.json"));
    const adapter = new OpenBotAdapter({ homeDir: home, identityRegistry: registry });
    const [agent] = await adapter.discover();
    expect(agent).toBeDefined();

    const col = await adapter.collect(agent!);
    const collectedPaths = col.candidates.map((c) => c.runtime_path).sort();
    expect(collectedPaths).toEqual([
      ".agents/skills/foo/SKILL.md",
      ".agents/skills/foo/notes.txt",
      ".claude/skills/bar/SKILL.md",
      "AGENTS.md",
      "CLAUDE.md",
      "MEMORY.md",
      "memory/2026-12-22.md",
    ]);

    const serialized = JSON.stringify(col);
    expect(serialized).not.toContain(secretMarker);
    expect(serialized).not.toContain("OUTSIDE_SYMLINK_SECRET");
    expect(serialized).not.toContain("nested git repo skill");

    // Verify bundle validity against schema invariants
    const bundle = buildBundle({
      agent_uid: agent!.agent_uid,
      actor: { kind: "cli" },
      collection: col,
    });
    expect(verifyBundlePayload(bundle).valid).toBe(true);

    // Watch roots must include only allowlisted paths
    const watchRoots = getOpenBotAllowlistedWatchRoots(ws);
    expect(watchRoots.filePaths.sort()).toEqual([
      join(ws, "AGENTS.md"),
      join(ws, "CLAUDE.md"),
      join(ws, "MEMORY.md"),
    ]);
    expect(watchRoots.dirPaths.sort()).toEqual([
      join(ws, ".agents", "skills"),
      join(ws, ".claude", "skills"),
      join(ws, "memory"),
    ]);

    // Hard-deny helper checks every segment case-insensitively
    expect(isOpenBotStageAHardDeniedPath(".SECRETS/token.txt")).not.toBeNull();
    expect(isOpenBotStageAHardDeniedPath(".agents/skills/foo/ID_RSA_prod")).not.toBeNull();
    expect(isOpenBotStageAHardDeniedPath(".agents/skills/foo/cert.P12")).not.toBeNull();
    expect(isOpenBotStageAHardDeniedPath(".agents/skills/foo/.DS_Store")).not.toBeNull();
    expect(isOpenBotStageAHardDeniedPath(".agents/skills/foo/__pycache__/x.py")).not.toBeNull();
    expect(isOpenBotStageAHardDeniedPath(".agents/skills/foo/file.md~")).not.toBeNull();
    expect(isOpenBotStageAHardDeniedPath(".agents/skills/foo/file.md.BAK")).not.toBeNull();

    // Stage A restore throws stage-B message
    await expect(adapter.restore(bundle, { target_dir: ws })).rejects.toThrow(OPENBOT_STAGE_B_RESTORE_ERROR);
  });

  it("merges matching agent-<uuid> folders with Transfer export, keeps legacy agent-1 separate with note, and never merges on name", async () => {
    const home = makeTmp();
    const openbotRoot = join(home, "OpenBot");
    const atlasUuid = "84f82859-904f-4dc0-bb2d-e04af185a828";
    const beaconUuid = "6f05d471-f978-4515-91fc-59be54a0c89e";
    const folderOnlyUuid = "99999999-1111-4222-8333-444455556666";

    mkdirSync(join(openbotRoot, "Agents", `agent-${atlasUuid}`), { recursive: true });
    mkdirSync(join(openbotRoot, "Agents", `agent-${beaconUuid}`), { recursive: true });
    mkdirSync(join(openbotRoot, "Agents", `agent-${folderOnlyUuid}`), { recursive: true });
    // Legacy Bots folder named agent-1 must NOT merge with export key agent-1 because agent-1 is not a UUID folder
    mkdirSync(join(openbotRoot, "Bots", "agent-1"), { recursive: true });
    writeFileSync(join(openbotRoot, "Agents", `agent-${atlasUuid}`, "AGENTS.md"), "# Atlas Folder Rules\n");
    writeFileSync(join(openbotRoot, "Agents", `agent-${beaconUuid}`, "AGENTS.md"), "# Beacon Folder Rules\n");
    writeFileSync(join(openbotRoot, "Agents", `agent-${folderOnlyUuid}`, "AGENTS.md"), "# Local Only Rules\n");
    writeFileSync(join(openbotRoot, "Bots", "agent-1", "AGENTS.md"), "# Legacy Folder Rules\n");

    const enc = new TextEncoder();
    const transferZipPath = join(home, "export.zip");
    const transferManifest = {
      format: OPENBOT_TRANSFER_FORMAT,
      version: OPENBOT_TRANSFER_VERSION,
      source: { appVersion: "0.94.0", exportedAt: "2026-12-22T00:00:00.000Z" },
      agents: [
        {
          key: `agent-${atlasUuid}`,
          name: "Atlas",
          title: "Lead",
          description: "Atlas desc",
          skills: [`agents/agent-${atlasUuid}/skills/s1`],
          files: null,
          routines: [{ key: "r1", name: "R1", instruction: "Do R1", active: true, schedule: { kind: "daily", time: "09:00" } }],
          memories: [{ text: "Atlas mem", inclusion: "essential" }],
          archivedMemories: [],
          webhookRoutines: [],
          oneTimeRoutines: [],
        },
        {
          key: "agent-1",
          name: "Legacy Bot",
          title: "Legacy",
          description: "Legacy desc",
          skills: [],
          files: null,
          routines: [],
          memories: [{ text: "Legacy mem" }],
        },
        {
          key: "agent-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          name: "Atlas", // Same display name as Atlas folder, different UUID -> must NOT merge on name
          title: "Clone",
          description: "Unmatched UUID agent",
          skills: [],
          files: null,
          routines: [],
          memories: [],
        },
      ],
    };
    writeFileSync(
      transferZipPath,
      zipSync({
        [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(transferManifest)),
        [`agents/agent-${atlasUuid}/skills/s1/SKILL.md`]: enc.encode("---\nname: s1\ndescription: S1\n---\nS1.\n"),
      }),
    );

    const registry = new AgentIdentityRegistry(join(home, ".arbory", "identities.json"));
    const adapter = new OpenBotAdapter({
      homeDir: home,
      openbotRoot,
      openbotExport: transferZipPath,
      identityRegistry: registry,
    });

    const agents = await adapter.discover();
    // 4 folders (3 Agents + 1 Bots/agent-1) + 2 unmatched exports (agent-1 + unmatched UUID "Atlas") = 6
    expect(agents).toHaveLength(6);

    const mergedAtlas = agents.find((a) => a.runtime_agent_id === `agent-${atlasUuid}`);
    expect(mergedAtlas?.sources).toEqual(["folder", "openbot_export"]);
    expect(mergedAtlas?.display_name).toBe("Atlas");
    expect(mergedAtlas?.warnings).toEqual([]);

    const folderOnly = agents.find((a) => a.runtime_agent_id === `agent-${folderOnlyUuid}`);
    expect(folderOnly?.sources).toEqual(["folder"]);
    expect(folderOnly?.display_name).toBe("OpenBot agent 99999999");

    const exportOnlyLegacy = agents.find(
      (a) => a.runtime_agent_id === "agent-1" && a.sources?.includes("openbot_export"),
    );
    expect(exportOnlyLegacy?.sources).toEqual(["openbot_export"]);
    expect(exportOnlyLegacy?.display_name).toBe("Legacy Bot");
    expect(exportOnlyLegacy?.warnings).toEqual([formatUnmatchedOpenBotExportNote("Legacy Bot")]);

    const legacyBotsFolder = agents.find(
      (a) => a.runtime_agent_id === "agent-1" && a.sources?.includes("folder"),
    );
    expect(legacyBotsFolder?.sources).toEqual(["folder"]);

    const sameNameUuid = agents.find(
      (a) => a.runtime_agent_id === "agent-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    );
    expect(sameNameUuid?.sources).toEqual(["openbot_export"]);
    expect(sameNameUuid?.warnings).toEqual([formatUnmatchedOpenBotExportNote("Atlas")]);

    // Collect merged + export-only agents works without error
    const mergedCol = await adapter.collect(mergedAtlas!);
    expect(mergedCol.candidates.some((c) => c.bundle_path === "openbot/AGENTS.md")).toBe(true);
    expect(mergedCol.candidates.some((c) => c.bundle_path === "openbot/agent.json")).toBe(true);
    expect(mergedCol.candidates.some((c) => c.bundle_path === "openbot/skills/s1/SKILL.md")).toBe(true);

    const exportOnlyCol = await adapter.collect(exportOnlyLegacy!);
    expect(exportOnlyCol.candidates.some((c) => c.bundle_path === "openbot/agent.json")).toBe(true);
    expect(exportOnlyCol.candidates.some((c) => c.bundle_path === "openbot/MEMORY.md")).toBe(true);
    expect(exportOnlyCol.candidates.some((c) => c.slot === "instructions")).toBe(false);

    // Also works when ~/OpenBot directory does not exist at all on disk
    const emptyHome = makeTmp("no-openbot-dir-");
    const emptyAdapter = new OpenBotAdapter({
      homeDir: emptyHome,
      openbotExport: join(FIXTURES_DIR, "openbot-0.94-transfer-files-off.zip"),
      identityRegistry: new AgentIdentityRegistry(join(emptyHome, ".arbory", "identities.json")),
    });
    const exportOnlyAgents = await emptyAdapter.discover();
    expect(exportOnlyAgents).toHaveLength(3);
    expect(exportOnlyAgents.every((a) => a.sources?.join(",") === "openbot_export")).toBe(true);
  });
});
