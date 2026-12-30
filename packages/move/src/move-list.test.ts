import { importBundleToBuzzPack } from "@arbory/adapter-buzz";
import { importBundleToOpenBotZip, streamOpenBotZip } from "@arbory/adapter-openbot";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import {
  buildBundle,
  bundleSourceOf,
  isOpenClawJobsFile,
  OPENCLAW_JOBS_BUNDLE_PATH,
  OPENCLAW_JOBS_FORMAT,
  OPENCLAW_JOBS_VERSION,
  sha256Hex,
  type BundleManifest,
  type BundlePayload,
  type CollectedCandidateFile,
  type RuntimeKind,
} from "@arbory/core";
import { unzipSync } from "fflate";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeMoveList } from "./index.js";

const ENC = new TextEncoder();
const CLOCK = new Date("2026-12-20T12:00:00.000Z");

// Valid 1x1 PNG (public minimal header+IHDR+IDAT+IEND)
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-move-test-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function cand(
  bundlePath: string,
  runtimePath: string,
  slot: CollectedCandidateFile["slot"],
  content: string | Uint8Array,
  extra: Partial<CollectedCandidateFile> = {},
): CollectedCandidateFile {
  return {
    bundle_path: bundlePath,
    runtime_path: runtimePath,
    slot,
    bytes: typeof content === "string" ? ENC.encode(content) : content,
    executable: false,
    trust_state: "trusted",
    ...extra,
  };
}

function makeRichJobs(count: number): unknown[] {
  const jobs: unknown[] = [
    {
      name: "Cron Moved",
      kind: "prompt",
      instruction: "Summarize notes",
      enabled: true,
      schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
      delivery: "telegram",
      own_model: true,
      tool_limits: true,
      private_notes: true,
      condition: false,
      active_hours: false,
    },
    {
      name: "L".repeat(95),
      kind: "prompt",
      instruction: "Long name job",
      enabled: true,
      schedule: { kind: "every", every_ms: 3_600_000, anchor_at: "2026-12-01T00:00:00Z" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    },
    {
      name: "Future Once",
      kind: "prompt",
      instruction: "Remind later",
      enabled: true,
      schedule: { kind: "at", at: "2027-01-15T10:00:00Z", tz: "UTC" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    },
    {
      name: "Command Stays",
      kind: "command",
      enabled: true,
    },
    {
      name: "Past Once Stays",
      kind: "prompt",
      instruction: "Old reminder",
      enabled: false,
      schedule: { kind: "at", at: "2025-01-01T00:00:00Z", tz: "UTC" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    },
    {
      name: "Duplicate Name",
      kind: "prompt",
      instruction: "First copy",
      enabled: true,
      schedule: { kind: "cron", expr: "0 10 * * *", tz: "UTC" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    },
    {
      name: "Duplicate Name",
      kind: "prompt",
      instruction: "Second copy",
      enabled: false,
      schedule: { kind: "cron", expr: "0 11 * * *", tz: "UTC" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    },
    {
      name: "   ",
      kind: "prompt",
      instruction: "No name",
      enabled: true,
      schedule: { kind: "cron", expr: "0 12 * * *", tz: "UTC" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    },
  ];
  while (jobs.length < count) {
    const idx = jobs.length + 1;
    jobs.push({
      name: `Batch Job ${idx}`,
      kind: "prompt",
      instruction: `Run task ${idx}`,
      enabled: idx % 2 === 0,
      schedule: { kind: "cron", expr: `${idx % 60} 8 * * *`, tz: "UTC" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    });
  }
  return jobs;
}

function makeBigOpenClawBundle(withQuarantined = true): BundlePayload {
  const candidates: CollectedCandidateFile[] = [
    cand("workspace/IDENTITY.md", "IDENTITY.md", "identity", "- Name: Big Claw\n- Theme: Helper\n"),
    cand("workspace/AGENTS.md", "AGENTS.md", "instructions", `Main instructions.\n${"x".repeat(33_000)}`),
    cand("workspace/SOUL.md", "SOUL.md", "persona", "Be calm and helpful."),
    cand("workspace/USER.md", "USER.md", "user_model", "Prefers short replies.", { trust_state: "unknown" }),
    cand(
      "workspace/MEMORY.md",
      "MEMORY.md",
      "memory_curated",
      Array.from({ length: 300 }, (_, i) => `- Memory item ${i + 1}`).join("\n"),
    ),
    cand("workspace/memory/2026-12-01.md", "memory/2026-12-01.md", "memory_daily", "- Did a thing."),
    cand("workspace/avatar.png", "avatar.png", "avatar", TINY_PNG),
    cand("workspace/extra/doc.txt", "extra/doc.txt", "runtime_asset", "extra asset"),
    cand("workspace/bad-unsafe/file..txt", "bad-unsafe/../escape.txt", "runtime_asset", "unsafe"),
    cand(
      OPENCLAW_JOBS_BUNDLE_PATH,
      OPENCLAW_JOBS_BUNDLE_PATH,
      "runtime_asset",
      JSON.stringify({ format: OPENCLAW_JOBS_FORMAT, version: OPENCLAW_JOBS_VERSION, jobs: makeRichJobs(70) }),
    ),
  ];

  // Two files with the same runtime_path; one is untrusted.
  if (withQuarantined) {
    candidates.push(cand("workspace/clash/a.md", "shared-clash.md", "runtime_asset", "quarantined secret marker", { trust_state: "quarantined" }));
    candidates.push(cand("workspace/clash/b.md", "shared-clash.md", "runtime_asset", "trusted counterpart", { trust_state: "trusted" }));
  }

  // 40 skills (OpenBot splits at 32 + 8 moreSkills)
  for (let i = 1; i <= 40; i++) {
    const slug = `skill-${String(i).padStart(2, "0")}`;
    candidates.push(
      cand(
        `workspace/skills/${slug}/SKILL.md`,
        `skills/${slug}/SKILL.md`,
        "skill",
        `---\nname: ${slug}\ndescription: Skill number ${i}\n---\nBody of ${slug}\n`,
        { skill_name: slug },
      ),
    );
  }
  // One skill without SKILL.md
  candidates.push(
    cand("workspace/skills/no-manifest/README.md", "skills/no-manifest/README.md", "skill", "just a readme", {
      skill_name: "no-manifest",
    }),
  );

  return buildBundle({
    snapshot_id: "snap-oc-big",
    created_at: "2026-12-19T08:00:00.000Z",
    agent_uid: "uid-big-oc",
    collection: {
      source: { runtime: "openclaw", runtime_agent_id: "big-claw", runtime_version: "2026.1.0" },
      agent: {
        name: "big-claw",
        display_name: "Big Claw " + "A".repeat(85),
        title: "T".repeat(130),
        description: "Big made-up OpenClaw agent",
        theme: "Helper theme",
        emoji: "W",
        model: "claude-sonnet-4",
        provider: "anthropic",
        skill_allowlist: ["skill-01"],
        declared_plugins: ["plugin-alpha"],
        declared_mcp_servers: ["mcp-alpha"],
        channel_types: ["telegram"],
      },
      candidates,
      skipped: [
        { path: "memory/huge.md", reason: "size_limit", detail: "over 512 KiB" },
        { path: "~/.openclaw/skills/shared-one", reason: "external_shared_reference", detail: "Shared host skill" },
      ],
      unrestorable: [
        { category: "credentials_and_auth", summary: "Tokens are excluded." },
        { category: "automations_and_cron", summary: "Old Phase 1 line that should be replaced." },
      ],
    },
  });
}

function makeBigOpenBotRecordBundle(): BundlePayload {
  const key = "big-openbot";
  const record = {
    key,
    name: "Big OpenBot",
    title: "OB Title",
    description: "Record description",
    provider: "codex",
    model: "gpt-5",
    files: `agents/${key}/workspace`,
    avatar: `agents/${key}/avatar.png`,
    skills: [`agents/${key}/skills/ob-skill`],
    memories: [{ text: "Remember alpha", inclusion: "essential" }],
    archivedMemories: [{ text: "Old archived memory 1" }, { text: "Old archived memory 2" }],
    preferences: { access: "workspace", computerUse: false, autoApprove: false, allowAutomation: false, allowNewChat: false },
    routines: [
      {
        key: "r-1",
        name: "Morning brief",
        instruction: "Brief me",
        active: true,
        timezone: "UTC",
        schedule: { kind: "custom", expression: "0 8 * * *" },
      },
    ],
    oneTimeRoutines: [],
    webhookRoutines: [],
  };
  return buildBundle({
    snapshot_id: "snap-ob-rec",
    created_at: "2026-12-19T09:00:00.000Z",
    agent_uid: "uid-big-ob-rec",
    collection: {
      source: { runtime: "openbot", runtime_agent_id: key, runtime_version: "0.94.0" },
      agent: {
        name: key,
        display_name: "Big OpenBot",
        title: "OB Title",
        description: "Record description",
        provider: "codex",
        model: "gpt-5",
        declared_mcp_servers: ["ob-mcp"],
        routines_metadata: [
          { name: "Morning brief", instruction: "Brief me", active: true, timezone: "UTC", schedule: { kind: "custom", expression: "0 8 * * *" } },
        ],
      },
      candidates: [
        cand("openbot/agent.json", `agents/${key}/agent.json`, "runtime_asset", JSON.stringify(record)),
        cand("openbot/skills/ob-skill/SKILL.md", `agents/${key}/skills/ob-skill/SKILL.md`, "skill", "---\nname: ob-skill\ndescription: OB skill\n---\nHelp\n", { skill_name: "ob-skill" }),
        cand("openbot/workspace/AGENTS.md", `agents/${key}/workspace/AGENTS.md`, "instructions", "OpenBot instructions."),
        cand("openbot/avatar.png", `agents/${key}/avatar.png`, "avatar", TINY_PNG),
      ],
      skipped: [{ path: "workspace/tmp/skip.log", reason: "excluded_by_ignore" }],
      unrestorable: [{ category: "sessions_and_transcripts", summary: "Chats are not copied." }],
    },
  });
}

function makeBigOpenBotFolderBundle(): BundlePayload {
  return buildBundle({
    snapshot_id: "snap-ob-folder",
    created_at: "2026-12-19T09:30:00.000Z",
    agent_uid: "uid-big-ob-folder",
    collection: {
      source: { runtime: "openbot", runtime_agent_id: "folder-ob" },
      agent: {
        name: "folder-ob",
        display_name: "Folder OpenBot",
        routines_metadata: [
          { name: "Empty routine", instruction: "", active: true, schedule: { kind: "daily", time: "09:00" } },
          { name: "Valid routine", instruction: "Ping", active: false, schedule: { kind: "daily", time: "09:00" } },
        ],
      },
      candidates: [
        cand("openbot/AGENTS.md", "AGENTS.md", "instructions", "Folder instructions"),
        cand("openbot/MEMORY.md", "MEMORY.md", "memory_curated", "- [essential] Folder memory one\n- Folder memory two"),
        cand("openbot/skills/f-skill/SKILL.md", ".agents/skills/f-skill/SKILL.md", "skill", "---\nname: f-skill\ndescription: Folder skill\n---\nBody", { skill_name: "f-skill" }),
      ],
      skipped: [],
      unrestorable: [],
    },
  });
}

function makeBigBuzzBundle(): BundlePayload {
  return buildBundle({
    snapshot_id: "snap-buzz-big",
    created_at: "2026-12-19T10:00:00.000Z",
    agent_uid: "uid-big-buzz",
    collection: {
      source: { runtime: "buzz", runtime_agent_id: "big-buzz" },
      agent: {
        name: "big-buzz",
        display_name: "Big Buzz",
        description: "Buzz persona description",
        model: "claude-opus-4",
        provider: "anthropic",
        runtime_hint: "buzz-acp",
        declared_mcp_servers: ["buzz-mcp"],
        buzz_npub: "npub1example",
        buzz_relay_url: "wss://relay.example",
      },
      candidates: [
        cand("buzz/personas/big-buzz.persona.md", "personas/big-buzz.persona.md", "persona", "Buzz system prompt."),
        cand("buzz/engrams/mem-1.md", "buzz-nip-ae-engrams.jsonl#mem/one", "memory_engram", "Buzz memory one.", { engram_slug: "mem/one" }),
        cand("buzz/skills/b-skill/SKILL.md", "skills/b-skill/SKILL.md", "skill", "---\nname: b-skill\ndescription: Buzz skill\n---\nBody", { skill_name: "b-skill" }),
        cand("buzz/avatar.png", "assets/avatar.png", "avatar", TINY_PNG),
      ],
      skipped: [],
      unrestorable: [{ category: "nostr_keypair_binding", summary: "Private keys are never copied." }],
    },
  });
}

function assertEveryFileCoveredOnce(manifest: BundleManifest, list: Awaited<ReturnType<typeof makeMoveList>>): void {
  const seen = new Map<string, number>();
  for (const item of list.items) {
    expect(item.reasons).not.toContain("unplaced");
    for (const bp of item.bundle_paths) {
      seen.set(bp, (seen.get(bp) ?? 0) + 1);
    }
  }
  for (const entry of manifest.files) {
    if (isOpenClawJobsFile(entry)) continue;
    expect(seen.get(entry.bundle_path), `bundle_path ${entry.bundle_path} count`).toBe(1);
  }
}

describe("makeMoveList across all 9 runtime pairs", () => {
  const sources = [
    { name: "openclaw", bundle: () => makeBigOpenClawBundle(false) },
    { name: "openbot-record", bundle: () => makeBigOpenBotRecordBundle() },
    { name: "openbot-folder", bundle: () => makeBigOpenBotFolderBundle() },
    { name: "buzz", bundle: () => makeBigBuzzBundle() },
  ] as const;
  const targets: RuntimeKind[] = ["openclaw", "openbot", "buzz"];

  for (const src of sources) {
    for (const target of targets) {
      it(`${src.name} -> ${target}: covers every file once, zero unplaced, and matches real output counts`, async () => {
        const bundle = src.bundle();
        const list = await makeMoveList(bundleSourceOf(bundle), target, { now: CLOCK });

        assertEveryFileCoveredOnce(bundle.manifest, list);
        expect(list.source_runtime).toBe(bundle.manifest.source.runtime);
        expect(list.target_runtime).toBe(target);
        expect(list.copied_at).toBe(bundle.manifest.created_at);
        expect(list.snapshot_id).toBe(bundle.manifest.snapshot_id);
        expect(list.refused).toBeNull();

        if (bundle.manifest.source.runtime !== target) {
          expect(list.counts.jobs_on).toBe(0);
        }

        // Compare against real output files
        if (target === "openbot") {
          const out = importBundleToOpenBotZip(bundle, { now: CLOCK });
          const unzipped = unzipSync(out.zipBytes);
          const zipKeys = Object.keys(unzipped);
          expect(list.counts.files).toBe(zipKeys.length);
          expect(list.counts).toEqual(out.list.counts);
          for (const item of list.items) {
            if (typeof item.target_path === "string" && !item.target_path.includes("#")) {
              if (item.kind === "skill") {
                expect(
                  zipKeys.some((k) => k === item.target_path || k.startsWith(`${item.target_path}/`)),
                  `missing skill folder ${item.target_path} in zip`,
                ).toBe(true);
              } else {
                expect(item.target_path in unzipped, `missing ${item.target_path} in zip`).toBe(true);
              }
            }
          }
        } else if (target === "buzz") {
          const out = importBundleToBuzzPack(bundle);
          const packKeys = [...out.files.keys()];
          expect(list.counts.files).toBe(out.files.size);
          expect(list.counts).toEqual({
            ...out.list.counts,
            ...(src.name === "openbot-record" ? { archived_memories: 2 } : {}),
          });
          for (const item of list.items) {
            if (typeof item.target_path === "string" && !item.target_path.includes("#")) {
              if (item.kind === "skill") {
                expect(
                  packKeys.some((k) => k === item.target_path || k.startsWith(`${item.target_path}/`)),
                  `missing skill folder ${item.target_path} in buzz pack`,
                ).toBe(true);
              } else {
                expect(out.files.has(item.target_path), `missing ${item.target_path} in buzz pack`).toBe(true);
              }
            }
          }
        } else {
          const dir = makeTmp();
          const adapter = new OpenClawAdapter();
          const restored = await adapter.restore(bundle, { target_dir: dir });
          expect(list.counts.files).toBe(restored.restored_files.length);
          for (const item of list.items) {
            if (typeof item.target_path === "string") {
              expect(existsSync(join(dir, item.target_path)), `missing ${item.target_path} on disk`).toBe(true);
            }
          }
        }

        // OpenBot record -> another platform notes archived memories and access limits
        if (src.name === "openbot-record" && target !== "openbot") {
          expect(list.counts.archived_memories).toBe(2);
          expect(list.items.some((i) => i.name === "Archived memories" && i.group === "stays_behind")).toBe(true);
          expect(list.items.some((i) => i.name === "Access limits" && i.group === "stays_behind")).toBe(true);
        }
      });
    }
  }

  it("refuses OpenClaw target with untrusted files and never leaks untrusted text into comes_along", async () => {
    const bundle = makeBigOpenClawBundle(true);
    const ocList = await makeMoveList(bundleSourceOf(bundle), "openclaw", { now: CLOCK });
    expect(ocList.refused).toMatch(/quarantined/i);
    assertEveryFileCoveredOnce(bundle.manifest, ocList);

    const obList = await makeMoveList(bundleSourceOf(bundle), "openbot", { now: CLOCK });
    assertEveryFileCoveredOnce(bundle.manifest, obList);
    const badItem = obList.items.find((i) => i.bundle_paths.includes("workspace/clash/a.md"));
    const goodItem = obList.items.find((i) => i.bundle_paths.includes("workspace/clash/b.md"));
    expect(badItem?.group).toBe("stays_behind");
    expect(badItem?.reasons).toContain("untrusted");
    expect(goodItem?.group).not.toBe("stays_behind");

    const bzList = await makeMoveList(bundleSourceOf(bundle), "buzz", { now: CLOCK });
    assertEveryFileCoveredOnce(bundle.manifest, bzList);
    const badBuzz = bzList.items.find((i) => i.bundle_paths.includes("workspace/clash/a.md"));
    expect(badBuzz?.group).toBe("stays_behind");
    expect(badBuzz?.reasons).toContain("untrusted");
  });

  it("matches streamOpenBotZip list and archive for the same copy and now", async () => {
    const bundle = makeBigOpenClawBundle(true);
    const listed = await makeMoveList(bundleSourceOf(bundle), "openbot", { now: CLOCK });
    const streamed = await streamOpenBotZip(bundleSourceOf(bundle), { now: CLOCK });
    for await (const _chunk of streamed.chunks) {
      // consume stream so reader closes cleanly
    }
    expect(streamed.list).toEqual(listed);
  });

  it("never includes memory, instruction, or job prompt text in the list", async () => {
    const memMarker = "SECRET_MEMORY_BODY_MARKER_9911";
    const instMarker = "SECRET_INSTRUCTION_BODY_MARKER_9922";
    const jobMarker = "SECRET_JOB_PROMPT_MARKER_9933";
    const bundle = buildBundle({
      snapshot_id: "snap-markers",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-markers",
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "marker-agent" },
        agent: { name: "marker-agent", display_name: "Marker Agent" },
        candidates: [
          cand("workspace/AGENTS.md", "AGENTS.md", "instructions", instMarker),
          cand("workspace/MEMORY.md", "MEMORY.md", "memory_curated", `- ${memMarker}`),
          cand(
            OPENCLAW_JOBS_BUNDLE_PATH,
            OPENCLAW_JOBS_BUNDLE_PATH,
            "runtime_asset",
            JSON.stringify({
              format: OPENCLAW_JOBS_FORMAT,
              version: OPENCLAW_JOBS_VERSION,
              jobs: [
                {
                  name: "Safe Job Name",
                  kind: "prompt",
                  instruction: jobMarker,
                  enabled: true,
                  schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
                  delivery: null,
                  own_model: false,
                  tool_limits: false,
                  private_notes: false,
                  condition: false,
                  active_hours: false,
                },
              ],
            }),
          ),
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    for (const target of targets) {
      const list = await makeMoveList(bundleSourceOf(bundle), target, { now: CLOCK });
      const text = JSON.stringify(list);
      expect(text).not.toContain(memMarker);
      expect(text).not.toContain(instMarker);
      expect(text).not.toContain(jobMarker);
    }
  });

  it("keeps read memory bounded for a lazy source with many large files", async () => {
    const fileSize = 256 * 1024;
    const files: CollectedCandidateFile[] = [];
    for (let i = 0; i < 40; i++) {
      const body = ENC.encode(`- note ${i} ${"z".repeat(fileSize - 20)}`);
      files.push({
        bundle_path: `workspace/assets/blob-${i}.bin`,
        runtime_path: `assets/blob-${i}.bin`,
        slot: "runtime_asset",
        bytes: body,
        executable: false,
        trust_state: "trusted",
      });
    }
    const manifest: BundleManifest = buildBundle({
      snapshot_id: "snap-lazy",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-lazy",
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "lazy-agent" },
        agent: { name: "lazy-agent", display_name: "Lazy Agent" },
        candidates: [],
        skipped: [],
        unrestorable: [],
      },
    }).manifest;
    const blobs = new Map<string, Uint8Array>();
    for (const f of files) {
      blobs.set(f.bundle_path, f.bytes);
      manifest.files.push({
        bundle_path: f.bundle_path,
        runtime_path: f.runtime_path,
        slot: f.slot,
        sha256: sha256Hex(f.bytes),
        bytes: f.bytes.byteLength,
        executable: false,
        trust_state: "trusted",
      });
    }

    let reads = 0;
    const lazySource = {
      manifest,
      read(file: BundleManifest["files"][number]) {
        reads++;
        return blobs.get(file.bundle_path)!;
      },
    };
    const list = await makeMoveList(lazySource, "openbot", { now: CLOCK });
    expect(reads).toBe(0);
    expect(list.counts.files).toBe(41); // 40 assets + openbot-transfer.json
  });

  it("keeps openclaw/automations.json as a normal file item for non-OpenClaw sources across all targets", async () => {
    for (const srcRuntime of ["buzz", "openbot"] as const) {
      const bundle = buildBundle({
        snapshot_id: `snap-non-oc-jobs-${srcRuntime}`,
        created_at: "2026-12-19T10:00:00.000Z",
        agent_uid: `uid-non-oc-${srcRuntime}`,
        collection: {
          source: { runtime: srcRuntime, runtime_agent_id: "agent-1" },
          agent: { name: "agent-1", display_name: "Agent One" },
          candidates: [
            cand(OPENCLAW_JOBS_BUNDLE_PATH, OPENCLAW_JOBS_BUNDLE_PATH, "runtime_asset", "{}"),
          ],
          skipped: [{ path: OPENCLAW_JOBS_BUNDLE_PATH, reason: "excluded_by_ignore" }],
          unrestorable: [],
        },
      });

      for (const target of targets) {
        const list = await makeMoveList(bundleSourceOf(bundle), target, { now: CLOCK });
        const fileItems = list.items.filter((i) => i.bundle_paths.includes(OPENCLAW_JOBS_BUNDLE_PATH));
        expect(fileItems, `${srcRuntime} -> ${target} file item`).toHaveLength(1);
        expect(fileItems[0]!.group).toBe("stays_behind");
        expect(fileItems[0]!.reasons).toContain("no_place");
        const skipItems = list.items.filter(
          (i) => i.name === OPENCLAW_JOBS_BUNDLE_PATH && i.reasons.includes("not_in_copy"),
        );
        expect(skipItems, `${srcRuntime} -> ${target} skipped item`).toHaveLength(1);
      }
    }
  });

  it("reports accurate jobs status for OpenBot (record, folder-only, untrusted) and Buzz", async () => {
    const recList = await makeMoveList(bundleSourceOf(makeBigOpenBotRecordBundle()), "buzz", { now: CLOCK });
    expect(recList.jobs.status).toBe("read");

    const folderList = await makeMoveList(bundleSourceOf(makeBigOpenBotFolderBundle()), "buzz", { now: CLOCK });
    expect(folderList.jobs.status).toBe("read");

    const folderWithoutRoutines = buildBundle({
      snapshot_id: "snap-ob-noroutines",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-ob-nr",
      collection: {
        source: { runtime: "openbot", runtime_agent_id: "ob-nr" },
        agent: { name: "ob-nr", display_name: "OB Folder Only" },
        candidates: [cand("openbot/AGENTS.md", "AGENTS.md", "instructions", "hi")],
        skipped: [],
        unrestorable: [],
      },
    });
    const nrList = await makeMoveList(bundleSourceOf(folderWithoutRoutines), "buzz", { now: CLOCK });
    expect(nrList.jobs.status).toBe("not_in_copy");
    expect(nrList.jobs.reason).toBe("An OpenBot folder does not hold the scheduled jobs.");

    const quarantinedRec = buildBundle({
      snapshot_id: "snap-ob-qrec",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-ob-qrec",
      collection: {
        source: { runtime: "openbot", runtime_agent_id: "ob-qrec" },
        agent: {
          name: "ob-qrec",
          display_name: "OB Q",
          routines_metadata: [{ name: "R", instruction: "Go", active: true }],
        },
        candidates: [
          cand("openbot/agent.json", "agents/ob-qrec/agent.json", "runtime_asset", "{}", {
            trust_state: "quarantined",
          }),
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const qList = await makeMoveList(bundleSourceOf(quarantinedRec), "buzz", { now: CLOCK });
    expect(qList.jobs.status).toBe("not_read");

    const buzzList = await makeMoveList(bundleSourceOf(makeBigBuzzBundle()), "openbot", { now: CLOCK });
    expect(buzzList.jobs.status).toBe("not_applicable");
  });

  it("rethrows read errors from openbot/agent.json in makeMoveList instead of swallowing them", async () => {
    const bundle = makeBigOpenBotRecordBundle();
    const failingSource = {
      manifest: bundle.manifest,
      read(file: BundleManifest["files"][number]) {
        if (file.bundle_path === "openbot/agent.json") {
          throw new Error("record read boom");
        }
        return bundle.blobs.get(file.bundle_path)!;
      },
    };
    await expect(makeMoveList(failingSource, "buzz", { now: CLOCK })).rejects.toThrow("record read boom");
  });

  it("marks Buzz prompt files as whole, partial, or stays_behind when text hits the limit", async () => {
    const marker = "TAIL_USER_MD_MARKER_NEVER_IN_BUZZ";
    const bigAgents = "A".repeat(270_000);
    const bundle = buildBundle({
      snapshot_id: "snap-buzz-cut",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-buzz-cut",
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "cut-agent" },
        agent: { name: "cut-agent", display_name: "Cut Agent" },
        candidates: [
          cand("workspace/00-intro.md", "00-intro.md", "instructions", "Short intro."),
          cand("workspace/AGENTS.md", "AGENTS.md", "instructions", bigAgents),
          cand("workspace/USER.md", "USER.md", "user_model", marker),
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const out = importBundleToBuzzPack(bundle);
    const personaKey = [...out.files.keys()].find((k) => k.endsWith(".persona.md"))!;
    const personaText = new TextDecoder().decode(out.files.get(personaKey)!);
    expect(personaText).not.toContain(marker);

    const list = await makeMoveList(bundleSourceOf(bundle), "buzz", { now: CLOCK });
    const idItem = list.items.find((i) => i.bundle_paths.includes("workspace/00-intro.md"))!;
    const agentsItem = list.items.find((i) => i.bundle_paths.includes("workspace/AGENTS.md"))!;
    const userItem = list.items.find((i) => i.bundle_paths.includes("workspace/USER.md"))!;

    expect(idItem.group).toBe("comes_along");
    expect(idItem.reasons).not.toContain("too_long");
    expect(agentsItem.group).toBe("changes");
    expect(agentsItem.reasons).toContain("too_long");
    expect(userItem.group).toBe("stays_behind");
    expect(userItem.target_path).toBeNull();
    expect(userItem.reasons).toContain("too_long");
    expect(userItem.notes[0]).toMatch(/Does not fit in the Buzz prompt/);
  });

  it("marks Buzz core memory files as whole, partial, or stays_behind when core hits NIP-44 limit", async () => {
    const marker = "TAIL_CORE_MARKER_NEVER_IN_BUZZ";
    const bundle = buildBundle({
      snapshot_id: "snap-buzz-core-cut",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-buzz-core-cut",
      collection: {
        source: { runtime: "buzz", runtime_agent_id: "core-cut" },
        agent: { name: "core-cut", display_name: "Core Cut" },
        candidates: [
          cand("buzz/engrams/c0.md", "nip-ae:core", "memory_engram", "Short core intro.", { engram_slug: "core" }),
          cand("buzz/engrams/c1.md", "nip-ae:core-1", "memory_engram", "C".repeat(70_000), { engram_slug: "core" }),
          cand("buzz/engrams/c2.md", "nip-ae:core-2", "memory_engram", marker, { engram_slug: "core" }),
        ],
        skipped: [],
        unrestorable: [],
      },
    });

    const out = importBundleToBuzzPack(bundle);
    const coreText = new TextDecoder().decode(out.files.get("buzz-nip-ae-engrams.jsonl")!);
    expect(coreText).not.toContain(marker);

    const list = await makeMoveList(bundleSourceOf(bundle), "buzz", { now: CLOCK });
    const c0 = list.items.find((i) => i.bundle_paths.includes("buzz/engrams/c0.md"))!;
    const c1 = list.items.find((i) => i.bundle_paths.includes("buzz/engrams/c1.md"))!;
    const c2 = list.items.find((i) => i.bundle_paths.includes("buzz/engrams/c2.md"))!;

    expect(c0.group).toBe("comes_along");
    expect(c0.reasons).not.toContain("too_long");
    expect(c1.group).toBe("changes");
    expect(c1.reasons).toContain("too_long");
    expect(c2.group).toBe("stays_behind");
    expect(c2.target_path).toBeNull();
    expect(c2.reasons).toContain("too_long");
    expect(c2.notes[0]).toMatch(/Does not fit in the Buzz core memory/);
  });

  it("marks OpenClaw identity settings as changes only when identity_config_override is set and IDENTITY.md exists", async () => {
    const withExisting = buildBundle({
      snapshot_id: "snap-oc-ovr-existing",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-oc-ovr-1",
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "ovr" },
        agent: {
          name: "ovr",
          display_name: "Override Name",
          theme: "Override Theme",
          emoji: "O",
          identity_config_override: true,
        },
        candidates: [cand("workspace/IDENTITY.md", "IDENTITY.md", "identity", "- Name: File Name\n")],
        skipped: [],
        unrestorable: [],
      },
    });
    const listExisting = await makeMoveList(bundleSourceOf(withExisting), "openclaw", { now: CLOCK });
    for (const label of ["Override Name", "Theme", "Emoji"]) {
      const item = listExisting.items.find((i) => i.name === label)!;
      expect(item.group).toBe("changes");
      expect(item.reasons).toContain("set_again");
      expect(item.notes[0]).toMatch(/openclaw\.json of the old agent sets this/);
    }

    const withGenerated = buildBundle({
      snapshot_id: "snap-oc-ovr-gen",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-oc-ovr-2",
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "ovr" },
        agent: {
          name: "ovr",
          display_name: "Override Name",
          theme: "Override Theme",
          emoji: "O",
          identity_config_override: true,
        },
        candidates: [],
        skipped: [],
        unrestorable: [],
      },
    });
    const listGenerated = await makeMoveList(bundleSourceOf(withGenerated), "openclaw", { now: CLOCK });
    for (const label of ["Override Name", "Theme", "Emoji"]) {
      const item = listGenerated.items.find((i) => i.name === label)!;
      expect(item.group).toBe("comes_along");
      expect(item.reasons).toEqual([]);
    }
  });

  it("prints plain words for OpenBot Access limits and deduplicates repeated skipped detail", async () => {
    const bundle = makeBigOpenClawBundle(false);
    const list = await makeMoveList(bundleSourceOf(bundle), "openbot", { now: CLOCK });
    const limits = list.items.find((i) => i.name === "Access limits")!;
    expect(limits.notes[0]).toContain('Access "Workspace only"');
    expect(limits.notes[0]).toContain("Computer Use off");
    expect(limits.notes[0]).not.toMatch(/computerUse|autoApprove|allowAutomation|allowNewChat/);

    const shared = list.items.find((i) => i.name === "~/.openclaw/skills/shared-one")!;
    expect(shared.notes).toEqual(["Shared host skill (not copied into the agent)"]);
  });

  it("checks Buzz relay system_prompt cut against the final relay text length", async () => {
    const marker = "RELAY_ONLY_TAIL_MARKER";
    const bundle = buildBundle({
      snapshot_id: "snap-buzz-relay-cut",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-buzz-relay-cut",
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "relay-cut" },
        agent: { name: "relay-cut", display_name: "Relay Cut" },
        candidates: [
          cand("workspace/00-intro.md", "00-intro.md", "instructions", "Short intro."),
          cand("workspace/AGENTS.md", "AGENTS.md", "instructions", "R".repeat(70_000)),
          cand("workspace/USER.md", "USER.md", "user_model", marker),
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const relayOut = importBundleToBuzzPack(bundle, { targetMode: "relay" });
    const idItem = relayOut.list.items.find((i) => i.bundle_paths.includes("workspace/00-intro.md"))!;
    const agentsItem = relayOut.list.items.find((i) => i.bundle_paths.includes("workspace/AGENTS.md"))!;
    const userItem = relayOut.list.items.find((i) => i.bundle_paths.includes("workspace/USER.md"))!;
    expect(idItem.group).toBe("comes_along");
    expect(agentsItem.group).toBe("changes");
    expect(agentsItem.reasons).toContain("too_long");
    expect(userItem.group).toBe("stays_behind");
    expect(userItem.target_path).toBeNull();
    expect(userItem.reasons).toContain("too_long");
  });
});
