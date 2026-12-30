import { bundleSourceOf, type CollectionResult } from "@arbory/core";
import { scanTextForSecrets } from "@arbory/scanner";
import { createServer, type Server } from "node:http";
import { finalizeEvent, generateSecretKey, getPublicKey, type Event as NostrEvent } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  BUZZ_MAX_BODY_BYTES,
  exportFromBuzzRelay,
  exportFromBuzzRelayEvents,
  importBundleToBuzzPack,
  NIP_AP_KIND,
  publishToBuzzRelay,
  SecretFoundError,
  streamBuzzPack,
  type BuzzAgentMetadataExtension,
} from "./index.js";
import { bundleOf, candidate } from "./stream-cases.js";

const HIDDEN_PATH = "(path not shown: it looks like a secret)";
const MARKER = "ZXMARKER91827";

// Build fake secrets by joining pieces so scanners do not flag this file.
const makeGhp = (seed = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"): string => ["gh", "p_", seed].join("");
const makeAkia = (): string => ["AK", "IA", "Z9K8M7N6P5Q4R3S2"].join("");
const makePemHeader = (): string => "-----BEGIN OPENSSH " + "PRIVATE KEY-----";
const makePemBody = (): string => ["b3BlbnNzaC1rZXktdjE", "AAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW"].join("");
const makePemFooter = (): string => "-----END OPENSSH " + "PRIVATE KEY-----";

function allOwnValues(obj: unknown, seen = new Set<unknown>()): string[] {
  if (obj === null || obj === undefined) return [];
  if (typeof obj === "string") return [obj];
  if (typeof obj !== "object") return [String(obj)];
  if (seen.has(obj)) return [];
  seen.add(obj);
  const out: string[] = [];
  for (const key of Reflect.ownKeys(obj)) {
    if (key === "stack" && obj instanceof Error) {
      if (typeof obj.stack === "string") out.push(obj.stack);
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) continue;
    out.push(...allOwnValues(desc.value, seen));
  }
  return out;
}

function assertSecretFoundError(
  err: unknown,
  opts: {
    ruleId: string;
    sourcePaths: string[];
    secrets: string[];
    checkLowerCase?: boolean;
    marker?: string;
  },
): SecretFoundError {
  expect(err).toBeInstanceOf(SecretFoundError);
  const e = err as SecretFoundError;
  expect(e.name).toBe("SecretFoundError");
  expect(e.code).toBe("SECRET_FOUND");
  expect(e.cause).toBeUndefined();
  expect(e.source_paths).toEqual(opts.sourcePaths);
  expect(e.rule_ids).toContain(opts.ruleId);
  expect(new Set(e.rule_ids).size).toBe(e.rule_ids.length);
  expect(new Set(e.source_paths).size).toBe(e.source_paths.length);

  const haystack = [String(e), JSON.stringify(e), e.stack ?? "", ...allOwnValues(e)].join("\n");
  for (const secret of opts.secrets) {
    const needles = opts.checkLowerCase ? [secret, secret.toLowerCase()] : [secret];
    for (const needle of needles) {
      expect(haystack).not.toContain(needle);
      for (let i = 0; i + 8 <= needle.length; i++) {
        expect(haystack).not.toContain(needle.slice(i, i + 8));
      }
    }
  }
  if (opts.marker) {
    expect(haystack).not.toContain(opts.marker);
  }
  return e;
}

function makeLargeMemoryWithBorderSecret(secret: string): string {
  const unit = "harmless line of memory text for chunking.\n";
  const base = unit.repeat(Math.ceil(140_000 / unit.length));
  const cleanBundle = bundleOf({
    source: { runtime: "openclaw", runtime_agent_id: "border-mem" },
    agent: { name: "border-mem", display_name: "Border Mem" },
    candidates: [
      candidate("workspace/SOUL.md", "SOUL.md", "persona", "Harmless persona.\n"),
      candidate("workspace/memory/big.md", "memory/big.md", "memory_engram", base, { engram_slug: "mem/big" }),
    ],
  });
  const firstPart = importBundleToBuzzPack(cleanBundle).engrams.find((e) => e.slug === "mem/big-p1");
  if (!firstPart || !("value" in firstPart) || typeof firstPart.value !== "string") {
    throw new Error("Expected mem/big-p1 engram");
  }
  const pos = firstPart.value.length - Math.floor(secret.length / 2);
  const wrapped = ` ${secret} `;
  return base.slice(0, pos - 1) + wrapped + base.slice(pos - 1 + wrapped.length);
}

describe("SecretFoundError in Buzz adapter", () => {
  const ghp = makeGhp();
  const akia = makeAkia();
  const pemHeader = makePemHeader();
  const pemBody = makePemBody();
  const pemFooter = makePemFooter();
  const hugePrompt = "Harmless prompt line.\n".repeat(Math.ceil((BUZZ_MAX_BODY_BYTES + 10_000) / 22));

  interface Case {
    name: string;
    modes: readonly ("pack" | "relay" | "stream")[];
    build: () => ReturnType<typeof bundleOf>;
    ruleId: string;
    sourcePaths: string[];
    secrets: string[];
    checkLowerCase?: boolean;
    marker?: string;
  }

  const cases: Case[] = [
    {
      name: "single memory",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["MEMORY.md"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "openclaw", runtime_agent_id: "s-mem" },
          agent: { name: "s-mem", display_name: "Single Mem" },
          candidates: [
            candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe persona.\n"),
            candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", `${MARKER} ${ghp} ${MARKER}\n`),
          ],
        }),
    },
    {
      name: "chunk of a large memory",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["memory/big.md"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "openclaw", runtime_agent_id: "c-mem" },
          agent: { name: "c-mem", display_name: "Chunk Mem" },
          candidates: [
            candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe persona.\n"),
            candidate(
              "workspace/memory/big.md",
              "memory/big.md",
              "memory_engram",
              `${"Safe fact.\n".repeat(9_000)}${MARKER} ${ghp}\n${"Tail.\n".repeat(2_000)}`,
              { engram_slug: "mem/big" },
            ),
          ],
        }),
    },
    {
      name: "border of two chunks",
      modes: ["pack", "relay", "stream"],
      ruleId: "aws-access-key-id",
      sourcePaths: ["memory/big.md"],
      secrets: [akia],
      build: () =>
        bundleOf({
          source: { runtime: "openclaw", runtime_agent_id: "b-mem" },
          agent: { name: "b-mem", display_name: "Border Mem" },
          candidates: [
            candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe persona.\n"),
            candidate("workspace/memory/big.md", "memory/big.md", "memory_engram", makeLargeMemoryWithBorderSecret(akia), {
              engram_slug: "mem/big",
            }),
          ],
        }),
    },
    {
      name: "prompt with 3 files and secret in one",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["AGENTS.md"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "openclaw", runtime_agent_id: "p-one" },
          agent: { name: "p-one", display_name: "Prompt One" },
          candidates: [
            candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe soul.\n"),
            candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", `${MARKER} ${ghp}\n`),
            candidate("workspace/USER.md", "USER.md", "user_model", "Safe user.\n"),
          ],
        }),
    },
    {
      name: "prompt secret needing two files across the separator",
      modes: ["pack", "relay", "stream"],
      ruleId: "private-key-pem",
      sourcePaths: ["AGENTS.md", "SOUL.md"],
      secrets: [pemBody],
      marker: MARKER,
      build: () => {
        // buildBundle sorts files by bundle_path, so AGENTS.md precedes SOUL.md.
        const partA = `${pemHeader}\n`;
        const partB = `${pemBody}\n${pemFooter} ${MARKER}\n`;
        expect(scanTextForSecrets("partA", partA)).toEqual([]);
        expect(scanTextForSecrets("partB", partB)).toEqual([]);
        return bundleOf({
          source: { runtime: "openclaw", runtime_agent_id: "p-two" },
          agent: { name: "p-two", display_name: "Prompt Two" },
          candidates: [
            candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", partA),
            candidate("workspace/SOUL.md", "SOUL.md", "persona", partB),
          ],
        });
      },
    },
    {
      name: "prompt file cut off by size limit is not listed",
      modes: ["pack", "relay", "stream"],
      ruleId: "private-key-pem",
      sourcePaths: ["AGENTS.md", "SOUL.md"],
      secrets: [pemBody],
      build: () => {
        const partA = `${pemHeader}\n`;
        const partB = `${pemBody}\n${pemFooter}\n${hugePrompt}`;
        expect(scanTextForSecrets("partA", partA)).toEqual([]);
        expect(scanTextForSecrets("partB", partB)).toEqual([]);
        return bundleOf({
          source: { runtime: "openclaw", runtime_agent_id: "p-cut" },
          agent: { name: "p-cut", display_name: "Prompt Cut" },
          candidates: [
            candidate("workspace/AGENTS.md", "AGENTS.md", "instructions", partA),
            candidate("workspace/SOUL.md", "SOUL.md", "persona", partB),
            candidate("workspace/USER.md", "USER.md", "user_model", `Cut off: ${ghp}\n`),
          ],
        });
      },
    },
    {
      name: "frontmatter from agent profile",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: [],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "openclaw", runtime_agent_id: "fm-prof" },
          agent: { name: "fm-prof", display_name: "Profile Fm", description: `${MARKER} ${ghp}` },
          candidates: [candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe soul.\n")],
        }),
    },
    {
      name: "frontmatter from source .persona.md",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["personas/source.persona.md"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "fm-src" },
          agent: { name: "fm-src", display_name: "Source Fm", description: "Safe description" },
          candidates: [
            candidate(
              "buzz/personas/source.persona.md",
              "personas/source.persona.md",
              "persona",
              `---\nname: fm-src\ndisplay_name: Source Fm\ndescription: Safe\nauthor: "${MARKER} ${ghp}"\n---\n\nSafe body.\n`,
            ),
          ],
        }),
    },
    {
      name: ".mcp.json from agent profile",
      modes: ["pack", "stream"],
      ruleId: "github-token",
      sourcePaths: [],
      secrets: [ghp],
      marker: MARKER,
      build: () => {
        const agent: CollectionResult["agent"] & BuzzAgentMetadataExtension = {
          name: "mcp-prof",
          display_name: "MCP Profile",
          buzz_mcp_servers: [
            { name: "srv", url: "https://example.invalid/mcp", transport: `${MARKER}-${ghp}` },
          ],
        };
        return bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "mcp-prof" },
          agent,
          candidates: [candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe soul.\n")],
        });
      },
    },
    {
      name: "NIP-AP only field (buzz_nip_ap.name_pool)",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: [],
      secrets: [ghp],
      marker: MARKER,
      build: () => {
        const agent: CollectionResult["agent"] & BuzzAgentMetadataExtension = {
          name: "nip-ap-only",
          display_name: "NIP AP Only",
          buzz_nip_ap: { name_pool: [`${MARKER} ${ghp}`] },
        };
        return bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "nip-ap-only" },
          agent,
          candidates: [candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe soul.\n")],
        });
      },
    },
    {
      name: "core profile file",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["nip-ae:core"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "core-src" },
          agent: { name: "core-src", display_name: "Core Source" },
          candidates: [
            candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe soul.\n"),
            candidate("buzz/engrams/core.md", "nip-ae:core", "memory_engram", `${MARKER} ${ghp}\n`, {
              engram_slug: "core",
            }),
          ],
        }),
    },
    {
      name: "source .persona.md unused description + agent model holds secret",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: [],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "fm-unused-a" },
          agent: {
            name: "fm-unused-a",
            display_name: "Unused A",
            description: "Safe agent description",
            model: `${MARKER} ${ghp}`,
          },
          candidates: [
            candidate(
              "buzz/personas/source.persona.md",
              "personas/source.persona.md",
              "persona",
              `---\nname: fm-unused-a\ndisplay_name: Unused A\ndescription: "${MARKER} ${ghp}"\n---\n\nSafe body.\n`,
            ),
          ],
        }),
    },
    {
      name: "source .persona.md respond_to replaced by triggers + agent model holds secret",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: [],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "fm-alias" },
          agent: { name: "fm-alias", display_name: "Respond To", description: "Safe", model: `${MARKER} ${ghp}` },
          candidates: [
            candidate(
              "buzz/personas/source.persona.md",
              "personas/source.persona.md",
              "persona",
              `---\nname: fm-alias\ndisplay_name: Respond To\ndescription: Safe\ntriggers:\n  mentions: true\nrespond_to:\n  keywords: ["${MARKER} ${ghp}"]\n---\n\nSafe body.\n`,
            ),
          ],
        }),
    },
    {
      name: "source .persona.md respond_to in use holds secret",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["personas/source.persona.md"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "fm-respond" },
          agent: { name: "fm-respond", display_name: "Respond To", description: "Safe" },
          candidates: [
            candidate(
              "buzz/personas/source.persona.md",
              "personas/source.persona.md",
              "persona",
              `---\nname: fm-respond\ndisplay_name: Respond To\ndescription: Safe\nrespond_to:\n  keywords: ["${MARKER} ${ghp}"]\n---\n\nSafe body.\n`,
            ),
          ],
        }),
    },
    {
      name: "source .persona.md unused description + second prompt file holds secret",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["SOUL.md"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "fm-unused-b" },
          agent: { name: "fm-unused-b", display_name: "Unused B", description: "Safe agent description" },
          candidates: [
            candidate(
              "buzz/personas/source.persona.md",
              "personas/source.persona.md",
              "persona",
              `---\nname: fm-unused-b\ndisplay_name: Unused B\ndescription: "${MARKER} ${ghp}"\n---\n\nSafe body.\n`,
            ),
            candidate("workspace/SOUL.md", "SOUL.md", "persona", `${MARKER} ${ghp}\n`),
          ],
        }),
    },
    {
      name: "source .persona.md stripped mcp_servers.env + second prompt file holds secret",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["SOUL.md"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "fm-unused-c" },
          agent: { name: "fm-unused-c", display_name: "Unused C", description: "Safe agent description" },
          candidates: [
            candidate(
              "buzz/personas/source.persona.md",
              "personas/source.persona.md",
              "persona",
              [
                "---",
                "name: fm-unused-c",
                "display_name: Unused C",
                "description: Safe",
                "mcp_servers:",
                "  - name: svc",
                "    command: npx",
                "    env:",
                `      TOKEN: "${MARKER} ${ghp}"`,
                "---",
                "",
                "Safe body.",
                "",
              ].join("\n"),
            ),
            candidate("workspace/SOUL.md", "SOUL.md", "persona", `${MARKER} ${ghp}\n`),
          ],
        }),
    },
    {
      name: "source .persona.md model holds secret when agent has no model",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: ["personas/source.persona.md"],
      secrets: [ghp],
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "buzz", runtime_agent_id: "fm-used-d" },
          agent: { name: "fm-used-d", display_name: "Used D", description: "Safe agent description" },
          candidates: [
            candidate(
              "buzz/personas/source.persona.md",
              "personas/source.persona.md",
              "persona",
              `---\nname: fm-used-d\ndisplay_name: Used D\ndescription: Safe\nmodel: "${MARKER} ${ghp}"\n---\n\nSafe body.\n`,
            ),
          ],
        }),
    },
    {
      name: "memory whose runtime_path itself holds a secret",
      modes: ["pack", "relay", "stream"],
      ruleId: "github-token",
      sourcePaths: [HIDDEN_PATH],
      secrets: [ghp],
      checkLowerCase: true,
      marker: MARKER,
      build: () =>
        bundleOf({
          source: { runtime: "openclaw", runtime_agent_id: "bad-path" },
          agent: { name: "bad-path", display_name: "Bad Path" },
          candidates: [
            candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe soul.\n"),
            candidate("workspace/memory/note.md", `memory/${ghp}.md`, "memory_daily", `${MARKER} ${ghp}\n`),
          ],
        }),
    },
  ];

  for (const tc of cases) {
    for (const mode of tc.modes) {
      it(`${tc.name} (${mode})`, async () => {
        const bundle = tc.build();
        let caught: unknown;
        try {
          if (mode === "stream") {
            await streamBuzzPack(bundleSourceOf(bundle));
          } else {
            importBundleToBuzzPack(bundle, { targetMode: mode });
          }
        } catch (err) {
          caught = err;
        }
        assertSecretFoundError(caught, {
          ruleId: tc.ruleId,
          sourcePaths: tc.sourcePaths,
          secrets: tc.secrets,
          checkLowerCase: tc.checkLowerCase,
          marker: tc.marker,
        });
      });
    }
  }

  it("exportFromBuzzRelayEvents throws SecretFoundError with nip-ap runtime_path", () => {
    let caught: unknown;
    try {
      exportFromBuzzRelayEvents({
        personaSlug: "Relay_Bot",
        nipApContent: { display_name: "Relay Bot", system_prompt: `${MARKER} ${ghp}` },
      });
    } catch (err) {
      caught = err;
    }
    assertSecretFoundError(caught, {
      ruleId: "github-token",
      sourcePaths: ["nip-ap:30175:relay_bot"],
      secrets: [ghp],
      marker: MARKER,
    });
  });

  it("publishToBuzzRelay attributes errors for tags, content, prompt, core, single and split memory", async () => {
    const ownerSkHex = bytesToHex(generateSecretKey());
    const agentSkHex = bytesToHex(generateSecretKey());
    const baseBundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "pub-bot" },
      agent: { name: "pub-bot", display_name: "Pub Bot" },
      candidates: [
        candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe soul.\n"),
        candidate("workspace/MEMORY.md", "MEMORY.md", "memory_curated", "Safe memory.\n"),
        candidate("buzz/engrams/core.md", "nip-ae:core", "memory_engram", "Safe core.\n", { engram_slug: "core" }),
        candidate(
          "workspace/memory/big.md",
          "memory/big.md",
          "memory_engram",
          "Safe line.\n".repeat(13_000),
          { engram_slug: "mem/big" },
        ),
      ],
    });

    const pubCases: Array<{
      name: string;
      sourcePaths: string[];
      mutate: (out: ReturnType<typeof importBundleToBuzzPack>) => void;
    }> = [
      {
        name: "tags",
        sourcePaths: [],
        mutate: (out) => {
          out.nipApEvent.tags.push(["alt", `${MARKER} ${ghp}`]);
        },
      },
      {
        name: "content (non-prompt field)",
        sourcePaths: [],
        mutate: (out) => {
          const parsed = JSON.parse(out.nipApEvent.content) as Record<string, unknown>;
          parsed.name_pool = [`${MARKER} ${ghp}`];
          out.nipApEvent.content = JSON.stringify(parsed);
        },
      },
      {
        name: "prompt",
        sourcePaths: ["SOUL.md"],
        mutate: (out) => {
          const parsed = JSON.parse(out.nipApEvent.content) as Record<string, unknown>;
          parsed.system_prompt = `${MARKER} ${ghp}`;
          out.nipApEvent.content = JSON.stringify(parsed);
        },
      },
      {
        name: "core",
        sourcePaths: ["nip-ae:core"],
        mutate: (out) => {
          const core = out.engrams.find((e) => e.slug === "core");
          if (core && "profile" in core) core.profile = `${MARKER} ${ghp}`;
        },
      },
      {
        name: "single memory",
        sourcePaths: ["MEMORY.md"],
        mutate: (out) => {
          const mem = out.engrams.find((e) => e.slug === "mem/memory");
          if (mem && "value" in mem) mem.value = `${MARKER} ${ghp}`;
        },
      },
      {
        name: "split memory part 2",
        sourcePaths: ["memory/big.md"],
        mutate: (out) => {
          const part2 = out.engrams.find((e) => e.slug === "mem/big-p2");
          expect(part2).toBeDefined();
          if (part2 && "value" in part2) part2.value = `${MARKER} ${ghp}`;
        },
      },
    ];

    for (const pc of pubCases) {
      const out = importBundleToBuzzPack(baseBundle);
      pc.mutate(out);
      let caught: unknown;
      try {
        await publishToBuzzRelay({
          relayUrl: "ws://127.0.0.1:1",
          output: out,
          ownerSecretKeyHex: ownerSkHex,
          agentSecretKeyHex: agentSkHex,
        });
      } catch (err) {
        caught = err;
      }
      assertSecretFoundError(caught, {
        ruleId: "github-token",
        sourcePaths: pc.sourcePaths,
        secrets: [ghp],
        marker: MARKER,
      });
    }
  });

  it("exportFromBuzzRelayEvents redacts unknown object keys and keeps known NIP-AP key names", () => {
    const keySlice = ghp.slice(0, 12);
    let prefixErr: unknown;
    try {
      exportFromBuzzRelayEvents({
        personaSlug: "Relay_Bot",
        nipApContent: { display_name: "Relay Bot", system_prompt: "Safe.", [keySlice]: ghp } as never,
      });
    } catch (err) {
      prefixErr = err;
    }
    const e1 = assertSecretFoundError(prefixErr, {
      ruleId: "github-token",
      sourcePaths: ["nip-ap:30175:relay_bot"],
      secrets: [ghp],
    });
    expect(e1.message).toContain("[key]");

    let markerErr: unknown;
    try {
      exportFromBuzzRelayEvents({
        personaSlug: "Relay_Bot",
        nipApContent: { display_name: "Relay Bot", system_prompt: "Safe.", [MARKER]: ghp } as never,
      });
    } catch (err) {
      markerErr = err;
    }
    const e2 = assertSecretFoundError(markerErr, {
      ruleId: "github-token",
      sourcePaths: ["nip-ap:30175:relay_bot"],
      secrets: [ghp],
      marker: MARKER,
    });
    expect(e2.message).toContain("[key]");

    let knownErr: unknown;
    try {
      exportFromBuzzRelayEvents({
        personaSlug: "Relay_Bot",
        nipApContent: { display_name: "Relay Bot", system_prompt: `${MARKER} ${ghp}` },
      });
    } catch (err) {
      knownErr = err;
    }
    const e3 = assertSecretFoundError(knownErr, {
      ruleId: "github-token",
      sourcePaths: ["nip-ap:30175:relay_bot"],
      secrets: [ghp],
      marker: MARKER,
    });
    expect(e3.message).toContain("nip-ap:content.system_prompt");
  });

  it("publishToBuzzRelay attributes colliding split memory part 2 via engram_sources", async () => {
    const ownerSkHex = bytesToHex(generateSecretKey());
    const agentSkHex = bytesToHex(generateSecretKey());
    const bundle = bundleOf({
      source: { runtime: "openclaw", runtime_agent_id: "collide-pub" },
      agent: { name: "collide-pub", display_name: "Collide Pub" },
      candidates: [
        candidate("workspace/SOUL.md", "SOUL.md", "persona", "Safe soul.\n"),
        candidate("workspace/memory/a-reserved.md", "memory/a-reserved.md", "memory_engram", "Reserved.\n", {
          engram_slug: "mem/big-p1",
        }),
        candidate(
          "workspace/memory/big.md",
          "memory/big.md",
          "memory_engram",
          "Safe line.\n".repeat(13_000),
          { engram_slug: "mem/big" },
        ),
      ],
    });
    const out = importBundleToBuzzPack(bundle);
    expect(out.engrams.some((e) => e.slug === "mem/big-2-p1")).toBe(true);
    const part2 = out.engrams.find((e) => e.slug === "mem/big-p2");
    expect(part2).toBeDefined();
    if (part2 && "value" in part2) part2.value = `${MARKER} ${ghp}`;
    let caught: unknown;
    try {
      await publishToBuzzRelay({
        relayUrl: "ws://127.0.0.1:1",
        output: out,
        ownerSecretKeyHex: ownerSkHex,
        agentSecretKeyHex: agentSkHex,
      });
    } catch (err) {
      caught = err;
    }
    assertSecretFoundError(caught, {
      ruleId: "github-token",
      sourcePaths: ["memory/big.md"],
      secrets: [ghp],
      marker: MARKER,
    });
  });

  it("exportFromBuzzRelay throws SecretFoundError when only persona holds a secret, and ignores it when a valid persona exists", async () => {
    const ownerSk = generateSecretKey();
    const agentSk = generateSecretKey();
    const ownerSkHex = bytesToHex(ownerSk);
    const agentPkHex = getPublicKey(agentSk);
    const now = Math.floor(Date.now() / 1000);
    const storedEvents: NostrEvent[] = [];

    const httpServer: Server = createServer();
    const wss = new WebSocketServer({ server: httpServer });
    wss.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as unknown[];
        if (msg[0] === "REQ") {
          const subId = msg[1] as string;
          for (const ev of storedEvents) socket.send(JSON.stringify(["EVENT", subId, ev]));
          socket.send(JSON.stringify(["EOSE", subId]));
        }
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const relayUrl = `ws://127.0.0.1:${(httpServer.address() as { port: number }).port}`;

    try {
      const poisoned = finalizeEvent(
        {
          kind: NIP_AP_KIND,
          created_at: now,
          tags: [["d", "poisoned"], ["alt", "agent persona definition"]],
          content: JSON.stringify({ display_name: "Poisoned", system_prompt: `${MARKER} ${ghp}` }),
        },
        ownerSk,
      );
      storedEvents.push(poisoned);

      let caught: unknown;
      try {
        await exportFromBuzzRelay({ relayUrl, ownerSecretKeyHex: ownerSkHex, agentPubkeyHex: agentPkHex });
      } catch (err) {
        caught = err;
      }
      assertSecretFoundError(caught, {
        ruleId: "github-token",
        sourcePaths: ["nip-ap:30175:poisoned"],
        secrets: [ghp],
        marker: MARKER,
      });

      const valid = finalizeEvent(
        {
          kind: NIP_AP_KIND,
          created_at: now + 10,
          tags: [["d", "clean"], ["alt", "agent persona definition"]],
          content: JSON.stringify({ display_name: "Clean", system_prompt: "Harmless prompt." }),
        },
        ownerSk,
      );
      storedEvents.push(valid);

      const exported = await exportFromBuzzRelay({
        relayUrl,
        ownerSecretKeyHex: ownerSkHex,
        agentPubkeyHex: agentPkHex,
      });
      expect(exported.agent.name).toBe("clean");
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      ownerSk.fill(0);
      agentSk.fill(0);
    }
  });
});
