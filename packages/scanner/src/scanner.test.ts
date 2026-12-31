import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CollectionResult } from "@arbory/core";
import {
  formatSecretFindings,
  isEnvOrTemplateReference,
  isHardBlockedFilePath,
  loadArboryIgnore,
  matchesIgnorePattern,
  scanCandidateBytes,
  scanCollection,
  scanTextForSecrets,
} from "./index.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-scanner-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

/**
 * CPU time (user + system) this process spent in a synchronous scan.
 * Unlike wall time it leaves out time when other processes had the core, while quadratic work still counts in full.
 */
function measureCpu<T>(run: () => T): { result: T; cpuMs: number } {
  const before = process.cpuUsage();
  const result = run();
  const used = process.cpuUsage(before);
  return { result, cpuMs: (used.user + used.system) / 1000 };
}

describe("Arbory Client-Side Secret Scanner", () => {
  it("detects seeded synthetic secrets across all key families with ZERO secret value leakage in diagnostics", () => {
    // Dynamically assembled synthetic tokens so static repo scanners never misread test fixtures
    const syntheticSecrets: Array<[string, string]> = [
      ["anthropic", ["sk-ant-api03-", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("")],
      ["openai", ["sk-proj-", "ZyXwVuTsRqPoNmLkJiHgFeDcBa987654"].join("")],
      ["aws", ["AKIA", "Z9K8M7N6P5Q4R3S2"].join("")],
      ["github", ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("")],
      ["google", ["AIza", "SyDaBcDeFgHiJkLmNoPqRsTuVwXyZ012345"].join("")],
      ["slack", ["xoxb-", "123456789012-123456789012-aBcDeFgHiJkLmNoP"].join("")],
      ["stripe", ["sk_live_", "51AbCdEfGhIjKlMnOpQrStUvWx"].join("")],
      ["nostr-nsec", "nsec1" + "q".repeat(58)],
      ["db-uri", "postgres://admin:S3cr3tP4ssw0rd!@db.internal:5432/prod"],
      [
        "pem",
        [
          "-----BEGIN OPENSSH PRIVATE KEY-----",
          "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
          "-----END OPENSSH PRIVATE KEY-----",
        ].join("\n"),
      ],
      ["jwt", ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkV2ZXJrZWVwIn0", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join(".")],
      ["bearer", ["Authorization: Bearer ", "live_tok_98aBcDeFgHiJkLmNoPqRsTuVwXyZ01"].join("")],
      ["slack-webhook", ["https://hooks.slack.com/services/", "T01234567/B89ABCDEF/xYz1234567890AbCdEfGhIjK"].join("")],
      ["discord-webhook", ["https://discord.com/api/webhooks/", "123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"].join("")],
      ["generic-api-key", ["API_KEY=", "ekLive9xQm4Lp7Vz2Rn8Wt5Yb3Kc6Jh1Df0"].join("")],
    ];

    for (const [label, secret] of syntheticSecrets) {
      const findings = scanTextForSecrets("MEMORY.md", `Note (${label}): ${secret}`);
      expect(findings.length, `Expected detection for ${label}`).toBeGreaterThan(0);

      const formatted = formatSecretFindings(findings);
      expect(formatted).not.toContain(secret);
      expect(JSON.stringify(findings)).not.toContain(secret);
    }
  });

  it("hard-blocks *.sqlite-wal, id_ed25519, and credentials/oauth.json in scanCollection", () => {
    const enc = new TextEncoder();
    const col: CollectionResult = {
      source: { runtime: "openclaw" },
      agent: { name: "ops", display_name: "Ops" },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("Follow checklists."),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/state/memory.sqlite-wal",
          runtime_path: "state/memory.sqlite-wal",
          slot: "runtime_asset",
          bytes: enc.encode("wal-bytes"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/.ssh/id_ed25519",
          runtime_path: ".ssh/id_ed25519",
          slot: "runtime_asset",
          bytes: enc.encode("key-material"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/credentials/oauth.json",
          runtime_path: "credentials/oauth.json",
          slot: "runtime_asset",
          bytes: enc.encode('{"refresh_token":"tok"}'),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };

    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.collection.candidates.map((c) => c.runtime_path)).toEqual(["AGENTS.md"]);
    expect(daemon.held_back_paths).toEqual(
      expect.arrayContaining(["state/memory.sqlite-wal", ".ssh/id_ed25519", "credentials/oauth.json"]),
    );
    expect(daemon.collection.skipped.filter((s) => s.reason === "secret_blocked")).toHaveLength(3);
  });

  it("maintains < 2% false-positive rate on realistic held-out agent Markdown corpus (30+ docs)", () => {
    const benignDocs = [
      "# AGENTS.md\nAlways run `pnpm test` before pushing.\nUse `${OPENAI_API_KEY}` from environment.",
      "# SOUL.md\nVoice: calm, crisp, engineering-focused. Never hype.",
      "# MEMORY.md\n- Project UUID: 01940000-0000-7000-8000-000000000001\n- Commit digest: 8d3b6e6945760ea52ecc5c972319ee94a238e4fb47e52f2cce5a1bc5d23ced45",
      "# SKILL.md\nSet `API_KEY=<your-api-key>` or `SECRET=placeholder-value` in `.env` locally.",
      "# 2026-12-15.md\nMet with Sarah about Postgres migrations and https://docs.openclaw.ai/concepts/memory.",
      "# USER.md\nTimezone: Europe/Stockholm. Prefers TypeScript and concise bullet summaries.",
      "# TOOLS.md\nGateway runs at http://127.0.0.1:18789. Use `openclaw doctor --fix` if schema drifts.",
      "# Release Notes\nUpdated `@arbory/core` to v0.1.0 with deterministic UUIDv7 snapshot IDs.",
      "# Code Snippet — Express Healthcheck\n```ts\napp.get('/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));\n```",
      "# Incident Postmortem 2026-11-04\nRoot cause: stale Redis TTL on session cache. Fixed by bumping `ttlSeconds` from 60 to 300.",
      "# SQLite Schema Memo\nKeep `openclaw-agent.sqlite` excluded; snapshot only durable Markdown files in `workspace/`.",
      "# Skill: deploy-check\n1. Run `pnpm build`\n2. Run `vitest run`\n3. Verify `arbory.yaml` checksums match.",
      "# Daily Standup 2026-12-01\nReviewed PR #142 for path-traversal guards in `decodeBundleZip` and `assertPathInsideRoot`.",
      "# Auth Architecture Note\nNever commit `credentials/oauth.json` or `.env.production`. Use `.env.example` with `API_KEY=your_api_key_here`.",
      "# HTTP Client Example\n```bash\ncurl -sS https://api.example.com/v1/agents -H 'Accept: application/json'\n```",
      "# Nostr NIP-AE Reference\nEngrams use kind 30174 with slug `core` or `mem/<topic>` and stay under 65,535 bytes.",
      "# Nostr NIP-AP Reference\nKind 30175 stores public persona metadata; `env_vars` is strictly prohibited on relay events.",
      "# OpenBot Export Format\n`openbot-agent-import` v1 packs `agents/<key>/skills/` and caps `memories[]` at 200 items.",
      "# TypeScript Helper\n```ts\nexport function formatBytes(n: number): string {\n  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`;\n}\n```",
      "# Troubleshooting Symlinks\nIf `lstatSync(p).isSymbolicLink()` resolves outside `canonicalRoot`, record `symlink_escape` in `skipped[]`.",
      "# Style Guide\nPrefer early returns, explicit types, and descriptive error messages with file paths.",
      "# Backup Schedule\nRun local `arbory snapshot` hourly via launchd; sync encrypted blobs only when on trusted Wi-Fi.",
      "# Onboarding Checklist\n- Clone repo\n- Copy `.env.sample` to `.env`\n- Run `openclaw agents list` to verify workspace.",
      "# Benchmark Log\nZipped 148 Markdown files (412 KiB raw -> 118 KiB deflated) in 14 ms on M4 Max.",
      "# Quarantine Policy\nFiles marked `trust_state: quarantined` require `--allow-quarantined` during offline restore.",
      "# Placeholder Config\n```yaml\nprovider: anthropic\nmodel: claude-opus-4-5\napi_key: redacted_in_repo\n```",
      "# Database Indexing Note\nComposite index `(agent_uid, created_at DESC)` keeps snapshot history queries under 2 ms.",
      "# CI Workflow Snippet\n```yaml\n- name: Test\n  run: pnpm --filter @arbory/scanner test\n```",
      "# Webhook Docs\nConfigure Slack webhooks in dashboard settings; placeholder `https://hooks.slack.com/services/T000/B000/example`.",
      "# Persona Prompt Draft\nYou are Atlas, a meticulous systems engineer who verifies invariants before refactoring.",
      "# JSON5 Config Example\n```json5\n{\n  agents: { defaults: { workspace: '~/.openclaw/workspace' } },\n  // token placeholder: BOT_TOKEN=example_token_value\n}\n```",
      "# Diff Review Checklist\nVerify SHA-256 hex digests (`^[0-9a-f]{64}$`) and byte lengths before committing to LocalSnapshotStore.",
    ];

    expect(benignDocs.length).toBeGreaterThanOrEqual(30);
    let falsePositives = 0;
    for (const doc of benignDocs) {
      if (scanTextForSecrets("doc.md", doc).length > 0) falsePositives++;
    }
    expect(falsePositives).toBe(0);
    expect(falsePositives / benignDocs.length).toBeLessThan(0.02);
  });

  it("fails closed in strict mode and holds back ONLY offending files in daemon mode", () => {
    const enc = new TextEncoder();
    const leaked = ["sk-ant-api03-", "11223344556677889900aabbccddeeff"].join("");
    const col: CollectionResult = {
      source: { runtime: "openclaw" },
      agent: { name: "ops", display_name: "Ops" },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("Safe operating instructions."),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/MEMORY.md",
          runtime_path: "MEMORY.md",
          slot: "memory_curated",
          bytes: enc.encode(`Accidentally pasted key: ${leaked}`),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/.env",
          runtime_path: ".env",
          slot: "runtime_asset",
          bytes: enc.encode("FOO=bar"),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };

    const strict = scanCollection(col, { mode: "strict" });
    expect(strict.blocked).toBe(true);
    expect(strict.collection.candidates).toHaveLength(0);

    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.blocked).toBe(false);
    expect(daemon.status).toBe("incomplete_secret_blocked");
    expect(daemon.collection.candidates.map((c) => c.runtime_path)).toEqual(["AGENTS.md"]);
    expect(daemon.held_back_paths).toContain("MEMORY.md");
    expect(daemon.held_back_paths).toContain(".env");
  });

  it("supports hash-pinned allowlisting and explicit .arboryignore without honoring .gitignore", () => {
    const dir = makeTmp();
    writeFileSync(join(dir, ".gitignore"), "memory/\n");
    writeFileSync(join(dir, ".arboryignore"), "scratch/**\n");

    const patterns = loadArboryIgnore(dir);
    expect(matchesIgnorePattern("memory/2026-12-15.md", patterns)).toBe(false);
    expect(matchesIgnorePattern("scratch/temp.md", patterns)).toBe(true);

    // Patterns without a backslash still normalize `\` to `/`; patterns with a backslash match raw paths only.
    expect(matchesIgnorePattern("scratch\\temp.md", ["scratch/temp.md"])).toBe(true);
    expect(matchesIgnorePattern("skills/s/a\\b.md", ["skills/s/a\\b.md"])).toBe(true);
    expect(matchesIgnorePattern("skills/s/a/b.md", ["skills/s/a\\b.md"])).toBe(false);
    expect(matchesIgnorePattern("skills/s/bad\\dir/child.md", ["skills/s/bad\\dir"])).toBe(true);
    expect(matchesIgnorePattern("skills/s/bad/dir/child.md", ["skills/s/bad\\dir"])).toBe(false);
    expect(matchesIgnorePattern("memory/a\\b.md", ["memory/*\\*.md"])).toBe(true);
    expect(matchesIgnorePattern("memory/a/b.md", ["memory/*\\*.md"])).toBe(false);

    const token = ["ghp_", "9876543210abcdefghijklmnopqrstuvwxyz"].join("");
    const f1 = scanTextForSecrets("doc.md", token);
    expect(f1).toHaveLength(1);
    const f2 = scanTextForSecrets("doc.md", token, new Set([f1[0]!.match_hash]));
    expect(f2).toHaveLength(0);
  });

  it("detects mid-capture file mutation", () => {
    const dir = makeTmp();
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "original");
    const col: CollectionResult = {
      source: { runtime: "openclaw" },
      agent: { name: "ops", display_name: "Ops" },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          source_abs_path: file,
          slot: "instructions",
          bytes: new TextEncoder().encode("original"),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };
    writeFileSync(file, "changed while snapshotting!");
    expect(() => scanCollection(col, { mode: "strict" })).toThrow(/changed during capture/i);
  });

  it("catches secrets hidden after or with NUL bytes while skipping binary avatar slots", () => {
    const nsec = "nsec1" + "q".repeat(58);
    const enc = new TextEncoder();
    const nulPrefixed = new Uint8Array([0x00, 0x00, 0x00, ...enc.encode(`payload ${nsec}`)]);

    const findings = scanCandidateBytes({
      bundle_path: "workspace/MEMORY.md",
      runtime_path: "MEMORY.md",
      slot: "memory_curated",
      bytes: nulPrefixed,
    });
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0]!.rule_id).toBe("nostr-nsec-key");
    expect(JSON.stringify(findings)).not.toContain(nsec);

    // Valid binary raster PNG avatar slot is skipped
    const validPngAvatar = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...nulPrefixed]);
    const avatarFindings = scanCandidateBytes({
      bundle_path: "workspace/avatar.png",
      runtime_path: "avatar.png",
      slot: "avatar",
      mime_type: "image/png",
      bytes: validPngAvatar,
    });
    expect(avatarFindings).toEqual([]);

    // Spoofed image/png avatar without real raster magic bytes is still scanned
    const spoofedAvatarFindings = scanCandidateBytes({
      bundle_path: "workspace/avatar.png",
      runtime_path: "avatar.png",
      slot: "avatar",
      mime_type: "image/png",
      bytes: nulPrefixed,
    });
    expect(spoofedAvatarFindings.length).toBeGreaterThan(0);
    expect(spoofedAvatarFindings[0]!.rule_id).toBe("nostr-nsec-key");
  });

  it("scans persisted agent and source metadata (including OpenBot routine instructions) and redacts in daemon mode", () => {
    const enc = new TextEncoder();
    const leaked = ["sk-ant-api03-", "AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPp"].join("");
    const ghToken = ["ghp_", "abcdef1234567890abcdef1234567890abcd"].join("");

    const col: CollectionResult = {
      source: { runtime: "openbot", runtime_agent_id: "runner", host_name: `host-${ghToken}` },
      agent: {
        name: "runner",
        display_name: "Runner",
        description: "Normal description",
        declared_mcp_servers: ["linear", `mcp-${ghToken}`],
        routines_metadata: [
          {
            name: "Nightly",
            instruction: `Use key ${leaked} when calling API`,
            active: true,
            timezone: "UTC",
            schedule: { kind: "cron", expr: "0 2 * * *" },
          },
        ],
      },
      candidates: [
        {
          bundle_path: "openbot/IDENTITY.md",
          runtime_path: "agents/runner/identity.md",
          slot: "identity",
          bytes: enc.encode("- Name: Runner\n"),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };

    const strict = scanCollection(col, { mode: "strict" });
    expect(strict.blocked).toBe(true);
    expect(strict.collection.candidates).toHaveLength(0);
    expect(strict.findings.some((f) => f.path === "manifest:agent.routines_metadata[0].instruction")).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:agent.declared_mcp_servers[1]")).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:source.host_name")).toBe(true);
    expect(JSON.stringify(strict.findings)).not.toContain(leaked);
    expect(JSON.stringify(strict.findings)).not.toContain(ghToken);

    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.blocked).toBe(false);
    expect(daemon.status).toBe("incomplete_secret_blocked");
    expect(daemon.collection.agent.routines_metadata![0]!.instruction).toBe("[REDACTED]");
    expect(daemon.collection.agent.declared_mcp_servers).toEqual(["linear", "[REDACTED]"]);
    expect(daemon.collection.source.host_name).toBeNull();
    expect(JSON.stringify(daemon)).not.toContain(leaked);
    expect(JSON.stringify(daemon)).not.toContain(ghToken);
  });

  it("hard-blocks openclaw.json, sessions/, codex-home/, and .sqlite3-* artifacts and reports honest holdback status", () => {
    for (const badPath of [
      "openclaw.json",
      "nested/openclaw.json",
      "sessions/2026-12-15.jsonl",
      "agents/main/sessions/transcript.json",
      "codex-home/auth.json",
      "state/codex-home/config.toml",
      "state/db.sqlite3-wal",
      "state/db.sqlite3-shm",
      "state/db.sqlite3-journal",
    ]) {
      expect(isHardBlockedFilePath(badPath), `Expected hard block for ${badPath}`).not.toBeNull();
    }

    const enc = new TextEncoder();
    const col: CollectionResult = {
      source: { runtime: "openclaw" },
      agent: { name: "ops", display_name: "Ops" },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("Safe instructions."),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/openclaw.json",
          runtime_path: "openclaw.json",
          slot: "runtime_asset",
          bytes: enc.encode("{}"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/sessions/abc.jsonl",
          runtime_path: "sessions/abc.jsonl",
          slot: "runtime_asset",
          bytes: enc.encode("{}"),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };

    // Strict mode blocks when hard-blocked files are held back
    const strict = scanCollection(col, { mode: "strict" });
    expect(strict.blocked).toBe(true);
    expect(strict.status).toBe("incomplete_secret_blocked");
    expect(strict.collection.candidates).toHaveLength(0);

    // Daemon mode NEVER silently marks status: "complete" when files are held back
    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.blocked).toBe(false);
    expect(daemon.status).toBe("incomplete_secret_blocked");
    expect(daemon.held_back_paths).toEqual(["openclaw.json", "sessions/abc.jsonl"]);
    expect(daemon.collection.candidates.map((c) => c.runtime_path)).toEqual(["AGENTS.md"]);
  });

  it("catches quoted JSON password in routines_metadata[0].schedule, NUL-interleaved secret in agent.description, and text/plain avatar secret", () => {
    const enc = new TextEncoder();
    const highEntropyPassword = ["X9kP_", "mQ7vR2zW4nL8tB5yA1"].join("");
    const awsKey = ["AKIA", "Z9K8M7N6P5Q4R3S2"].join("");
    const nulInterleavedAws = awsKey.split("").join("\0");
    const ghToken = ["ghp_", "9876543210abcdefghijklmnopqrstuvwxyz"].join("");

    const col: CollectionResult = {
      source: { runtime: "openbot", runtime_agent_id: "runner" },
      agent: {
        name: "runner",
        display_name: "Runner",
        description: `Ops agent ${nulInterleavedAws}`,
        routines_metadata: [
          {
            name: "Sync",
            instruction: "Run sync",
            schedule: {
              kind: "webhook",
              auth: {
                password: highEntropyPassword,
              },
            },
          },
        ],
      },
      candidates: [
        {
          bundle_path: "workspace/avatar.txt",
          runtime_path: "avatar.txt",
          slot: "avatar",
          mime_type: "text/plain",
          bytes: enc.encode(`Avatar token: ${ghToken}`),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };

    const strict = scanCollection(col, { mode: "strict" });
    expect(strict.blocked).toBe(true);
    expect(strict.findings.some((f) => f.path.startsWith("manifest:agent.routines_metadata[0].schedule"))).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:agent.description" && f.rule_id === "aws-access-key-id")).toBe(
      true,
    );
    expect(strict.findings.some((f) => f.path === "avatar.txt" && f.rule_id === "github-token")).toBe(true);
    expect(JSON.stringify(strict.findings)).not.toContain(highEntropyPassword);
    expect(JSON.stringify(strict.findings)).not.toContain(awsKey);
    expect(JSON.stringify(strict.findings)).not.toContain(ghToken);

    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.blocked).toBe(false);
    expect(daemon.status).toBe("incomplete_secret_blocked");
    expect(daemon.collection.agent.description).toBeNull();
    expect(daemon.collection.agent.routines_metadata![0]!.schedule).toBeUndefined();
    expect(daemon.held_back_paths).toEqual(["avatar.txt"]);
  });

  it("detects expanded provider tokens, webhooks, DB/HTTP URIs, auth headers, K8s secrets, and seed phrases with zero echo", () => {
    const providerSamples: Array<[string, string, string]> = [
      ["huggingface", "HF_TOKEN=" + ["hf_", "AbCdEfGhIjKlMnOpQrStUvWxYz01234567"].join(""), "huggingface-token"],
      ["telegram-raw", "bot_token: " + ["1234567890:", "AAHfiqksKZ8WmR2z9pL0xQ1vT4nM7bV3cX5"].join(""), "telegram-bot-token"],
      ["telegram-url", "https://api.telegram.org/bot" + ["987654321:", "AAHfiqksKZ8WmR2z9pL0xQ1vT4nM7bV3cX5"].join("") + "/getMe", "telegram-bot-token"],
      ["discord", 'token: "' + ["MTIzNDU2Nzg5MDEyMzQ1Njc4OQ", "AbCdEf", "ghIjKlMnOpQrStUvWxYz0123456789"].join(".") + '"', "discord-bot-token"],
      ["twilio-sk", "TWILIO_API_KEY_SID=" + ["SK", "a1b2c3d4e5f60718293a4b5c6d7e8f90"].join(""), "twilio-api-key"],
      ["npm", ["npm_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6"].join(""), "npm-token"],
      ["npmrc-token", "//registry.npmjs.org/:_authToken=" + ["legacyNpmAuth", "Tok9876543210XyZ"].join(""), "npmrc-auth-token"],
      ["pypi", ["pypi-", "AgEIcHlwaS5vcmcCJGY1YjM5MzkyLTQ1YzQt"].join(""), "pypi-token"],
      ["gitlab", ["glpat-", "xYz9876543210AbCdEfGhIj"].join(""), "gitlab-token"],
      ["perplexity", ["pplx-", "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8"].join(""), "perplexity-key"],
      ["shopify", ["shpat_", "0123456789abcdef0123456789abcdef"].join(""), "shopify-token"],
      ["notion-ntn", ["ntn_", "1234567890AbCdEfGhIjKlMnOpQrStUvWxYz"].join(""), "notion-token"],
      ["notion-secret", ["secret_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd"].join(""), "notion-token"],
      ["tavily", ["tvly-dev-", "AbCdEfGhIjKlMnOpQrStUvWxYz01"].join(""), "tavily-key"],
      ["mailgun", ["key-", "0123456789abcdef0123456789abcdef"].join(""), "mailgun-key"],
      ["sendgrid", ["SG", "AbCdEfGhIjKlMnOpQrStUv", "WxYz0123456789AbCdEfGhIjKlMnOpQr"].join("."), "sendgrid-key"],
      ["replicate", ["r8_", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join(""), "replicate-token"],
      ["xai", ["xai-", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join(""), "xai-key"],
      ["digitalocean", ["dop_v1_", "0123456789abcdef".repeat(4)].join(""), "digitalocean-token"],
      ["groq", ["gsk_", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join(""), "groq-key"],
      ["zapier-webhook", ["https://hooks.zapier.com/hooks/catch/", "1234567/", "9xk4m2p/"].join(""), "webhook-secret-url"],
      ["teams-webhook", ["https://contoso.webhook.office.com/webhookb2/", "11112222-3333-4444/IncomingWebhook/", "AbCdEfGhIjKlMnOpQrStUvWx/", "99998888-7777-6666"].join(""), "webhook-secret-url"],
      ["generic-webhook", ["https://hook.eu1.example.net/", "k9M2pQ7vR4zW8nL3xB6yA1cD5eF0gH4j"].join(""), "webhook-secret-url"],
      ["redis-uri", "redis://:" + ["R3d1sS3cr3tP4ss", "9988"].join("") + "@redis.internal:6379/0", "database-url-with-password"],
      ["sqlalchemy-mysql", "mysql+pymysql://etl:" + ["M9qW2xP7zK4n", "L8vB"].join("") + "!@10.0.4.12:3306/warehouse", "database-url-with-password"],
      ["amqps-uri", "amqps://worker:" + ["AmqpS3cr3tPass", "2026"].join("") + "@mq.internal:5671", "database-url-with-password"],
      ["http-creds", "https://mirror-user:" + ["M1rr0rP4ssW0rd", "99"].join("") + "@mirror.internal.net/dav/", "url-embedded-credentials"],
      ["query-token", "https://cal.internal.net/feed.ics?token=" + ["a9b8c7d6e5f403122130495867768594a1b2c3d4"].join(""), "url-query-token"],
      ["basic-auth", "Authorization: Basic " + Buffer.from("ops:S3cr3tBasicPass!").toString("base64"), "basic-auth-header"],
      ["curl-basic", "`curl -u svc:" + ["C9rL_p4ssW0rd_88"].join("") + " https://api.internal.net/export`", "curl-basic-auth"],
      ["nostr-hex", JSON.stringify({ privkey: "9f8e7d6c5b4a392817162534435261708f9e0d1c2b3a495867768594a3b2c1d0" }), "nostr-hex-private-key"],
      ["tfvars", 'db_master_password = "' + ["Tf9#kM2pQ7vR4zW8nL3xB6"].join("") + '"', "generic-secret-assignment"],
      ["shell-export", "export BACKUP_SECRET='" + ["Sh8$mQ2zW7nL4vB9xP3yA6"].join("") + "'", "generic-secret-assignment"],
      ["user-prose", '- **Wi-Fi:** password is `' + ["W1f1Pass_9xK2m"].join("") + "`. Save it.", "markdown-prose-secret"],
      ["pypirc", "[pypi]\nusername = __token__\npassword = " + ["PyP1_S3cr3t_998877"].join(""), "generic-secret-assignment"],
    ];

    for (const [label, sample, expectedRule] of providerSamples) {
      const findings = scanTextForSecrets("sample.txt", sample);
      expect(findings.some((f) => f.rule_id === expectedRule), `Expected ${expectedRule} for ${label}`).toBe(true);
      expect(formatSecretFindings(findings)).not.toContain(sample);
    }

    // Twilio Account SID + Auth Token pair
    const twilioToken = "1a2b3c4d5e6f708192a3b4c5d6e7f809";
    const twilioFindings = scanTextForSecrets(
      "TOOLS.md",
      `Account SID: AC${"0123456789abcdef".repeat(2)}\nAuth token: ${twilioToken}`,
    );
    expect(twilioFindings.some((f) => f.rule_id === "twilio-credentials")).toBe(true);
    expect(JSON.stringify(twilioFindings)).not.toContain(twilioToken);

    // Docker config.json auths block
    const dockerAuth = Buffer.from("robot:D0ckerR3gistryP4ss!").toString("base64");
    const dockerFindings = scanTextForSecrets(
      "config/docker/config.json",
      JSON.stringify({ auths: { "quay.io": { auth: dockerAuth } } }, null, 2),
    );
    expect(dockerFindings.some((f) => f.rule_id === "docker-registry-auth")).toBe(true);
    expect(JSON.stringify(dockerFindings)).not.toContain(dockerAuth);

    // Kubernetes kind: Secret (YAML data & stringData)
    const k8sYaml = [
      "apiVersion: v1",
      "kind: Secret",
      "metadata:",
      "  name: app-creds",
      "data:",
      `  api_key: ${Buffer.from("live-k8s-secret-9988").toString("base64")}`,
      "stringData:",
      "  db_pass: K8sStringDataPass!99",
    ].join("\n");
    const k8sFindings = scanTextForSecrets("k8s/secret.yaml", k8sYaml);
    expect(k8sFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(k8sFindings)).not.toContain("K8sStringDataPass!99");

    // BIP-39 12-word and 24-word recovery seed phrases
    const seed12 = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    const seedFindings12 = scanTextForSecrets("memory/wallet.md", `Recovery phrase:\n${seed12}\n(Keep offline)`);
    expect(seedFindings12.some((f) => f.rule_id === "wallet-seed-phrase")).toBe(true);
    expect(JSON.stringify(seedFindings12)).not.toContain("abandon ability");

    const seed24 = [
      "abandon ability able about above absent absorb abstract absurd abuse access accident",
      "account accuse achieve acid acoustic acquire across act action actor actress actual",
    ].join(" ");
    const seedFindings24 = scanTextForSecrets("memory/cold.md", `Wallet mnemonic:\n${seed24}`);
    expect(seedFindings24.some((f) => f.rule_id === "wallet-seed-phrase")).toBe(true);

    // Single-line JSON-escaped PEM (e.g. GCP service account)
    const gcpJson = JSON.stringify({
      type: "service_account",
      private_key: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----\n",
    });
    expect(scanTextForSecrets("gcp.json", gcpJson).some((f) => f.rule_id === "private-key-pem")).toBe(true);
  });

  it("rejects placeholders, official doc sentinel keys, placeholder PEMs, and safe env/template references", () => {
    const nonSecrets = [
      // Repeated-char placeholders
      "OPENAI_API_KEY=sk-proj-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "GITHUB_TOKEN=ghp_000000000000000000000000000000000000",
      "SLACK_TOKEN=xoxb-111111111111-111111111111-aaaaaaaaaaaaaaaaaaaaaaaa",
      "NOSTR_KEY=nsec1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      // Obvious placeholder words
      "API_KEY=YOUR_API_KEY_HERE",
      "TOKEN=PLACEHOLDER_TOKEN_VALUE_123456",
      "SECRET=REDACTED_SECRET_VALUE_987654",
      "PASS=DUMMY_PASSWORD_VALUE_12345",
      "KEY=CHANGE_ME_BEFORE_DEPLOY_9999",
      "KEY2=CHANGEME_IN_PRODUCTION_9999",
      "KEY3=INSERT_YOUR_KEY_HERE_12345",
      "KEY4=REPLACE_WITH_REAL_KEY_12345",
      "DATABASE_URL=postgres://user:yourpassword@localhost:5432/mydb",
      "DATABASE_URL=mongodb+srv://<username>:<password>@cluster0.example.mongodb.net/test",
      "SLACK_WEBHOOK=https://hooks.slack.com/services/T00000000/B00000000/example1234567890",
      // Official documentation sentinel keys
      "AWS_ACCESS_KEY_ID=" + ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
      "AWS_SECRET_ACCESS_KEY=" + ["wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"].join(""),
      "TELEGRAM_BOT_TOKEN=" + ["123456789:", "ABC-DEF1234ghIkl-zyx57W2v1u123ew11"].join(""),
      // Placeholder PEM blocks & prose
      "PEM files start with `-----BEGIN PRIVATE KEY-----` and end with `-----END PRIVATE KEY-----`.",
      "-----BEGIN PRIVATE KEY-----\n<base64 body omitted>\n-----END PRIVATE KEY-----",
      "-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----",
      // Safe environment variable & template references
      "const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });",
      "token = os.environ['GITHUB_TOKEN']",
      "api_key = os.getenv('ANTHROPIC_API_KEY')",
      "secret_key = ENV['SECRET_KEY']",
      "DATABASE_URL: postgres://app:${DB_PASSWORD}@db:5432/app",
      'GITHUB_TOKEN="${GITHUB_TOKEN:?GITHUB_TOKEN is required}"',
      "BOT_TOKEN: $SLACK_BOT_TOKEN",
      "token: ${{ secrets.DEPLOY_TOKEN }}",
      "api_key: {{ env.API_KEY }}",
      "db_password = var.db_password",
      '{"api_key": "", "password": "", "secret": null}',
      // Kubernetes Secret with placeholders only
      "kind: Secret\nstringData:\n  api_key: ${API_KEY}\n  password: REPLACE_WITH_PASSWORD",
    ];

    for (const sample of nonSecrets) {
      const findings = scanTextForSecrets("docs/example.md", sample);
      expect(findings, `Expected 0 findings for non-secret: ${sample}`).toEqual([]);
    }
  });

  it("P0-1: fails closed on unknown/extra agent and source metadata fields and skipped[].path/detail", () => {
    const enc = new TextEncoder();
    const ghToken = ["ghp_", "9876543210abcdefghijklmnopqrstuvwxyz"].join("");
    const antKey = ["sk-ant-api03-", "AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPp"].join("");
    const awsKey = ["AKIA", "Z9K8M7N6P5Q4R3S2"].join("");
    const skippedSecret = ["xoxb-", "123456789012-123456789012-aBcDeFgHiJkLmNoP"].join("");
    const skippedPathSecret = ["sk-proj-", "ZyXwVuTsRqPoNmLkJiHgFeDcBa987654"].join("");

    const col = {
      source: {
        runtime: "buzz",
        buzz_source_extra: { nested: awsKey },
      },
      agent: {
        name: "buzz-agent",
        display_name: "Buzz",
        buzz_mcp_servers: [{ name: "linear", env: { LINEAR_KEY: ghToken } }],
        buzz_nip_ap: `relay ${antKey}`,
        buzz_persona_config: { auth: { token: ghToken } },
      },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("Follow checklists."),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [
        {
          path: `notes/${skippedPathSecret}.md`,
          reason: "excluded_by_adapter",
          detail: `Skipped because of ${skippedSecret}`,
        },
      ],
      unrestorable: [],
    } as unknown as CollectionResult;

    const strict = scanCollection(col, { mode: "strict" });
    expect(strict.blocked).toBe(true);
    expect(strict.status).toBe("incomplete_secret_blocked");
    expect(strict.collection.candidates).toHaveLength(0);
    expect(strict.findings.some((f) => f.path.startsWith("manifest:agent.buzz_mcp_servers"))).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:agent.buzz_nip_ap")).toBe(true);
    expect(strict.findings.some((f) => f.path.startsWith("manifest:agent.buzz_persona_config"))).toBe(true);
    expect(strict.findings.some((f) => f.path.startsWith("manifest:source.buzz_source_extra"))).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:skipped[0].path")).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:skipped[0].detail")).toBe(true);

    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.blocked).toBe(false);
    expect(daemon.status).toBe("incomplete_secret_blocked");
    const daemonAgent = daemon.collection.agent as unknown as Record<string, unknown>;
    const daemonSource = daemon.collection.source as unknown as Record<string, unknown>;
    expect("buzz_mcp_servers" in daemonAgent).toBe(false);
    expect("buzz_nip_ap" in daemonAgent).toBe(false);
    expect("buzz_persona_config" in daemonAgent).toBe(false);
    expect("buzz_source_extra" in daemonSource).toBe(false);
    expect(daemon.collection.skipped[0]!.path).toBe("[REDACTED]");
    expect(daemon.collection.skipped[0]!.detail).toBe("[REDACTED]");

    const serialized = JSON.stringify(daemon);
    expect(serialized).not.toContain(ghToken);
    expect(serialized).not.toContain(antKey);
    expect(serialized).not.toContain(awsKey);
    expect(serialized).not.toContain(skippedSecret);
    expect(serialized).not.toContain(skippedPathSecret);
  });

  it("P1-1: detects secrets preceded by JSON-escaped \\n, \\r, \\t boundaries without duplicates", () => {
    const gh = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
    const aws = ["AKIA", "Z9K8M7N6P5Q4R3S2"].join("");
    const ant = ["sk-ant-api03-", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("");
    const nsec = "nsec1" + "q".repeat(58);

    const jsonLine = JSON.stringify({
      log: `header\\nghp:${gh}\\n${gh}\\r${aws}\\t${ant}\\n${nsec}`,
    });
    // Also test literal single-escaped \n inside raw JSON text
    const rawJsonText = `{"msg":"hello\\n${gh}\\r${aws}\\t${ant}\\n${nsec}"}`;

    for (const payload of [jsonLine, rawJsonText]) {
      const findings = scanTextForSecrets("payload.json", payload);
      const ruleIds = findings.map((f) => f.rule_id);
      expect(ruleIds).toContain("github-token");
      expect(ruleIds).toContain("aws-access-key-id");
      expect(ruleIds).toContain("anthropic-api-key");
      expect(ruleIds).toContain("nostr-nsec-key");
      // No duplicate findings for same (rule_id, line, match_hash)
      const keys = findings.map((f) => `${f.rule_id}:${f.line}:${f.match_hash}`);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it("P1-2: avoids quadratic ReDoS on large adversarial inputs (< 200 ms each)", () => {
    const cases: Array<[string, string]> = [
      ["200KB blank lines", "\n".repeat(200 * 1024)],
      ["80KB markdown prose punctuation", "password is " + ".!".repeat(20_000) + "...a"],
      ["78KB K8s spaces", "apiVersion: v1\nkind: ConfigMap\n" + " \n".repeat(39 * 1024)],
      ["80KB repeated https://a/", "https://a/".repeat(8_000)],
      ["80KB repeated curl ", "curl ".repeat(16_000)],
      ["80KB repeated -eyJ", "-eyJaaaaaaaaaaaa".repeat(5_000)],
    ];

    for (const [label, payload] of cases) {
      const { result: findings, cpuMs } = measureCpu(() => scanTextForSecrets("perf.txt", payload));
      expect(findings, `Expected 0 findings for ${label}`).toEqual([]);
      expect(cpuMs, `Expected < 200ms for ${label}, took ${cpuMs.toFixed(1)} ms CPU`).toBeLessThan(200);
    }
  });

  it("P1-3: catches PEM private keys across flattened, blockquote, JS concat, and double-escaped JSON without suppressing base64 substrings", () => {
    const b64Line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
    const b64WithZeroAndExample = "MIIE00000example00000BgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB";

    const pemVariants: Array<[string, string]> = [
      [
        "standard-with-0000-example-in-b64",
        ["-----BEGIN PRIVATE KEY-----", b64WithZeroAndExample, "-----END PRIVATE KEY-----"].join("\n"),
      ],
      [
        "space-flattened",
        `-----BEGIN RSA PRIVATE KEY----- ${b64Line} -----END RSA PRIVATE KEY-----`,
      ],
      [
        "markdown-blockquote",
        ["> -----BEGIN OPENSSH PRIVATE KEY-----", `> ${b64Line}`, "> -----END OPENSSH PRIVATE KEY-----"].join("\n"),
      ],
      [
        "js-string-concat",
        [
          'const pem = "-----BEGIN EC PRIVATE KEY-----\\n" +',
          `  "${b64Line}\\n" +`,
          '  "-----END EC PRIVATE KEY-----";',
        ].join("\n"),
      ],
      [
        "double-escaped-json",
        `{"key":"-----BEGIN PRIVATE KEY-----\\\\n${b64Line}\\\\n-----END PRIVATE KEY-----"}`,
      ],
    ];

    for (const [label, sample] of pemVariants) {
      const findings = scanTextForSecrets("pem.txt", sample);
      expect(findings.some((f) => f.rule_id === "private-key-pem"), `Expected PEM finding for ${label}`).toBe(true);
    }

    const pemPlaceholders = [
      "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\n<base64 body omitted>\n-----END PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----",
      "grep output: -----BEGIN PRIVATE KEY----- ... -----END PRIVATE KEY-----",
    ];
    for (const sample of pemPlaceholders) {
      expect(scanTextForSecrets("docs.md", sample), `Expected 0 findings for ${sample}`).toEqual([]);
    }
  });

  it("P1-4: suppresses only exact sentinels / dominant repeated chars on provider rules and delimited placeholders / uppercase $VAR", () => {
    const realProviderTokensWithSubstrings = [
      ["ghp_", "example1234567890AbCdEfGhIjKlMnOpQr"].join(""),
      ["ghp_", "00000123456789AbCdEfGhIjKlMnOpQrStUv"].join(""),
      ["sk-proj-", "exampleAbCdEfGhIjKlMnOpQrStUvWxYz"].join(""),
      ["sk-ant-api03-", "AbCdEf00000GhIjKlMnOpQrStUvWxYz12"].join(""),
      ["AIza", "SyExampleKeyAbCdEfGhIjKlMnOpQrStUvW"].join(""),
      ["AKIA", "00000EXAMPLE1234"].join(""),
    ];
    for (const tok of realProviderTokensWithSubstrings) {
      const findings = scanTextForSecrets("leak.txt", `KEY=${tok}`);
      expect(findings.length, `Expected detection for real token containing substring: ${tok}`).toBeGreaterThan(0);
    }

    // Generic assignment with `example` embedded inside non-delimited token (`Kj8example2QpZ`) and lowercase `$ecret...`
    const genericSubstrings = [
      'API_KEY="Kj8example2QpZ99"',
      "SECRET=$ecretPassw0rd2024Kq",
    ];
    for (const sample of genericSubstrings) {
      const findings = scanTextForSecrets("leak.txt", sample);
      expect(findings.length, `Expected detection for ${sample}`).toBeGreaterThan(0);
    }

    // Uppercase $ENV_VAR and delimited placeholders remain suppressed
    expect(scanTextForSecrets("safe.txt", "SECRET=$SECRET_PASSWORD_2024")).toEqual([]);
    expect(scanTextForSecrets("safe.txt", 'API_KEY="my_example_token_1234"')).toEqual([]);
  });

  it("P1-5: eliminates false positives on code calls, prose, op://, vault:, webhook docs, and K8s ConfigMaps", () => {
    const safeSamples = [
      "const token = crypto.randomBytes(32);",
      "const token = getTokenFromHeader(request);",
      "password = hashPassword(input.password);",
      'token: "The GitHub token used for auth"',
      '"access token is refreshed/rotated daily"',
      "API_KEY=op://Production/OpenAI/api_key",
      'DB_PASS="vault:secret/data/prod/db#password"',
      "See https://docs.github.com/en/webhooks/webhook-events-and-payloads-2022 for details.",
      [
        "apiVersion: v1",
        "kind: Secret",
        "metadata:",
        "  name: empty-secret",
        "stringData:",
        "  api_key: ${API_KEY}",
        "---",
        "apiVersion: v1",
        "kind: ConfigMap",
        "metadata:",
        "  name: app-config",
        "data:",
        "  config_token_desc: SomeLongNonSecretConfigurationValue12345",
      ].join("\n"),
    ];

    for (const sample of safeSamples) {
      expect(scanTextForSecrets("code.ts", sample), `Expected 0 findings for: ${sample}`).toEqual([]);
    }

    // Genuine labeled passphrase with spaces or colon is still caught
    const passphraseSample = 'Passphrase: "K9mP! 4zWx@ 8nLq# 2vRt"';
    expect(scanTextForSecrets("USER.md", passphraseSample).length).toBeGreaterThan(0);
  });

  it("P2-8: detects Kubernetes Secrets in YAML block scalars (>- / |) and inline flow maps ({ key: val })", () => {
    const k8sFoldedAndInline = [
      "apiVersion: v1",
      "kind: Secret",
      "metadata:",
      "  name: folded-secret",
      "stringData:",
      "  api_key: >-",
      "    K8sFoldedSecretVal!99",
      "  tls_pass: |",
      "    K8sLiteralSecretVal!88",
      "---",
      "apiVersion: v1",
      "kind: Secret",
      "metadata:",
      "  name: inline-secret",
      'stringData: { api_key: "K8sInlineFlowSecret!77", safe_ref: "${SAFE_VAR}" }',
    ].join("\n");

    const findings = scanTextForSecrets("k8s/secrets.yaml", k8sFoldedAndInline);
    expect(findings.filter((f) => f.rule_id === "kubernetes-secret")).toHaveLength(3);
    expect(JSON.stringify(findings)).not.toContain("K8sFoldedSecretVal!99");
    expect(JSON.stringify(findings)).not.toContain("K8sLiteralSecretVal!88");
    expect(JSON.stringify(findings)).not.toContain("K8sInlineFlowSecret!77");
  });

  it("P1-A: detects all 8 real PEM layouts and placeholder-then-real on same line while suppressing clear placeholders/prose", () => {
    const rsaB64 = "MIIEowIBAAKCAQEAv7xK9mP2qR4zW8nL3xB6yA1cD5eF0gH4jK2mP7qR9zW1nL5x";
    const ecB64 = "MHcCAQEEII9xK2mP7qR4zW8nL3xB6yA1cD5eF0gH4jK2mP7qR9oAoGCCqGSM49AwEH";
    const opensshB64 = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW";

    const pemLayouts: Array<[string, string]> = [
      [
        "echo-shell-append",
        [
          'echo "-----BEGIN RSA PRIVATE KEY-----" >> key.pem',
          `echo "${rsaB64}" >> key.pem`,
          'echo "-----END RSA PRIVATE KEY-----" >> key.pem',
        ].join("\n"),
      ],
      [
        "header-trailing-comment",
        [
          "-----BEGIN EC PRIVATE KEY----- # production signing key",
          ecB64,
          "-----END EC PRIVATE KEY-----",
        ].join("\n"),
      ],
      [
        "one-line-json-array",
        `["-----BEGIN OPENSSH PRIVATE KEY-----", "${opensshB64}", "-----END OPENSSH PRIVATE KEY-----"]`,
      ],
      [
        "html-br-separators",
        `-----BEGIN RSA PRIVATE KEY-----<br>${rsaB64}<br>-----END RSA PRIVATE KEY-----`,
      ],
      [
        "log-timestamp-prefix",
        [
          "[2026-12-16] -----BEGIN PRIVATE KEY-----",
          `[2026-12-16] ${rsaB64}`,
          "[2026-12-16] -----END PRIVATE KEY-----",
        ].join("\n"),
      ],
      [
        "markdown-list-items",
        [
          "- -----BEGIN EC PRIVATE KEY-----",
          `- ${ecB64}`,
          "- -----END EC PRIVATE KEY-----",
        ].join("\n"),
      ],
      [
        "php-dot-concat",
        [
          '$key = "-----BEGIN RSA PRIVATE KEY-----\\n" .',
          `  "${rsaB64}\\n" .`,
          '  "-----END RSA PRIVATE KEY-----\\n";',
        ].join("\n"),
      ],
      [
        "placeholder-then-real-on-same-line",
        `-----BEGIN PRIVATE KEY----- ... -----END PRIVATE KEY----- -----BEGIN RSA PRIVATE KEY----- ${rsaB64} -----END RSA PRIVATE KEY-----`,
      ],
    ];

    for (const [label, sample] of pemLayouts) {
      const findings = scanTextForSecrets("pem-layouts.txt", sample);
      expect(
        findings.some((f) => f.rule_id === "private-key-pem"),
        `Expected private-key-pem finding for ${label}`,
      ).toBe(true);
      expect(JSON.stringify(findings)).not.toContain(rsaB64);
      expect(JSON.stringify(findings)).not.toContain(ecB64);
      expect(JSON.stringify(findings)).not.toContain(opensshB64);
    }

    const suppressedCases = [
      'grep "BEGIN PRIVATE KEY" ~/.ssh/id_rsa',
      'grep "-----BEGIN PRIVATE KEY-----" ./notes/doc.md',
      "-----BEGIN PRIVATE KEY-----\nxxxxxxxxxxxxxxxxxxxxxxxx\n-----END PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\n<base64 omitted>\n-----END PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----",
    ];
    for (const sample of suppressedCases) {
      expect(scanTextForSecrets("safe-pem.md", sample), `Expected 0 findings for: ${sample}`).toEqual([]);
    }
  });

  it("P1-B: avoids quadratic ReDoS on 65KB 18-PEM + \\n runs and 200KB redis+redis+... (< 100 ms each)", () => {
    const pemChunk = "-----BEGIN PRIVATE KEY-----" + "\\n".repeat(1800) + "-----END PRIVATE KEY----- ";
    const payload65kb = pemChunk.repeat(18);
    expect(payload65kb.length).toBeGreaterThanOrEqual(65_000);

    const { result: pemFindings, cpuMs: pemCpuMs } = measureCpu(() =>
      scanTextForSecrets("perf-pem.txt", payload65kb),
    );
    expect(pemFindings).toEqual([]);
    expect(pemCpuMs, `65KB PEM+\\n took ${pemCpuMs.toFixed(1)} ms CPU`).toBeLessThan(100);

    const payload200kb = "redis+".repeat(34_000) + "end";
    expect(payload200kb.length).toBeGreaterThanOrEqual(200_000);

    const { result: dbFindings, cpuMs: dbCpuMs } = measureCpu(() =>
      scanTextForSecrets("perf-db.txt", payload200kb),
    );
    expect(dbFindings).toEqual([]);
    expect(dbCpuMs, `200KB redis+redis+... took ${dbCpuMs.toFixed(1)} ms CPU`).toBeLessThan(100);
  });

  it("P2-1: never echoes secret object keys in paths/diagnostics and deletes secret top-level agent keys in daemon mode", () => {
    const enc = new TextEncoder();
    const keySecret = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
    const nestedKeySecret = ["sk-ant-api03-", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("");
    const nullValKeySecret = ["AIza", "SyDaBcDeFgHiJkLmNoPqRsTuVwXyZ012345"].join("");

    const col = {
      source: { runtime: "openclaw" },
      agent: {
        name: "ops",
        display_name: "Ops",
        [keySecret]: "safe-value",
        [nullValKeySecret]: null,
        identity_config_override: {
          [nestedKeySecret]: "safe-nested",
        },
      },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("Safe."),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    } as unknown as CollectionResult;

    const strict = scanCollection(col, { mode: "strict" });
    expect(strict.blocked).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:agent.[redacted-key]")).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:agent.identity_config_override.[redacted-key]")).toBe(true);
    expect(JSON.stringify(strict.findings)).not.toContain(keySecret);
    expect(JSON.stringify(strict.findings)).not.toContain(nestedKeySecret);
    expect(JSON.stringify(strict.findings)).not.toContain(nullValKeySecret);
    expect(formatSecretFindings(strict.findings)).not.toContain(keySecret);
    expect(formatSecretFindings(strict.findings)).not.toContain(nestedKeySecret);
    expect(formatSecretFindings(strict.findings)).not.toContain(nullValKeySecret);

    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.blocked).toBe(false);
    expect(daemon.status).toBe("incomplete_secret_blocked");
    const daemonAgent = daemon.collection.agent as unknown as Record<string, unknown>;
    expect(keySecret in daemonAgent).toBe(false);
    expect(nullValKeySecret in daemonAgent).toBe(false);
    expect("identity_config_override" in daemonAgent).toBe(false);
    expect(JSON.stringify(daemon)).not.toContain(keySecret);
    expect(JSON.stringify(daemon)).not.toContain(nestedKeySecret);
    expect(JSON.stringify(daemon)).not.toContain(nullValKeySecret);
  });

  it("P2-2: scans candidate runtime_path, bundle_path, skill_name, and collection.unrestorable[]", () => {
    const enc = new TextEncoder();
    const s1 = ["ghp_", "9876543210abcdefghijklmnopqrstuvwxyz"].join("");
    const s2 = ["sk-proj-", "ZyXwVuTsRqPoNmLkJiHgFeDcBa987654"].join("");
    const s3 = ["xoxb-", "123456789012-123456789012-aBcDeFgHiJkLmNoP"].join("");
    const s4 = ["AKIA", "Z9K8M7N6P5Q4R3S2"].join("");

    const col: CollectionResult = {
      source: { runtime: "openclaw" },
      agent: { name: "ops", display_name: "Ops" },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: `notes/${s1}.md`,
          slot: "instructions",
          bytes: enc.encode("Safe."),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: `workspace/${s2}/SOUL.md`,
          runtime_path: "SOUL.md",
          slot: "persona",
          bytes: enc.encode("Safe."),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/skills/helper/SKILL.md",
          runtime_path: "skills/helper/SKILL.md",
          slot: "skill",
          skill_name: `skill-${s3}`,
          bytes: enc.encode("# Helper Skill\nSafe."),
          executable: false,
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [
        {
          category: "webhook",
          summary: `Manual restore needed with token ${s4}`,
        },
      ],
    };

    const strict = scanCollection(col, { mode: "strict" });
    expect(strict.blocked).toBe(true);
    expect(strict.status).toBe("incomplete_secret_blocked");
    expect(strict.collection.candidates).toHaveLength(0);
    expect(strict.findings.some((f) => f.path === "manifest:candidates[0].runtime_path")).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:candidates[1].bundle_path")).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:candidates[2].skill_name")).toBe(true);
    expect(strict.findings.some((f) => f.path === "manifest:unrestorable[0].summary")).toBe(true);

    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.blocked).toBe(false);
    expect(daemon.status).toBe("incomplete_secret_blocked");
    expect(daemon.collection.candidates.map((c) => c.runtime_path)).toEqual(["skills/helper/SKILL.md"]);
    expect(daemon.collection.candidates[0]!.skill_name).toBeNull();
    expect(daemon.collection.unrestorable[0]!.summary).toBe("[REDACTED]");

    const serialized = JSON.stringify(daemon);
    for (const secret of [s1, s2, s3, s4]) {
      expect(serialized).not.toContain(secret);
      expect(JSON.stringify(strict.findings)).not.toContain(secret);
    }
  });

  it("P2-3: handles K8s indented --- in block scalars, key named 'data', quoted keys, - kind: Secret, JSON List, and flow maps", () => {
    const k8sYamlCases = [
      "apiVersion: v1",
      "kind: Secret",
      "metadata:",
      "  name: edge-secret",
      "  ownerReferences:",
      "    - apiVersion: apps/v1",
      "      kind: Deployment",
      "stringData:",
      "  notes: |",
      "    ---",
      "    IndentedSeparatorSecret!99",
      '  "api_key": "QuotedKeySecret!88"',
      "data:",
      `  data: ${Buffer.from("literal-data-key-secret-77").toString("base64")}`,
      "---",
      "apiVersion: v1",
      "kind: List",
      "items:",
      "  - kind: Secret",
      "    stringData:",
      "      seq_pass: SeqItemSecret!66",
      "  - kind: ConfigMap",
      "    data:",
      "      safe_cfg: ConfigMapShouldNotFlag12345",
    ].join("\n");

    const yamlFindings = scanTextForSecrets("k8s/edges.yaml", k8sYamlCases);
    expect(yamlFindings.filter((f) => f.rule_id === "kubernetes-secret")).toHaveLength(4);
    expect(JSON.stringify(yamlFindings)).not.toContain("IndentedSeparatorSecret!99");
    expect(JSON.stringify(yamlFindings)).not.toContain("QuotedKeySecret!88");
    expect(JSON.stringify(yamlFindings)).not.toContain("SeqItemSecret!66");

    const jsonList = JSON.stringify(
      {
        apiVersion: "v1",
        kind: "List",
        items: [
          {
            kind: "ConfigMap",
            data: { safe_cfg: "ConfigMapJsonShouldNotFlag123" },
          },
          {
            kind: "Secret",
            stringData: { db_pass: "JsonListSecret!55" },
          },
        ],
      },
      null,
      2,
    );
    const jsonFindings = scanTextForSecrets("k8s/list.json", jsonList);
    expect(jsonFindings.filter((f) => f.rule_id === "kubernetes-secret")).toHaveLength(1);
    expect(JSON.stringify(jsonFindings)).not.toContain("JsonListSecret!55");

    const flowMapSingle = '{ kind: Secret, data: { api_key: "FlowMapSecretSingle!44" } }';
    const flowMapMulti = [
      "{",
      "  kind: Secret,",
      "  stringData: {",
      '    "token": "FlowMapSecretMulti!33"',
      "  }",
      "}",
    ].join("\n");
    expect(scanTextForSecrets("flow1.yaml", flowMapSingle).some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(scanTextForSecrets("flow2.yaml", flowMapMulti).some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
  });

  it("P2-4 & P2-5: flags passwords with '(' and lowercase-hex webhooks while ignoring JS template literals and dynamic env reads", () => {
    const rawPw = "Xk9(mQ2v7pL4!";
    const pwFindings = scanTextForSecrets(".env.bak", `DB_PASSWORD=${rawPw}`);
    expect(pwFindings.some((f) => f.rule_id === "generic-secret-assignment")).toBe(true);
    expect(JSON.stringify(pwFindings)).not.toContain(rawPw);

    const hexHook = "https://api.example.com/webhooks/9f8e7d6c5b4a39281716253443526170";
    const hookFindings = scanTextForSecrets("hooks.txt", hexHook);
    expect(hookFindings.some((f) => f.rule_id === "webhook-secret-url")).toBe(true);
    expect(JSON.stringify(hookFindings)).not.toContain(hexHook);

    const safeRepoSnippets = [
      'const token = `ek_sess_${randomBytes(24).toString("hex")}`;',
      'const token = `ek_mach_${randomBytes(24).toString("hex")}`;',
      "const secret = process.env[trimmedName]?.trim();",
      "// Reject TypeScript/code type annotations like `privateKey: Uint8ArrayBuffer;`",
    ];
    for (const snippet of safeRepoSnippets) {
      expect(scanTextForSecrets("src/index.ts", snippet), `Expected 0 findings for: ${snippet}`).toEqual([]);
    }
  });

  it("P1-B (round 2): avoids quadratic flow-map/fn-call paths and stack overflow on nested items (< 500 ms on 256 KB)", () => {
    const k8sHeader = "apiVersion: v1\nkind: Secret\nmetadata:\n  name: perf\n";
    const braces64kb = k8sHeader + "{\n".repeat(32_768);
    const braces256kb = k8sHeader + "{\n".repeat(131_072);

    const { cpuMs: cpuMs64 } = measureCpu(() => scanTextForSecrets("perf-64kb.yaml", braces64kb));
    expect(cpuMs64, `64KB Secret + { lines took ${cpuMs64.toFixed(1)} ms CPU`).toBeLessThan(150);

    const { cpuMs: cpuMs256 } = measureCpu(() => scanTextForSecrets("perf-256kb.yaml", braces256kb));
    expect(cpuMs256, `256KB Secret + { lines took ${cpuMs256.toFixed(1)} ms CPU`).toBeLessThan(500);

    const fnPayload256kb = "secret=abcdefghijkl(x ".repeat(12_800);
    expect(fnPayload256kb.length).toBeGreaterThanOrEqual(256_000);
    const { cpuMs: cpuMsFn } = measureCpu(() => scanTextForSecrets("perf-fn.txt", fnPayload256kb));
    expect(cpuMsFn, `256KB secret=abcdefghijkl(x took ${cpuMsFn.toFixed(1)} ms CPU`).toBeLessThan(500);

    const nestDepth = Math.floor(64_000 / "{items: [{items: [".length);
    const nested64kb = "{items: [{items: [".repeat(nestDepth) + 'kind: "Secret"';
    expect(nested64kb.length).toBeGreaterThanOrEqual(64_000);
    let cpuMsNested = Infinity;
    expect(() => {
      cpuMsNested = measureCpu(() => scanTextForSecrets("perf-nested.yaml", nested64kb)).cpuMs;
    }).not.toThrow();
    expect(cpuMsNested, `64KB nested {items: [{items: [ took ${cpuMsNested.toFixed(1)} ms CPU`).toBeLessThan(150);

    const balancedDeep = "{items: [".repeat(200) + '{kind: "Secret"}' + "]}".repeat(200);
    expect(() => scanTextForSecrets("perf-balanced-nested.yaml", balancedDeep)).not.toThrow();
  });

  it("P2-1 (round 2): flags export API_KEY=...; assignments while still exempting TS colon type annotations", () => {
    const exportedSecret = "export API_KEY=Kx7PqWzRtYbNmLkJhGf9Ds;";
    const findings = scanTextForSecrets(".env.sh", exportedSecret);
    expect(findings.some((f) => f.rule_id === "generic-secret-assignment")).toBe(true);
    expect(JSON.stringify(findings)).not.toContain("Kx7PqWzRtYbNmLkJhGf9Ds");

    expect(scanTextForSecrets("types.ts", "privateKey: Uint8ArrayBuffer;")).toEqual([]);
    expect(scanTextForSecrets("types.ts", "apiKey: CustomTokenInterface;")).toEqual([]);
  });

  it("P2-2: Helm and YAML comment apostrophes do not swallow Kubernetes Secret blocks", () => {
    const helmManifest = [
      "{{/* Don't edit */}}",
      "apiVersion: v1",
      "kind: Secret",
      "metadata:",
      "  name: helm-secret",
      "stringData:",
      '  api_key: "HelmCommentSecretValue!99"',
      "{{/* That's all */}}",
    ].join("\n");

    const helmFindings = scanTextForSecrets("templates/secret.yaml", helmManifest);
    expect(helmFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(helmFindings)).not.toContain("HelmCommentSecretValue!99");

    const flowWithComments = [
      "{",
      "  # Don't edit",
      "  kind: Secret,",
      '  stringData: { token: "FlowCommentSecretValue!88" }',
      "  # That's all",
      "}",
    ].join("\n");
    const flowFindings = scanTextForSecrets("flow-comments.yaml", flowWithComments);
    expect(flowFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(flowFindings)).not.toContain("FlowCommentSecretValue!88");
  });

  it("P2-4 (round 2): two distinct OpenSSH ed25519 keys with identical first base64 line produce distinct match_hash values", () => {
    const sharedFirstLine = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW";
    const key1 = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      sharedFirstLine,
      "QyNTUxOQAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA111111111111",
      "-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const key2 = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      sharedFirstLine,
      "QyNTUxOQAAACBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB222222222222",
      "-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");

    const f1 = scanTextForSecrets("id_ed25519_a", key1).filter((f) => f.rule_id === "private-key-pem");
    const f2 = scanTextForSecrets("id_ed25519_b", key2).filter((f) => f.rule_id === "private-key-pem");
    expect(f1).toHaveLength(1);
    expect(f2).toHaveLength(1);
    expect(f1[0]!.match_hash).not.toBe(f2[0]!.match_hash);
  });

  it("round 3: handles >200-line kubectl JSON in MEMORY.md, >16KB secrets, flow secret after stray {, bounded template regex, and 9000-key JSON", () => {
    // 1. 14-secret (>206-line) `kubectl get secrets -o json` Markdown block inside MEMORY.md (with apostrophe in prose)
    const items = Array.from({ length: 14 }, (_, i) => ({
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: `svc-secret-${i + 1}`,
        namespace: "prod",
        resourceVersion: String(10000 + i),
        uid: `00000000-0000-0000-0000-${String(i + 1).padStart(12, "0")}`,
        labels: { app: `svc-${i + 1}` },
      },
      type: "Opaque",
      data: {
        [`api_key_${i + 1}`]: Buffer.from(`kubectl-json-secret-value-${i + 1}-x9Q!`).toString("base64"),
      },
    }));
    const kubectlJson = JSON.stringify({ apiVersion: "v1", kind: "List", items }, null, 2);
    expect(kubectlJson.split("\n").length).toBeGreaterThanOrEqual(206);
    const memoryMd = [
      "# Cluster Notes",
      "Here's the kubectl get secrets -o json dump from debugging:",
      "```json",
      kubectlJson,
      "```",
    ].join("\n");
    expect(memoryMd.split("\n").length).toBeGreaterThan(200);
    const memFindings = scanTextForSecrets("MEMORY.md", memoryMd);
    const k8sMemFindings = memFindings.filter((f) => f.rule_id === "kubernetes-secret");
    expect(k8sMemFindings).toHaveLength(14);

    // 2. Single Secret with > 16 KB value (both flow-style YAML and JSON inside Markdown)
    const largeSecretVal = "BigK8sSecretValue_" + "A9xQ2mP7vL4kR8nT".repeat(1200);
    expect(largeSecretVal.length).toBeGreaterThan(16_384);
    const largeFlowSecret = `{ kind: Secret, stringData: { big_token: "${largeSecretVal}" } }`;
    const largeFlowFindings = scanTextForSecrets("flow-large.yaml", largeFlowSecret);
    expect(largeFlowFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(largeFlowFindings)).not.toContain(largeSecretVal);

    const largeMdJsonSecret = `# Note\n\`\`\`json\n${JSON.stringify({
      apiVersion: "v1",
      kind: "Secret",
      stringData: { big_token: largeSecretVal },
    })}\n\`\`\``;
    const largeMdFindings = scanTextForSecrets("MEMORY.md", largeMdJsonSecret);
    expect(largeMdFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);

    // 3. Valid flow-style Secret immediately after a stray unclosed `{`, plus Helm comment apostrophe inside flow map
    const strayThenFlow = [
      "{",
      '{ {{/* Don\'t edit */}} kind: Secret, data: { api_key: "AfterStrayBraceSecret!77" } }',
    ].join("\n");
    const strayFindings = scanTextForSecrets("stray-flow.yaml", strayThenFlow);
    expect(strayFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(strayFindings)).not.toContain("AfterStrayBraceSecret!77");

    // 4. 256 KB of repeated `secret=${ ` and `secret={{ ` complete in < 500 ms each
    const dollarPayload256kb = "secret=${ ".repeat(26_000);
    expect(dollarPayload256kb.length).toBeGreaterThanOrEqual(256_000);
    const { result: dollarFindings, cpuMs: cpuMsDollar } = measureCpu(() =>
      scanTextForSecrets("perf-dollar.txt", dollarPayload256kb),
    );
    expect(dollarFindings).toEqual([]);
    expect(cpuMsDollar, `256KB secret=\${ took ${cpuMsDollar.toFixed(1)} ms CPU`).toBeLessThan(500);

    const helmPayload256kb = "secret={{ ".repeat(26_000);
    expect(helmPayload256kb.length).toBeGreaterThanOrEqual(256_000);
    const { result: helmFindings, cpuMs: cpuMsHelm } = measureCpu(() =>
      scanTextForSecrets("perf-helm.txt", helmPayload256kb),
    );
    expect(helmFindings).toEqual([]);
    expect(cpuMsHelm, `256KB secret={{ took ${cpuMsHelm.toFixed(1)} ms CPU`).toBeLessThan(500);

    // 5. Large JSON Secret with 9,000 keys completes in < 500 ms and finds all 9,000 secrets
    const bigData: Record<string, string> = {};
    for (let i = 0; i < 9_000; i++) {
      bigData[`key_${i}`] = `c2VjcmV0X3ZhbHVlXw_${String(i).padStart(5, "0")}`;
    }
    const largeJsonSecret = JSON.stringify(
      { apiVersion: "v1", kind: "Secret", metadata: { name: "huge" }, data: bigData },
      null,
      2,
    );
    const { result: bigJsonFindings, cpuMs: cpuMsBigJson } = measureCpu(() =>
      scanTextForSecrets("huge-secret.json", largeJsonSecret),
    );
    expect(bigJsonFindings.filter((f) => f.rule_id === "kubernetes-secret")).toHaveLength(9_000);
    expect(cpuMsBigJson, `9000-key JSON Secret took ${cpuMsBigJson.toFixed(1)} ms CPU`).toBeLessThan(500);
  });

  it("round 5: eliminates quadratic per-region work, detects nested/wrapped Secrets, and resets stray prose quotes at EOL", () => {
    // 1. 64 KB and 256 KB of `{a:Secret}` repeated on one line (< 250 ms)
    const aSecret64kb = "{a:Secret}".repeat(6_400);
    expect(aSecret64kb.length).toBe(64_000);
    const { result: aSecret64Findings, cpuMs: cpuMs64 } = measureCpu(() =>
      scanTextForSecrets("perf-a-secret-64kb.txt", aSecret64kb),
    );
    expect(aSecret64Findings).toEqual([]);
    expect(cpuMs64, `64KB {a:Secret} took ${cpuMs64.toFixed(1)} ms CPU`).toBeLessThan(250);

    const aSecret256kb = "{a:Secret}".repeat(25_600);
    expect(aSecret256kb.length).toBe(256_000);
    const { result: aSecret256Findings, cpuMs: cpuMs256 } = measureCpu(() =>
      scanTextForSecrets("perf-a-secret-256kb.txt", aSecret256kb),
    );
    expect(aSecret256Findings).toEqual([]);
    expect(cpuMs256, `256KB {a:Secret} took ${cpuMs256.toFixed(1)} ms CPU`).toBeLessThan(250);

    // 2. 256 KB of 128 KB spaces + `{}` repeated + `Secret` on one line (< 250 ms)
    const spacesAndBraces256kb = " ".repeat(128_000) + "{}".repeat(64_000) + "Secret";
    expect(spacesAndBraces256kb.length).toBeGreaterThanOrEqual(256_000);
    const { result: spacesFindings, cpuMs: cpuMsSpaces } = measureCpu(() =>
      scanTextForSecrets("perf-spaces-braces.txt", spacesAndBraces256kb),
    );
    expect(spacesFindings).toEqual([]);
    expect(cpuMsSpaces, `256KB spaces + {} + Secret took ${cpuMsSpaces.toFixed(1)} ms CPU`).toBeLessThan(250);

    // 3. 256 KB and 512 KB minified JSON array of real Secrets in Markdown (< 500 ms, all Secrets found)
    const makeMinifiedMdSecrets = (targetBytes: number) => {
      const secrets: Array<Record<string, unknown>> = [];
      let approxLen = 0;
      let idx = 0;
      while (approxLen < targetBytes) {
        const val = Buffer.from(`minified-secret-val-${idx}-XyZ987`).toString("base64");
        const entry = {
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: `sec-${idx}` },
          data: { [`k_${idx}`]: val },
        };
        secrets.push(entry);
        approxLen += JSON.stringify(entry).length + 1;
        idx++;
      }
      return {
        md: `# Dump\n\`\`\`json\n${JSON.stringify(secrets)}\n\`\`\``,
        count: secrets.length,
      };
    };

    const md256 = makeMinifiedMdSecrets(256_000);
    expect(md256.md.length).toBeGreaterThanOrEqual(256_000);
    const { result: md256Findings, cpuMs: cpuMsMd256 } = measureCpu(() =>
      scanTextForSecrets("dump-256.md", md256.md),
    );
    expect(md256Findings.filter((f) => f.rule_id === "kubernetes-secret")).toHaveLength(md256.count);
    expect(cpuMsMd256, `256KB minified JSON Secrets in MD took ${cpuMsMd256.toFixed(1)} ms CPU`).toBeLessThan(500);

    const md512 = makeMinifiedMdSecrets(512_000);
    expect(md512.md.length).toBeGreaterThanOrEqual(512_000);
    const { result: md512Findings, cpuMs: cpuMsMd512 } = measureCpu(() =>
      scanTextForSecrets("dump-512.md", md512.md),
    );
    expect(md512Findings.filter((f) => f.rule_id === "kubernetes-secret")).toHaveLength(md512.count);
    expect(cpuMsMd512, `512KB minified JSON Secrets in MD took ${cpuMsMd512.toFixed(1)} ms CPU`).toBeLessThan(500);

    // 4. Wrapped Secrets:
    // 4a. Pure JSON & Markdown JSON `{"status":200,"body":{"kind":"Secret",...}}`
    const wrappedJsonSecret = "WrappedJsonBodySecret!88";
    const pureWrappedJson = JSON.stringify({
      status: 200,
      body: {
        apiVersion: "v1",
        kind: "Secret",
        stringData: { token: wrappedJsonSecret },
      },
    });
    const pureWrappedFindings = scanTextForSecrets("response.json", pureWrappedJson);
    expect(pureWrappedFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(pureWrappedFindings)).not.toContain(wrappedJsonSecret);

    const mdWrappedJson = `# Response\n\`\`\`json\n${pureWrappedJson}\n\`\`\``;
    const mdWrappedFindings = scanTextForSecrets("NOTES.md", mdWrappedJson);
    expect(mdWrappedFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(mdWrappedFindings)).not.toContain(wrappedJsonSecret);

    // 4b. YAML flow map `{ status: 200, body: { kind: Secret, ... } }`
    const wrappedFlowSecret = "WrappedFlowBodySecret!77";
    const wrappedFlow = `{ status: 200, body: { kind: Secret, stringData: { token: "${wrappedFlowSecret}" } } }`;
    const wrappedFlowFindings = scanTextForSecrets("flow-wrapped.yaml", wrappedFlow);
    expect(wrappedFlowFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(wrappedFlowFindings)).not.toContain(wrappedFlowSecret);

    // 4c. `function f() { return {"kind":"Secret",...}; }`
    const fnJsonSecret = "FunctionReturnJsonSecret!66";
    const fnJsonCode = `function f() { return {"kind":"Secret","stringData":{"api_key":"${fnJsonSecret}"}}; }`;
    const fnJsonFindings = scanTextForSecrets("handler.ts", fnJsonCode);
    expect(fnJsonFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(fnJsonFindings)).not.toContain(fnJsonSecret);

    // 4d. Prose `{ ... }` wrapping a flow Secret
    const proseWrappedSecret = "ProseWrappedFlowSecret!55";
    const proseWrapped = `{ here is a note about Secret manifests: { kind: Secret, stringData: { key: "${proseWrappedSecret}" } } }`;
    const proseWrappedFindings = scanTextForSecrets("notes.md", proseWrapped);
    expect(proseWrappedFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(proseWrappedFindings)).not.toContain(proseWrappedSecret);

    // 4e. Block-YAML Secret inside a shell heredoc inside a `{ ... }` function (both brace-at-col-0 and fn() {)
    const heredocSecret = "HeredocInsideBraceSecret!44";
    const heredocScript = [
      "{",
      "  cat <<'EOF'",
      "apiVersion: v1",
      "kind: Secret",
      "metadata:",
      "  name: heredoc-sec",
      "stringData:",
      `  api_key: "${heredocSecret}"`,
      "EOF",
      "}",
    ].join("\n");
    const heredocFindings = scanTextForSecrets("deploy.sh", heredocScript);
    expect(heredocFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(heredocFindings)).not.toContain(heredocSecret);

    // 5. Stray prose `"` (`Use { on a 5" screen.`) followed by a flow Secret
    const afterInchSecret = "AfterInchQuoteFlowSecret!33";
    const inchThenFlow = [
      'Use { on a 5" screen.',
      `{ kind: Secret, stringData: { api_key: "${afterInchSecret}" } }`,
    ].join("\n");
    const inchFindings = scanTextForSecrets("guide.md", inchThenFlow);
    expect(inchFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(inchFindings)).not.toContain(afterInchSecret);
  });

  it("eliminates closed nested-region quadratic slowdown and detects 40-deep wrapped Secrets", () => {
    // 1. 128 KB `{x {x ... Secret }}`
    const n1 = Math.ceil(128_000 / 4);
    const nestedX128kb = "{x ".repeat(n1) + "Secret" + "}".repeat(n1);
    expect(nestedX128kb.length).toBeGreaterThanOrEqual(128_000);
    const { result: nestedXFindings, cpuMs: cpuMs1 } = measureCpu(() =>
      scanTextForSecrets("nested-x-128kb.txt", nestedX128kb),
    );
    expect(nestedXFindings).toEqual([]);
    expect(cpuMs1, `128KB {x ... Secret} took ${cpuMs1.toFixed(1)} ms CPU`).toBeLessThan(500);

    // 2. 64 KB `{a:{a:...Secret, x}, x}`
    const n2 = Math.ceil(64_000 / 6);
    const nestedA64kb = "{a:".repeat(n2) + "Secret" + ", x}".repeat(n2);
    expect(nestedA64kb.length).toBeGreaterThanOrEqual(64_000);
    const { result: nestedAFindings, cpuMs: cpuMs2 } = measureCpu(() =>
      scanTextForSecrets("nested-a-64kb.yaml", nestedA64kb),
    );
    expect(nestedAFindings).toEqual([]);
    expect(cpuMs2, `64KB {a:{a:...Secret, x}, x} took ${cpuMs2.toFixed(1)} ms CPU`).toBeLessThan(500);

    // 3. 36 KB nested `if(a){` around `useSecret()`
    const n3 = Math.ceil(36_000 / 7);
    const nestedIf36kb = "if(a){".repeat(n3) + "useSecret();" + "}".repeat(n3);
    expect(nestedIf36kb.length).toBeGreaterThanOrEqual(36_000);
    const { result: nestedIfFindings, cpuMs: cpuMs3 } = measureCpu(() =>
      scanTextForSecrets("nested-if-36kb.ts", nestedIf36kb),
    );
    expect(nestedIfFindings).toEqual([]);
    expect(cpuMs3, `36KB nested if(a){ useSecret() took ${cpuMs3.toFixed(1)} ms CPU`).toBeLessThan(500);

    // 4. 64 KB nested `{kind:Secret, x:...}` (with and without inner real Secret)
    const n4 = Math.ceil(64_000 / "{kind:Secret, x:".length);
    const nestedKind64kb = "{kind:Secret, x:".repeat(n4) + "}".repeat(n4);
    expect(nestedKind64kb.length).toBeGreaterThanOrEqual(64_000);
    const { result: nestedKindFindings, cpuMs: cpuMs4 } = measureCpu(() =>
      scanTextForSecrets("nested-kind-64kb.yaml", nestedKind64kb),
    );
    expect(nestedKindFindings).toEqual([]);
    expect(cpuMs4, `64KB nested {kind:Secret, x: took ${cpuMs4.toFixed(1)} ms CPU`).toBeLessThan(500);

    const leafFlowSecret = "DeepNestedLeafSecret!99";
    const nestedKindWithLeaf =
      "{kind:Secret, x:".repeat(2_000) +
      `{kind: Secret, stringData: {tok: "${leafFlowSecret}"}}` +
      "}".repeat(2_000);
    const leafFindings = scanTextForSecrets("nested-kind-leaf.yaml", nestedKindWithLeaf);
    expect(leafFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(leafFindings)).not.toContain(leafFlowSecret);

    // 5. Real JSON Secret nested inside 40 wrapper objects (pure JSON & Markdown)
    const deepSecretVal = "Deep40LevelJsonSecret!77";
    const deepSecretB64 = Buffer.from(deepSecretVal).toString("base64");
    const deepJson = '{"w":'.repeat(40) + JSON.stringify({ kind: "Secret", data: { tok: deepSecretB64 } }) + "}".repeat(40);
    const deepJsonFindings = scanTextForSecrets("deep40.json", deepJson);
    expect(deepJsonFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(deepJsonFindings)).not.toContain(deepSecretB64);

    const deepMdFindings = scanTextForSecrets("deep40.md", `# Dump\n\`\`\`json\n${deepJson}\n\`\`\``);
    expect(deepMdFindings.some((f) => f.rule_id === "kubernetes-secret")).toBe(true);
    expect(JSON.stringify(deepMdFindings)).not.toContain(deepSecretB64);
  });

  it("detects expanded provider prefixes (Class 1) while suppressing placeholders and benign identifiers", () => {
    const positives: Array<[string, string, string]> = [
      ["langsmith-pt", "lsv2_" + "pt_" + "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4", "langsmith-api-key"],
      ["langsmith-sk", "lsv2_" + "sk_" + "0123456789abcdef0123456789abcdef", "langsmith-api-key"],
      ["vault-hvs", "hvs." + "CAESIJ9xK2mP7vL4nQ8wR3tY6uB1cD5e", "hashicorp-vault-token"],
      ["vault-hvb", "hvb." + "AAAAAQJ9xK2mP7vL4nQ8wR3tY6uB1cD5", "hashicorp-vault-token"],
      ["vault-legacy", "s." + "A1b2C3d4E5f6G7h8I9j0K1l2", "hashicorp-vault-token"],
      ["planetscale-tkn", "pscale_" + "tkn_" + "9xK2mP7vL4nQ8wR3tY6uB1cD", "planetscale-token"],
      ["planetscale-pw", "pscale_" + "pw_" + "mP7vL4nQ8wR3tY6uB1cD5eF9x", "planetscale-token"],
      ["planetscale-oauth", "pscale_" + "oauth_" + "L4nQ8wR3tY6uB1cD5eF9xK2m", "planetscale-token"],
      ["doppler-st", "dp.st." + "prd.9xK2mP7vL4nQ8wR3tY6uB1cD", "doppler-token"],
      ["doppler-sa", "dp.sa." + "ci_8wR3tY6uB1cD5eF9xK2mP7v", "doppler-token"],
      ["bitbucket-app", "ATBB" + "9xK2mP7vL4nQ8wR3tY6uB1cD5eF9", "bitbucket-token"],
      ["docker-pat", "dckr_" + "pat_" + "9xK2mP7vL4nQ8wR3tY6uB1cD", "docker-hub-pat"],
      ["crates-io", "cio" + "9xK2mP7vL4nQ8wR3tY6uB1cD5eF9xK", "crates-io-token"],
      ["stripe-whsec", "whsec_" + "9xK2mP7vL4nQ8wR3tY6uB1cD5eF", "stripe-webhook-secret"],
      ["resend-key", "re_" + "9xK2mP7v_L4nQ8wR3tY6uB1cD5eF9", "resend-api-key"],
      [
        "age-secret",
        "AGE-SECRET-KEY-1" + "QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LQPZRY9X8GF2TVDW0S3JN54KHCE",
        "age-secret-key",
      ],
    ];

    for (const [label, secret, expectedRule] of positives) {
      const findings = scanTextForSecrets(`${label}.txt`, `TOKEN=${secret}`);
      expect(findings.some((f) => f.rule_id === expectedRule), `expected ${expectedRule} for ${label}`).toBe(true);
      expect(JSON.stringify(findings)).not.toContain(secret);
    }

    const negatives = [
      "age1" + "qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce",
      "const res = s.getAuthenticationService();",
      "const token = s.someTwentyFourCharMethod();",
      "def re_authenticate_user_session(): pass",
      "class ReAuthenticationHandlerService: pass",
      "pscale_tkn_" + "x".repeat(24),
      "whsec_" + "0".repeat(24),
      "dp.st." + "a".repeat(24),
      "dckr_pat_" + "x".repeat(24),
    ];
    for (const line of negatives) {
      expect(scanTextForSecrets("negatives.ts", line), `unexpected finding for: ${line}`).toEqual([]);
    }
  });

  it("detects inline CLI secret flags & sshpass (Class 2) while excluding env/template refs and placeholders", () => {
    const cliPositives = [
      'mycli --token "tok_live_9f8e7d6c5b4a3928"',
      "mycli --service-token='svc_8wR3tY6uB1cD5eF9'",
      "mycli --api-key=ak_prod_9xK2mP7vL4nQ8wR3",
      "mycli --apikey Ak9mP2xQ7vL4nZ8wR3",
      'mycli --password "P@ssw0rd!2026prod"',
      "mycli --passwd=M8x#K2pQ9vL4nZ7w",
      "mycli --secret 'sec_prod_A9b8C7d6E5f4'",
      "sshpass -p 'SshP@ss99!prod' ssh root@10.0.0.1",
      "sshpass -pSshP@ss99!prod ssh root@10.0.0.1",
      'sshpass -P "Password:" -p "M8x#K2pQ9vL4nZ" scp a b:/tmp',
    ];
    for (const cmd of cliPositives) {
      const findings = scanTextForSecrets("deploy.sh", cmd);
      expect(findings.some((f) => f.rule_id === "cli-flag-secret"), `expected cli-flag-secret for ${cmd}`).toBe(true);
    }

    const cliNegatives = [
      "mycli --token $API_TOKEN",
      'mycli --token "${API_TOKEN}"',
      "mycli --token=%API_TOKEN%",
      'mycli --password "$(cat /run/secrets/db_pw)"',
      "mycli --api-key $(vault kv get -field=key secret/app)",
      "mycli --secret <your-secret-here>",
      "mycli --token={{secrets.API_TOKEN}}",
      "mycli --token --verbose",
      "mycli --password changeme1234",
      "mycli --token=placeholder_token_value",
      "mycli --api-key=example_api_key_value",
      "mycli --secret=dummy_secret_value",
      "mycli --token test_token_12345678",
      "mycli --token=xxxxxxxxxxxxxxxxxxxx",
      "mycli --password-file /run/secrets/db_password",
      "mycli --max-tokens 4096",
      "mycli --secret-name prod-api-secret",
      "sshpass -p $SSH_PASS ssh root@10.0.0.1",
      "sshpass -p%SSH_PASS% ssh root@10.0.0.1",
      'sshpass -p "$(pass show prod/ssh)" ssh root@10.0.0.1',
    ];
    for (const cmd of cliNegatives) {
      expect(scanTextForSecrets("safe.sh", cmd), `unexpected finding for: ${cmd}`).toEqual([]);
    }
  });

  it("detects Azure Storage AccountKey, Azure SAS URLs, and broader auth URLs with @ in username (Class 3)", () => {
    const acctKey = "K9mP2xQ7vL4nZ8wR3tY6uB1cD5eF9xK2mP7vL4nQ8wR3tY6uB1cD5eF==";
    const connYaml = `azure:\n  conn: "DefaultEndpointsProtocol=https;AccountName=prod;AccountKey=${acctKey};EndpointSuffix=core.windows.net"`;
    const connFindings = scanTextForSecrets("config.yaml", connYaml);
    expect(connFindings.some((f) => f.rule_id === "azure-storage-account-key")).toBe(true);
    expect(JSON.stringify(connFindings)).not.toContain(acctKey);

    const sasSig = "aB3dEf9%2B12xY7zQ4%2FpL8mN0%3D";
    const sasUrl = `https://myacct.blob.core.windows.net/backups/db.tar.gz?sv=2022-11-02&ss=b&srt=o&sp=r&se=2027-01-01T00:00:00Z&sig=${sasSig}`;
    const sasFindings = scanTextForSecrets("notes.md", sasUrl);
    expect(sasFindings.some((f) => f.rule_id === "azure-sas-url")).toBe(true);
    expect(JSON.stringify(sasFindings)).not.toContain(sasSig);

    const sasBatchReversed = `https://myacct.blob.core.windows.net/c/b?sig=${sasSig}%%3D&sv=2023-11-03`;
    expect(scanTextForSecrets("script.bat", sasBatchReversed).some((f) => f.rule_id === "azure-sas-url")).toBe(true);

    const authUrls: Array<[string, string]> = [
      ["smtps://alerts@example.dev:SecretPass123!@smtp.example.dev:465", "url-embedded-credentials"],
      ["smtp://mailer@corp.io:SmtpP@ss99!@mail.corp.io:587", "url-embedded-credentials"],
      ["sqlserver://sa:SqlP@ssw0rd!99@db.internal:1433;database=prod", "database-url-with-password"],
      ["mssql://svc_etl:MssqlPass!2026@sql.internal:1433/dw", "database-url-with-password"],
      ["imaps://inbox@example.org:ImapS3cr3t!@imap.example.org:993", "url-embedded-credentials"],
      ["pop3s://mail@example.org:Pop3S3cr3t!@pop.example.org:995", "url-embedded-credentials"],
      ["ftps://deploy:FtpPass!2026@files.internal:21", "url-embedded-credentials"],
      ["sftp://sync_bot:SftpPass!2026@sftp.internal:22", "url-embedded-credentials"],
      ["ldaps://cn=admin:LdapS3cr3t!@ldap.internal:636", "url-embedded-credentials"],
      ["nats://worker:NatsPass!2026@nats.internal:4222", "database-url-with-password"],
      ["clickhouse://default:ChPass!2026@ch.internal:9440/logs", "database-url-with-password"],
      ["neo4j+s://neo4j:NeoPass!2026@graph.internal:7687", "database-url-with-password"],
      ["bolt://neo4j:BoltPass!2026@graph.internal:7687", "database-url-with-password"],
    ];
    for (const [uri, expectedRule] of authUrls) {
      const f = scanTextForSecrets("uris.txt", uri);
      expect(f.some((x) => x.rule_id === expectedRule), `expected ${expectedRule} for ${uri}`).toBe(true);
    }

    const safeUrls = [
      "https://example.com/path/user:SecretPass123!@other.dev",
      "smtps://alerts@example.dev:${SMTP_PASS}@smtp.example.dev:465",
      "sqlserver://sa:changeme@db.internal:1433",
      "https://myacct.blob.core.windows.net/c/b?sv=2022-11-02&sig=xxxxxxxxxxxxxxxxxxxxxxxx",
    ];
    for (const uri of safeUrls) {
      expect(scanTextForSecrets("safe-uris.txt", uri), `unexpected finding for: ${uri}`).toEqual([]);
    }
  });

  it("detects .npmrc and htpasswd credentials (Class 4) while ignoring env interpolation and code fields", () => {
    const npmrcPositives = [
      "//registry.npmjs.org/:_password=K9mP2xQ7vL4nZ8wR3tY6u",
      "//pkgs.dev.azure.com/org/_packaging/feed/npm/registry/:_password=" +
        Buffer.from("realProdToken9xK2mP7v").toString("base64"),
      "//registry.npmjs.org/:_auth=" + Buffer.from("deploy:NpmS3cr3t!99").toString("base64"),
      "//registry.npmjs.org/:_authToken=npm_tok_9f8e7d6c5b4a",
    ];
    for (const line of npmrcPositives) {
      expect(scanTextForSecrets(".npmrc", line).length, `expected finding for ${line}`).toBeGreaterThan(0);
    }

    const htpasswdPositives = [
      "alice:$apr1$9f8e7d6c$aBcDeFgHiJkLmNoPqRsTuV1",
      "deploy:$2y$10$9xK2mP7vL4nQ8wR3tY6uB1cD5eF9xK2mP7vL4nQ8wR3tY6uB1cD",
      "ci:$2b$12$8wR3tY6uB1cD5eF9xK2mP7vL4nQ8wR3tY6uB1cD5eF9xK2mP7v",
      "ops:$6$saltsalt$K9mP2xQ7vL4nZ8wR3tY6uB1cD5eF9xK2mP7vL4nQ8wR3tY6u",
      "bot:{SHA}nU4eI71bcnBGqeO0t9tXvY1u5oQ=",
    ];
    for (const line of htpasswdPositives) {
      expect(scanTextForSecrets(".htpasswd", line).some((f) => f.rule_id === "htpasswd-credential")).toBe(true);
    }

    const class4Negatives = [
      "this._password = userInputPassword123;",
      "self._password = os.environ.get('PW')",
      "//registry.npmjs.org/:_password=${NPM_PASSWORD}",
      "//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
      "//registry.npmjs.org/:_password=" + Buffer.from("changeme").toString("base64"),
      "//registry.npmjs.org/:_auth=" + Buffer.from("username:password").toString("base64"),
      "user:$apr1$xxxxxxxx$xxxxxxxxxxxxxxxxxxxxxx",
    ];
    for (const line of class4Negatives) {
      expect(scanTextForSecrets("safe-config.txt", line), `unexpected finding for: ${line}`).toEqual([]);
    }
  });

  it("detects crypto & wallet private keys (Class 5) while ignoring public keys, hashes, and sequential arrays", () => {
    const hex64 = "9f8e7d6c5b4a392817162534435261708f9e0d1c2b3a495867768594a3b2c1d0";
    const hexPositives = [
      `private_key = "0x${hex64}"`,
      `private_key_hex: ${hex64}`,
      `const w = new ethers.Wallet("0x${hex64}");`,
      `const acc = privateKeyToAccount("0x${hex64}");`,
      `nostr signing secret is ${hex64}`,
    ];
    for (const line of hexPositives) {
      expect(
        scanTextForSecrets("wallet.ts", line).some((f) => f.rule_id === "nostr-hex-private-key"),
        `expected hex private key finding for: ${line}`,
      ).toBe(true);
    }

    const hexNegatives = [
      `public_key = "0x${hex64}"`,
      `pubkey: "${hex64}"`,
      `sha256: ${hex64}`,
      `commit = "${hex64}"`,
      `tx_hash: "0x${hex64}"`,
      `block_hash: "0x${hex64}"`,
      `address: "0x${hex64}"`,
      `private_key = "0x${"0".repeat(64)}"`,
    ];
    for (const line of hexNegatives) {
      expect(scanTextForSecrets("safe-hex.ts", line), `unexpected finding for: ${line}`).toEqual([]);
    }

    // Solana 64-byte JSON integer array (deterministic high-entropy bytes vs [0,0,...] & [1..64])
    const solBytes = Array.from({ length: 64 }, (_, i) => ((i * 73 + (i % 2 === 0 ? 19 : 211)) ^ (i * 29)) & 0xff);
    expect(scanTextForSecrets("id.json", JSON.stringify(solBytes)).some((f) => f.rule_id === "solana-keypair")).toBe(
      true,
    );
    expect(
      scanTextForSecrets("id-pretty.json", JSON.stringify(solBytes, null, 2)).some((f) => f.rule_id === "solana-keypair"),
    ).toBe(true);
    expect(scanTextForSecrets("zeros.json", JSON.stringify(Array(64).fill(0)))).toEqual([]);
    expect(scanTextForSecrets("seq.json", JSON.stringify(Array.from({ length: 64 }, (_, i) => i + 1)))).toEqual([]);

    // Bitcoin WIF (valid Base58Check vector + synthetic WIF with context vs unlabelled non-checksum)
    const validWif = "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ";
    expect(scanTextForSecrets("btc.txt", validWif).some((f) => f.rule_id === "bitcoin-wif-key")).toBe(true);
    const syntheticWif = "Kx7aB9cD2eF4gH6jK8mN1pQ3rS5tU7vW9yZ2aB4cD6eF8gH1jK3m";
    expect(
      scanTextForSecrets("btc-ctx.txt", `Bitcoin WIF private key: ${syntheticWif}`).some(
        (f) => f.rule_id === "bitcoin-wif-key",
      ),
    ).toBe(true);
    expect(scanTextForSecrets("random-b58.txt", `id=${syntheticWif}`)).toEqual([]);

    // BIP-39 12, 15, 18, 21, 24 word seed phrases across JSON, YAML, multi-line list, and prose
    const words24 = [
      "abandon", "ability", "able", "about", "above", "absent", "absorb", "abstract",
      "absurd", "abuse", "access", "accident", "account", "accuse", "achieve", "acid",
      "acoustic", "acquire", "across", "act", "action", "actor", "actress", "actual",
    ];
    for (const count of [12, 15, 18, 21, 24]) {
      const phrase = words24.slice(0, count).join(" ");
      expect(
        scanTextForSecrets("seed.json", JSON.stringify({ wallet: { mnemonic: phrase, net: "main" } })).some(
          (f) => f.rule_id === "wallet-seed-phrase",
        ),
        `expected JSON ${count}-word seed finding`,
      ).toBe(true);
      expect(
        scanTextForSecrets("seed.yaml", `recovery_phrase: ${phrase}`).some((f) => f.rule_id === "wallet-seed-phrase"),
        `expected YAML ${count}-word seed finding`,
      ).toBe(true);
      expect(
        scanTextForSecrets("seed.md", `My ${count}-word backup phrase is ${phrase}.`).some(
          (f) => f.rule_id === "wallet-seed-phrase",
        ),
        `expected prose ${count}-word seed finding`,
      ).toBe(true);
    }
    const yamlList12 = ["seed_phrase:", ...words24.slice(0, 12).map((w) => `  - ${w}`)].join("\n");
    expect(scanTextForSecrets("seed-list.yaml", yamlList12).some((f) => f.rule_id === "wallet-seed-phrase")).toBe(true);

    // Safe unlabelled prose & explanatory sentences about seed phrases
    const safeSeedProse = [
      "abandon ability able about above absent absorb abstract absurd abuse access accident",
      "Your recovery phrase should never be stored inside a public cloud repository or shared folder.",
      "A mnemonic phrase is a twelve word backup generated when creating your new wallet.",
    ];
    for (const line of safeSeedProse) {
      expect(scanTextForSecrets("safe-seed.md", line), `unexpected finding for: ${line}`).toEqual([]);
    }
  });

  it("detects natural-language prose passwords & passphrases (Class 6) without flagging conceptual prose", () => {
    const prosePositives = [
      "The passphrase for the backup vault is `K9mP!xQ4vR8wL2zN`",
      "Bob's sudo password on db-prod-01.internal is M8x#K2pQ9vL4nZ",
      "Emergency master password (temporary): Tr0ub4dor&3x9Q",
      "Passphrase for cold storage disk: velvet falcon copper meadow orchid",
    ];
    for (const line of prosePositives) {
      const findings = scanTextForSecrets("MEMORY.md", line);
      expect(findings.some((f) => f.rule_id === "markdown-prose-secret"), `expected finding for: ${line}`).toBe(true);
    }

    const proseNegatives = [
      "Never write your sudo password in MEMORY.md",
      "Rotate the database password every 90 days",
      "The password must be at least 16 characters",
      "Use a strong passphrase for disk encryption",
      "The password for the database is stored in Vault",
      "The password for staging is `<your-password>`",
      "Passphrase for disk encryption: always use a strong random phrase that you can remember.",
      "Password policy: 16-character minimum with 256-bit AES encryption",
    ];
    for (const line of proseNegatives) {
      expect(scanTextForSecrets("USER.md", line), `unexpected finding for: ${line}`).toEqual([]);
    }
  });

  it("detects SDK constructor / positional key literals (Class 7) while skipping hashes and safe expressions", () => {
    const sdkPositives = [
      'const client = algoliasearch("MYAPPID", "7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d"); // admin key',
      'client.setApiKey("K9mP2xQ7vL4nZ8wR3tY6uB1cD5eF9");',
      'const sdk = initClient("org", "9f8e7d6c5b4a39281716253443526170"); # secret key',
    ];
    for (const line of sdkPositives) {
      expect(
        scanTextForSecrets("search.ts", line).some((f) => f.rule_id === "sdk-literal-with-key-context"),
        `expected sdk-literal-with-key-context for: ${line}`,
      ).toBe(true);
    }

    const sdkNegatives = [
      'const h = sha256("7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d"); // api key hash',
      'const client = algoliasearch("MYAPPID", process.env.ALGOLIA_ADMIN_KEY); // admin key',
      'const client = algoliasearch("MYAPPID", "00000000000000000000000000000000"); // admin key',
      'const client = algoliasearch("MYAPPID", "your_algolia_admin_key_here_1234"); // admin key',
    ];
    for (const line of sdkNegatives) {
      expect(scanTextForSecrets("safe-sdk.ts", line), `unexpected finding for: ${line}`).toEqual([]);
    }
  });

  it("suppresses placeholder Authorization: Basic blobs (Class 8) while flagging real Basic credentials", () => {
    const placeholderPairs = [
      "username:password",
      "user:password",
      "user:pass",
      "admin:admin",
      "admin:password",
      "test:test",
      "example:example",
      "foo:bar",
      "client_id:client_secret",
      "api_key:api_secret",
      "your_username:your_password",
      "ops:your_password_here",
      "ops:changeme123",
    ];
    for (const pair of placeholderPairs) {
      const b64 = Buffer.from(pair).toString("base64");
      expect(
        scanTextForSecrets("docs.md", `Authorization: Basic ${b64}`),
        `expected placeholder suppression for ${pair}`,
      ).toEqual([]);
    }

    for (const realPair of [
      "svc_prod:K9mP!xQ4vR8wL2zN",
      "mockingbird:K9mP!xQ4vR8wL2zN",
      "your_username:S3cr3tPass!99",
    ]) {
      const realBasic = Buffer.from(realPair).toString("base64");
      const findings = scanTextForSecrets("curl.sh", `Authorization: Basic ${realBasic}`);
      expect(findings.some((f) => f.rule_id === "basic-auth-header"), `expected finding for ${realPair}`).toBe(true);
      expect(JSON.stringify(findings)).not.toContain(realBasic);
    }
  });

  it("maintains strict O(N) linear-time performance on large adversarial inputs for new scanners", () => {
    const cases: Array<[string, string]> = [
      ["256KB cli flags", "--token $TOKEN ".repeat(17_000)],
      ["256KB auth urls", "smtps://alerts@example.dev/path ".repeat(8_000)],
      ["256KB prose labels", "password for the database is stored ".repeat(7_000)],
      ["256KB solana brackets", "[1,2,3,".repeat(36_000)],
      ["256KB sas params", "sv=2022-11-02&foo=bar ".repeat(12_000)],
    ];
    for (const [label, payload] of cases) {
      const { result: findings, cpuMs } = measureCpu(() => scanTextForSecrets(`${label}.txt`, payload));
      expect(findings).toEqual([]);
      expect(cpuMs, `${label} took ${cpuMs.toFixed(1)} ms CPU`).toBeLessThan(500);
    }
  });

  it("detects Fly.io v1, Terraform Cloud, Blob/Container Azure SAS, underscored LangSmith, labelled BIP-39 phrases, and parenthetical Nostr hex keys", () => {
    // 1. Fly.io v1 API tokens
    const flyPositives = [
      "FlyV1 " + "fm2_9xK2mP7vL4nQ8wR3tY6uB1cD5eF9xK2mP",
      "FlyV1 " + "9xK2mP7vL4nQ8wR3tY6uB1cD5eF9+xK2/mP7-vL4_",
      "fm2_" + "9xK2mP7vL4nQ8wR3tY6uB1cD5eF9xK2mP7vL4",
      "fo1_" + "8wR3tY6uB1cD5eF9xK2mP7vL4nQ8wR3tY6uB1",
    ];
    for (const tok of flyPositives) {
      const f = scanTextForSecrets("fly.env", `FLY_API_TOKEN="${tok}"`);
      expect(f.some((x) => x.rule_id === "fly-api-token"), `expected fly-api-token for ${tok}`).toBe(true);
      expect(JSON.stringify(f)).not.toContain(tok);
    }
    const flyNegatives = [
      "FlyV1 " + "x".repeat(36),
      "fm2_" + "0".repeat(36),
      "fo1_" + "a".repeat(36),
      "fm2_shortToken1234567890",
    ];
    for (const line of flyNegatives) {
      expect(scanTextForSecrets("safe-fly.env", line), `unexpected finding for ${line}`).toEqual([]);
    }

    // 2. Terraform Cloud / Enterprise tokens
    const tfPositives = [
      "aB3dEf9gH1jK2l" + ".atlasv1." + "9xK2mP7vL4nQ8wR3tY6uB1cD5eF9xK2mP7vL4nQ8wR3tY6uB1cD",
      "orgToken1234567890abcdef12345678" + ".atlasv1." + "8wR3tY6u-B1cD_5eF9xK2mP7vL4nQ8wR3tY6uB1cD5eF",
    ];
    for (const tok of tfPositives) {
      const f = scanTextForSecrets(".terraformrc", `token = "${tok}"`);
      expect(f.some((x) => x.rule_id === "terraform-cloud-token"), `expected terraform-cloud-token for ${tok}`).toBe(true);
      expect(JSON.stringify(f)).not.toContain(tok);
    }
    const tfNegatives = [
      "aB3dEf9gH1jK2l" + ".atlasv1." + "x".repeat(48),
      "short" + ".atlasv1." + "9xK2mP7vL4nQ8wR3tY6uB1cD5eF9xK2mP7vL4nQ8wR3tY6uB1cD",
      "aB3dEf9gH1jK2l" + ".atlasv1." + "shortSuffix12345",
    ];
    for (const line of tfNegatives) {
      expect(scanTextForSecrets("safe-tf.hcl", line), `unexpected finding for ${line}`).toEqual([]);
    }

    // 3. Azure SAS URLs (Account SAS ss= AND Blob/Container/Queue/Table SAS sr= with URL-encoded se=...%3A... and %3D)
    const sasSig = "aB3dEf9%2B12xY7zQ4%2FpL8mN0kR5tV2wX%3D";
    const sasUrls = [
      `https://myacct.blob.core.windows.net/?sv=2024-05-04&ss=bfqt&srt=sco&sp=rwdlacupx&se=2027-01-01T00%3A00%3A00Z&sig=${sasSig}`,
      `https://myacct.blob.core.windows.net/backups/db.tar.gz?sv=2024-05-04&sr=b&sp=r&se=2027-01-01T00%3A00%3A00Z&sig=${sasSig}`,
      `https://myacct.blob.core.windows.net/logs?sv=2024-05-04&sr=c&sp=rl&se=2027-01-01T00%3A00%3A00Z&sig=${sasSig}`,
      `https://myacct.queue.core.windows.net/jobs?sv=2024-05-04&sr=q&sp=raup&se=2027-01-01T00%3A00%3A00Z&sig=${sasSig}`,
      `https://myacct.blob.core.windows.net/c/b?sv=2024-05-04&amp;sr=b&amp;se=2027-01-01T00%3A00%3A00Z&amp;sig=${sasSig}`,
    ];
    for (const url of sasUrls) {
      const f = scanTextForSecrets("azure.md", url);
      expect(f.some((x) => x.rule_id === "azure-sas-url"), `expected azure-sas-url for ${url}`).toBe(true);
      expect(JSON.stringify(f)).not.toContain(sasSig);
    }
    expect(
      scanTextForSecrets("safe-azure.md", "https://myacct.blob.core.windows.net/c/b?sv=2024-05-04&sr=b&sp=r"),
    ).toEqual([]);

    // 4. LangSmith API key with underscores in hex body (lsv2_pt_<32-hex>_<10-hex>)
    const lsPositives = [
      "lsv2_" + "pt_" + "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4_0123456789",
      "lsv2_" + "sk_" + "0123456789abcdef0123456789abcdef_abcdef0123",
    ];
    for (const tok of lsPositives) {
      const f = scanTextForSecrets("langsmith.env", `LANGSMITH_API_KEY=${tok}`);
      expect(f.some((x) => x.rule_id === "langsmith-api-key"), `expected langsmith-api-key for ${tok}`).toBe(true);
      expect(JSON.stringify(f)).not.toContain(tok);
    }
    const lsNegatives = [
      "lsv2_" + "pt_" + "_".repeat(24),
      "lsv2_" + "pt_" + "0123456789_012345678",
      "lsv2_" + "pt_" + "a".repeat(24) + "_" + "a".repeat(10),
    ];
    for (const line of lsNegatives) {
      expect(scanTextForSecrets("safe-ls.env", line), `unexpected finding for ${line}`).toEqual([]);
    }

    // 5a. BIP-39 12/15/18/21/24-word labelled phrases (including words like `before`, `never`, `please`, `share`)
    const bip12Before = "clown castle before bench chef conduct ceiling case buzz blanket airport acoustic";
    const bip15WithCommon = `${bip12Before} never please share`;
    const bip18WithCommon = `${bip15WithCommon} there where someone`;
    const bip21WithCommon = `${bip18WithCommon} nothing always because`;
    const bip24WithCommon = `${bip21WithCommon} during word token`;
    for (const [label, phrase] of [
      ["seed phrase:", bip12Before],
      ["mnemonic:", bip12Before],
      ["recovery phrase:", bip12Before],
      ["seed phrase is:", bip12Before],
      ["seed phrase:", bip15WithCommon],
      ["mnemonic:", bip18WithCommon],
      ["recovery phrase:", bip21WithCommon],
      ["seed phrase:", bip24WithCommon],
    ] as const) {
      const f = scanTextForSecrets("notes.md", `${label} ${phrase}`);
      expect(f.some((x) => x.rule_id === "wallet-seed-phrase"), `expected wallet-seed-phrase for ${label} (${phrase.split(" ").length} words)`).toBe(true);
      expect(JSON.stringify(f)).not.toContain("clown castle");
    }
    const bipNegatives = [
      bip12Before,
      "seed phrase: please never share your recovery phrase with anyone inside a public folder",
      "seed phrase: test example sample word token secret phrase seed test example sample word",
    ];
    for (const line of bipNegatives) {
      expect(scanTextForSecrets("safe-bip.md", line), `unexpected finding for ${line}`).toEqual([]);
    }

    // 5b. Parenthetical note in nostr-hex-private-key
    const hex64 = "9f8e7d6c5b4a392817162534435261708f9e0d1c2b3a495867768594a3b2c1d0";
    const nostrParenPositives = [
      `Nostr hex secret (same as the nsec): ${hex64}`,
      `Nostr private key (raw hex): ${hex64}`,
      `private_key (hex): 0x${hex64}`,
    ];
    for (const line of nostrParenPositives) {
      const f = scanTextForSecrets("nostr.md", line);
      expect(f.some((x) => x.rule_id === "nostr-hex-private-key"), `expected nostr-hex-private-key for ${line}`).toBe(true);
      expect(JSON.stringify(f)).not.toContain(hex64);
    }
    expect(scanTextForSecrets("safe-nostr.md", `Nostr public key (same as the npub): ${hex64}`)).toEqual([]);
  });

  it("Cross-Model Review 2 regressions: linear adversarial performance, no stack overflow, Basic auth, colon prose, SAS underscore, and Solana signature guard", () => {
    // 1. P1-1, P1-2, P1-3: Adversarial timing & stack-overflow regression inputs (< 500ms each)
    const invalidWifToken = "5" + "abcdefghij".repeat(5);
    const adversarialInputs: Array<{ label: string; payload: string; expectEmpty: boolean }> = [
      {
        label: "nostr-hex ReDoS",
        payload: "nostr" + "_".repeat(64) + "!secret: " + "123456789abcdef0".repeat(4),
        expectEmpty: false,
      },
      {
        label: "cli-flag --token=",
        payload: "--token=".repeat(8000),
        expectEmpty: true,
      },
      {
        label: "sdk a.a.a... chain",
        payload: "a.".repeat(8000) + '("ok");',
        expectEmpty: true,
      },
      {
        label: "seed mnemonic: repeat",
        payload: "mnemonic: ".repeat(8000),
        expectEmpty: true,
      },
      {
        label: "424KB invalid WIFs",
        payload: `${invalidWifToken} `.repeat(8154),
        expectEmpty: true,
      },
      {
        label: "150k-word seed stack overflow",
        payload: "seed phrase:\n" + "abandon ".repeat(150_000),
        expectEmpty: true,
      },
    ];

    for (const { label, payload, expectEmpty } of adversarialInputs) {
      const { result: findings, cpuMs } = measureCpu(() => scanTextForSecrets(`${label}.txt`, payload));
      if (expectEmpty) {
        expect(findings, `${label} should not produce findings`).toEqual([]);
      }
      expect(cpuMs, `${label} took ${cpuMs.toFixed(1)} ms CPU`).toBeLessThan(500);
    }

    // 2. P1-4: Basic auth mockingbird:K9mP!xQ4vR8wL2zN flagged, username:password suppressed
    const mockingbirdB64 = Buffer.from("mockingbird:K9mP!xQ4vR8wL2zN").toString("base64");
    const basicFindings = scanTextForSecrets("auth.sh", `Authorization: Basic ${mockingbirdB64}`);
    expect(basicFindings.some((f) => f.rule_id === "basic-auth-header")).toBe(true);
    expect(JSON.stringify(basicFindings)).not.toContain(mockingbirdB64);

    const textbookB64 = Buffer.from("username:password").toString("base64");
    expect(scanTextForSecrets("docs.md", `Authorization: Basic ${textbookB64}`)).toEqual([]);

    // 3. P1-5: Prose credentials with no space after colon
    for (const line of ["Password:X8k!pQ9#mZ", "API key:K9mP!xQ4vR8wL2zN"]) {
      const proseFindings = scanTextForSecrets("notes.md", line);
      expect(
        proseFindings.some((f) => f.rule_id === "markdown-prose-secret"),
        `expected markdown-prose-secret for ${line}`,
      ).toBe(true);
    }
    expect(scanTextForSecrets("safe-prose.md", "API key:https://example.com/docs/api-keys")).toEqual([]);

    // 4. P2-1: URL-safe base64 '_' in Azure SAS sig=
    const urlSafeSig = "aB3d_f9-12xY7zQ4_pL8mN0kR5tV2wX_";
    const urlSafeSas = `https://myacct.blob.core.windows.net/c/b?sv=2024-05-04&sr=b&sp=r&sig=${urlSafeSig}`;
    const sasFindings = scanTextForSecrets("sas.md", urlSafeSas);
    const sasMatch = sasFindings.find((f) => f.rule_id === "azure-sas-url");
    expect(sasMatch).toBeDefined();
    // Verify full sig including '_' was hashed (not truncated before first '_')
    const urlSafeSigWithTrailingText = `${urlSafeSig}Tail99`;
    const sasFindingsFull = scanTextForSecrets(
      "sas-full.md",
      `https://myacct.blob.core.windows.net/c/b?sv=2024-05-04&sr=b&sp=r&sig=${urlSafeSigWithTrailingText}`,
    );
    expect(sasFindingsFull.find((f) => f.rule_id === "azure-sas-url")?.match_hash).not.toBe(sasMatch?.match_hash);

    // 5. P2-2: Solana 64-byte signature array NOT flagged, while standalone JSON & keypair array ARE flagged
    const solBytes = Array.from({ length: 64 }, (_, i) => ((i * 73 + (i % 2 === 0 ? 19 : 211)) ^ (i * 29)) & 0xff);
    expect(scanTextForSecrets("sig.ts", `const signature = Uint8Array.from(${JSON.stringify(solBytes)});`)).toEqual([]);
    expect(scanTextForSecrets("sig.ts", `const sig = ${JSON.stringify(solBytes)};`)).toEqual([]);
    expect(scanTextForSecrets("pub.ts", `const publicKey = Uint8Array.from(${JSON.stringify(solBytes)});`)).toEqual([]);
    expect(
      scanTextForSecrets("id.json", JSON.stringify(solBytes)).some((f) => f.rule_id === "solana-keypair"),
    ).toBe(true);
    expect(
      scanTextForSecrets("kp.ts", `const secretKey = Uint8Array.from(${JSON.stringify(solBytes)});`).some(
        (f) => f.rule_id === "solana-keypair",
      ),
    ).toBe(true);
  });

  it("Cross-Model Review 2 Round 2 regressions: linear O(N) seed array and single-line Solana signature scans (< 500 ms CPU)", () => {
    // The payloads are large enough to tell the two apart: linear scans use about 150 ms, while the unbounded
    // searches named below use about 1,750 ms. With a third or a quarter of the size, those passed a 250 ms limit.
    // 1. P1-1: Unclosed `mnemonic: [` repetitions must bound closing-delimiter searches to the 640-char window
    const mnemonicPayload = "mnemonic: [".repeat(192_000);
    const { result: mnemonicFindings, cpuMs: mnemonicCpuMs } = measureCpu(() =>
      scanTextForSecrets("seed-array-repeat.txt", mnemonicPayload),
    );
    expect(mnemonicFindings).toEqual([]);
    expect(mnemonicCpuMs, `192k mnemonic: [ took ${mnemonicCpuMs.toFixed(1)} ms CPU`).toBeLessThan(500);

    // 2. P1-2: Single-line Solana signature arrays must track lineStart forward instead of backward lastIndexOf("\n")
    const solBytes = Array.from({ length: 64 }, (_, i) => ((i * 73 + (i % 2 === 0 ? 19 : 211)) ^ (i * 29)) & 0xff);
    const singleSig = `const signature = Uint8Array.from(${JSON.stringify(solBytes)}); `;
    const solPayload = singleSig.repeat(8_000);
    const { result: solFindings, cpuMs: solCpuMs } = measureCpu(() =>
      scanTextForSecrets("single-line-sigs.ts", solPayload),
    );
    expect(solFindings).toEqual([]);
    expect(solCpuMs, `8k single-line signatures took ${solCpuMs.toFixed(1)} ms CPU`).toBeLessThan(500);
  });

  it("hard-blocks .secrets/ at any segment (case-insensitive) and isolates virtual OpenBot export item secrets", () => {
    expect(isHardBlockedFilePath(".secrets/token.txt")).not.toBeNull();
    expect(isHardBlockedFilePath("workspace/.SECRETS/api.key")).not.toBeNull();
    expect(isHardBlockedFilePath("agents/a/workspace/.SeCrEtS/nested/cred")).not.toBeNull();

    const secretMem = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const secretArchived = ["sk-ant-", "api03-", "ArchivedSecretTestValue1234567890"].join("");
    const secretRoutine = ["xoxb-", "123456789012-123456789012-RoutineSecretXYZ"].join("");
    const secretTitle = ["AKIA", "Z9K8M7N6P5Q4R3S2"].join("");

    const agentJson = {
      key: "agent-84f82859-904f-4dc0-bb2d-e04af185a828",
      name: "Atlas",
      title: `Lead ${secretTitle}`,
      description: "Safe agent profile description.",
      memories: [
        { text: "Safe essential memory.", inclusion: "essential" },
        { text: `Leaked token: ${secretMem}`, inclusion: "searchable" },
        { text: "Safe default memory." },
      ],
      archivedMemories: [`Retired secret: ${secretArchived}`],
      routines: [
        {
          key: "r-1",
          name: "Safe Routine",
          instruction: "Run safe check.",
        },
        {
          key: "r-2",
          name: "Unsafe Routine",
          instruction: `Call endpoint with ${secretRoutine}`,
        },
      ],
      oneTimeRoutines: [],
      webhookRoutines: [],
    };

    const enc = new TextEncoder();
    const col: CollectionResult = {
      source: { runtime: "openbot", runtime_agent_id: agentJson.key },
      agent: {
        name: agentJson.key,
        display_name: "Atlas",
        title: agentJson.title,
        description: agentJson.description,
        routines_metadata: [
          { name: "Safe Routine", instruction: "Run safe check.", active: true, timezone: "UTC", schedule: { kind: "daily", time: "09:00" } },
          { name: "Unsafe Routine", instruction: `Call endpoint with ${secretRoutine}`, active: true, timezone: "UTC", schedule: { kind: "daily", time: "10:00" } },
        ],
      },
      candidates: [
        {
          bundle_path: "openbot/agent.json",
          runtime_path: `agents/${agentJson.key}/agent.json`,
          slot: "runtime_asset",
          bytes: enc.encode(JSON.stringify(agentJson)),
          executable: false,
          mime_type: "application/json",
          trust_state: "trusted",
        },
        {
          bundle_path: "openbot/MEMORY.md",
          runtime_path: `agents/${agentJson.key}/memories.md`,
          slot: "memory_curated",
          bytes: enc.encode(
            `# Curated Memories (Exported from OpenBot)\n\n- [essential] Safe essential memory.\n- [searchable] Leaked token: ${secretMem}\n- Safe default memory.\n`,
          ),
          executable: false,
          mime_type: "text/markdown",
          trust_state: "trusted",
        },
        {
          bundle_path: "openbot/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("# Safe instructions\n"),
          executable: false,
          mime_type: "text/markdown",
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };

    const strict = scanCollection(col, { mode: "strict" });
    expect(strict.blocked).toBe(true);
    expect(strict.held_back_paths).toEqual([
      "openbot/title",
      "openbot/memories/1",
      "openbot/archived-memories/0",
      "openbot/routines/1",
    ]);

    const daemon = scanCollection(col, { mode: "daemon" });
    expect(daemon.blocked).toBe(false);
    expect(daemon.held_back_paths).toEqual([
      "openbot/title",
      "openbot/memories/1",
      "openbot/archived-memories/0",
      "openbot/routines/1",
    ]);
    const serialized = JSON.stringify(daemon);
    for (const s of [secretMem, secretArchived, secretRoutine, secretTitle]) {
      expect(serialized).not.toContain(s);
    }

    const sanitizedAgentJsonCand = daemon.collection.candidates.find((c) => c.bundle_path === "openbot/agent.json")!;
    expect(sanitizedAgentJsonCand).toBeDefined();
    const sanitizedRecord = JSON.parse(new TextDecoder().decode(sanitizedAgentJsonCand.bytes)) as typeof agentJson;
    expect(sanitizedRecord.title).toBeNull();
    expect(sanitizedRecord.memories).toEqual([
      { text: "Safe essential memory.", inclusion: "essential" },
      { text: "Safe default memory." },
    ]);
    expect(sanitizedRecord.archivedMemories).toEqual([]);
    expect(sanitizedRecord.routines).toHaveLength(1);
    expect(sanitizedRecord.routines[0]!.name).toBe("Safe Routine");
    expect(daemon.collection.agent.routines_metadata).toHaveLength(1);
    expect(daemon.collection.agent.title).toBeNull();

    const sanitizedMemMd = daemon.collection.candidates.find((c) => c.bundle_path === "openbot/MEMORY.md")!;
    const memMdText = new TextDecoder().decode(sanitizedMemMd.bytes);
    expect(memMdText).toContain("Safe essential memory.");
    expect(memMdText).toContain("Safe default memory.");
    expect(memMdText).not.toContain(secretMem);
  });

  it("holds back single fields of an OpenBot record and regenerates the identity file", () => {
    const enc = new TextEncoder();
    const token = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const record = {
      key: "agent-7",
      name: `Atlas ${token}`,
      title: "Lead",
      [`note ${token}`]: "x",
      memories: [{ text: "Safe memory." }],
    };
    const candidate = (bundle_path: string, runtime_path: string, slot: "runtime_asset" | "identity", text: string) => ({
      bundle_path,
      runtime_path,
      slot,
      bytes: enc.encode(text),
      executable: false,
      mime_type: "text/plain",
      trust_state: "trusted" as const,
    });
    const result = scanCollection(
      {
        source: { runtime: "openbot", runtime_agent_id: record.key },
        agent: { name: record.key, display_name: record.name, title: record.title },
        candidates: [
          candidate("openbot/agent.json", "agents/agent-7/agent.json", "runtime_asset", JSON.stringify(record)),
          candidate("openbot/IDENTITY.md", "agents/agent-7/identity.md", "identity", `# Identity\n\n- Name: ${record.name}\n- Theme: Lead\n`),
        ],
        skipped: [],
        unrestorable: [],
      },
      { mode: "daemon" },
    );

    expect(result.held_back_paths).toEqual(["openbot/name", "openbot/fields/[redacted-key]"]);
    expect(result.collection.agent.display_name).toBe("OpenBot agent");
    const text = (path: string) =>
      new TextDecoder().decode(result.collection.candidates.find((c) => c.bundle_path === path)!.bytes);
    expect(JSON.parse(text("openbot/agent.json"))).toEqual({
      key: "agent-7",
      name: "OpenBot agent",
      title: "Lead",
      memories: [{ text: "Safe memory." }],
    });
    expect(text("openbot/IDENTITY.md")).toBe("# Identity\n\n- Name: OpenBot agent\n- Theme: Lead\n");
    expect(JSON.stringify([result.findings, result.collection.agent, result.collection.skipped])).not.toContain(token);
  });
});

describe("OpenClaw scheduled jobs scanning", () => {
  const enc = new TextEncoder();

  function makeJobsCollection(content: string): CollectionResult {
    return {
      source: { runtime: "openclaw", runtime_agent_id: "maple" },
      agent: { name: "maple", display_name: "Maple" },
      candidates: [
        {
          bundle_path: "openclaw/automations.json",
          runtime_path: "openclaw/automations.json",
          slot: "runtime_asset",
          bytes: enc.encode(content),
          executable: false,
          mime_type: "application/json",
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("# Maple\nHelpful agent.\n"),
          executable: false,
          mime_type: "text/markdown",
          trust_state: "trusted",
        },
      ],
      skipped: [],
      unrestorable: [],
    };
  }

  function makeJobsJson(jobs: unknown[]): string {
    return JSON.stringify({ format: "arbory-openclaw-jobs", version: 1, jobs }, null, 2) + "\n";
  }

  it("detects a multi-line private key and a token after a line break inside decoded prompts", () => {
    const pemHeader = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
    const pemBody = ["MIIEvQIBADANBgkqhkiG9w0BAQE", "FAASCBKcwggSjAgEAAoIBAQC7"].join("\n");
    const pemFooter = ["-----END", "PRIVATE", "KEY-----"].join(" ");
    const pem = `${pemHeader}\n${pemBody}\n${pemFooter}`;

    const ghToken = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("_");

    const collection = makeJobsCollection(
      makeJobsJson([
        {
          name: "Key job",
          kind: "prompt",
          instruction: `Sign with:\n${pem}`,
          enabled: true,
          schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
          delivery: null,
          own_model: false,
          tool_limits: false,
          private_notes: false,
          condition: false,
          active_hours: false,
        },
        {
          name: "Token job",
          kind: "prompt",
          instruction: `Summary line\nUse ${ghToken} for checks.`,
          enabled: true,
          schedule: { kind: "every", every_ms: 3_600_000, anchor_at: null },
          delivery: null,
          own_model: false,
          tool_limits: false,
          private_notes: false,
          condition: false,
          active_hours: false,
        },
      ]),
    );

    const outcome = scanCollection(collection, { mode: "daemon" });
    expect(outcome.held_back_paths).toEqual(["openclaw/automations.json"]);
    expect(outcome.collection.candidates.map((c) => c.bundle_path)).toEqual(["workspace/AGENTS.md"]);

    const job1Findings = outcome.findings.filter((f) => f.description.endsWith(" (scheduled job 1 of 2)"));
    const job2Findings = outcome.findings.filter((f) => f.description.endsWith(" (scheduled job 2 of 2)"));
    expect(job1Findings.length).toBeGreaterThan(0);
    expect(job1Findings.every((f) => f.path === "openclaw/automations.json")).toBe(true);
    expect(job2Findings.length).toBeGreaterThan(0);
    expect(job2Findings.every((f) => f.path === "openclaw/automations.json")).toBe(true);

    const serialized = JSON.stringify([outcome.findings, outcome.collection.skipped]);
    expect(serialized).not.toContain(pemBody.split("\n")[0]!);
    expect(serialized).not.toContain(ghToken);
  });

  it("detects a secret in a job name without leaking the secret value", () => {
    const ghToken = ["ghp", "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4"].join("_");
    const collection = makeJobsCollection(
      makeJobsJson([
        {
          name: `Sync ${ghToken}`,
          kind: "command",
          enabled: false,
        },
      ]),
    );

    const outcome = scanCollection(collection, { mode: "strict" });
    expect(outcome.blocked).toBe(true);
    expect(outcome.held_back_paths).toEqual(["openclaw/automations.json"]);
    expect(outcome.findings.some((f) => f.description.endsWith(" (scheduled job 1 of 1)"))).toBe(true);
    expect(JSON.stringify([outcome.findings, outcome.collection.skipped])).not.toContain(ghToken);
  });

  it("passes a normal prompt job", () => {
    const collection = makeJobsCollection(
      makeJobsJson([
        {
          name: "Morning report",
          kind: "prompt",
          instruction: "Write a short summary of yesterday's notes and list open questions.",
          enabled: true,
          schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
          delivery: "telegram",
          own_model: false,
          tool_limits: false,
          private_notes: false,
          condition: false,
          active_hours: false,
        },
      ]),
    );

    const outcome = scanCollection(collection, { mode: "strict" });
    expect(outcome.blocked).toBe(false);
    expect(outcome.findings).toEqual([]);
    expect(outcome.held_back_paths).toEqual([]);
    expect(outcome.collection.candidates.some((c) => c.bundle_path === "openclaw/automations.json")).toBe(true);
  });

  it("falls back to raw scan when the jobs file cannot be parsed", () => {
    const ghToken = ["ghp", "M1n2B3v4C5x6Z7a8S9d0F1g2H3j4K5l6"].join("_");
    const bad = makeJobsCollection(`{ not json ${ghToken}`);
    const outcome = scanCollection(bad, { mode: "daemon" });
    expect(outcome.held_back_paths).toEqual(["openclaw/automations.json"]);
    expect(outcome.findings.length).toBeGreaterThan(0);
    expect(outcome.findings.every((f) => !f.description.includes("(scheduled job"))).toBe(true);
    expect(JSON.stringify(outcome.findings)).not.toContain(ghToken);
  });
});

describe("line checks are linear", () => {
  // Assembled at run time so that static repository scanners do not read the fixtures as secrets.
  const value = ["aB3dE5fG7h", "I9jK1lM3nQ"].join("");
  const otherValue = ["Zq8Wx2Cv6B", "n4Mm0Lk9Jh"].join("");
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const scan = (text: string) => scanTextForSecrets("notes.md", text);
  const hashes = (text: string, ruleId: string) =>
    scan(text)
      .filter((f) => f.rule_id === ruleId)
      .map((f) => f.match_hash);
  const repeatTo = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

  it("reads op and vault references to their last visible character", () => {
    for (const reference of ["op://vault/item", "op://vault/my item  ", "vault:kv/app", `op://x${" ".repeat(50)}y`]) {
      expect(isEnvOrTemplateReference(reference)).toBe(true);
    }
    for (const text of ["op:// item", "vault: kv", "op://x\u2028y", "see op://x"]) {
      expect(isEnvOrTemplateReference(text)).toBe(false);
    }
  });

  it.each([
    ["${}", true],
    ["{{}}", true],
    ["$()", true],
    ["${a}", false],
    ["${${}", false],
    ["{{{a}}", false],
    ["{{a}b}}", true],
    ["{{a}b{{c}}", false],
  ])("treats %s inside a value as a reference only when it is a closed template span", (span, reported) => {
    expect(hashes(`--token=${value}${span}`, "cli-flag-secret").length > 0).toBe(reported);
  });

  it("applies the closed span rule to npmrc values and backtick values", () => {
    expect(hashes(`_authToken=${value}\${}`, "npmrc-auth-token")).toHaveLength(1);
    expect(hashes(`_authToken=${value}{{a}}`, "npmrc-auth-token")).toHaveLength(0);
    expect(hashes(`_password=${value}{{}}`, "npmrc-password")).toHaveLength(1);
    expect(hashes(`_password=${value}\${a}`, "npmrc-password")).toHaveLength(0);
    expect(hashes(`token=\`${value}\${}\``, "generic-secret-assignment")).toHaveLength(1);
    expect(hashes(`token=\`${value}\${a}\``, "generic-secret-assignment")).toHaveLength(0);
  });

  it("skips an assignment only while an opener before it is still open", () => {
    expect(hashes(`\${a} token=${value}`, "generic-secret-assignment")).toHaveLength(1);
    expect(hashes(`\${ } {{ } token=${value}`, "generic-secret-assignment")).toHaveLength(1);
    expect(hashes(`\${a token=${value}`, "generic-secret-assignment")).toHaveLength(0);
    expect(hashes(`} {{ token=${value}`, "generic-secret-assignment")).toHaveLength(0);
  });

  it("needs the word curl before the flag", () => {
    const flag = `-u svc:${value}`;
    expect(hashes(`curl ${flag} https://api.internal.net`, "curl-basic-auth")).toHaveLength(1);
    expect(hashes(`x=1; curl -s ${flag}`, "curl-basic-auth")).toHaveLength(1);
    expect(hashes(`run ${flag} then curl`, "curl-basic-auth")).toHaveLength(0);
    expect(hashes(`mycurl ${flag}`, "curl-basic-auth")).toHaveLength(0);
  });

  it("uses the end of the line to tell a type annotation from a value", () => {
    const name = ["SessionKeyMater", "ialDescriptor"].join("");
    expect(hashes(`secret: ${name}`, "generic-secret-assignment")).toHaveLength(1);
    expect(hashes(`secret: ${name}; other: 1;  `, "generic-secret-assignment")).toHaveLength(0);
  });

  it("finds sshpass passwords after other arguments and keeps nested ones", () => {
    expect(hashes(`sshpass -p ${value} ssh root@host`, "cli-flag-secret")).toContain(hash(value));
    expect(hashes(`sshpass -f "a file" -e -p'${value}' ssh host`, "cli-flag-secret")).toContain(hash(value));
    expect(hashes(`sshpass "open -p ${value}`, "cli-flag-secret")).toContain(hash(value));
    expect(hashes(`sshpass x\\" sshpass \\" -p ${value}`, "cli-flag-secret")).toContain(hash(value));
    const nested = hashes(`sshpass-p${value},sshpass-p${otherValue}`, "cli-flag-secret");
    expect(nested).toEqual([hash(`${value},sshpass-p${otherValue}`), hash(otherValue)]);
  });

  it("finds a secret inside and after a very long sshpass chain", () => {
    const chain = repeatTo("sshpass-p,", 40_000);
    expect(hashes(`${chain}${value}`, "cli-flag-secret").length).toBeGreaterThan(0);
    expect(hashes(`${chain} sshpass -p ${value}`, "cli-flag-secret")).toContain(hash(value));
  });

  // Long chains of labels in one token. Every label starts a token that runs to the end of the line.
  const chains = [
    { rule: "markdown-prose-secret", label: "password=", separators: [".", ".", "$", "%", "!"] },
    { rule: "cli-flag-secret", label: "sshpass-p", separators: [",", ",", "$", "%", "."] },
  ];

  it.each(chains)("still reports $rule when the start of a long nested value looks like a placeholder", (chain) => {
    const filler = "a".repeat(128);
    const unit = `${chain.label}${filler}${chain.separators[0]}`;
    const tail = `${filler}${value.repeat(20)}`;
    expect(hashes(`${unit.repeat(30)}${chain.label}${tail}`, chain.rule).length).toBeGreaterThan(0);
  });

  it.each(chains)("does not let an allowlist entry hide a $rule value reported by its start", (chain) => {
    const filler = "a".repeat(128);
    const unit = `${chain.label}${filler}${chain.separators[0]}`;
    const text = `${unit.repeat(30)}${chain.label}${filler}${value.repeat(20)}`;
    const allowed = new Set([hash(filler)]);
    expect(scanTextForSecrets("notes.md", text, allowed).map((f) => [f.rule_id, f.match_hash])).toContainEqual([
      chain.rule,
      hash(filler),
    ]);
  });

  it.each(chains)("leaves out no line with a nested value that $rule reports on its own", (chain) => {
    let state = 20_240_817;
    const random = (limit: number) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state % limit;
    };
    const characters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#@^&*+=_-";
    const words = ["example", "changeme", "test", "correct", "horse", "secret", "xxxx"];
    const pick = (text: string) => text[random(text.length)]!;
    const filler = () => {
      const kind = random(5);
      if (kind === 0) return pick(characters).repeat(1 + random(40));
      if (kind === 1) return words[random(words.length)]!;
      if (kind === 2) return String(random(1_000_000));
      if (kind === 3) return Array.from({ length: 1 + random(30) }, () => pick(characters)).join("");
      return chain.separators[random(chain.separators.length)]!;
    };
    const reports = (line: string) => scan(line).some((f) => f.rule_id === chain.rule);
    const missed: string[] = [];
    let reported = 0;
    for (let text = 0; text < 2_000; text++) {
      // Units that are mostly one repeated character use up the line budget before the varied end.
      const repeated = pick("ax0-");
      const separator = chain.separators[random(chain.separators.length)]!;
      const unit = () => `${chain.label}${repeated.repeat(100 + random(60))}${separator}`;
      const head = unit().repeat(16 + random(8));
      const varied = Array.from({ length: 1 + random(6) }, filler).join("");
      const line = `${head}${unit()}${chain.label}${repeated.repeat(random(200))}${varied.repeat(1 + random(12))}`;
      if (reports(line)) {
        reported++;
        continue;
      }
      // Nothing was reported, so no value that starts at a later label may be reportable by itself.
      // The last labels are the ones with the least of the repeated start in front of the varied end.
      const starts = [...line.matchAll(new RegExp(`\\b${chain.label}`, "g"))].map((found) => found.index).slice(-4);
      if (starts.some((at) => at > 0 && reports(line.slice(at)))) missed.push(line);
    }
    expect(missed).toHaveLength(0);
    expect(reported).toBeGreaterThan(200);
  }, 60_000);

  it("accepts a parenthetical qualifier up to 48 characters", () => {
    const line = (inner: number) => `password (${"x".repeat(inner)}): ${value}`;
    expect(hashes(line(47), "markdown-prose-secret")).toContain(hash(value));
    expect(hashes(line(48), "markdown-prose-secret")).toHaveLength(0);
    expect(hashes(`password for the box (${"x".repeat(47)}): ${value}`, "markdown-prose-secret")).toContain(hash(value));
    expect(hashes(`password for the box (${"x".repeat(48)}): ${value}`, "markdown-prose-secret")).toHaveLength(0);
  });

  it("reports passphrases of 4 to 8 words, with or without quotes", () => {
    const words = ["correct", "horse", "battery", "staple", "purple", "monkey", "copper", "dishwasher", "elephant"];
    const found = (tail: string) => hashes(`passphrase: ${tail}`, "markdown-prose-secret");
    expect(found(words.slice(0, 3).join(" "))).toHaveLength(0);
    for (const count of [4, 8]) {
      const phrase = words.slice(0, count).join(" ");
      expect(found(phrase)).toEqual([hash(phrase)]);
      expect(found(`\u00a0"  ${phrase} " \r`)).toEqual([hash(phrase)]);
    }
    expect(found(words.join(" "))).toHaveLength(0);
    expect(found(`${words.slice(0, 4).join(" ")}.`)).toHaveLength(0);
  });

  it("keeps every finding of nested labels and finds a secret after a very long chain", () => {
    const first = ["X9k#mQ2v", "L8pR4"].join("");
    const second = ["Z7w!nB3c", "T6yH1"].join("");
    expect(hashes(`password=${first}.password=${second}`, "markdown-prose-secret")).toEqual([
      hash(`${first}.password=${second}`),
      hash(second),
    ]);
    const chain = repeatTo("password=", 40_000);
    expect(hashes(`${chain}${value}`, "markdown-prose-secret").length).toBeGreaterThan(0);
    expect(hashes(`${chain} password: ${value}`, "markdown-prose-secret")).toContain(hash(value));
  });

  it("reads PEM bodies with tags and comments up to 4096 characters", () => {
    const header = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const body = ["MIIEvQIBADANBgkqhkiG9w0B", "AQEFAASCBKcwggSjAgEAAoIB"].join("");
    for (const text of [
      `${header}\n${body}  # note`,
      `${header}\n${body} \t // note`,
      `${header}<br>${body}<br><br `,
      `${header}${" ".repeat(100)}<p class="k">${body}</p> <p`,
    ]) {
      expect(hashes(text, "private-key-pem")).toEqual([hash(body)]);
    }
    expect(hashes(`${header}\n${" ".repeat(4000)}\n${body}`, "private-key-pem")).toEqual([hash(body)]);
    expect(hashes(`${header}\n${" ".repeat(5000)}\n${body}`, "private-key-pem")).toHaveLength(0);
  });

  it("reads Kubernetes keys with any amount of blanks before the value", () => {
    const blanks = " ".repeat(40);
    const manifest = `kind:${blanks}Secret\nstringData:${blanks}\n  a:${blanks}${value}\n  b:${value}${otherValue}`;
    const findings = scan(manifest).filter((f) => f.rule_id === "kubernetes-secret");
    expect(findings.map((f) => [f.line, f.match_hash])).toEqual([
      [3, hash(value)],
      [4, hash(`${value}${otherValue}`)],
    ]);
    expect(hashes(`kind: Secret\nkind:${blanks}ConfigMap\nstringData:\n  a: ${value}`, "kubernetes-secret")).toHaveLength(0);
  });

  it("keeps line numbers of same-key values and reports all of them in a long document", () => {
    const manifest = (secret: string) => `{"kind":"Secret","stringData":{"a":${JSON.stringify(secret)}}}`;
    const two = scan(`[\n${manifest(value)},\n${manifest(otherValue)}\n]`);
    expect(two.filter((f) => f.rule_id === "kubernetes-secret").map((f) => f.line)).toEqual([2, 3]);

    const document = (suffix: string) =>
      `[\n${Array.from({ length: 1500 }, (_, i) => manifest(`${value}${i}${suffix}`)).join(",\n")}\n]`;
    const plain = scan(document("")).filter((f) => f.rule_id === "kubernetes-secret");
    expect(plain.map((f) => f.line)).toEqual(Array.from({ length: 1500 }, (_, i) => i + 2));
    // An escaped value is not found in the source lines. It is still reported, on a line that has its key.
    expect(hashes(document("\n"), "kubernetes-secret")).toHaveLength(1500);
  });

  it("finds seed phrases after a label with blanks, quotes and separators", () => {
    const phrase = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    for (const text of [
      `mnemonic "${phrase}"`,
      `"mnemonic" \t : \t "${phrase}"`,
      `mnemonic: ${phrase.replaceAll(" ", " ,  ")}`,
      `mnemonic is\u00a0\u00a0${phrase}`,
    ]) {
      expect(hashes(text, "wallet-seed-phrase")).toEqual([hash(phrase)]);
    }
  });

  const shapes: Array<[string, (size: number) => string]> = [
    ["passphrase labels", (n) => `${repeatTo("passphrase= ", n)}x`],
    ["password labels in one token", (n) => repeatTo("password=", n)],
    ["password qualifiers", (n) => repeatTo("password for (", n)],
    ["curl flags", (n) => repeatTo(" -u a:1b2c3d", n)],
    ["template openers in an npmrc value", (n) => `_authToken=${repeatTo("${", n)}`],
    ["template openers in a flag value", (n) => `--token=x${repeatTo("$(", n)}`],
    ["template openers in a backtick value", (n) => `token=\`x${repeatTo("${", n)}\``],
    ["sshpass words", (n) => repeatTo("sshpass,", n)],
    ["sshpass password flags", (n) => repeatTo("sshpass-p,", n)],
    ["sshpass quoted arguments", (n) => `sshpass "${repeatTo('sshpass \\"', n)}"`],
    ["op reference with blanks", (n) => `kind: Secret\ndata:\n  a: |\n    op://x${" ".repeat(n)}\n    y`],
    ["kind with blanks", (n) => `kind: Secret\nkind:${" ".repeat(n)}\u2028x`],
    ["data with blanks", (n) => `kind: Secret\ndata:${" ".repeat(n)}\u2028x`],
    ["entry with blanks", (n) => `kind: Secret\ndata:\n  a:${" ".repeat(n)}\u2028x`],
    ["PEM tags", (n) => repeatTo(`-----BEGIN PRIVATE KEY-----${"<p ".repeat(1350)}`, n)],
    ["PEM headers", (n) => repeatTo("-----BEGIN PRIVATE KEY-----", n)],
  ];

  it.each(shapes)("takes time in proportion to the length: %s", (_name, shape) => {
    const best = (text: string) => Math.min(...[1, 2, 3].map(() => measureCpu(() => scan(text)).cpuMs));
    const small = best(shape(16_384));
    // Four times the text: about four times the time, with a wide margin for a busy machine.
    expect(best(shape(65_536))).toBeLessThan(Math.max(10 * small, 500));
  }, 60_000);
});
