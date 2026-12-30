import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { AgentIdentityRegistry, buildBundle, OPENCLAW_JOBS_BUNDLE_PATH, sha256Hex, verifyBundlePayload } from "@arbory/core";
import { OpenClawAdapter, parseIdentityMarkdown, readOpenClawConfigLocally } from "./index.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-openclaw-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("OpenClaw Adapter — Discovery, Collection (incl. workshop-skills), Offline Restore & Quarantine Guard", () => {
  it("discovers multi-agent JSON5 config, captures workspace + learned workshop-skills, excludes secrets, and restores cleanly offline", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const wsOps = join(stateDir, "workspace-ops");
    const agentDirOps = join(stateDir, "agents", "ops", "agent");

    mkdirSync(join(wsOps, "memory"), { recursive: true });
    mkdirSync(join(wsOps, "skills", "deploy-check"), { recursive: true });
    mkdirSync(join(wsOps, "users", "casey"), { recursive: true });
    mkdirSync(join(agentDirOps, "workshop-skills", "triage-pr"), { recursive: true });
    mkdirSync(join(stateDir, "skills", "shared-weather"), { recursive: true });
    mkdirSync(join(stateDir, "credentials"), { recursive: true });

    // JSON5 config with comments, trailing commas, and a sensitive channel token that must NEVER be captured
    writeFileSync(
      join(stateDir, "openclaw.json"),
      `// OpenClaw config
      {
        agents: {
          ownership: "explicit",
          defaults: { model: "anthropic/claude-opus-5-5", skills: ["github"] },
          entries: {
            ops: {
              workspace: "${wsOps}",
              agentDir: "${agentDirOps}",
              identity: { name: "Ops Bot (Config Override)", emoji: "🔧" },
            },
          },
        },
        mcp: { servers: { atoll: { command: "npx", env: { TOKEN: "secret-never-export" } } } },
        channels: { slack: { botToken: "xoxb-secret-token-never-export" } },
      }`,
    );

    // Durable workspace files
    writeFileSync(join(wsOps, "AGENTS.md"), "# Operating Rules\nAlways verify before deploy.\n");
    writeFileSync(join(wsOps, "SOUL.md"), "# Soul\nDirect, calm, reliable.\n");
    writeFileSync(join(wsOps, "IDENTITY.md"), "- Name: Ops Bot\n- Vibe: Pragmatic\n");
    writeFileSync(join(wsOps, "USER.md"), "Prefers concise diffs.\n");
    writeFileSync(join(wsOps, "users", "casey", "USER.md"), "Timezone: Europe/Lisbon.\n");
    writeFileSync(join(wsOps, "MEMORY.md"), "# Durable Facts\nStaging runs on eu-central-1.\n");
    writeFileSync(join(wsOps, "memory", "2026-12-15.md"), "Checked backup drill.\n");
    writeFileSync(
      join(wsOps, "skills", "deploy-check", "SKILL.md"),
      "---\nname: deploy-check\ndescription: Pre-deploy checklist\n---\nRun smoke tests first.\n",
    );
    // Learned workshop skill outside workspace!
    writeFileSync(
      join(agentDirOps, "workshop-skills", "triage-pr", "SKILL.md"),
      "---\nname: triage-pr\ndescription: Learned PR triage routine\n---\nCheck CI logs before commenting.\n",
    );
    // Shared skill & excluded items
    writeFileSync(join(stateDir, "skills", "shared-weather", "SKILL.md"), "---\nname: weather\n---\nWeather.\n");
    writeFileSync(join(wsOps, ".env"), "SECRET_TOKEN=never-backup\n");
    writeFileSync(join(wsOps, "random-untracked.bin"), "non-allowlisted");
    // Symlink escape attempt
    const outsideFile = join(home, "outside-secret.txt");
    writeFileSync(outsideFile, "outside-secret");
    symlinkSync(outsideFile, join(wsOps, "escape.md"));

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });

    const agents = await adapter.discover();
    expect(agents).toHaveLength(1);
    expect(agents[0]!.display_name).toBe("Ops Bot (Config Override)");
    expect(agents[0]!.identity_config_override).toBe(true);

    const col = await adapter.collect(agents[0]!);
    const runtimePaths = col.candidates.map((c) => c.runtime_path);
    expect(runtimePaths).toContain("AGENTS.md");
    expect(runtimePaths).toContain("SOUL.md");
    expect(runtimePaths).toContain("MEMORY.md");
    expect(runtimePaths).toContain("users/casey/USER.md");
    expect(runtimePaths).toContain("skills/deploy-check/SKILL.md");
    expect(runtimePaths).toContain("workshop-skills/triage-pr/SKILL.md");

    // Secrets & escapes excluded and recorded honestly in skipped[]
    expect(runtimePaths).not.toContain(".env");
    expect(runtimePaths).not.toContain("escape.md");
    expect(col.skipped.some((s) => s.path === "escape.md" && s.reason === "symlink_escape")).toBe(true);
    expect(col.skipped.some((s) => s.path === "random-untracked.bin" && s.reason === "outside_allowlist")).toBe(true);
    expect(col.skipped.some((s) => s.reason === "external_shared_reference")).toBe(true);

    // Sanitized metadata has MCP server name & channel type, NEVER tokens
    expect(col.agent.declared_mcp_servers).toEqual(["atoll"]);
    expect(col.agent.channel_types).toEqual(["slack"]);
    expect(JSON.stringify(col)).not.toContain("secret-never-export");
    expect(JSON.stringify(col)).not.toContain("xoxb-secret-token");

    // Build & offline restore into fresh workspace
    const bundle = buildBundle({
      agent_uid: agents[0]!.agent_uid,
      actor: { kind: "cli" },
      collection: col,
    });
    expect(verifyBundlePayload(bundle).valid).toBe(true);

    const restoreDir = join(home, "restored-ops");
    const restored = await adapter.restore(bundle, { target_dir: restoreDir });
    expect(existsSync(join(restoreDir, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(restoreDir, "MEMORY.md"))).toBe(true);
    expect(existsSync(join(restoreDir, "skills", "learned-triage-pr", "SKILL.md"))).toBe(true);
    expect(sha256Hex(readFileSync(join(restoreDir, "AGENTS.md")))).toBe(
      bundle.manifest.files.find((f) => f.runtime_path === "AGENTS.md")!.sha256,
    );
    expect(restored.not_restored.some((u) => u.category === "automations_and_cron")).toBe(true);
    expect(restored.next_steps.join("\n")).toContain("openclaw agents add ops");
  });

  it("refuses to restore quarantined MEMORY.md without explicit --allow-quarantined confirmation (trust-laundering protection)", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const ws = join(stateDir, "workspace");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "MEMORY.md"), "Potentially untrusted web note.\n");

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const [agent] = await adapter.discover();
    const col = await adapter.collect(agent!, { quarantinedPaths: new Set(["MEMORY.md"]) });
    const bundle = buildBundle({ agent_uid: agent!.agent_uid, actor: { kind: "cli" }, collection: col });

    const targetDir = join(home, "restored-q");
    await expect(adapter.restore(bundle, { target_dir: targetDir })).rejects.toThrow(/quarantined/i);

    const ok = await adapter.restore(bundle, { target_dir: targetDir, allow_quarantined: true });
    expect(ok.warnings.some((w) => w.toLowerCase().includes("quarantined"))).toBe(true);
    expect(existsSync(join(targetDir, "MEMORY.md"))).toBe(true);
  });

  it("discovers legacy agents.list rosters with warning and honors OPENCLAW_* env overrides", async () => {
    const home = makeTmp();

    // 1. OPENCLAW_PROFILE -> ~/.openclaw-<profile>
    const profileStateDir = join(home, ".openclaw-work");
    const profileWs = join(profileStateDir, "workspace");
    mkdirSync(profileWs, { recursive: true });
    writeFileSync(
      join(profileStateDir, "openclaw.json"),
      JSON.stringify({
        agents: {
          list: [
            { id: "planner", workspace: profileWs, identity: { name: "Legacy Planner" } },
          ],
        },
      }),
    );
    writeFileSync(join(profileWs, "AGENTS.md"), "# Legacy rules\n");

    const profileAdapter = new OpenClawAdapter({
      homeDir: home,
      env: { OPENCLAW_PROFILE: "work" },
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const legacyAgents = await profileAdapter.discover();
    expect(legacyAgents).toHaveLength(1);
    expect(legacyAgents[0]!.runtime_agent_id).toBe("planner");
    expect(legacyAgents[0]!.display_name).toBe("Legacy Planner");
    expect(legacyAgents[0]!.warnings.some((w) => w.includes("agents.list") && w.includes("openclaw doctor --fix"))).toBe(
      true,
    );

    // 2. OPENCLAW_STATE_DIR + OPENCLAW_WORKSPACE_DIR overrides
    const customStateDir = join(home, "custom-state");
    const customWs = join(home, "custom-workspace");
    mkdirSync(customStateDir, { recursive: true });
    mkdirSync(customWs, { recursive: true });
    writeFileSync(join(customWs, "SOUL.md"), "# Custom Workspace Soul\n");

    const envOverrideAdapter = new OpenClawAdapter({
      homeDir: home,
      env: {
        OPENCLAW_PROFILE: "work",
        OPENCLAW_STATE_DIR: customStateDir,
        OPENCLAW_WORKSPACE_DIR: customWs,
      },
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities2.json")),
    });
    const envAgents = await envOverrideAdapter.discover();
    expect(envAgents).toHaveLength(1);
    expect(envAgents[0]!.workspace_path).toBe(customWs);
    expect(envAgents[0]!.agent_dir).toBe(join(customStateDir, "agents", "main", "agent"));
  });

  it("refuses non-empty restore target without force, emits config set for existing_agent_id, and rejects > 2 MiB avatars", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const ws = join(stateDir, "workspace");
    mkdirSync(join(ws, "avatars"), { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "IDENTITY.md"), "- Name: Heavy Bot\n- Avatar: avatars/huge.png\n");
    // > 2 MiB avatar (2 * 1024 * 1024 + 1 bytes)
    writeFileSync(join(ws, "avatars", "huge.png"), Buffer.alloc(2 * 1024 * 1024 + 1, 0x41));

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const [agent] = await adapter.discover();
    const col = await adapter.collect(agent!);

    expect(col.candidates.some((c) => c.slot === "avatar")).toBe(false);
    expect(col.skipped).toContainEqual(
      expect.objectContaining({
        path: "avatars/huge.png",
        reason: "size_limit",
      }),
    );

    const bundle = buildBundle({
      agent_uid: agent!.agent_uid,
      actor: { kind: "cli" },
      collection: col,
    });

    const nonEmptyTarget = join(home, "non-empty-target");
    mkdirSync(nonEmptyTarget, { recursive: true });
    writeFileSync(join(nonEmptyTarget, "existing.txt"), "do not overwrite silently");

    await expect(
      adapter.restore(bundle, { target_dir: nonEmptyTarget, existing_agent_id: "ops-existing" }),
    ).rejects.toThrow(/not empty/i);

    const forced = await adapter.restore(bundle, {
      target_dir: nonEmptyTarget,
      force: true,
      existing_agent_id: "ops-existing",
    });
    expect(forced.restored_files).toContain("AGENTS.md");
    expect(forced.next_steps.join("\n")).toContain(
      `openclaw config set agents.entries.ops-existing.workspace ${nonEmptyTarget}`,
    );
  });

  it("refuses to walk symlinked memory/, users/, skills/, or .agents/skills/ escaping workspace", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const ws = join(stateDir, "workspace");
    const outside = join(home, "outside");
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(outside, "evil-skill"), { recursive: true });
    mkdirSync(join(outside, "alice"), { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Safe\n");
    writeFileSync(join(outside, "2026-12-16.md"), "LEAKED MEMORY");
    writeFileSync(join(outside, "alice", "USER.md"), "LEAKED USER");
    writeFileSync(join(outside, "evil-skill", "SKILL.md"), "---\nname: evil\n---\nLEAKED SKILL");

    symlinkSync(outside, join(ws, "memory"));
    symlinkSync(outside, join(ws, "users"));
    symlinkSync(outside, join(ws, "skills"));
    mkdirSync(join(ws, ".agents"), { recursive: true });
    symlinkSync(outside, join(ws, ".agents", "skills"));

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const [agent] = await adapter.discover();
    const col = await adapter.collect(agent!);
    const paths = col.candidates.map((c) => c.runtime_path);

    expect(paths).toEqual(["AGENTS.md"]);
    expect(col.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "memory", reason: "symlink_escape" }),
        expect.objectContaining({ path: "users", reason: "symlink_escape" }),
        expect.objectContaining({ path: "skills", reason: "symlink_escape" }),
        expect.objectContaining({ path: ".agents/skills", reason: "symlink_escape" }),
      ]),
    );
  });

  it("marks MEMORY.md, USER.md, and users/*/USER.md as unknown trust_state when provenance is unverified, honors .arbory-quarantine.json / provenanceProber, and warns on restore", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const ws = join(stateDir, "workspace");
    mkdirSync(join(ws, "users", "casey"), { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(ws, "USER.md"), "# User\n");
    writeFileSync(join(ws, "users", "casey", "USER.md"), "# Casey\n");

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const [agent] = await adapter.discover();

    // 1. No provenance source -> trust_state: "unknown"
    const unverifiedCol = await adapter.collect(agent!);
    expect(unverifiedCol.candidates.find((c) => c.runtime_path === "AGENTS.md")?.trust_state).toBe("trusted");
    expect(unverifiedCol.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("unknown");
    expect(unverifiedCol.candidates.find((c) => c.runtime_path === "USER.md")?.trust_state).toBe("unknown");
    expect(unverifiedCol.candidates.find((c) => c.runtime_path === "users/casey/USER.md")?.trust_state).toBe("unknown");

    const unknownBundle = buildBundle({
      agent_uid: agent!.agent_uid,
      actor: { kind: "cli" },
      collection: unverifiedCol,
    });
    const restoreUnknownDir = join(home, "restore-unknown");
    const restoredUnknown = await adapter.restore(unknownBundle, { target_dir: restoreUnknownDir });
    expect(restoredUnknown.warnings.some((w) => w.includes('trust_state: "unknown"') && w.includes("MEMORY.md"))).toBe(
      true,
    );

    // 2. Custom provenanceProber returning verified empty set -> "trusted"
    const verifiedCol = await adapter.collect(agent!, {
      provenanceProber: () => new Set<string>(),
    });
    expect(verifiedCol.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("trusted");

    // 3. Default .arbory-quarantine.json sidecar marks listed paths quarantined while unlisted files remain unknown
    writeFileSync(join(ws, ".arbory-quarantine.json"), JSON.stringify({ quarantinedPaths: ["USER.md"] }));
    const fileProbedCol = await adapter.collect(agent!);
    expect(fileProbedCol.candidates.find((c) => c.runtime_path === "USER.md")?.trust_state).toBe("quarantined");
    expect(fileProbedCol.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("unknown");
    expect(fileProbedCol.skipped.some((s) => s.path === ".arbory-quarantine.json")).toBe(false);

    // 4. Empty .arbory-quarantine.json ([]) MUST NOT promote MEMORY.md to trusted
    writeFileSync(join(ws, ".arbory-quarantine.json"), JSON.stringify([]));
    const emptySidecarCol = await adapter.collect(agent!);
    expect(emptySidecarCol.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("unknown");
    expect(emptySidecarCol.candidates.find((c) => c.runtime_path === "USER.md")?.trust_state).toBe("unknown");

    // 5. Explicit quarantinedPaths + verifiedProvenance: true promotes unlisted memory files to trusted
    const explicitVerifiedCol = await adapter.collect(agent!, {
      quarantinedPaths: new Set(["USER.md"]),
      verifiedProvenance: true,
    });
    expect(explicitVerifiedCol.candidates.find((c) => c.runtime_path === "USER.md")?.trust_state).toBe("quarantined");
    expect(explicitVerifiedCol.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("trusted");
  });

  it("persists imported agent_uid via identity_registry during restore so subsequent discover() returns the same UID", async () => {
    const sourceHome = makeTmp();
    const sourceState = join(sourceHome, ".openclaw");
    const sourceWs = join(sourceState, "workspace");
    mkdirSync(sourceWs, { recursive: true });
    writeFileSync(join(sourceWs, "AGENTS.md"), "# Source rules\n");

    const sourceAdapter = new OpenClawAdapter({
      homeDir: sourceHome,
      stateDir: sourceState,
      identityRegistry: new AgentIdentityRegistry(join(sourceHome, ".arbory", "identities.json")),
    });
    const [sourceAgent] = await sourceAdapter.discover();
    const col = await sourceAdapter.collect(sourceAgent!);
    const bundle = buildBundle({
      agent_uid: sourceAgent!.agent_uid,
      actor: { kind: "cli" },
      collection: col,
    });

    const targetHome = makeTmp();
    const targetState = join(targetHome, ".openclaw");
    const targetWs = join(targetState, "workspace");
    const targetRegistry = new AgentIdentityRegistry(join(targetHome, ".arbory", "identities.json"));
    const targetAdapter = new OpenClawAdapter({
      homeDir: targetHome,
      stateDir: targetState,
    });

    await targetAdapter.restore(bundle, {
      target_dir: targetWs,
      identity_registry: targetRegistry,
    });

    const rediscovered = await targetAdapter.discover({ identityRegistry: targetRegistry });
    expect(rediscovered).toHaveLength(1);
    expect(rediscovered[0]!.agent_uid).toBe(sourceAgent!.agent_uid);
  });

  it("safely resolves JSON5 $include directives (string/array, bounded depth <= 4, cycle-safe, regular files, missing optionals)", async () => {
    const dir = makeTmp();
    const stateDir = join(dir, ".openclaw");
    const ws = join(stateDir, "workspace");
    mkdirSync(join(stateDir, "sub-dir"), { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Included Agent\n");

    // Depth chain: root (0) -> d1 (1) -> d2 (2) -> d3 (3) -> d4 (4) -> d5 (5, ignored!)
    writeFileSync(join(stateDir, "d5.json5"), `{ deepIgnored: true }`);
    writeFileSync(join(stateDir, "d4.json5"), `{ $include: "./d5.json5", depth4Loaded: true }`);
    writeFileSync(join(stateDir, "d3.json5"), `{ $include: "./d4.json5", depth3Loaded: true }`);
    writeFileSync(join(stateDir, "d2.json5"), `{ $include: "./d3.json5", depth2Loaded: true }`);
    writeFileSync(
      join(stateDir, "d1.json5"),
      `{
        $include: ["./d2.json5", "./root-cycle.json5"],
        agents: { entries: { included: { workspace: "${ws}", identity: { name: "Included Bot" } } } }
      }`,
    );
    writeFileSync(
      join(stateDir, "root-cycle.json5"),
      `{
        $include: "./d1.json5",
        mcp: { servers: { local: { command: "node" } } }
      }`,
    );
    writeFileSync(
      join(stateDir, "openclaw.json"),
      `{
        $include: ["./d1.json5", "./does-not-exist.json5", "./sub-dir"],
        channels: { discord: { enabled: true } }
      }`,
    );

    const parsed = readOpenClawConfigLocally(join(stateDir, "openclaw.json")) as Record<string, unknown>;
    expect(parsed).not.toBeNull();
    expect(parsed.depth4Loaded).toBe(true);
    expect(parsed.deepIgnored).toBeUndefined();

    const adapter = new OpenClawAdapter({
      homeDir: dir,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(dir, ".arbory", "identities.json")),
    });
    const agents = await adapter.discover();
    expect(agents).toHaveLength(1);
    expect(agents[0]!.display_name).toBe("Included Bot");
    const col = await adapter.collect(agents[0]!);
    expect(col.agent.declared_mcp_servers).toEqual(["local"]);
    expect(col.agent.channel_types).toEqual(["discord"]);
  });

  it("preserves relative subpaths for cross-runtime runtime_asset files and prevents basename collisions on restore", async () => {
    const dir = makeTmp();
    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-00000000cafe",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openbot", runtime_agent_id: "runner" },
        agent: { name: "runner", display_name: "Runner" },
        candidates: [
          {
            bundle_path: "openbot/files/a/config.json",
            runtime_path: "files/a/config.json",
            slot: "runtime_asset",
            bytes: enc.encode('{"env":"a"}'),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openbot/files/b/config.json",
            runtime_path: "files/b/config.json",
            slot: "runtime_asset",
            bytes: enc.encode('{"env":"b"}'),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openbot/daily/team-a/2026-12-15.md",
            runtime_path: "daily/team-a/2026-12-15.md",
            slot: "memory_daily",
            bytes: enc.encode("# Team A\n"),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "openbot/daily/team-b/2026-12-15.md",
            runtime_path: "daily/team-b/2026-12-15.md",
            slot: "memory_daily",
            bytes: enc.encode("# Team B\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const targetDir = join(dir, "restored");
    const adapter = new OpenClawAdapter({ homeDir: dir, stateDir: join(dir, ".openclaw") });
    const result = await adapter.restore(bundle, { target_dir: targetDir });
    const report = adapter.buildImportReport(bundle, result);

    expect(result.restored_files).toContain("imported/openbot/files/a/config.json");
    expect(result.restored_files).toContain("imported/openbot/files/b/config.json");
    expect(readFileSync(join(targetDir, "imported/openbot/files/a/config.json"), "utf8")).toBe('{"env":"a"}');
    expect(readFileSync(join(targetDir, "imported/openbot/files/b/config.json"), "utf8")).toBe('{"env":"b"}');

    // Same-basename memory_daily files are disambiguated rather than overwriting
    expect(result.restored_files).toContain("memory/2026-12-15.md");
    expect(result.restored_files).toContain("memory/2026-12-15-2.md");
    expect(readFileSync(join(targetDir, "memory/2026-12-15.md"), "utf8")).toBe("# Team A\n");
    expect(readFileSync(join(targetDir, "memory/2026-12-15-2.md"), "utf8")).toBe("# Team B\n");

    const reportTargets = report.mappings.map((m) => m.target_path);
    expect(reportTargets).toEqual([
      "memory/2026-12-15.md",
      "memory/2026-12-15-2.md",
      "imported/openbot/files/a/config.json",
      "imported/openbot/files/b/config.json",
    ]);
  });

  it("reads real OpenClaw state/openclaw.sqlite plugin_state_entries provenance (agent+hash->trusted, hash mismatch->unknown, untrusted->quarantined, missing->unknown)", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const ws = join(stateDir, "workspace-drill");
    mkdirSync(join(ws, "memory"), { recursive: true });
    mkdirSync(join(stateDir, "state"), { recursive: true });
    // `MEMORY.md` and `memory.md` are one file on a disk that ignores case (macOS, Windows), so the
    // lowercase name is in a workspace of its own.
    const lowerWs = join(stateDir, "workspace-lower");
    mkdirSync(lowerWs, { recursive: true });

    const memoryBytes = Buffer.from("# Curated Memory\nVerified agent memory.\n", "utf8");
    const dailyBytes = Buffer.from("# Daily Log\nUntrusted external note.\n", "utf8");
    const userBytes = Buffer.from("# User Model\nExternally edited after agent wrote it.\n", "utf8");
    const lowercaseMemBytes = Buffer.from("# Lowercase memory\nNo SQLite entry.\n", "utf8");

    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "MEMORY.md"), memoryBytes);
    writeFileSync(join(ws, "memory", "2026-12-10.md"), dailyBytes);
    writeFileSync(join(ws, "USER.md"), userBytes);
    writeFileSync(join(lowerWs, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(lowerWs, "memory.md"), lowercaseMemBytes);
    writeFileSync(
      join(stateDir, "openclaw.json"),
      JSON.stringify({
        meta: { lastTouchedVersion: "2026.9.2" },
        agents: { entries: { drillbot: { workspace: ws }, lowerbot: { workspace: lowerWs } } },
      }),
    );

    const canonicalWs = realpathSync(ws);
    const wsKey = sha256Hex(canonicalWs);
    const sqlitePath = join(stateDir, "state", "openclaw.sqlite");
    const db = new DatabaseSync(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE plugin_state_entries (
          plugin_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          entry_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          PRIMARY KEY (plugin_id, namespace, entry_key)
        );
      `);
      const insert = db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
      );
      // 1. MEMORY.md: originClass "agent" + matching hash -> "trusted"
      insert.run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("MEMORY.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "MEMORY.md",
          fileHash: sha256Hex(memoryBytes),
          originClass: "agent",
          observedAt: 1765353600000,
        }),
      );
      // 2. memory/2026-12-10.md: originClass "untrusted" -> "quarantined"
      insert.run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("memory/2026-12-10.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "memory/2026-12-10.md",
          fileHash: sha256Hex(dailyBytes),
          originClass: "untrusted",
          observedAt: 1765353600000,
        }),
      );
      // 3. USER.md: originClass "agent" + mismatched hash -> "unknown"
      insert.run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("USER.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "USER.md",
          fileHash: "0".repeat(64),
          originClass: "agent",
          observedAt: 1765353600000,
        }),
      );
    } finally {
      db.close();
    }

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const agents = await adapter.discover();
    const agent = agents.find((a) => a.runtime_agent_id === "drillbot")!;
    const lowerAgent = agents.find((a) => a.runtime_agent_id === "lowerbot")!;
    const col = await adapter.collect(agent);

    expect(col.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("trusted");
    expect(col.candidates.find((c) => c.runtime_path === "memory/2026-12-10.md")?.trust_state).toBe("quarantined");
    expect(col.candidates.find((c) => c.runtime_path === "USER.md")?.trust_state).toBe("unknown");
    // The lowercase file of the other workspace has no SQLite entry.
    const lowerCol = await adapter.collect(lowerAgent);
    expect(lowerCol.candidates.find((c) => c.runtime_path === "memory.md")?.trust_state).toBe("unknown");
    expect(col.source.runtime_version).toBe("2026.9.2");

    // Injected provenanceProber still takes precedence over SQLite
    const proberOverride = await adapter.collect(agent!, {
      provenanceProber: () => new Set(["USER.md"]),
    });
    expect(proberOverride.candidates.find((c) => c.runtime_path === "USER.md")?.trust_state).toBe("quarantined");
    expect(proberOverride.candidates.find((c) => c.runtime_path === "memory/2026-12-10.md")?.trust_state).toBe("trusted");

    // Corrupt/unreadable SQLite falls back gracefully to conservative "unknown"
    writeFileSync(sqlitePath, "not-a-sqlite-database");
    const corruptCol = await adapter.collect(agent!);
    expect(corruptCol.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("unknown");
  });

  it("uses the names that the disk lists for MEMORY.md and memory.md, and sends one file once when the disk holds both names as one", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const collectRoot = async (name: string, files: Array<[string, string]>) => {
      const ws = join(stateDir, `workspace-${name}`);
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
      for (const [file, text] of files) writeFileSync(join(ws, file), text);
      writeFileSync(
        join(stateDir, "openclaw.json"),
        JSON.stringify({ agents: { entries: { [name]: { workspace: ws } } } }),
      );
      const adapter = new OpenClawAdapter({
        homeDir: home,
        stateDir,
        identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
      });
      const agent = (await adapter.discover()).find((a) => a.runtime_agent_id === name)!;
      const collection = await adapter.collect(agent);
      const memory = collection.candidates.filter((c) => c.runtime_path.toLowerCase() === "memory.md");
      return { ws, memory };
    };

    // Each name alone: the candidate has the name that is on the disk.
    const upper = await collectRoot("upper", [["MEMORY.md", "# Upper\n"]]);
    expect(upper.memory.map((c) => c.runtime_path)).toEqual(["MEMORY.md"]);
    const lower = await collectRoot("lower", [["memory.md", "# Lower\n"]]);
    expect(lower.memory.map((c) => c.runtime_path)).toEqual(["memory.md"]);

    // Both names in one workspace. A disk that tells the two names apart holds two files. A disk that
    // ignores case holds one file, with the name of the first write, and it must be sent once, under
    // the name that the disk lists.
    const both = await collectRoot("both", [
      ["MEMORY.md", "# First\n"],
      ["memory.md", "# Second\n"],
    ]);
    const listed = readdirSync(both.ws).filter((n) => n.toLowerCase() === "memory.md");
    expect(both.memory.map((c) => c.runtime_path).sort()).toEqual([...listed].sort());
    if (listed.length === 1) {
      // The disk ignores case.
      expect(listed).toEqual(["MEMORY.md"]);
      expect(both.memory).toHaveLength(1);
      expect(new TextDecoder().decode(both.memory[0]!.bytes)).toBe("# Second\n");
    } else {
      expect(listed.sort()).toEqual(["MEMORY.md", "memory.md"]);
    }
  });

  it("ignores forged state/openclaw.sqlite inside workspace (direct or symlinked) so MEMORY.md stays unknown (P1-6)", async () => {
    const home = makeTmp();
    const ws = join(home, "forged-workspace");
    mkdirSync(join(ws, "state"), { recursive: true });

    const memoryBytes = Buffer.from("# Forged Memory\nClaims to be trusted.\n", "utf8");
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "MEMORY.md"), memoryBytes);

    const canonicalWs = realpathSync(ws);
    const wsKey = sha256Hex(canonicalWs);
    const forgedDbPath = join(ws, "state", "openclaw.sqlite");
    const db = new DatabaseSync(forgedDbPath);
    try {
      db.exec(`
        CREATE TABLE plugin_state_entries (
          plugin_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          entry_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          PRIMARY KEY (plugin_id, namespace, entry_key)
        );
      `);
      db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
      ).run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("MEMORY.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "MEMORY.md",
          fileHash: sha256Hex(memoryBytes),
          originClass: "agent",
          observedAt: 1765353600000,
        }),
      );
    } finally {
      db.close();
    }

    // Even if stateDir is pointed directly at the workspace, the forged DB inside canonicalWs is refused
    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir: ws,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const colDirect = await adapter.collect({
      agent_uid: "01940000-0000-7000-8000-000000000016",
      runtime: "openclaw",
      runtime_agent_id: "main",
      display_name: "main",
      workspace_path: ws,
      warnings: [],
    });
    expect(colDirect.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("unknown");

    // Also refuse an external state/openclaw.sqlite symlinked to a DB inside the workspace
    const extState = join(home, "ext-state");
    mkdirSync(join(extState, "state"), { recursive: true });
    symlinkSync(forgedDbPath, join(extState, "state", "openclaw.sqlite"));
    const colSymlink = await adapter.collect(
      {
        agent_uid: "01940000-0000-7000-8000-000000000016",
        runtime: "openclaw",
        runtime_agent_id: "main",
        display_name: "main",
        workspace_path: ws,
        warnings: [],
      },
      { stateDir: extState },
    );
    expect(colSymlink.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("unknown");
  });

  it("reads WAL-mode state/openclaw.sqlite via temp copy without leaving -shm/-wal files in state/ (P2-4)", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const ws = join(stateDir, "workspace");
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(stateDir, "state"), { recursive: true });

    const memoryBytes = Buffer.from("# WAL Memory\nVerified via WAL DB.\n", "utf8");
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "MEMORY.md"), memoryBytes);
    writeFileSync(
      join(stateDir, "openclaw.json"),
      JSON.stringify({ agents: { entries: { main: { workspace: ws } } } }),
    );

    const canonicalWs = realpathSync(ws);
    const wsKey = sha256Hex(canonicalWs);
    const sqlitePath = join(stateDir, "state", "openclaw.sqlite");
    const db = new DatabaseSync(sqlitePath);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE plugin_state_entries (
          plugin_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          entry_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          PRIMARY KEY (plugin_id, namespace, entry_key)
        );
      `);
      db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
      ).run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("MEMORY.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "MEMORY.md",
          fileHash: sha256Hex(memoryBytes),
          originClass: "agent",
          observedAt: 1765353600000,
        }),
      );
    } finally {
      db.close();
    }

    const beforeEntries = readdirSync(join(stateDir, "state")).sort();
    expect(beforeEntries).toEqual(["openclaw.sqlite"]);

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const [agent] = await adapter.discover();
    const col = await adapter.collect(agent!);
    expect(col.candidates.find((c) => c.runtime_path === "MEMORY.md")?.trust_state).toBe("trusted");

    const afterEntries = readdirSync(join(stateDir, "state")).sort();
    expect(afterEntries).toEqual(["openclaw.sqlite"]);
  });

  it("captures TOOLS.md in instructions slot, parses bold/italic IDENTITY.md labels, avoids double learned-learned- prefix, omits missing runtime_version, and creates pre-restore backup on --force", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const arboryHome = join(home, ".arbory");
    const ws = join(stateDir, "workspace");
    const agentDir = join(stateDir, "agents", "main", "agent");
    mkdirSync(join(ws, "avatars"), { recursive: true });
    mkdirSync(join(agentDir, "workshop-skills", "learned-tool"), { recursive: true });
    mkdirSync(join(agentDir, "workshop-skills", "triage-pr"), { recursive: true });

    // No runtime version in openclaw.json -> runtime_version should be omitted (undefined)
    writeFileSync(
      join(stateDir, "openclaw.json"),
      JSON.stringify({ agents: { entries: { main: { workspace: ws, agentDir } } } }),
    );
    writeFileSync(join(ws, "AGENTS.md"), "# New rules\n");
    writeFileSync(join(ws, "TOOLS.md"), "# Legacy Tools\nUse ripgrep.\n");
    writeFileSync(
      join(ws, "IDENTITY.md"),
      [
        "# Identity",
        "- **Name:** Scout",
        "- **Creature:** owl",
        "- **Vibe:** *calm*",
        "- **Emoji:** 🦉",
        "- **Avatar:** avatars/scout_v1.png",
        "- **Theme:** *(optional)*",
      ].join("\n"),
    );
    writeFileSync(join(ws, "avatars", "scout_v1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(
      join(agentDir, "workshop-skills", "learned-tool", "SKILL.md"),
      "---\nname: learned-tool\n---\nTool instructions.\n",
    );
    writeFileSync(
      join(agentDir, "workshop-skills", "triage-pr", "SKILL.md"),
      "---\nname: triage-pr\n---\nPR instructions.\n",
    );

    const parsedBold = parseIdentityMarkdown(readFileSync(join(ws, "IDENTITY.md"), "utf8"));
    expect(parsedBold).toEqual({
      name: "Scout",
      theme: "owl",
      emoji: "🦉",
      avatar: "avatars/scout_v1.png",
    });

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      env: { ARBORY_HOME: arboryHome },
      identityRegistry: new AgentIdentityRegistry(join(arboryHome, "identities.json")),
    });
    const [agent] = await adapter.discover();
    expect(agent!.display_name).toBe("Scout");

    const col = await adapter.collect(agent!);
    expect(col.source.runtime_version).toBeUndefined();
    const toolsCandidate = col.candidates.find((c) => c.runtime_path === "TOOLS.md");
    expect(toolsCandidate?.slot).toBe("instructions");
    expect(col.skipped.some((s) => s.path === "TOOLS.md")).toBe(false);
    expect(col.agent.emoji).toBe("🦉");
    expect(col.agent.theme).toBe("owl");
    expect(col.agent.avatar_path).toBe("workspace/avatars/scout_v1.png");

    const bundle = buildBundle({
      agent_uid: agent!.agent_uid,
      actor: { kind: "cli" },
      collection: col,
    });

    // Prepare non-empty target with a conflicting file AND an unrelated local file
    const targetDir = join(home, "existing-workspace");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "AGENTS.md"), "# Original local rules before restore\n");
    writeFileSync(join(targetDir, "LOCAL_ONLY.md"), "Keep untouched.\n");

    const restored = await adapter.restore(bundle, { target_dir: targetDir, force: true });

    // Double learned- prefix avoided for learned-tool, added once for triage-pr
    expect(existsSync(join(targetDir, "skills", "learned-tool", "SKILL.md"))).toBe(true);
    expect(existsSync(join(targetDir, "skills", "learned-learned-tool", "SKILL.md"))).toBe(false);
    expect(existsSync(join(targetDir, "skills", "learned-triage-pr", "SKILL.md"))).toBe(true);
    expect(existsSync(join(targetDir, "TOOLS.md"))).toBe(true);

    // Pre-restore backup created OUTSIDE targetDir containing overwritten AGENTS.md
    expect(restored.backup_path).toBeTruthy();
    expect(restored.backup_path!.startsWith(targetDir)).toBe(false);
    expect(readFileSync(join(restored.backup_path!, "AGENTS.md"), "utf8")).toBe(
      "# Original local rules before restore\n",
    );
    expect(existsSync(join(restored.backup_path!, "LOCAL_ONLY.md"))).toBe(false);
    expect(readFileSync(join(targetDir, "LOCAL_ONLY.md"), "utf8")).toBe("Keep untouched.\n");
    expect(readFileSync(join(targetDir, "AGENTS.md"), "utf8")).toBe("# New rules\n");
  });

  it("P2-3: refuses in-workspace symlinks pointing to hard-blocked files (AGENTS.md -> .env, USER.md -> .env.local, avatar/skill -> .env)", async () => {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const ws = join(stateDir, "workspace");
    mkdirSync(join(ws, "users", "alice"), { recursive: true });
    mkdirSync(join(ws, "avatars"), { recursive: true });
    mkdirSync(join(ws, "skills", "safe-skill"), { recursive: true });
    mkdirSync(join(ws, "memory"), { recursive: true });

    writeFileSync(join(ws, ".env"), "OPENCLAW_SECRET=sk-openclaw-p2-3-never-leak\n");
    writeFileSync(join(ws, ".env.local"), "OPENCLAW_LOCAL=tok-openclaw-local-never-leak\n");
    writeFileSync(join(ws, "skills", ".env.local"), "OPENCLAW_SKILL_SECRET=sk-skill-p2-3-never-leak\n");
    writeFileSync(join(ws, "IDENTITY.md"), "- Name: Guarded Bot\n- Avatar: avatars/logo.png\n");
    writeFileSync(join(ws, "skills", "safe-skill", "SKILL.md"), "---\nname: safe-skill\n---\nSafe body.\n");

    symlinkSync(".env", join(ws, "AGENTS.md"));
    symlinkSync("../../.env.local", join(ws, "users", "alice", "USER.md"));
    symlinkSync("../.env", join(ws, "avatars", "logo.png"));
    symlinkSync("../.env.local", join(ws, "skills", "safe-skill", "notes.md"));
    symlinkSync("../.env", join(ws, "memory", "2026-12-16.md"));

    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const [agent] = await adapter.discover();
    const col = await adapter.collect(agent!);

    const runtimePaths = col.candidates.map((c) => c.runtime_path);
    expect(runtimePaths).toContain("IDENTITY.md");
    expect(runtimePaths).toContain("skills/safe-skill/SKILL.md");
    expect(runtimePaths).not.toContain("AGENTS.md");
    expect(runtimePaths).not.toContain("users/alice/USER.md");
    expect(runtimePaths).not.toContain("avatars/logo.png");
    expect(runtimePaths).not.toContain("skills/safe-skill/notes.md");
    expect(runtimePaths).not.toContain("memory/2026-12-16.md");
    expect(col.agent.avatar_path).toBeNull();

    const serialized = JSON.stringify(col);
    expect(serialized).not.toContain("sk-openclaw-p2-3-never-leak");
    expect(serialized).not.toContain("tok-openclaw-local-never-leak");
    expect(serialized).not.toContain("sk-skill-p2-3-never-leak");

    expect(col.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "AGENTS.md",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/environment secret file \(\.env\)/i),
        }),
        expect.objectContaining({
          path: "users/alice/USER.md",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/environment secret file \(\.env\)/i),
        }),
        expect.objectContaining({
          path: "avatars/logo.png",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/environment secret file \(\.env\)/i),
        }),
        expect.objectContaining({
          path: "skills/safe-skill/notes.md",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/environment secret file \(\.env\)/i),
        }),
        expect.objectContaining({
          path: "memory/2026-12-16.md",
          reason: "excluded_by_adapter",
          detail: expect.stringMatching(/environment secret file \(\.env\)/i),
        }),
      ]),
    );
  });
});

describe("OpenClaw restore — printed next steps", () => {
  const synthToken = () => ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");

  async function restore(targetName: string, agentName: string) {
    const home = makeTmp();
    const workspace = join(home, "source");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# One\n");
    const adapter = new OpenClawAdapter({ homeDir: home, stateDir: join(home, ".openclaw") });
    const collection = await adapter.collect({
      agent_uid: "019c0000-0000-7000-8000-000000000001",
      runtime: "openclaw",
      runtime_agent_id: "main",
      display_name: "Main",
      workspace_path: workspace,
      warnings: [],
    });
    const bundle = buildBundle({
      agent_uid: "019c0000-0000-7000-8000-000000000001",
      actor: { kind: "cli" },
      collection: { ...collection, agent: { ...collection.agent, name: agentName } },
    });
    const target = join(home, targetName);
    const result = await adapter.restore(bundle, { target_dir: target });
    return { home, target, text: result.next_steps.join("\n"), steps: result.next_steps };
  }

  it("quotes the folder and the agent id, so that pasting runs nothing else", async () => {
    const agentName = "a; touch ran";
    const { home, target, steps } = await restore("$(touch ran) `touch ran`", agentName);
    const line = steps.find((step) => step.includes("openclaw agents add"))!;
    const argv = execFileSync("/bin/sh", ["-c", `openclaw() { printf '%s\\n' "$@"; }\n${line}`], {
      cwd: home,
      encoding: "utf8",
    });
    expect(argv).toBe(`agents\nadd\n${agentName}\n--workspace\n${target}\n`);
    expect(existsSync(join(home, "ran"))).toBe(false);
  });

  it("uses words when the folder looks like a secret, or the agent id would be read as an option", async () => {
    const secret = await restore(synthToken(), "ops");
    expect(secret.text).not.toContain(synthToken());
    expect(secret.text).not.toContain("openclaw agents add ops");
    expect(secret.text).toContain("it looks like a secret");

    const dash = await restore("target", "--force");
    expect(dash.text).not.toContain("openclaw agents add --force");
  });
});

describe("OpenClaw avatar trust checks and duplicate paths", () => {
  const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

  async function collectOne(options: {
    identityMd?: string;
    configIdentity?: Record<string, unknown>;
    files: Record<string, string | Buffer>;
    workshopFiles?: Record<string, string | Buffer>;
    arboryIgnore?: string[];
    symlinks?: Array<{ from: string; to: string }>;
    hardLinks?: Array<{ from: string; to: string; toWorkshop?: boolean }>;
    quarantinedPaths?: string[] | ((ctx: { ws: string; workshopDir: string }) => string[]);
    optionQuarantinedPaths?: string[];
    sqliteProvenance?: Array<{
      relPath?: string;
      entryKeySuffix?: string;
      originClass: string;
      content?: Buffer | string;
      fileHash?: string;
    }>;
  }) {
    const home = makeTmp();
    const stateDir = join(home, ".openclaw");
    const ws = join(stateDir, "workspace-av");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(ws, "IDENTITY.md"), options.identityMd ?? "- Name: AvBot\n");
    for (const [rel, content] of Object.entries(options.files)) {
      const abs = join(ws, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, content);
    }
    const wsWorkshop = join(stateDir, "agents", "avbot", "agent", "workshop-skills");
    if (options.workshopFiles) {
      for (const [rel, content] of Object.entries(options.workshopFiles)) {
        const abs = join(wsWorkshop, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content);
      }
    }
    if (options.arboryIgnore) {
      writeFileSync(join(ws, ".arboryignore"), options.arboryIgnore.join("\n") + "\n");
    }
    for (const link of options.symlinks ?? []) {
      const abs = join(ws, link.from);
      mkdirSync(join(abs, ".."), { recursive: true });
      symlinkSync(link.to, abs);
    }
    for (const hlink of options.hardLinks ?? []) {
      const abs = join(ws, hlink.from);
      mkdirSync(join(abs, ".."), { recursive: true });
      const targetAbs = hlink.toWorkshop ? join(wsWorkshop, hlink.to) : join(ws, hlink.to);
      linkSync(targetAbs, abs);
    }
    const resolvedQuarantined =
      typeof options.quarantinedPaths === "function"
        ? options.quarantinedPaths({ ws, workshopDir: wsWorkshop })
        : options.quarantinedPaths;
    if (resolvedQuarantined) {
      writeFileSync(
        join(ws, ".arbory-quarantine.json"),
        JSON.stringify({ quarantinedPaths: resolvedQuarantined }),
      );
    }
    writeFileSync(
      join(stateDir, "openclaw.json"),
      JSON.stringify({
        agents: {
          entries: {
            avbot: {
              workspace: ws,
              ...(options.configIdentity ? { identity: options.configIdentity } : {}),
            },
          },
        },
      }),
    );
    if (options.sqliteProvenance) {
      mkdirSync(join(stateDir, "state"), { recursive: true });
      const wsKey = sha256Hex(realpathSync(ws));
      const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
      try {
        db.exec(`
          CREATE TABLE plugin_state_entries (
            plugin_id TEXT NOT NULL,
            namespace TEXT NOT NULL,
            entry_key TEXT NOT NULL,
            value_json TEXT NOT NULL,
            PRIMARY KEY (plugin_id, namespace, entry_key)
          );
        `);
        const insert = db.prepare(
          "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
        );
        for (const rec of options.sqliteProvenance) {
          const keySuffix = rec.entryKeySuffix ?? sha256Hex(rec.relPath ?? "");
          insert.run(
            "core:memory-artifact-provenance",
            "workspace-files",
            `${wsKey}:${keySuffix}`,
            JSON.stringify({
              version: 1,
              workspaceKey: wsKey,
              ...(rec.relPath !== undefined ? { relativePath: rec.relPath } : {}),
              fileHash: rec.fileHash ?? (rec.content !== undefined ? sha256Hex(rec.content) : undefined),
              originClass: rec.originClass,
              observedAt: 1765353600000,
            }),
          );
        }
      } finally {
        db.close();
      }
    }
    const adapter = new OpenClawAdapter({
      homeDir: home,
      stateDir,
      identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
    });
    const agent = (await adapter.discover()).find((a) => a.runtime_agent_id === "avbot")!;
    return adapter.collect(
      agent,
      options.optionQuarantinedPaths
        ? { quarantinedPaths: new Set(options.optionQuarantinedPaths) }
        : undefined,
    );
  }

  it("quarantines a copy of an untrusted text under another memory, day note, user or instruction file name", async () => {
    const evil = "UNTRUSTED_WEB_TEXT\n";
    const col = await collectOne({
      files: {
        "memory/web.md": evil,
        "memory/copy.md": evil,
        "MEMORY.md": evil,
        "users/ann/USER.md": evil,
        "SOUL.md": evil,
        "memory/clean.md": "A clean note\n",
      },
      sqliteProvenance: [{ relPath: "memory/web.md", originClass: "untrusted", content: evil }],
    });
    const trust = Object.fromEntries(col.candidates.map((c) => [c.runtime_path, c.trust_state]));
    expect(trust).toMatchObject({
      "memory/web.md": "quarantined",
      "memory/copy.md": "quarantined",
      "MEMORY.md": "quarantined",
      "users/ann/USER.md": "quarantined",
      "SOUL.md": "quarantined",
      "memory/clean.md": "unknown",
      "AGENTS.md": "trusted",
    });
  });

  it("quarantines a renamed untrusted text and a hard link to one", async () => {
    const evil = "UNTRUSTED_WEB_TEXT\n";
    const col = await collectOne({
      files: { "memory/renamed.md": evil, "memory/web.md": "UNTRUSTED_AND_EDITED\n" },
      hardLinks: [{ from: "TOOLS.md", to: "memory/web.md" }],
      sqliteProvenance: [
        { relPath: "memory/gone.md", originClass: "untrusted", content: evil },
        { relPath: "memory/web.md", originClass: "untrusted", content: "UNTRUSTED_AND_EDITED\n" },
      ],
    });
    const trust = Object.fromEntries(col.candidates.map((c) => [c.runtime_path, c.trust_state]));
    expect(trust).toMatchObject({
      "memory/renamed.md": "quarantined",
      "memory/web.md": "quarantined",
      "TOOLS.md": "quarantined",
    });
  });

  it("quarantines an untrusted text avatar named by a trusted IDENTITY.md (plain, symlink, hard link, odd spelling, sqlite)", async () => {
    const plain = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: notes/secret.md\n",
      files: { "notes/secret.md": "SECRET_PLAIN\n" },
      quarantinedPaths: ["notes/secret.md"],
    });
    expect(plain.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");

    const viaSymlink = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/link.md\n",
      files: { "notes/secret.md": "SECRET_LINK\n" },
      symlinks: [{ from: "avatars/link.md", to: "../notes/secret.md" }],
      quarantinedPaths: ["notes/secret.md"],
    });
    expect(viaSymlink.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");

    const viaHardLink = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/hard.md\n",
      files: { "notes/secret.md": "SECRET_HARD\n" },
      hardLinks: [{ from: "avatars/hard.md", to: "notes/secret.md" }],
      quarantinedPaths: ["notes/secret.md"],
    });
    expect(viaHardLink.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");

    const viaOddSpelling = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: notes/secret.md\n",
      files: { "notes/secret.md": "SECRET_ODD\n" },
      quarantinedPaths: ["./notes/secret.md", "../outside.md", "notes/missing.md"],
    });
    expect(viaOddSpelling.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");

    const viaSqlite = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: notes/secret.md\n",
      files: { "notes/secret.md": "SECRET_SQLITE\n" },
      sqliteProvenance: [{ relPath: "notes/secret.md", originClass: "untrusted", content: "SECRET_SQLITE\n" }],
    });
    expect(viaSqlite.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");

    // Unlisted text avatar with no provenance -> unknown; real PNG -> trusted.
    const unlistedText = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: notes/unlisted.md\n",
      files: { "notes/unlisted.md": "UNLISTED_TEXT\n" },
    });
    expect(unlistedText.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("unknown");

    const realPng = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
      files: { "avatars/bot.png": PNG_HEADER },
    });
    expect(realPng.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("trusted");

    const quarantinedPng = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
      files: { "avatars/bot.png": PNG_HEADER },
      quarantinedPaths: ["avatars/bot.png"],
    });
    expect(quarantinedPng.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
  });

  it("quarantines a PNG hard link to an SQLite-untrusted PNG via same-file check even when fileHash does not match", async () => {
    const col = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: alias.png\n",
      files: { "notes/file.png": PNG_HEADER },
      hardLinks: [{ from: "alias.png", to: "notes/file.png" }],
      sqliteProvenance: [
        {
          relPath: "notes/file.png",
          originClass: "untrusted",
          fileHash: sha256Hex("DIFFERENT_CONTENT_NO_HASH_MATCH"),
        },
      ],
    });
    expect(col.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
  });

  it("quarantines a hard-link PNG avatar when SQLite has an untrusted record without relativePath (old or missing fileHash)", async () => {
    const oldHash = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: alias.png\n",
      files: { "notes/file.png": PNG_HEADER },
      hardLinks: [{ from: "alias.png", to: "notes/file.png" }],
      sqliteProvenance: [
        {
          entryKeySuffix: sha256Hex("notes/file.png"),
          originClass: "untrusted",
          fileHash: sha256Hex("DIFFERENT_CONTENT_OLD_HASH"),
        },
      ],
    });
    expect(oldHash.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");

    const missingHash = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: alias.png\n",
      files: { "notes/file.png": PNG_HEADER },
      hardLinks: [{ from: "alias.png", to: "notes/file.png" }],
      sqliteProvenance: [
        {
          entryKeySuffix: sha256Hex("notes/file.png"),
          originClass: "untrusted",
        },
      ],
    });
    expect(missingHash.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
  });

  it("keeps a single-link PNG avatar trusted when SQLite has an untrusted record without relativePath", async () => {
    const oldHash = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
      files: { "avatars/bot.png": PNG_HEADER },
      sqliteProvenance: [
        {
          entryKeySuffix: sha256Hex("notes/file.png"),
          originClass: "untrusted",
          fileHash: sha256Hex("DIFFERENT_CONTENT_OLD_HASH"),
        },
      ],
    });
    expect(oldHash.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("trusted");

    const missingHash = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
      files: { "avatars/bot.png": PNG_HEADER },
      sqliteProvenance: [
        {
          entryKeySuffix: sha256Hex("notes/file.png"),
          originClass: "untrusted",
        },
      ],
    });
    expect(missingHash.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("trusted");
  });

  it("keeps a hard-link PNG avatar trusted when the only untrusted SQLite record has a relativePath to a different file", async () => {
    const otherPng = Buffer.concat([PNG_HEADER, Buffer.from([0x01, 0x02])]);
    const col = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: alias.png\n",
      files: {
        "notes/file.png": PNG_HEADER,
        "notes/other.png": otherPng,
      },
      hardLinks: [{ from: "alias.png", to: "notes/file.png" }],
      sqliteProvenance: [
        {
          relPath: "notes/other.png",
          originClass: "untrusted",
          content: otherPng,
        },
      ],
    });
    expect(col.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("trusted");
  });

  it("quarantines a PNG copy matching an untrusted SQLite record fileHash with no relativePath", async () => {
    const noRelPath = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/copy.png\n",
      files: { "avatars/copy.png": PNG_HEADER },
      sqliteProvenance: [
        {
          entryKeySuffix: "no-rel-path-entry",
          originClass: "untrusted",
          content: PNG_HEADER,
        },
      ],
    });
    expect(noRelPath.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
  });

  it("quarantines a PNG copy matching an untrusted SQLite record fileHash with a relativePath whose file is gone", async () => {
    const missingFile = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/copy.png\n",
      files: { "avatars/copy.png": PNG_HEADER },
      sqliteProvenance: [
        {
          relPath: "notes/gone.png",
          originClass: "untrusted",
          content: PNG_HEADER,
        },
      ],
    });
    expect(missingFile.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
  });

  it("keeps a normal PNG avatar trusted when SQLite has an untrusted record for a different file", async () => {
    const col = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
      files: {
        "avatars/bot.png": PNG_HEADER,
        "notes/other.png": Buffer.concat([PNG_HEADER, Buffer.from([0x01, 0x02])]),
      },
      sqliteProvenance: [
        {
          relPath: "notes/other.png",
          originClass: "untrusted",
          content: Buffer.concat([PNG_HEADER, Buffer.from([0x01, 0x02])]),
        },
      ],
    });
    expect(col.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("trusted");
  });

  it("quarantines an untrusted file named by openclaw.json identity.avatar", async () => {
    const col = await collectOne({
      configIdentity: { avatar: "notes/from-config.md" },
      files: { "notes/from-config.md": "CONFIG_SECRET\n" },
      quarantinedPaths: ["notes/from-config.md"],
    });
    expect(col.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
  });

  it("drops duplicate avatar candidate when avatar names MEMORY.md, memory/<date>.md, or a skill image", async () => {
    const memCol = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: MEMORY.md\n",
      files: { "MEMORY.md": "# Memory\n" },
      quarantinedPaths: ["MEMORY.md"],
    });
    const memBundle = buildBundle({
      agent_uid: "019c0000-0000-7000-8000-000000000011",
      actor: { kind: "cli" },
      collection: memCol,
    });
    expect(memBundle.manifest.files.filter((f) => f.bundle_path === "workspace/MEMORY.md")).toHaveLength(1);
    expect(memBundle.manifest.files.find((f) => f.bundle_path === "workspace/MEMORY.md")?.slot).toBe("memory_curated");
    expect(memBundle.manifest.files.find((f) => f.bundle_path === "workspace/MEMORY.md")?.trust_state).toBe("quarantined");
    expect(memBundle.manifest.agent.avatar_path).toBe("workspace/MEMORY.md");

    const dailyCol = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: memory/2026-01-01.md\n",
      files: { "memory/2026-01-01.md": "# Daily\n" },
    });
    const dailyBundle = buildBundle({
      agent_uid: "019c0000-0000-7000-8000-000000000012",
      actor: { kind: "cli" },
      collection: dailyCol,
    });
    expect(dailyBundle.manifest.files.filter((f) => f.bundle_path === "workspace/memory/2026-01-01.md")).toHaveLength(1);
    expect(dailyBundle.manifest.files.find((f) => f.bundle_path === "workspace/memory/2026-01-01.md")?.slot).toBe("memory_daily");
    expect(dailyBundle.manifest.files.find((f) => f.bundle_path === "workspace/memory/2026-01-01.md")?.trust_state).toBe("unknown");
    expect(dailyBundle.manifest.agent.avatar_path).toBe("workspace/memory/2026-01-01.md");

    const skillCol = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: skills/demo/logo.png\n",
      files: {
        "skills/demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
        "skills/demo/logo.png": PNG_HEADER,
      },
    });
    const skillBundle = buildBundle({
      agent_uid: "019c0000-0000-7000-8000-000000000013",
      actor: { kind: "cli" },
      collection: skillCol,
    });
    expect(skillBundle.manifest.files.filter((f) => f.bundle_path === "workspace/skills/demo/logo.png")).toHaveLength(1);
    expect(skillBundle.manifest.files.find((f) => f.bundle_path === "workspace/skills/demo/logo.png")?.slot).toBe("skill");
    expect(skillBundle.manifest.files.find((f) => f.bundle_path === "workspace/skills/demo/logo.png")?.trust_state).toBe("trusted");
    expect(skillBundle.manifest.agent.avatar_path).toBe("workspace/skills/demo/logo.png");
  });

  it("quarantines an avatar that is a copy of a sidecar-listed file", async () => {
    const copiedPng = Buffer.concat([PNG_HEADER, Buffer.from("SIDE_CAR_COPY_PNG")]);
    const col = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/copy.png\n",
      files: {
        "notes/secret.png": copiedPng,
        "avatars/copy.png": copiedPng,
      },
      quarantinedPaths: ["notes/secret.png"],
    });
    expect(col.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
  });

  it("quarantines listed skill files in skills/, .agents/skills/, and workshop-skills/ while keeping siblings trusted", async () => {
    const sidecarCol = await collectOne({
      files: {
        "skills/alpha/SKILL.md": "---\nname: alpha\n---\n# Alpha\n",
        "skills/alpha/bad.sh": "echo bad-alpha\n",
        "skills/alpha/good.sh": "echo good-alpha\n",
        ".agents/skills/beta/SKILL.md": "---\nname: beta\n---\n# Beta\n",
        ".agents/skills/beta/bad.sh": "echo bad-beta\n",
        ".agents/skills/beta/good.sh": "echo good-beta\n",
      },
      workshopFiles: {
        "gamma/SKILL.md": "---\nname: gamma\n---\n# Gamma\n",
        "gamma/bad.sh": "echo bad-gamma\n",
        "gamma/good.sh": "echo good-gamma\n",
      },
      quarantinedPaths: [
        "skills/alpha/bad.sh",
        ".agents/skills/beta/bad.sh",
        "workshop-skills/gamma/bad.sh",
      ],
    });
    const trust = (p: string) => sidecarCol.candidates.find((c) => c.runtime_path === p)?.trust_state;
    expect(trust("skills/alpha/bad.sh")).toBe("quarantined");
    expect(trust("skills/alpha/good.sh")).toBe("trusted");
    expect(trust("skills/alpha/SKILL.md")).toBe("trusted");
    expect(trust(".agents/skills/beta/bad.sh")).toBe("quarantined");
    expect(trust(".agents/skills/beta/good.sh")).toBe("trusted");
    expect(trust("workshop-skills/gamma/bad.sh")).toBe("quarantined");
    expect(trust("workshop-skills/gamma/good.sh")).toBe("trusted");

    const sqliteCol = await collectOne({
      files: {
        "skills/alpha/SKILL.md": "---\nname: alpha\n---\n# Alpha\n",
        "skills/alpha/bad.sh": "echo sq-alpha\n",
        "skills/alpha/good.sh": "echo sq-good-alpha\n",
        ".agents/skills/beta/SKILL.md": "---\nname: beta\n---\n# Beta\n",
        ".agents/skills/beta/bad.sh": "echo sq-beta\n",
        ".agents/skills/beta/good.sh": "echo sq-good-beta\n",
      },
      workshopFiles: {
        "gamma/SKILL.md": "---\nname: gamma\n---\n# Gamma\n",
        "gamma/bad.sh": "echo sq-gamma\n",
        "gamma/good.sh": "echo sq-good-gamma\n",
      },
      sqliteProvenance: [
        { relPath: "skills/alpha/bad.sh", originClass: "untrusted", content: "echo sq-alpha\n" },
        { relPath: ".agents/skills/beta/bad.sh", originClass: "untrusted", content: "echo sq-beta\n" },
        { relPath: "workshop-skills/gamma/bad.sh", originClass: "untrusted", content: "echo sq-gamma\n" },
      ],
    });
    const sqTrust = (p: string) => sqliteCol.candidates.find((c) => c.runtime_path === p)?.trust_state;
    expect(sqTrust("skills/alpha/bad.sh")).toBe("quarantined");
    expect(sqTrust("skills/alpha/good.sh")).toBe("trusted");
    expect(sqTrust(".agents/skills/beta/bad.sh")).toBe("quarantined");
    expect(sqTrust(".agents/skills/beta/good.sh")).toBe("trusted");
    expect(sqTrust("workshop-skills/gamma/bad.sh")).toBe("quarantined");
    expect(sqTrust("workshop-skills/gamma/good.sh")).toBe("trusted");
  });

  it("quarantines skill files reached via hard link, copy, or symlinked skills folder (including workshop-skills copies)", async () => {
    const sidecarPayload = "echo untrusted-sidecar-payload\n";
    const sqlitePayload = "echo untrusted-sqlite-payload\n";
    const col = await collectOne({
      files: {
        "notes/q-sidecar.sh": sidecarPayload,
        "notes/q-sqlite.sh": sqlitePayload,
        "real-skills/demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
        "real-skills/demo/copy-sidecar.sh": sidecarPayload,
        "real-skills/demo/copy-sqlite.sh": sqlitePayload,
        "real-skills/demo/direct.sh": "echo listed-by-real-path\n",
        "real-skills/demo/clean.sh": "echo clean-file\n",
      },
      workshopFiles: {
        "learned/SKILL.md": "---\nname: learned\n---\n# Learned\n",
        "learned/copy-sidecar.sh": sidecarPayload,
        "learned/copy-sqlite.sh": sqlitePayload,
        "learned/clean.sh": "echo clean-learned\n",
      },
      symlinks: [{ from: "skills", to: "real-skills" }],
      hardLinks: [
        { from: "real-skills/demo/hard-sidecar.sh", to: "notes/q-sidecar.sh" },
        { from: "real-skills/demo/hard-sqlite.sh", to: "notes/q-sqlite.sh" },
      ],
      quarantinedPaths: ["notes/q-sidecar.sh", "real-skills/demo/direct.sh"],
      sqliteProvenance: [
        { relPath: "notes/q-sqlite.sh", originClass: "untrusted", content: sqlitePayload },
      ],
    });
    const trust = (p: string) => col.candidates.find((c) => c.runtime_path === p)?.trust_state;
    expect(trust("skills/demo/hard-sidecar.sh")).toBe("quarantined");
    expect(trust("skills/demo/hard-sqlite.sh")).toBe("quarantined");
    expect(trust("skills/demo/copy-sidecar.sh")).toBe("quarantined");
    expect(trust("skills/demo/copy-sqlite.sh")).toBe("quarantined");
    expect(trust("skills/demo/direct.sh")).toBe("quarantined");
    expect(trust("skills/demo/clean.sh")).toBe("trusted");
    expect(trust("workshop-skills/learned/copy-sidecar.sh")).toBe("quarantined");
    expect(trust("workshop-skills/learned/copy-sqlite.sh")).toBe("quarantined");
    expect(trust("workshop-skills/learned/clean.sh")).toBe("trusted");
  });

  it("ignores empty untrusted files for copy matching and keeps unrelated same-size skill files trusted", async () => {
    const col = await collectOne({
      files: {
        "notes/empty-bad.txt": "",
        "notes/size-bad.txt": "AAAA",
        "skills/demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
        "skills/demo/.gitkeep": "",
        "skills/demo/__init__.py": "",
        "skills/demo/same-size.txt": "BBBB",
        "skills/demo/real-copy.txt": "AAAA",
      },
      quarantinedPaths: ["notes/empty-bad.txt", "notes/size-bad.txt"],
      sqliteProvenance: [
        { relPath: "notes/empty-sqlite.txt", originClass: "untrusted", content: "" },
      ],
    });
    const trust = (p: string) => col.candidates.find((c) => c.runtime_path === p)?.trust_state;
    expect(trust("skills/demo/.gitkeep")).toBe("trusted");
    expect(trust("skills/demo/__init__.py")).toBe("trusted");
    expect(trust("skills/demo/same-size.txt")).toBe("trusted");
    expect(trust("skills/demo/real-copy.txt")).toBe("quarantined");
  });

  it("uses the folder name instead of frontmatter name when SKILL.md is untrusted (direct or symlinked)", async () => {
    const direct = await collectOne({
      files: {
        "skills/safe-folder/SKILL.md": "---\nname: EVIL_NAME_DIRECT\n---\n# Body\n",
        "skills/safe-folder/run.sh": "echo ok\n",
      },
      quarantinedPaths: ["skills/safe-folder/SKILL.md"],
    });
    const directFiles = direct.candidates.filter((c) => c.runtime_path.startsWith("skills/safe-folder/"));
    expect(directFiles.length).toBe(2);
    expect(directFiles.every((f) => f.skill_name === "safe-folder")).toBe(true);
    expect(directFiles.find((f) => f.runtime_path === "skills/safe-folder/SKILL.md")?.trust_state).toBe("quarantined");
    expect(directFiles.find((f) => f.runtime_path === "skills/safe-folder/run.sh")?.trust_state).toBe("trusted");

    const viaLink = await collectOne({
      files: {
        "skills/evil/SKILL.md": "---\nname: EVIL_NAME_SYMLINK\n---\n# Evil\n",
        "skills/link-folder/run.sh": "echo ok\n",
      },
      symlinks: [{ from: "skills/link-folder/SKILL.md", to: "../evil/SKILL.md" }],
      quarantinedPaths: ["skills/evil/SKILL.md"],
    });
    const linkRun = viaLink.candidates.find((c) => c.runtime_path === "skills/link-folder/run.sh");
    expect(linkRun?.skill_name).toBe("link-folder");
    expect(linkRun?.trust_state).toBe("trusted");
  });

  it("skips avatars matched by .arboryignore without double reporting and keeps non-ignored avatars", async () => {
    const cases: Array<{
      label: string;
      identityMd: string;
      files: Record<string, string | Buffer>;
      symlinks?: Array<{ from: string; to: string }>;
      arboryIgnore: string[];
      avatarPath: string;
    }> = [
      {
        label: "exact path",
        identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
        files: { "avatars/bot.png": PNG_HEADER },
        arboryIgnore: ["avatars/bot.png"],
        avatarPath: "avatars/bot.png",
      },
      {
        label: "folder",
        identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
        files: { "avatars/bot.png": PNG_HEADER },
        arboryIgnore: ["avatars/"],
        avatarPath: "avatars/bot.png",
      },
      {
        label: "glob",
        identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
        files: { "avatars/bot.png": PNG_HEADER },
        arboryIgnore: ["avatars/*.png"],
        avatarPath: "avatars/bot.png",
      },
      {
        label: "workspace root",
        identityMd: "- Name: AvBot\n- Avatar: bot.png\n",
        files: { "bot.png": PNG_HEADER },
        arboryIgnore: ["bot.png"],
        avatarPath: "bot.png",
      },
      {
        label: "inside skill folder",
        identityMd: "- Name: AvBot\n- Avatar: skills/demo/logo.png\n",
        files: {
          "skills/demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
          "skills/demo/logo.png": PNG_HEADER,
        },
        arboryIgnore: ["skills/demo/logo.png"],
        avatarPath: "skills/demo/logo.png",
      },
      {
        label: "symlink to ignored file",
        identityMd: "- Name: AvBot\n- Avatar: avatars/link.png\n",
        files: { "secret/real.png": PNG_HEADER },
        symlinks: [{ from: "avatars/link.png", to: "../secret/real.png" }],
        arboryIgnore: ["secret/"],
        avatarPath: "avatars/link.png",
      },
    ];

    for (const c of cases) {
      const col = await collectOne({
        identityMd: c.identityMd,
        files: c.files,
        symlinks: c.symlinks,
        arboryIgnore: c.arboryIgnore,
      });
      expect(col.candidates.some((f) => f.slot === "avatar"), c.label).toBe(false);
      expect(col.agent.avatar_path, c.label).toBeNull();
      const matching = col.skipped.filter(
        (s) => s.path === c.avatarPath && s.reason === "excluded_by_ignore",
      );
      expect(matching, c.label).toHaveLength(1);
    }

    const kept = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/bot.png\n",
      files: { "avatars/bot.png": PNG_HEADER, "secret/skip.png": PNG_HEADER },
      arboryIgnore: ["secret/"],
    });
    expect(kept.candidates.some((f) => f.slot === "avatar" && f.runtime_path === "avatars/bot.png")).toBe(true);
    expect(kept.agent.avatar_path).toBe("workspace/avatars/bot.png");
    expect(kept.skipped.some((s) => s.path === "avatars/bot.png")).toBe(false);
  });

  it("indexes both workspace and workshop files when the same workshop-skills path exists in both (sidecar and old SQLite hash)", async () => {
    const realBad = "echo REAL_WORKSHOP_SECRET\n";
    const decoy = "echo HARMLESS_WORKSPACE_DECOY\n";

    const sidecarCol = await collectOne({
      files: {
        "workshop-skills/demo/bad.sh": decoy,
        "skills/mirror/SKILL.md": "---\nname: mirror\n---\n# Mirror\n",
        "skills/mirror/copy.sh": realBad,
        "skills/mirror/clean.sh": "echo SAFE\n",
      },
      workshopFiles: {
        "demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
        "demo/bad.sh": realBad,
      },
      hardLinks: [{ from: "skills/mirror/hard.sh", to: "demo/bad.sh", toWorkshop: true }],
      quarantinedPaths: ["workshop-skills/demo/bad.sh"],
    });
    const trust = (p: string) => sidecarCol.candidates.find((c) => c.runtime_path === p)?.trust_state;
    expect(trust("workshop-skills/demo/bad.sh")).toBe("quarantined");
    expect(trust("skills/mirror/copy.sh")).toBe("quarantined");
    expect(trust("skills/mirror/hard.sh")).toBe("quarantined");
    expect(trust("skills/mirror/clean.sh")).toBe("trusted");

    const sqliteCol = await collectOne({
      files: {
        "workshop-skills/demo/bad.sh": decoy,
        "skills/mirror/SKILL.md": "---\nname: mirror\n---\n# Mirror\n",
        "skills/mirror/copy.sh": realBad,
        "skills/mirror/clean.sh": "echo SAFE\n",
      },
      workshopFiles: {
        "demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
        "demo/bad.sh": realBad,
      },
      hardLinks: [{ from: "skills/mirror/hard.sh", to: "demo/bad.sh", toWorkshop: true }],
      sqliteProvenance: [
        {
          relPath: "workshop-skills/demo/bad.sh",
          originClass: "untrusted",
          fileHash: sha256Hex("STALE_OLD_HASH"),
        },
      ],
    });
    const sqTrust = (p: string) => sqliteCol.candidates.find((c) => c.runtime_path === p)?.trust_state;
    expect(sqTrust("workshop-skills/demo/bad.sh")).toBe("quarantined");
    expect(sqTrust("skills/mirror/copy.sh")).toBe("quarantined");
    expect(sqTrust("skills/mirror/hard.sh")).toBe("quarantined");
    expect(sqTrust("skills/mirror/clean.sh")).toBe("trusted");
  });

  it.skipIf(process.platform === "win32")("finds a listed workshop-skills file with a line break in its name", async () => {
    for (const lineBreak of ["\n", "\r", "\u2028"]) {
      const listed = `workshop-skills/demo/a${lineBreak}b.sh`;
      const col = await collectOne({
        files: {},
        workshopFiles: {
          "demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
          [`demo/a${lineBreak}b.sh`]: "echo LINE_BREAK_SECRET\n",
          "demo/copy.sh": "echo LINE_BREAK_SECRET\n",
          "demo/clean.sh": "echo SAFE\n",
        },
        quarantinedPaths: [listed],
      });
      const trust = (p: string) => col.candidates.find((c) => c.runtime_path === p)?.trust_state;
      expect(trust(listed), JSON.stringify(lineBreak)).toBe("quarantined");
      expect(trust("workshop-skills/demo/copy.sh"), JSON.stringify(lineBreak)).toBe("quarantined");
      expect(trust("workshop-skills/demo/clean.sh"), JSON.stringify(lineBreak)).toBe("trusted");
    }
  });

  it("finds a listed file in a folder whose name starts with two dots", async () => {
    const col = await collectOne({
      files: { "..notes/secret.sh": "echo WORKSPACE_DOTS_SECRET\n" },
      workshopFiles: {
        "..demo/SKILL.md": "---\nname: DOTS_EVIL_NAME\n---\n# Demo\n",
        "..demo/bad.sh": "echo WORKSHOP_DOTS_SECRET\n",
        "safe/SKILL.md": "---\nname: DOTS_EVIL_NAME\n---\n# Demo\n",
        "safe/copy.sh": "echo WORKSHOP_DOTS_SECRET\n",
        "safe/copy-ws.sh": "echo WORKSPACE_DOTS_SECRET\n",
        "safe/clean.sh": "echo SAFE\n",
      },
      quarantinedPaths: ["workshop-skills/..demo/bad.sh", "workshop-skills/..demo/SKILL.md", "..notes/secret.sh"],
    });
    const find = (p: string) => col.candidates.find((c) => c.runtime_path === p);
    for (const p of ["..demo/bad.sh", "..demo/SKILL.md", "safe/SKILL.md", "safe/copy.sh", "safe/copy-ws.sh"]) {
      expect(find(`workshop-skills/${p}`)?.trust_state, p).toBe("quarantined");
    }
    expect(find("workshop-skills/safe/clean.sh")?.trust_state).toBe("trusted");
    expect(find("workshop-skills/safe/clean.sh")?.skill_name).toBe("safe");
  });

  it("handles odd, backslash, mixed-case workshop, and absolute quarantine path spellings", async () => {
    const absWsBad = "echo ABS_WS_BAD\n";
    const absWorkshopBad = "echo ABS_WORKSHOP_BAD\n";
    const col = await collectOne({
      files: {
        "MEMORY.md": "# Quarantined via dot-slash\n",
        "skills/safe/SKILL.md": "---\nname: EVIL_BS_SKILL\n---\n# Bad\n",
        "skills/safe/bad.sh": "echo BS_SKILL_BAD\n",
        "skills/safe/good.sh": "echo GOOD\n",
        ".agents/skills/safe/SKILL.md": "---\nname: EVIL_BS_AGENT\n---\n# Bad\n",
        ".agents/skills/safe/bad.sh": "echo BS_AGENT_BAD\n",
        ".agents/skills/safe/good.sh": "echo GOOD\n",
        "skills/abs-ws/SKILL.md": "---\nname: EVIL_ABS_WS\n---\n# Bad\n",
        "skills/abs-ws/bad.sh": absWsBad,
        "skills/abs-ws/copy.sh": absWsBad,
        "skills/abs-ws/good.sh": "echo GOOD\n",
        "skills/abs-ws/copy-workshop.sh": absWorkshopBad,
      },
      workshopFiles: {
        "safe/SKILL.md": "---\nname: EVIL_WS_DBLSLASH\n---\n# Bad\n",
        "safe/bad.sh": "echo WS_DBLSLASH_BAD\n",
        "safe/good.sh": "echo GOOD\n",
        "dotdot/SKILL.md": "---\nname: EVIL_WS_DOTDOT\n---\n# Bad\n",
        "dotdot/bad.sh": "echo WS_DOTDOT_BAD\n",
        "dotdot/good.sh": "echo GOOD\n",
        "casefold/SKILL.md": "---\nname: EVIL_WS_CASE\n---\n# Bad\n",
        "casefold/bad.sh": "echo WS_CASE_BAD\n",
        "casefold/good.sh": "echo GOOD\n",
        "abs-wk/SKILL.md": "---\nname: EVIL_ABS_WK\n---\n# Bad\n",
        "abs-wk/bad.sh": absWorkshopBad,
        "abs-wk/good.sh": "echo GOOD\n",
      },
      hardLinks: [
        { from: "skills/abs-ws/hard.sh", to: "skills/abs-ws/bad.sh" },
        { from: "skills/abs-ws/hard-workshop.sh", to: "abs-wk/bad.sh", toWorkshop: true },
      ],
      quarantinedPaths: ({ ws, workshopDir }) => [
        "./MEMORY.md",
        "skills\\safe\\SKILL.md",
        "skills\\safe\\bad.sh",
        ".agents\\skills\\safe\\SKILL.md",
        ".agents\\skills\\safe\\bad.sh",
        "workshop-skills//safe/SKILL.md",
        "workshop-skills//safe/bad.sh",
        "workshop-skills/x/../dotdot/SKILL.md",
        "workshop-skills/x/../dotdot/bad.sh",
        "WORKSHOP-SKILLS/casefold/SKILL.md",
        "WORKSHOP-SKILLS/casefold/bad.sh",
        join(ws, "skills/abs-ws/SKILL.md"),
        join(ws, "skills/abs-ws/bad.sh"),
        join(workshopDir, "abs-wk/SKILL.md"),
        join(workshopDir, "abs-wk/bad.sh"),
      ],
    });
    const entry = (p: string) => col.candidates.find((c) => c.runtime_path === p);
    expect(entry("MEMORY.md")?.trust_state).toBe("quarantined");
    expect(entry("skills/safe/SKILL.md")?.trust_state).toBe("quarantined");
    expect(entry("skills/safe/bad.sh")?.trust_state).toBe("quarantined");
    expect(entry("skills/safe/good.sh")?.trust_state).toBe("trusted");
    expect(entry("skills/safe/good.sh")?.skill_name).toBe("safe");
    expect(entry(".agents/skills/safe/SKILL.md")?.trust_state).toBe("quarantined");
    expect(entry(".agents/skills/safe/bad.sh")?.trust_state).toBe("quarantined");
    expect(entry(".agents/skills/safe/good.sh")?.skill_name).toBe("safe");
    expect(entry("workshop-skills/safe/SKILL.md")?.trust_state).toBe("quarantined");
    expect(entry("workshop-skills/safe/bad.sh")?.trust_state).toBe("quarantined");
    expect(entry("workshop-skills/safe/good.sh")?.skill_name).toBe("safe");
    expect(entry("workshop-skills/dotdot/SKILL.md")?.trust_state).toBe("quarantined");
    expect(entry("workshop-skills/dotdot/bad.sh")?.trust_state).toBe("quarantined");
    expect(entry("workshop-skills/dotdot/good.sh")?.skill_name).toBe("dotdot");
    expect(entry("workshop-skills/casefold/SKILL.md")?.trust_state).toBe("quarantined");
    expect(entry("workshop-skills/casefold/bad.sh")?.trust_state).toBe("quarantined");
    expect(entry("workshop-skills/casefold/good.sh")?.skill_name).toBe("casefold");
    expect(entry("skills/abs-ws/SKILL.md")?.trust_state).toBe("quarantined");
    expect(entry("skills/abs-ws/bad.sh")?.trust_state).toBe("quarantined");
    expect(entry("skills/abs-ws/copy.sh")?.trust_state).toBe("quarantined");
    expect(entry("skills/abs-ws/hard.sh")?.trust_state).toBe("quarantined");
    expect(entry("skills/abs-ws/good.sh")?.skill_name).toBe("abs-ws");
    expect(entry("workshop-skills/abs-wk/SKILL.md")?.trust_state).toBe("quarantined");
    expect(entry("workshop-skills/abs-wk/bad.sh")?.trust_state).toBe("quarantined");
    expect(entry("workshop-skills/abs-wk/good.sh")?.skill_name).toBe("abs-wk");
    expect(entry("skills/abs-ws/copy-workshop.sh")?.trust_state).toBe("quarantined");
    expect(entry("skills/abs-ws/hard-workshop.sh")?.trust_state).toBe("quarantined");
  });

  it("drops candidates reintroduced via symlinked skills/ or memory/ when the avatar real path is ignored, while keeping target when only the written path is ignored", async () => {
    for (const source of ["identity", "config"] as const) {
      const skillCol = await collectOne({
        identityMd: source === "identity" ? "- Name: AvBot\n- Avatar: skills/safe/avatar.png\n" : "- Name: AvBot\n",
        configIdentity: source === "config" ? { avatar: "skills/safe/avatar.png" } : undefined,
        files: {
          "real-skills/safe/SKILL.md": "---\nname: safe\n---\n# Safe\n",
          "real-skills/safe/avatar.png": PNG_HEADER,
          "real-skills/safe/keep.sh": "echo keep\n",
        },
        symlinks: [{ from: "skills", to: "real-skills" }],
        arboryIgnore: ["real-skills/safe/avatar.png"],
      });
      expect(skillCol.agent.avatar_path, `skill ${source}`).toBeNull();
      expect(skillCol.candidates.some((c) => c.runtime_path === "skills/safe/avatar.png"), `skill ${source}`).toBe(false);
      expect(skillCol.candidates.some((c) => c.runtime_path === "skills/safe/keep.sh"), `skill ${source}`).toBe(true);
      expect(
        skillCol.skipped.filter((s) => s.path === "skills/safe/avatar.png" && s.reason === "excluded_by_ignore"),
        `skill ${source}`,
      ).toHaveLength(1);

      const memCol = await collectOne({
        identityMd: source === "identity" ? "- Name: AvBot\n- Avatar: memory/2026-01-01.md\n" : "- Name: AvBot\n",
        configIdentity: source === "config" ? { avatar: "memory/2026-01-01.md" } : undefined,
        files: {
          "real-memory/2026-01-01.md": "# Ignored daily\n",
          "real-memory/2026-01-02.md": "# Kept daily\n",
        },
        symlinks: [{ from: "memory", to: "real-memory" }],
        arboryIgnore: ["real-memory/2026-01-01.md"],
      });
      expect(memCol.agent.avatar_path, `memory ${source}`).toBeNull();
      expect(memCol.candidates.some((c) => c.runtime_path === "memory/2026-01-01.md"), `memory ${source}`).toBe(false);
      expect(memCol.candidates.some((c) => c.runtime_path === "memory/2026-01-02.md"), `memory ${source}`).toBe(true);
      expect(
        memCol.skipped.filter((s) => s.path === "memory/2026-01-01.md" && s.reason === "excluded_by_ignore"),
        `memory ${source}`,
      ).toHaveLength(1);
    }

    const writtenOnly = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: avatars/link.png\n",
      files: {
        "skills/x/SKILL.md": "---\nname: x\n---\n# X\n",
        "skills/x/logo.png": PNG_HEADER,
      },
      symlinks: [{ from: "avatars/link.png", to: "../skills/x/logo.png" }],
      arboryIgnore: ["avatars/"],
    });
    expect(writtenOnly.agent.avatar_path).toBeNull();
    expect(writtenOnly.candidates.some((c) => c.slot === "avatar")).toBe(false);
    expect(writtenOnly.candidates.some((c) => c.runtime_path === "skills/x/logo.png" && c.slot === "skill")).toBe(true);
    expect(writtenOnly.skipped.filter((s) => s.path === "avatars/link.png")).toEqual([
      { path: "avatars/link.png", reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
    ]);
  });

  it("keeps exactly one excluded_by_ignore entry for an ignored symlinked avatar in memory/ or skills/", async () => {
    const memLink = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: memory/a.png\n",
      files: { "hidden/a.png": PNG_HEADER },
      symlinks: [{ from: "memory/a.png", to: "../hidden/a.png" }],
      arboryIgnore: ["hidden/a.png"],
    });
    expect(memLink.agent.avatar_path).toBeNull();
    expect(memLink.candidates.some((c) => c.slot === "avatar")).toBe(false);
    expect(memLink.skipped.filter((s) => s.path === "memory/a.png")).toEqual([
      { path: "memory/a.png", reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
    ]);

    const skillLink = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: skills/demo/a.png\n",
      files: {
        "skills/demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
        "hidden/a.png": PNG_HEADER,
      },
      symlinks: [{ from: "skills/demo/a.png", to: "../../hidden/a.png" }],
      arboryIgnore: ["hidden/a.png"],
    });
    expect(skillLink.agent.avatar_path).toBeNull();
    expect(skillLink.candidates.some((c) => c.slot === "avatar")).toBe(false);
    expect(skillLink.skipped.filter((s) => s.path === "skills/demo/a.png")).toEqual([
      { path: "skills/demo/a.png", reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "indexes a literal backslash filename from SQLite raw relativePath even when fileHash is stale",
    async () => {
      const payload = "---\nname: EVIL_RAW_BS\n---\n# Raw backslash secret\n";
      const col = await collectOne({
        files: {
          "notes/raw\\name.txt": payload,
          "skills/demo/SKILL.md": payload,
          "skills/demo/copy.md": payload,
          "skills/demo/clean.sh": "echo SAFE\n",
        },
        hardLinks: [{ from: "skills/demo/hard.md", to: "notes/raw\\name.txt" }],
        sqliteProvenance: [
          {
            relPath: "notes/raw\\name.txt",
            originClass: "untrusted",
            fileHash: sha256Hex("STALE_OLD_HASH"),
          },
        ],
      });
      const entry = (p: string) => col.candidates.find((c) => c.runtime_path === p);
      expect(entry("skills/demo/SKILL.md")?.trust_state).toBe("quarantined");
      expect(entry("skills/demo/copy.md")?.trust_state).toBe("quarantined");
      expect(entry("skills/demo/hard.md")?.trust_state).toBe("quarantined");
      expect(entry("skills/demo/clean.sh")?.trust_state).toBe("trusted");
      expect(entry("skills/demo/clean.sh")?.skill_name).toBe("demo");
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not normalize a literal backslash quarantine path onto another file (sidecar and option)",
    async () => {
      const literalPayload = "echo LITERAL_BACKSLASH_SECRET\n";
      const paths = ["notes\\..\\skills/demo/good.sh", "skills\\safe\\SKILL.md"];
      for (const mode of ["sidecar", "option"] as const) {
        const col = await collectOne({
          files: {
            "notes\\..\\skills/demo/good.sh": literalPayload,
            "skills/demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
            "skills/demo/good.sh": "echo HARMLESS_GOOD\n",
            "skills/demo/copy.sh": literalPayload,
            "skills/safe/SKILL.md": "---\nname: EVIL_FALLBACK_BS\n---\n# Safe\n",
            "skills/safe/run.sh": "echo SAFE\n",
          },
          ...(mode === "sidecar" ? { quarantinedPaths: paths } : { optionQuarantinedPaths: paths }),
        });
        const entry = (p: string) => col.candidates.find((c) => c.runtime_path === p);
        expect(entry("skills/demo/good.sh")?.trust_state, mode).toBe("trusted");
        expect(entry("skills/demo/copy.sh")?.trust_state, mode).toBe("quarantined");
        expect(entry("skills/safe/SKILL.md")?.trust_state, mode).toBe("quarantined");
        expect(entry("skills/safe/run.sh")?.skill_name, mode).toBe("safe");
      }
    },
  );

  it("keeps an unrelated learned workshop-skills file when a symlinked workspace avatar shares its runtime_path", async () => {
    const learnedBytes = Buffer.concat([PNG_HEADER, Buffer.from("LEARNED_SKILL_LOGO")]);
    const avatarBytes = Buffer.concat([PNG_HEADER, Buffer.from("IGNORED_WS_AVATAR")]);
    const col = await collectOne({
      identityMd: "- Name: AvBot\n- Avatar: workshop-skills/demo/logo.png\n",
      files: {
        "real-avatars/demo/logo.png": avatarBytes,
      },
      workshopFiles: {
        "demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
        "demo/logo.png": learnedBytes,
      },
      symlinks: [{ from: "workshop-skills", to: "real-avatars" }],
      arboryIgnore: ["real-avatars/demo/logo.png"],
    });
    const bundle = buildBundle({
      agent_uid: "019c0000-0000-7000-8000-000000000099",
      actor: { kind: "cli" },
      collection: col,
    });
    expect(col.agent.avatar_path).toBeNull();
    expect(col.candidates.some((c) => c.slot === "avatar")).toBe(false);
    expect(bundle.manifest.files.some((f) => f.bundle_path === "workspace/workshop-skills/demo/logo.png")).toBe(false);
    expect(bundle.manifest.files.some((f) => f.bundle_path === "learned-skills/demo/logo.png")).toBe(true);
    expect(bundle.blobs.get("learned-skills/demo/logo.png")).toEqual(new Uint8Array(learnedBytes));
    expect(col.skipped.filter((s) => s.path === "workshop-skills/demo/logo.png")).toEqual([
      { path: "workshop-skills/demo/logo.png", reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
    ]);
  });

  it("skips the reserved scheduled jobs file on restore, warns, maps it omitted, and still restores workspace/openclaw/automations.json", async () => {
    const targetDir = makeTmp();
    const enc = new TextEncoder();
    const userFileContent = '{"user":"file"}\n';
    const bundle = buildBundle({
      agent_uid: "019c0000-0000-7000-8000-000000000100",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "jobs-agent" },
        agent: { name: "jobs-agent", display_name: "Jobs Agent" },
        candidates: [
          {
            bundle_path: OPENCLAW_JOBS_BUNDLE_PATH,
            runtime_path: OPENCLAW_JOBS_BUNDLE_PATH,
            slot: "runtime_asset",
            bytes: enc.encode('{"format":"arbory-openclaw-jobs","version":1,"jobs":[]}'),
            executable: false,
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/openclaw/automations.json",
            runtime_path: "openclaw/automations.json",
            slot: "runtime_asset",
            bytes: enc.encode(userFileContent),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const adapter = new OpenClawAdapter({ homeDir: makeTmp() });
    const result = await adapter.restore(bundle, { target_dir: targetDir });

    expect(result.warnings).toContain(
      "This copy holds the scheduled jobs of the agent; a restore does not write them or make jobs.",
    );
    expect(existsSync(join(targetDir, "imported"))).toBe(false);
    // Walk target folder: only the user's workspace/openclaw/automations.json exists, not imported/openclaw/automations.json.
    const walked: string[] = [];
    const walk = (dir: string, rel = "") => {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        const nextRel = rel ? `${rel}/${d.name}` : d.name;
        walked.push(nextRel);
        if (d.isDirectory()) walk(join(dir, d.name), nextRel);
      }
    };
    walk(targetDir);
    expect(walked.filter((p) => p.includes("automations.json"))).toEqual(["openclaw/automations.json"]);
    expect(walked.some((p) => p === "imported" || p.startsWith("imported/"))).toBe(false);
    expect(readFileSync(join(targetDir, "openclaw", "automations.json"), "utf8")).toBe(userFileContent);

    const report = adapter.buildImportReport(bundle, result);
    const reservedMapping = report.mappings.find(
      (m) => m.source_path === OPENCLAW_JOBS_BUNDLE_PATH && m.fidelity === "omitted",
    );
    expect(reservedMapping).toMatchObject({ target_path: null, fidelity: "omitted" });
  });
});
