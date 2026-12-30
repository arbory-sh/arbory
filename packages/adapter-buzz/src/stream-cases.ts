/**
 * Made-up bundles for the tests of the Buzz Persona Pack builder, and a short digest of what an import gives.
 * Only made-up data. Shared by the golden digests test and the streaming parity tests.
 */
import {
  buildBundle,
  sha256Hex,
  type BundlePayload,
  type CollectedCandidateFile,
  type CollectionResult,
  type FileSlot,
} from "@arbory/core";
import type { BuzzAgentMetadataExtension, BuzzImportOutput } from "./index.js";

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
  uid = "01940000-0000-7000-8000-0000000000cc",
): BundlePayload {
  return buildBundle({
    agent_uid: uid,
    snapshot_id: "01940000-0000-7000-8000-0000000000dd",
    created_at: "2026-01-01T00:00:00.000Z",
    actor: { kind: "migration" },
    collection: { skipped: [], unrestorable: [], ...collection },
  });
}

function allSlotsBundle(): BundlePayload {
  const bigMemory =
    Array.from({ length: 1_200 }, (_, i) => `- Entry ${i + 1}: "quoted" \\ path\tline 🚀 café`).join("\n") + "\n";
  const agent: CollectionResult["agent"] & BuzzAgentMetadataExtension = {
    name: "ops-relay",
    display_name: "Ops Relay",
    description: "Coordinates made-up services.",
    model: "model-x",
    runtime_hint: "buzz-acp",
    declared_mcp_servers: ["docs"],
    buzz_mcp_servers: [{ name: "docs", command: "npx", args: ["-y", "docs-server"] }],
  };
  return bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "ops-relay" },
    agent,
    candidates: [
      candidate("workspace/SOUL.md", "SOUL.md", "persona", "Calm and direct.\n"),
      candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", "Verify checksums first.\n"),
      candidate("workspace/USER.md", "USER.md", "user_model", ""),
      candidate("workspace/IDENTITY.md", "IDENTITY.md", "identity", "Name: Ops Relay\n"),
      candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", bigMemory),
      candidate("workspace/memory/notes.md", "memory/notes.md", "memory_engram", "Short engram.\n", {
        engram_slug: "mem/notes",
      }),
      candidate("workspace/memory/notes-b.md", "memory/notes-b.md", "memory_engram", "Colliding engram.\n", {
        engram_slug: "mem/notes",
      }),
      candidate("workspace/memory/2026-01-01.md", "memory/2026-01-01.md", "memory_daily", "Daily log.\n"),
      candidate("workspace/memory/empty.md", "memory/empty.md", "memory_daily", "   \n"),
      candidate("skills/audit/SKILL.md", "skills/audit/SKILL.md", "skill", "---\nname: audit\n---\nAudit.\n", {
        skill_name: "audit",
      }),
      candidate("skills/audit/run.sh", "skills/audit/run.sh", "skill", "#!/bin/sh\necho ok\n", {
        skill_name: "audit",
        executable: true,
      }),
      candidate("learned/audit/SKILL.md", "workshop-skills/audit/SKILL.md", "skill_learned", "Learned audit.\n", {
        skill_name: "audit",
      }),
      candidate("workspace/avatars/ops.png", "avatars/ops.png", "avatar", PNG_BYTES),
      candidate("workspace/avatars/extra.png", "avatars/extra.png", "avatar", PNG_BYTES),
      candidate("workspace/assets/blob.bin", "assets/blob.bin", "runtime_asset", noise(2_048, 11)),
    ],
  });
}

function truncatedCoreAndPromptBundle(): BundlePayload {
  const hugePrompt = "Prompt line with 🚀 and \"quotes\" and \\ slashes.\n".repeat(6_000);
  const hugeCore = "Core profile line 🚀 with escapes \"a\\b\".\n".repeat(2_000);
  return bundleOf({
    source: { runtime: "openbot", runtime_agent_id: "long-bot" },
    agent: { name: "long-bot", display_name: "Long Bot", description: "Has oversized core and prompt." },
    candidates: [
      candidate("openbot/SOUL.md", "SOUL.md", "persona", hugePrompt),
      candidate("openbot/AGENTS.md", "AGENTS.md", "instructions", "Tail instructions after cap.\n"),
      candidate("buzz/engrams/core.md", "nip-ae:core", "memory_engram", hugeCore, { engram_slug: "core" }),
      candidate("buzz/engrams/core-2.md", "nip-ae:core-2", "memory_engram", "Extra core line.\n", { engram_slug: "core" }),
    ],
  });
}

function buzzPersonaSourceBundle(): BundlePayload {
  const personaMd = [
    "---",
    "name: sentinel",
    "display_name: Sentinel",
    "description: Monitors relay traffic",
    "version: 2.1.0",
    "author: arbory-test",
    "temperature: 0.2",
    "max_context_tokens: 8192",
    "thread_replies: true",
    "subscribe:",
    "  - ops",
    "triggers:",
    "  mentions: true",
    "  keywords:",
    "    - alert",
    "mcp_servers:",
    "  - name: search",
    "    command: npx",
    "    args:",
    "      - -y",
    "      - search-mcp",
    "---",
    "",
    "You monitor made-up relay events.",
    "",
  ].join("\n");
  const agent: CollectionResult["agent"] & BuzzAgentMetadataExtension = {
    name: "sentinel",
    display_name: "Sentinel",
    description: "Monitors relay traffic",
    buzz_persona_config: { broadcast_replies: false, runtime: "buzz-acp" },
    buzz_nip_ap: {
      acp_command: "buzz-acp",
      session_policy: "channel",
      name_pool: ["Sentinel"],
      respond_to: "owner-only",
      parallelism: 2,
    },
  };
  return bundleOf({
    source: { runtime: "buzz", runtime_agent_id: "sentinel" },
    agent,
    candidates: [
      candidate("buzz/personas/sentinel.persona.md", "personas/sentinel.persona.md", "persona", personaMd),
      candidate("buzz/engrams/core.md", "nip-ae:core", "memory_engram", "Core sentinel profile.", {
        engram_slug: "core",
      }),
      candidate("buzz/assets/imported/meta.json", "assets/imported/meta.json", "runtime_asset", '{"ok":true}\n'),
    ],
  });
}

function emptyBundle(): BundlePayload {
  return bundleOf({
    source: { runtime: "generic", runtime_agent_id: "minimal" },
    agent: { name: "minimal", display_name: "Minimal" },
    candidates: [],
  });
}

function collisionsAndBoundariesBundle(): BundlePayload {
  const longSkillStem = "s".repeat(64);
  const longMemSlug = `mem/${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(60)}/${"d".repeat(60)}/leaf`; // ~251 chars
  const bigMemoryBody = Array.from({ length: 2_600 }, (_, i) => `- Chunked fact ${i + 1}: made-up detail for splitting`).join("\n") + "\n";

  const candidates: CollectedCandidateFile[] = [
    candidate("workspace/SOUL.md", "SOUL.md", "persona", "Collision test persona.\n"),
    // Many skill folders that give one slug (crosses single->double digit numbering)
    ...Array.from({ length: 25 }, (_, i) =>
      candidate(`skills/dup-${i}/SKILL.md`, `skills/dup-${i}/SKILL.md`, "skill", `---\nname: dup\n---\nDup ${i}.\n`, {
        skill_name: "dup",
      }),
    ),
    // Long skill names (over 64 characters) cut to one slug
    ...Array.from({ length: 15 }, (_, i) => {
      const longName = `${longSkillStem}-tail-${i}`;
      return candidate(`skills/long-${i}/SKILL.md`, `skills/long-${i}/SKILL.md`, "skill", `---\nname: ${longName}\n---\nLong ${i}.\n`, {
        skill_name: longName,
      });
    }),
    // Many memories that give one slug (crosses single->double digit numbering)
    ...Array.from({ length: 25 }, (_, i) =>
      candidate(`workspace/memory/same-${i}.md`, `memory/same-${i}.md`, "memory_engram", `Same memory ${i}.\n`, {
        engram_slug: "mem/same",
      }),
    ),
    // Long memory slugs near 255 bytes colliding with each other
    ...Array.from({ length: 12 }, (_, i) =>
      candidate(`workspace/memory/long-${i}.md`, `memory/long-${i}.md`, "memory_engram", `Long mem ${i}.\n`, {
        engram_slug: longMemSlug,
      }),
    ),
    // Existing memories that collide with chunked part names (`x-p2`, `x-2-p2`, etc.)
    candidate("workspace/memory/collide-p2.md", "memory/collide-p2.md", "memory_engram", "Existing x-p2.\n", {
      engram_slug: "mem/big-p2",
    }),
    candidate("workspace/memory/collide-2-p2.md", "memory/collide-2-p2.md", "memory_engram", "Existing x-2-p2.\n", {
      engram_slug: "mem/big-2-p2",
    }),
    candidate("workspace/memory/collide-p1.md", "memory/collide-p1.md", "memory_engram", "Existing x-p1.\n", {
      engram_slug: "mem/big-p1",
    }),
    // Memory over 64 KiB whose part names collide with existing memories
    candidate("workspace/memory/big.md", "memory/big.md", "memory_engram", bigMemoryBody, {
      engram_slug: "mem/big",
    }),
  ];

  return bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "buzz-edge" },
    agent: { name: "buzz-edge", display_name: "Buzz Edge" },
    candidates,
  });
}

export interface BuzzCase {
  name: string;
  bundle: () => BundlePayload;
  targetMode?: "pack" | "relay";
}

export const BUZZ_CASES: BuzzCase[] = [
  { name: "all slots with chunked memory and collisions (pack)", bundle: allSlotsBundle, targetMode: "pack" },
  { name: "all slots with chunked memory and collisions (relay)", bundle: allSlotsBundle, targetMode: "relay" },
  { name: "truncated prompt, NIP-AP and core profile (pack)", bundle: truncatedCoreAndPromptBundle, targetMode: "pack" },
  { name: "truncated prompt, NIP-AP and core profile (relay)", bundle: truncatedCoreAndPromptBundle, targetMode: "relay" },
  { name: "buzz persona source with frontmatter and nip-ap metadata", bundle: buzzPersonaSourceBundle, targetMode: "pack" },
  { name: "minimal empty bundle", bundle: emptyBundle, targetMode: "pack" },
  { name: "skill and memory slug collisions, long names, and colliding chunk parts (pack)", bundle: collisionsAndBoundariesBundle, targetMode: "pack" },
];

export function digestOfBuzzPack(result: BuzzImportOutput): { files: string; rest: string } {
  const fileEntries = [...result.files.entries()].map(([path, bytes]) => [path, sha256Hex(bytes), bytes.byteLength]);
  const report = { ...result.report, generated_at: "-" };
  return {
    files: sha256Hex(JSON.stringify(fileEntries)),
    rest: sha256Hex(
      JSON.stringify({
        manifest: result.manifest,
        nipApEvent: result.nipApEvent,
        engrams: result.engrams,
        report,
      }),
    ),
  };
}
