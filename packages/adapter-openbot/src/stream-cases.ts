/**
 * Made-up bundles for the tests of the OpenBot archive, and a short description of what an import gives.
 * Only made-up data. This file is not a test, so the tests of the stream and the golden digests share it.
 */
import {
  buildBundle,
  sha256Hex,
  type BundlePayload,
  type CollectedCandidateFile,
  type CollectionResult,
  type FileSlot,
} from "@arbory/core";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { exportFromOpenBotZip, type OpenBotImportOptions } from "./index.js";

const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures");
const enc = new TextEncoder();

export const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

/** Bytes that do not compress, from a fixed seed. */
export function noise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = (seed >>> 0) || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

export interface CandidateOptions {
  executable?: boolean;
  skill_name?: string;
  engram_slug?: string;
  trust_state?: CollectedCandidateFile["trust_state"];
}

export function candidate(
  bundle_path: string,
  runtime_path: string,
  slot: FileSlot,
  content: string | Uint8Array,
  options: CandidateOptions = {},
): CollectedCandidateFile {
  return {
    bundle_path,
    runtime_path,
    slot,
    bytes: typeof content === "string" ? enc.encode(content) : content,
    executable: options.executable ?? false,
    trust_state: options.trust_state ?? "trusted",
    ...(options.skill_name ? { skill_name: options.skill_name } : {}),
    ...(options.engram_slug ? { engram_slug: options.engram_slug } : {}),
  };
}

export function bundleOf(
  collection: Pick<CollectionResult, "source" | "agent" | "candidates"> & Partial<CollectionResult>,
  uid = "01940000-0000-7000-8000-0000000000aa",
): BundlePayload {
  return buildBundle({
    agent_uid: uid,
    snapshot_id: "01940000-0000-7000-8000-0000000000bb",
    created_at: "2026-01-01T00:00:00.000Z",
    actor: { kind: "migration" },
    collection: { skipped: [], unrestorable: [], ...collection },
  });
}

const bullets = (n: number, prefix: string): string =>
  Array.from({ length: n }, (_, i) => `- ${prefix} fact number ${i + 1} about the made-up service`).join("\n") + "\n";

export interface OpenBotCase {
  name: string;
  bundle: () => BundlePayload;
  options?: OpenBotImportOptions;
}

/** A skill folder with a SKILL.md that OpenBot accepts as it is. */
const goodSkill = (name: string) => `---\nname: ${name}\ndescription: Made-up skill ${name}\n---\nBody of ${name}.\n`;

function largeOpenClawBundle(): BundlePayload {
  return bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "ops" },
    agent: {
      name: "ops",
      display_name: "Ops Navigator",
      theme: "Reliability",
      routines_metadata: [
        { name: "Nightly Check", instruction: "Run diagnostics", active: true, timezone: "Europe/Stockholm", schedule: { kind: "cron", expr: "0 2 * * *" } },
        { name: "No instruction", instruction: "  ", active: true, schedule: { kind: "cron", expr: "0 3 * * *" } },
        { name: "Bad schedule", instruction: "Do it", active: true, schedule: { kind: "never" } },
        { name: "N".repeat(100), instruction: "I".repeat(100_050), active: false, schedule: { kind: "cron", expr: "0 4 * * *" } },
      ],
    },
    candidates: [
      candidate("workspace/SOUL.md", "SOUL.md", "persona", `---\ntitle: Soul\n---\n${"Calm and methodical. ".repeat(80)}`),
      candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", "Always verify checksums.\n"),
      candidate("workspace/USER.md", "USER.md", "user_model", ""),
      candidate("workspace/IDENTITY.md", "IDENTITY.md", "identity", "Name: Ops\n"),
      candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", `# Memory\n\n${bullets(300, "Curated")}- ${"L".repeat(700)}\r\n`),
      candidate("workspace/memory/engrams.md", "memory/engrams.md", "memory_engram", bullets(5, "Engram")),
      candidate("workspace/memory/2026-01-01.md", "memory/2026-01-01.md", "memory_daily", "daily one\n"),
      candidate("workspace/memory/Daily.md", "memory/Daily.md", "memory_daily", "daily two\n"),
      candidate("workspace/memory/.env", "memory/.env", "memory_daily", "not a secret, a made-up file name\n"),
      candidate("skills/audit/SKILL.md", "skills/audit/SKILL.md", "skill", goodSkill("audit"), { skill_name: "audit" }),
      candidate("skills/audit/run.sh", "skills/audit/run.sh", "skill", "#!/bin/sh\necho ok\n", { skill_name: "audit" }),
      candidate("skills/audit/data/table.csv", "skills/audit/data/table.csv", "skill", "a,b\n1,2\n", { skill_name: "audit", executable: true }),
      candidate("skills/plain/SKILL.md", "skills/plain/SKILL.md", "skill", "No frontmatter here.\nSecond line.\n", { skill_name: "plain" }),
      candidate("skills/bare/notes.md", "skills/bare/notes.md", "skill", "Only notes.\n", { skill_name: "bare" }),
      candidate("learned/audit/SKILL.md", "workshop-skills/audit/SKILL.md", "skill_learned", goodSkill("audit"), { skill_name: "audit" }),
      candidate("workspace/avatars/ops.png", "avatars/ops.png", "avatar", PNG_BYTES),
      candidate("workspace/avatars/other.png", "avatars/other.png", "avatar", PNG_BYTES),
      candidate("workspace/assets/blob.bin", "assets/blob.bin", "runtime_asset", noise(3000, 7)),
      candidate("workspace/assets/Blob.bin", "assets/Blob.bin", "runtime_asset", noise(2000, 8), { executable: true }),
      candidate("workspace/other/blob.bin", "assets/blob.bin", "runtime_asset", noise(1000, 9)),
      candidate("workspace/.git/config", ".git/config", "runtime_asset", "made-up\n"),
      candidate("workspace/empty.txt", "empty.txt", "runtime_asset", ""),
    ],
  });
}

function openBotSourceBundle(): BundlePayload {
  return bundleOf({
    source: { runtime: "openbot", runtime_agent_id: "helper" },
    agent: { name: "helper", display_name: "Helper", description: `---\nx: 1\n---\nFallback description`, title: "Helper title" },
    candidates: [
      candidate("openbot/MEMORY.md", "MEMORY.md", "memory_curated", "- [essential] Keep the lights on\n- [searchable] Look things up\n* plain star item\nline without bullet\n# heading\n"),
      candidate("openbot/skills/one/SKILL.md", "skills/one/SKILL.md", "skill", "---\nname: One\ndescription: first\n---\n", { skill_name: "One" }),
      candidate("openbot/skills/one-b/SKILL.md", "skills/one-b/SKILL.md", "skill", "---\nname: One\ndescription: second\n---\n", { skill_name: "One" }),
      candidate("openbot/avatar.png", "avatar.png", "avatar", new Uint8Array([1, 2, 3, 4])),
    ],
  });
}

function manySkillsBundle(): BundlePayload {
  const candidates: CollectedCandidateFile[] = [];
  for (let i = 0; i < 36; i++) {
    candidates.push(candidate(`skills/s${i}/SKILL.md`, `skills/s${i}/SKILL.md`, "skill", goodSkill(`s${i}`), { skill_name: `s${i}` }));
  }
  candidates.push(candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", bullets(12, "Few")));
  return bundleOf({ source: { runtime: "buzz" }, agent: { name: "many", display_name: "Many" }, candidates });
}

function buzzSourceBundle(): BundlePayload {
  return bundleOf({
    source: { runtime: "buzz" },
    agent: { name: "relay-bot", display_name: "Relay Bot" },
    candidates: [
      candidate("buzz/personas/relay-bot.persona.md", "personas/relay-bot.persona.md", "persona", "---\nname: relay-bot\n---\n\nYou relay.\n"),
      candidate("buzz/engrams/mem/notes.md", "mem/notes", "memory_engram", bullets(4, "Buzz"), { engram_slug: "mem/notes" }),
      candidate("buzz/assets/imported/logo.bin", "assets/imported/logo.bin", "runtime_asset", noise(500, 3)),
    ],
  });
}

function recordBundle(fixture: string, extra: CollectedCandidateFile[] = []): BundlePayload {
  const zip = new Uint8Array(readFileSync(join(FIXTURES_DIR, `${fixture}.zip`)));
  const collection = exportFromOpenBotZip(zip)[0]!;
  return bundleOf({ ...collection, candidates: [...collection.candidates, ...extra] });
}

function connectionBundle(): BundlePayload {
  const record = {
    key: "live-agent",
    arboryMemorySource: "connection",
    memories: [
      { text: "Live memory one", inclusion: "essential" },
      { text: "Live memory two [redacted]", inclusion: "searchable", hidden_by_openbot: true },
    ],
    archivedMemories: ["Old [redacted] memory"],
  };
  return bundleOf({
    source: { runtime: "openbot", runtime_agent_id: "live-agent" },
    agent: { name: "live-agent", display_name: "Live Agent" },
    candidates: [
      candidate("openbot/agent.json", "openbot/agent.json", "runtime_asset", JSON.stringify(record)),
      candidate("openbot-connection/memories.md", "openbot-connection/memories.md", "memory_curated", "- Live memory one\n- Live memory two\n"),
      candidate("openbot/AGENTS.md", "AGENTS.md", "instructions", "Rules of the live agent.\n"),
    ],
  });
}

function unreadableRecordBundle(): BundlePayload {
  return bundleOf({
    source: { runtime: "openbot", runtime_agent_id: "broken" },
    agent: { name: "broken", display_name: "Broken" },
    candidates: [
      candidate("openbot/agent.json", "openbot/agent.json", "runtime_asset", "{ not json"),
      candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", "Rules.\n"),
    ],
  });
}

function recordEdgeCasesBundle(): BundlePayload {
  const key = "k";
  const workspaceDir = `agents/${key}/workspace`;
  const record = {
    key,
    name: "Edge Agent",
    provider: "codex",
    model: "test-model",
    files: workspaceDir,
    skills: [
      `agents/${key}/skills/absent-one`,
      `agents/${key}/skills/absent-two`,
      `agents/${key}/skills/p1/foo`,
      `agents/${key}/skills/p2/foo`,
      `agents/${key}/skills/p3/foo`,
      `agents/${key}/skills/p4/foo`,
      `agents/${key}/skills/p1`,
      `agents/${key}/skills/p1`, // duplicate listed root
      `agents/${key}/skills/p2`,
      `agents/${key}/skills/a`,
      `agents/${key}/skills/a/skills/b`,
      `${workspaceDir}/arbory-skills/before-ws`,
      workspaceDir,
      `${workspaceDir}/arbory-skills/after-ws`,
      `${workspaceDir}/.agents`,
    ],
    memories: [{ text: "Edge memory", inclusion: "essential" }],
    routines: [],
    archivedMemories: [],
    oneTimeRoutines: [],
    webhookRoutines: [],
  };

  const candidates: CollectedCandidateFile[] = [
    candidate("openbot/agent.json", `agents/${key}/agent.json`, "runtime_asset", JSON.stringify(record)),
    // 60 folders without a SKILL.md in .agents/skills/
    ...Array.from({ length: 60 }, (_, i) => {
      const id = String(i).padStart(2, "0");
      return candidate(
        `openbot/folder/bare-${id}/notes.md`,
        `.agents/skills/bare-${id}/notes.md`,
        "skill",
        `Bare notes ${id}\n`,
        { skill_name: `bare-${id}` },
      );
    }),
    // Several folders with a SKILL.md (including rewritten frontmatter and colliding display names)
    candidate("openbot/folder/good-0/SKILL.md", ".agents/skills/good-0/SKILL.md", "skill", goodSkill("good-0"), { skill_name: "good-0" }),
    candidate("openbot/folder/good-1/SKILL.md", ".agents/skills/good-1/SKILL.md", "skill", "No frontmatter for good-1.\n", { skill_name: "good-1" }),
    candidate("openbot/folder/good-2/SKILL.md", ".agents/skills/good-2/SKILL.md", "skill", goodSkill("same-display"), { skill_name: "good-2" }),
    candidate("openbot/folder/good-3/SKILL.md", ".agents/skills/good-3/SKILL.md", "skill", goodSkill("same-display"), { skill_name: "good-3" }),
    candidate("openbot/folder/good-4/SKILL.md", ".agents/skills/good-4/SKILL.md", "skill", goodSkill("good-4"), { skill_name: "good-4" }),
    // Skill packs p1 and p2 holding the same skill name, plus folder files that must go back into the pack
    candidate("openbot/skills/p1/SKILL.md", `agents/${key}/skills/p1/SKILL.md`, "skill", goodSkill("pack-one"), { skill_name: "p1" }),
    candidate("openbot/skills/p1/skills/shared-x/SKILL.md", `agents/${key}/skills/p1/skills/shared-x/SKILL.md`, "skill", goodSkill("shared-x"), { skill_name: "p1" }),
    candidate("openbot/skills/p1/skills/shared-x/info.md", `agents/${key}/skills/p1/skills/shared-x/info.md`, "skill", "p1 info\n", { skill_name: "p1" }),
    candidate("openbot/skills/p1/skills/p1-only/a.md", `agents/${key}/skills/p1/skills/p1-only/a.md`, "skill", "p1 only\n", { skill_name: "p1" }),
    candidate("openbot/skills/p2/skills/shared-x/SKILL.md", `agents/${key}/skills/p2/skills/shared-x/SKILL.md`, "skill", goodSkill("shared-x-2"), { skill_name: "p2" }),
    candidate("openbot/skills/p2/skills/shared-x/extra.md", `agents/${key}/skills/p2/skills/shared-x/extra.md`, "skill", "p2 extra\n", { skill_name: "p2" }),
    candidate("openbot/folder/shared-x/from-folder.md", ".agents/skills/shared-x/from-folder.md", "skill", "back into p1\n", { skill_name: "shared-x" }),
    candidate("openbot/folder/p1-only/from-folder.md", ".agents/skills/p1-only/from-folder.md", "skill", "p1 only folder\n", { skill_name: "p1-only" }),
    // Nested listed roots
    candidate("openbot/skills/a/SKILL.md", `agents/${key}/skills/a/SKILL.md`, "skill", goodSkill("nested-a"), { skill_name: "a" }),
    candidate("openbot/skills/a/a.md", `agents/${key}/skills/a/a.md`, "skill", "root a\n", { skill_name: "a" }),
    candidate("openbot/skills/a/skills/b/SKILL.md", `agents/${key}/skills/a/skills/b/SKILL.md`, "skill", goodSkill("nested-b"), { skill_name: "b" }),
    candidate("openbot/skills/a/skills/b/b.md", `agents/${key}/skills/a/skills/b/b.md`, "skill", "nested b\n", { skill_name: "b" }),
    // Listed roots with the same last name `foo` and different content (plus one identical copy), no SKILL.md
    candidate("openbot/skills/p1/foo/note.txt", `agents/${key}/skills/p1/foo/note.txt`, "skill", "foo from p1\n", { skill_name: "foo" }),
    candidate("openbot/skills/p2/foo/note.txt", `agents/${key}/skills/p2/foo/note.txt`, "skill", "foo from p2\n", { skill_name: "foo" }),
    candidate("openbot/skills/p3/foo/note.txt", `agents/${key}/skills/p3/foo/note.txt`, "skill", "foo from p3\n", { skill_name: "foo" }),
    candidate("openbot/skills/p4/foo/note.txt", `agents/${key}/skills/p4/foo/note.txt`, "skill", "foo from p1\n", { skill_name: "foo" }),
    // Listed roots equal to workspace, inside arbory-skills (before and after workspace), and equal to <workspace>/.agents
    candidate("openbot/ws/readme.md", `${workspaceDir}/readme.md`, "runtime_asset", "ws root\n"),
    candidate("openbot/ws/before.md", `${workspaceDir}/arbory-skills/before-ws/doc.md`, "runtime_asset", "before ws\n"),
    candidate("openbot/ws/after.md", `${workspaceDir}/arbory-skills/after-ws/doc.md`, "runtime_asset", "after ws\n"),
    candidate("openbot/ws/agents-meta.txt", `${workspaceDir}/.agents/meta.txt`, "runtime_asset", "dot agents\n"),
    // OpenBot's own skills in .agents, .claude, and agents/<key>/skills
    candidate("openbot/own/a/marker.json", ".agents/skills/own-a/.openbot-managed.json", "skill", '{"managed":true}\n', { skill_name: "own-a" }),
    candidate("openbot/own/a/SKILL.md", ".agents/skills/own-a/SKILL.md", "skill", goodSkill("own-a"), { skill_name: "own-a" }),
    candidate("openbot/own/b/marker.json", ".claude/skills/own-b/.openbot-managed.json", "skill", '{"managed":true}\n', { skill_name: "own-b" }),
    candidate("openbot/own/b/SKILL.md", ".claude/skills/own-b/SKILL.md", "skill", goodSkill("own-b"), { skill_name: "own-b" }),
    candidate("openbot/own/c/marker.json", `agents/${key}/skills/own-c/.openbot-managed.json`, "skill", '{"managed":true}\n', { skill_name: "own-c" }),
    candidate("openbot/own/c/SKILL.md", `agents/${key}/skills/own-c/SKILL.md`, "skill", goodSkill("own-c"), { skill_name: "own-c" }),
    // File with the same name as a folder, in another case, plus duplicate-case sibling
    candidate("openbot/ws/case-a.txt", "notes/Case.txt", "runtime_asset", "upper\n"),
    candidate("openbot/ws/case-b.txt", "notes/case.txt", "runtime_asset", "lower\n"),
    candidate("openbot/ws/dir-file", "notes/dir", "runtime_asset", "file named dir\n"),
    candidate("openbot/ws/dir-child.txt", "notes/Dir/inside.txt", "runtime_asset", "inside Dir\n"),
  ];

  return bundleOf({
    source: { runtime: "openbot", runtime_agent_id: key },
    agent: { name: key, display_name: "Edge Agent" },
    candidates,
  });
}

function openClawCollisionsBundle(): BundlePayload {
  const candidates: CollectedCandidateFile[] = [
    candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", "Collision test.\n"),
    // Many files with one runtime_path (numbered names)
    ...Array.from({ length: 25 }, (_, i) =>
      candidate(`workspace/multi/f-${i}.txt`, "assets/same.txt", "runtime_asset", `content ${i}\n`),
    ),
    // Names that differ only in case and Unicode form
    candidate("workspace/case/a.txt", "assets/Name.txt", "runtime_asset", "cap\n"),
    candidate("workspace/case/b.txt", "assets/name.txt", "runtime_asset", "low\n"),
    candidate("workspace/case/c.txt", "assets/NAME.txt", "runtime_asset", "all\n"),
    candidate("workspace/case/nfc.txt", "assets/caf\u00e9.txt", "runtime_asset", "nfc\n"),
    candidate("workspace/case/nfd.txt", "assets/cafe\u0301.txt", "runtime_asset", "nfd\n"),
    // A file that has the name of a folder in another case
    candidate("workspace/fold/file", "assets/target", "runtime_asset", "as file\n"),
    candidate("workspace/fold/a.txt", "assets/Target/a.txt", "runtime_asset", "in folder A\n"),
    candidate("workspace/fold/b.txt", "assets/TARGET/b.txt", "runtime_asset", "in folder B\n"),
    // Same-case file against folder (different content)
    candidate("workspace/exact/file", "assets/exact", "runtime_asset", "exact file\n"),
    candidate("workspace/exact/sub.txt", "assets/exact/sub.txt", "runtime_asset", "exact child\n"),
  ];
  return bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "collide" },
    agent: { name: "collide", display_name: "Collide" },
    candidates,
  });
}

export const OPENBOT_CASES: OpenBotCase[] = [
  { name: "openclaw agent with every slot, truncation and collisions", bundle: largeOpenClawBundle },
  { name: "the same with a small memory limit", bundle: largeOpenClawBundle, options: { memoryLimit: 3 } },
  { name: "openbot source with tags and equal skill names", bundle: openBotSourceBundle },
  { name: "more skills than OpenBot takes", bundle: manySkillsBundle },
  { name: "buzz source", bundle: buzzSourceBundle },
  { name: "memories read from the connection", bundle: connectionBundle },
  { name: "record that cannot be read", bundle: unreadableRecordBundle },
  { name: "record of an export, files off", bundle: () => recordBundle("openbot-0.94-transfer-files-off") },
  { name: "record of an export, files on", bundle: () => recordBundle("openbot-0.94-transfer-files-on") },
  {
    name: "record of an export with folder files",
    bundle: () =>
      recordBundle("openbot-0.94-transfer-files-off", [
        candidate("openbot/folder/AGENTS.md", "AGENTS.md", "instructions", "# Folder rules\n"),
        candidate("openbot/folder/notes.txt", "notes.txt", "runtime_asset", "Notes\n"),
        candidate("openbot/folder/run.sh", "tools/run.sh", "runtime_asset", "#!/bin/sh\n", { executable: true }),
        candidate("openbot/folder/skills/local/SKILL.md", ".agents/skills/local/SKILL.md", "skill", "local skill, no frontmatter\n", { skill_name: "local" }),
        candidate("openbot/folder/skills/local/a.md", ".agents/skills/local/a.md", "skill", "a\n", { skill_name: "local" }),
        candidate("openbot/folder/skills/loose.md", ".agents/skills/loose.md", "skill", "loose\n", { skill_name: "loose" }),
        candidate("openbot/folder/claude/b/SKILL.md", ".claude/skills/b/SKILL.md", "skill", goodSkill("b"), { skill_name: "b" }),
        candidate("openbot/folder/claude2/b/SKILL.md", ".agents/skills/b/SKILL.md", "skill", goodSkill("b"), { skill_name: "b" }),
        candidate("openbot/folder/dot/x", ".openbot/x", "runtime_asset", "x\n"),
        candidate("openbot/folder/dup1", "dup.txt", "runtime_asset", "same\n"),
        candidate("openbot/folder/dup2", "Dup.txt", "runtime_asset", "same\n"),
        candidate("openbot/folder/avatar.png", "avatar.png", "avatar", PNG_BYTES),
      ]),
  },
  { name: "record source with bare folders, packs, nested and special roots, and own skills", bundle: recordEdgeCasesBundle },
  { name: "openclaw source with repeated runtime path, case and file-vs-folder clashes", bundle: openClawCollisionsBundle },
];

/** The entries of an archive, in order, with their attributes and the digest of each. */
export function describeArchive(zipBytes: Uint8Array): Array<{ name: string; sha256: string; bytes: number }> {
  return Object.entries(unzipSync(zipBytes)).map(([name, bytes]) => ({ name, sha256: sha256Hex(bytes), bytes: bytes.byteLength }));
}

/** A short digest of what an import gives, to compare with a digest that was taken before a change. */
export function digestOfImport(result: { zipBytes: Uint8Array; manifest: unknown; report: unknown }): { zip: string; rest: string } {
  const report = result.report as { generated_at?: string };
  return {
    zip: sha256Hex(result.zipBytes),
    rest: sha256Hex(JSON.stringify({ manifest: result.manifest, report: { ...report, generated_at: "-" } })),
  };
}
