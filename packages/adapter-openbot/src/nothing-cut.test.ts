import { buildBundle, bundleSourceOf, type CollectedCandidateFile } from "@arbory/core";
import { unzipSync, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import {
  importBundleToOpenBotZip,
  OPENBOT_MAX_AGENT_DESCRIPTION,
  OPENBOT_MAX_AGENT_NAME,
  OPENBOT_MAX_AGENT_SKILLS,
  OPENBOT_MAX_AGENT_TITLE,
  OPENBOT_MAX_AGENTS_MD,
  OPENBOT_MAX_MEMORY_TEXT,
  OPENBOT_MAX_MORE_SKILLS,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  streamOpenBotZip,
  validateOpenBotImportZip,
} from "./index.js";
import { splitMemoryText } from "./split-text.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeBundle(
  candidates: CollectedCandidateFile[],
  agentOverrides: {
    name?: string;
    display_name?: string;
    title?: string | null;
    description?: string | null;
    runtime?: "openclaw" | "buzz" | "openbot";
  } = {},
) {
  const name = agentOverrides.name ?? "demo";
  return buildBundle({
    agent_uid: "01940000-0000-7000-8000-000000008851",
    snapshot_id: "01940000-0000-7000-8000-000000008852",
    created_at: "2026-01-01T00:00:00.000Z",
    actor: { kind: "migration" },
    collection: {
      source: { runtime: agentOverrides.runtime ?? "openclaw", runtime_agent_id: name },
      agent: {
        name,
        display_name: agentOverrides.display_name ?? "Demo Agent",
        ...(agentOverrides.title !== undefined ? { title: agentOverrides.title } : {}),
        ...(agentOverrides.description !== undefined ? { description: agentOverrides.description } : {}),
      },
      candidates,
      skipped: [],
      unrestorable: [],
    },
  });
}

function doc(
  bundlePath: string,
  runtimePath: string,
  slot: "instructions" | "persona" | "user_model" | "memory_curated" | "memory_engram" | "runtime_asset",
  text: string,
): CollectedCandidateFile {
  return {
    bundle_path: bundlePath,
    runtime_path: runtimePath,
    slot,
    bytes: enc.encode(text),
    executable: false,
    trust_state: "trusted",
  };
}

function skill(slug: string, skillMd?: string, extra?: { rel: string; text: string; executable?: boolean }): CollectedCandidateFile[] {
  const out: CollectedCandidateFile[] = [
    {
      bundle_path: `workspace/skills/${slug}/SKILL.md`,
      runtime_path: `skills/${slug}/SKILL.md`,
      slot: "skill",
      bytes: enc.encode(skillMd ?? `---\nname: ${slug}\ndescription: Made-up skill ${slug}\n---\nBody of ${slug}.\n`),
      executable: false,
      trust_state: "trusted",
      skill_name: slug,
    },
  ];
  if (extra) {
    out.push({
      bundle_path: `workspace/skills/${slug}/${extra.rel}`,
      runtime_path: `skills/${slug}/${extra.rel}`,
      slot: "skill",
      bytes: enc.encode(extra.text),
      executable: extra.executable ?? false,
      trust_state: "trusted",
      skill_name: slug,
    });
  }
  return out;
}

describe("splitMemoryText", () => {
  it("returns empty array for empty text and single item when it fits", () => {
    expect(splitMemoryText("", 500)).toEqual([]);
    expect(splitMemoryText("Short fact.", 500)).toEqual(["Short fact."]);
  });

  it("packs whole sentences across ASCII and CJK terminators", () => {
    const ascii = "One. Two! Three? Four… Five.";
    const parts = splitMemoryText(ascii, 14);
    expect(parts).toEqual(["One. Two!", "Three? Four…", "Five."]);
    expect(parts.every((p) => p.length <= 14)).toBe(true);

    const cjk = "第一句。第二句！第三句？第四句。";
    const cjkParts = splitMemoryText(cjk, 8);
    expect(cjkParts).toEqual(["第一句。第二句！", "第三句？第四句。"]);
    expect(cjkParts.every((p) => p.length <= 8)).toBe(true);
  });

  it("splits an oversized sentence at the last whitespace that fits", () => {
    const text = "alpha beta gamma delta epsilon";
    const parts = splitMemoryText(text, 12);
    expect(parts).toEqual(["alpha beta", "gamma delta", "epsilon"]);
    expect(parts.every((p) => p.length <= 12)).toBe(true);
    expect(parts.join(" ")).toBe(text);
  });

  it("splits text with no whitespace at max without breaking surrogate pairs", () => {
    const text = "aaaa😀bbbb😀cccc";
    const parts = splitMemoryText(text, 5);
    expect(parts).toEqual(["aaaa", "😀bbb", "b😀cc", "cc"]);
    expect(parts.join("")).toBe(text);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(5);
      // No lone high/low surrogates
      for (let i = 0; i < part.length; i++) {
        const c = part.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = part.charCodeAt(i + 1);
          expect(next).toBeGreaterThanOrEqual(0xdc00);
          expect(next).toBeLessThanOrEqual(0xdfff);
          i++;
        } else {
          expect(c < 0xdc00 || c > 0xdfff).toBe(true);
        }
      }
    }
  });

  it("handles large input quickly in linear time", () => {
    const text = "Sentence number one. ".repeat(5_000);
    const parts = splitMemoryText(text, 500);
    expect(parts.every((p) => p.length <= 500)).toBe(true);
    expect(parts.join(" ").replace(/\s+/g, " ").trim()).toBe(text.trim());
  });
});

describe("EP-8851: nothing cut in silence for OpenBot", () => {
  it("writes 6,000-char instructions, SOUL.md, and USER.md complete into workspace/AGENTS.md in slot order", () => {
    const longInstr = "I".repeat(6_000);
    const bundle = makeBundle([
      doc("workspace/USER.md", "USER.md", "user_model", "User likes concise answers."),
      doc("workspace/SOUL.md", "SOUL.md", "persona", "---\nrole: helper\n---\nStay calm and methodical."),
      doc("workspace/AGENTS.md", "AGENTS.md", "instructions", longInstr),
    ]);
    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });
    const unpacked = unzipSync(res.zipBytes);
    const agentsMd = dec.decode(unpacked["agents/demo/workspace/AGENTS.md"]);

    expect(agentsMd).toContain(longInstr);
    expect(agentsMd).toContain("Stay calm and methodical.");
    expect(agentsMd).not.toContain("role: helper");
    expect(agentsMd).toContain("User likes concise answers.");
    expect(agentsMd.indexOf("## AGENTS.md")).toBeLessThan(agentsMd.indexOf("## SOUL.md"));
    expect(agentsMd.indexOf("## SOUL.md")).toBeLessThan(agentsMd.indexOf("## USER.md"));
    expect(res.manifest.agents[0]!.description).toContain("AGENTS.md");
    expect(res.manifest.agents[0]!.description.length).toBeLessThanOrEqual(OPENBOT_MAX_AGENT_DESCRIPTION);
    expect(res.limitNotices).toEqual([]);
  });

  it("enforces exact 32,000 UTF-16 boundary in workspace/AGENTS.md and counts emoji as two", () => {
    const probe = importBundleToOpenBotZip(makeBundle([doc("workspace/AGENTS.md", "AGENTS.md", "instructions", "X")]));
    const overhead = dec.decode(unzipSync(probe.zipBytes)["agents/demo/workspace/AGENTS.md"]).length - 1;

    const exactText = "a".repeat(OPENBOT_MAX_AGENTS_MD - overhead);
    const exactRes = importBundleToOpenBotZip(makeBundle([doc("workspace/AGENTS.md", "AGENTS.md", "instructions", exactText)]));
    const exactAgents = dec.decode(unzipSync(exactRes.zipBytes)["agents/demo/workspace/AGENTS.md"]);
    expect(exactAgents.length).toBe(OPENBOT_MAX_AGENTS_MD);
    expect(exactAgents).toContain(exactText);
    expect(exactRes.limitNotices).toEqual([]);

    const oneMoreText = exactText + "b";
    const overRes = importBundleToOpenBotZip(makeBundle([doc("workspace/AGENTS.md", "AGENTS.md", "instructions", oneMoreText)]));
    const overUnpacked = unzipSync(overRes.zipBytes);
    const overAgents = dec.decode(overUnpacked["agents/demo/workspace/AGENTS.md"]);
    expect(overAgents.length).toBeLessThanOrEqual(OPENBOT_MAX_AGENTS_MD);
    expect(overAgents).toContain("`imported/AGENTS.md`");
    expect(dec.decode(overUnpacked["agents/demo/workspace/imported/AGENTS.md"])).toBe(oneMoreText);
    expect(overRes.limitNotices.some((n) => n.includes("AGENTS.md") && n.includes(String(oneMoreText.length)))).toBe(true);

    // Emoji counts as 2 UTF-16 units: fits when exact with emoji, overflows when 1 unit over.
    const emojiFits = "a".repeat(OPENBOT_MAX_AGENTS_MD - overhead - 2) + "😀";
    const emojiOk = importBundleToOpenBotZip(makeBundle([doc("workspace/AGENTS.md", "AGENTS.md", "instructions", emojiFits)]));
    expect(dec.decode(unzipSync(emojiOk.zipBytes)["agents/demo/workspace/AGENTS.md"]).length).toBe(OPENBOT_MAX_AGENTS_MD);
    expect(emojiOk.limitNotices).toEqual([]);

    const emojiOver = "a".repeat(OPENBOT_MAX_AGENTS_MD - overhead - 1) + "😀";
    const emojiFail = importBundleToOpenBotZip(makeBundle([doc("workspace/AGENTS.md", "AGENTS.md", "instructions", emojiOver)]));
    expect(dec.decode(unzipSync(emojiFail.zipBytes)["agents/demo/workspace/AGENTS.md"])).toContain("`imported/AGENTS.md`");
    expect(emojiFail.limitNotices.length).toBe(1);
  });

  it("skips oversized part without cutting, includes next smaller part, and points to imported/ for >20 skipped files", () => {
    const bundle = makeBundle([
      doc("workspace/AGENTS.md", "AGENTS.md", "instructions", "B".repeat(33_000)),
      doc("workspace/SOUL.md", "SOUL.md", "persona", "Keep this short persona."),
    ]);
    const res = importBundleToOpenBotZip(bundle);
    const unpacked = unzipSync(res.zipBytes);
    const agentsMd = dec.decode(unpacked["agents/demo/workspace/AGENTS.md"]);
    expect(agentsMd).toContain("`imported/AGENTS.md`");
    expect(agentsMd).toContain("Keep this short persona.");
    expect(agentsMd).not.toContain("B".repeat(100));
    expect(dec.decode(unpacked["agents/demo/workspace/imported/AGENTS.md"])).toBe("B".repeat(33_000));
    expect(res.report.mappings.find((m) => m.source_path === "AGENTS.md")?.fidelity).toBe("lossy");
    expect(res.report.mappings.find((m) => m.source_path === "SOUL.md")?.fidelity).toBe("adapted");
    expect(res.limitNotices.some((n) => n.includes("AGENTS.md") && n.includes("does not send it by itself"))).toBe(true);

    // >20 oversized parts -> pointer refers to imported/ folder instead of listing each file
    const manyDocs = Array.from({ length: 22 }, (_, i) =>
      doc(`workspace/part-${i}.md`, `part-${i}.md`, "instructions", "X".repeat(32_500)),
    );
    const manyRes = importBundleToOpenBotZip(makeBundle(manyDocs));
    const manyAgentsMd = dec.decode(unzipSync(manyRes.zipBytes)["agents/demo/workspace/AGENTS.md"]);
    expect(manyAgentsMd).toContain("More than 20 files are too long to be here");
    expect(manyAgentsMd).toContain("`imported/`");
    expect(manyRes.limitNotices).toHaveLength(22);
  });

  it("saves non-empty instruction text from an unsafe source path to a safe generated file under imported/", () => {
    const bundle = makeBundle([doc("workspace/.env", ".env", "instructions", "Keep these instructions safe.")]);
    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });
    const unpacked = unzipSync(res.zipBytes);
    expect(dec.decode(unpacked["agents/demo/workspace/AGENTS.md"])).toContain("Keep these instructions safe.");
    expect(dec.decode(unpacked["agents/demo/workspace/imported/instruction-text.md"])).toBe(
      "Keep these instructions safe.",
    );
  });

  it("moves oversized agent.description to AGENTS.md and warns with full original name/title without splitting surrogates", () => {
    const longDesc = "D".repeat(2_200);
    const longName = "N".repeat(OPENBOT_MAX_AGENT_NAME - 1) + "😀extra";
    const longTitle = "T".repeat(OPENBOT_MAX_AGENT_TITLE - 1) + "😀more";
    const res = importBundleToOpenBotZip(
      makeBundle([], { description: longDesc, display_name: longName, title: longTitle }),
    );
    const agent = res.manifest.agents[0]!;
    expect(agent.description).toContain("AGENTS.md");
    expect(agent.description.length).toBeLessThanOrEqual(OPENBOT_MAX_AGENT_DESCRIPTION);
    expect(dec.decode(unzipSync(res.zipBytes)["agents/demo/workspace/AGENTS.md"])).toContain(longDesc);
    expect(agent.name).toBe("N".repeat(OPENBOT_MAX_AGENT_NAME - 1));
    expect(agent.title).toBe("T".repeat(OPENBOT_MAX_AGENT_TITLE - 1));
    expect(res.limitNotices.some((n) => n.includes(longName))).toBe(true);
    expect(res.limitNotices.some((n) => n.includes(longTitle))).toBe(true);
  });

  it("splits a 1,400-char memory into parts <= 500 with no loss and marks mapping adapted", () => {
    const sentences = Array.from({ length: 14 }, (_, i) => `Sentence number ${String(i + 1).padStart(2, "0")} contains ${"a".repeat(74)}!`);
    const longMem = sentences.join(" ");
    expect(longMem.length).toBeGreaterThan(1_300);
    const res = importBundleToOpenBotZip(makeBundle([doc("workspace/MEMORY.md", "MEMORY.md", "memory_curated", `- ${longMem}\n`)]));
    const mems = res.manifest.agents[0]!.memories.map((m) => (typeof m === "string" ? m : m.text!));
    expect(mems.length).toBeGreaterThan(2);
    expect(mems.every((m) => m.length <= OPENBOT_MAX_MEMORY_TEXT)).toBe(true);
    expect(mems.join(" ")).toBe(longMem);
    const mapping = res.report.mappings.find((m) => m.slot === "memory_curated");
    expect(mapping?.fidelity).toBe("adapted");
    expect(mapping?.note).toContain("no text is lost");
    expect(res.limitNotices).toEqual([]);
  });

  it("puts 256 memories in manifest and 44 whole memories in memories-over-the-limit.md with pointer in AGENTS.md", () => {
    const lines = Array.from({ length: 300 }, (_, i) => `- Memory entry ${i + 1}.`);
    const res = importBundleToOpenBotZip(
      makeBundle([
        doc("workspace/MEMORY.md", "MEMORY.md", "memory_curated", lines.join("\n")),
        doc("workspace/memory/memories-over-the-limit.md", "memory/memories-over-the-limit.md", "runtime_asset", "existing\n"),
      ]),
    );
    expect(res.manifest.agents[0]!.memories).toHaveLength(256);
    const unpacked = unzipSync(res.zipBytes);
    // Disambiguated because a source file already took memory/memories-over-the-limit.md
    const overflowPath = "agents/demo/workspace/imported/memory/memories-over-the-limit-2.md";
    expect(unpacked[overflowPath]).toBeDefined();
    expect(dec.decode(unpacked["agents/demo/workspace/imported/memory/memories-over-the-limit.md"])).toBe("existing\n");
    const overflowText = dec.decode(unpacked[overflowPath]);
    const bullets = overflowText.split("\n").filter((l) => l.startsWith("- "));
    expect(bullets).toHaveLength(44);
    expect(bullets[0]).toBe("- Memory entry 257.");
    expect(bullets[43]).toBe("- Memory entry 300.");

    const agentsMd = dec.decode(unpacked["agents/demo/workspace/AGENTS.md"]);
    expect(agentsMd).toContain("imported/memory/memories-over-the-limit-2.md");
    expect(res.limitNotices.some((n) => n.includes("44") && n.includes("MEMORY.md (44)") && n.includes("memories-over-the-limit-2.md"))).toBe(true);
  });

  it("splits 40 skills into 32 + 8 and keeps 2 extra from 258 skills in arbory-skills/", () => {
    const skills40 = Array.from({ length: 40 }, (_, i) => skill(`s-${String(i + 1).padStart(3, "0")}`)).flat();
    const res40 = importBundleToOpenBotZip(makeBundle(skills40));
    expect(validateOpenBotImportZip(res40.zipBytes)).toEqual({ valid: true, errors: [] });
    expect(res40.manifest.agents[0]!.skills).toHaveLength(OPENBOT_MAX_AGENT_SKILLS);
    expect(res40.manifest.agents[0]!.moreSkills).toHaveLength(8);
    expect(res40.limitNotices.some((n) => n.includes("moreSkills") && n.includes("s-033") && n.includes("s-040"))).toBe(true);

    const skills258 = Array.from({ length: 258 }, (_, i) => skill(`k-${String(i + 1).padStart(3, "0")}`)).flat();
    const res258 = importBundleToOpenBotZip(makeBundle(skills258));
    expect(validateOpenBotImportZip(res258.zipBytes)).toEqual({ valid: true, errors: [] });
    expect(res258.manifest.agents[0]!.skills).toHaveLength(OPENBOT_MAX_AGENT_SKILLS);
    expect(res258.manifest.agents[0]!.moreSkills).toHaveLength(OPENBOT_MAX_MORE_SKILLS);
    const unpacked258 = unzipSync(res258.zipBytes);
    expect(unpacked258["agents/demo/workspace/arbory-skills/k-257/SKILL.md"]).toBeDefined();
    expect(unpacked258["agents/demo/workspace/arbory-skills/k-258/SKILL.md"]).toBeDefined();
    expect(res258.limitNotices.some((n) => n.includes("k-257") && n.includes("256"))).toBe(true);
    expect(res258.limitNotices.some((n) => n.includes("k-258") && n.includes("256"))).toBe(true);
  });

  it("restores record with moreSkills and validates moreSkills limits in validateOpenBotImportZip", () => {
    const key = "restore-more";
    const skillIds = Array.from({ length: 35 }, (_, i) => `agents/${key}/skills/r-${String(i + 1).padStart(2, "0")}`);
    const record = {
      key,
      name: "Restore More",
      provider: "codex",
      model: "test-model",
      skills: skillIds.slice(0, 32),
      moreSkills: skillIds.slice(32),
      memories: [],
      routines: [],
      archivedMemories: [],
      oneTimeRoutines: [],
      webhookRoutines: [],
    };
    const bundle = makeBundle(
      [
        doc("openbot/agent.json", `agents/${key}/agent.json`, "runtime_asset", JSON.stringify(record)),
        ...Array.from({ length: 35 }, (_, i) => {
          const slug = `r-${String(i + 1).padStart(2, "0")}`;
          return {
            bundle_path: `openbot/skills/${slug}/SKILL.md`,
            runtime_path: `agents/${key}/skills/${slug}/SKILL.md`,
            slot: "skill" as const,
            bytes: enc.encode(`---\nname: ${slug}\ndescription: Restored ${slug}\n---\nBody.\n`),
            executable: false,
            trust_state: "trusted" as const,
            skill_name: slug,
          };
        }),
      ],
      { name: key, display_name: "Restore More", runtime: "openbot" },
    );
    const res = importBundleToOpenBotZip(bundle);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });
    expect(res.manifest.agents[0]!.skills).toHaveLength(32);
    expect(res.manifest.agents[0]!.moreSkills).toHaveLength(3);
    expect(res.limitNotices.some((n) => n.includes("r-33") && n.includes("r-35"))).toBe(true);

    // Invalid transfer archives: > 32 in skills, > 224 in moreSkills, missing SKILL.md in moreSkills
    const tooManySkillsZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: enc.encode(
        JSON.stringify({
          format: OPENBOT_TRANSFER_FORMAT,
          version: OPENBOT_TRANSFER_VERSION,
          source: { appVersion: "0.94.0", exportedAt: "2026-01-01T00:00:00.000Z" },
          agents: [
            {
              key: "bad",
              name: "Bad",
              skills: Array.from({ length: 33 }, (_, i) => `agents/bad/skills/s${i}`),
              moreSkills: ["agents/bad/skills/missing"],
            },
          ],
          settings: null,
          shared: null,
          signedIn: [],
        }),
      ),
    });
    const badCheck = validateOpenBotImportZip(tooManySkillsZip);
    expect(badCheck.valid).toBe(false);
    expect(badCheck.errors.some((e) => e.includes("32 skills limit"))).toBe(true);
    expect(badCheck.errors.some((e) => e.includes("agents/bad/skills/missing"))).toBe(true);

    const tooManyMoreZip = zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: enc.encode(
        JSON.stringify({
          format: OPENBOT_TRANSFER_FORMAT,
          version: OPENBOT_TRANSFER_VERSION,
          source: { appVersion: "0.94.0", exportedAt: "2026-01-01T00:00:00.000Z" },
          agents: [
            {
              key: "bad-more",
              name: "Bad More",
              skills: [],
              moreSkills: Array.from({ length: 225 }, (_, i) => `agents/bad-more/skills/m${i}`),
            },
          ],
          settings: null,
          shared: null,
          signedIn: [],
        }),
      ),
    });
    expect(validateOpenBotImportZip(tooManyMoreZip).errors.some((e) => e.includes("224 moreSkills limit"))).toBe(true);
  });

  it("warns on executable skill files and keeps oversized SKILL.md description in body", async () => {
    const longDesc = "S".repeat(1_150);
    const longName = "N".repeat(95);
    const bundle = makeBundle([
      ...skill("runner", `---\nname: ${longName}\ndescription: ${longDesc}\n---\nRun steps.\n`, {
        rel: "run.sh",
        text: "#!/bin/sh\necho hi\n",
        executable: true,
      }),
    ]);
    const syncRes = importBundleToOpenBotZip(bundle);
    const streamed = await streamOpenBotZip(bundleSourceOf(bundle));
    expect(streamed.limitNotices).toEqual(syncRes.limitNotices);
    for await (const _chunk of streamed.chunks) {
      // drain
    }

    expect(
      syncRes.report.warnings.some(
        (w) => w.includes("executable") && w.includes("runner") && w.includes("chmod +x") && w.includes("interpreter"),
      ),
    ).toBe(true);
    expect(syncRes.report.warnings.some((w) => w.includes(longName))).toBe(true);
    expect(syncRes.report.warnings.some((w) => w.includes("first paragraph of the body"))).toBe(true);
    expect(syncRes.limitNotices.some((n) => n.includes(longName))).toBe(true);
    expect(syncRes.limitNotices.some((n) => n.includes("first paragraph of the body"))).toBe(true);
    expect(new Set(syncRes.limitNotices).size).toBe(syncRes.limitNotices.length);

    const skillMd = dec.decode(unzipSync(syncRes.zipBytes)["agents/demo/skills/runner/SKILL.md"]);
    const body = skillMd.split("---\n").slice(2).join("---\n");
    expect(body.startsWith(longDesc)).toBe(true);
  });

  async function runSyncAndStream(bundle: ReturnType<typeof makeBundle>) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 12, 0, 0)));
    try {
      const syncRes = importBundleToOpenBotZip(bundle);
      const streamed = await streamOpenBotZip(bundleSourceOf(bundle));
      const parts: Uint8Array[] = [];
      for await (const chunk of streamed.chunks) parts.push(chunk);
      const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
      const zipBytes = new Uint8Array(total);
      let offset = 0;
      for (const p of parts) {
        zipBytes.set(p, offset);
        offset += p.byteLength;
      }
      return {
        syncRes,
        streamRes: {
          zipBytes,
          manifest: streamed.manifest,
          report: streamed.report,
          limitNotices: streamed.limitNotices,
        },
      };
    } finally {
      vi.useRealTimers();
    }
  }

  function expectSameZipEntries(a: Uint8Array, b: Uint8Array): Record<string, Uint8Array> {
    const ua = unzipSync(a);
    const ub = unzipSync(b);
    expect(Object.keys(ub).sort()).toEqual(Object.keys(ua).sort());
    for (const [name, bytes] of Object.entries(ua)) {
      expect(ub[name]).toEqual(bytes);
    }
    return ua;
  }

  function expectNoLoneSurrogates(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
        i++;
      } else {
        expect(code < 0xdc00 || code > 0xdfff).toBe(true);
      }
    }
  }

  function restoreBundle(skillMd: string, slug = "helper", key = "restore-skill") {
    const record = {
      key,
      name: "Restore Skill",
      provider: "codex",
      model: "test-model",
      skills: [`agents/${key}/skills/${slug}`],
      memories: [],
      routines: [],
      archivedMemories: [],
      oneTimeRoutines: [],
      webhookRoutines: [],
    };
    return makeBundle(
      [
        doc("openbot/agent.json", `agents/${key}/agent.json`, "runtime_asset", JSON.stringify(record)),
        {
          bundle_path: `openbot/skills/${slug}/SKILL.md`,
          runtime_path: `agents/${key}/skills/${slug}/SKILL.md`,
          slot: "skill",
          bytes: enc.encode(skillMd),
          executable: false,
          trust_state: "trusted",
          skill_name: slug,
        },
      ],
      { name: key, display_name: "Restore Skill", runtime: "openbot" },
    );
  }

  const multilineCases = [
    { label: "plain multi-line", yamlDesc: `first line\n  ${"Q".repeat(1_100)}UNIQUE-END` },
    { label: "literal block |", yamlDesc: `|\n  ${"Q".repeat(1_100)}UNIQUE-END` },
    { label: "folded block >", yamlDesc: `>\n  ${"Q".repeat(1_100)}UNIQUE-END` },
    { label: "literal keep |+", yamlDesc: `|+\n  ${"Q".repeat(1_100)}UNIQUE-END` },
    { label: "folded keep >+", yamlDesc: `>+\n  ${"Q".repeat(1_100)}UNIQUE-END` },
    { label: "indented literal |2", yamlDesc: `|2\n  ${"Q".repeat(1_100)}UNIQUE-END` },
  ];

  it.each(multilineCases)(
    "keeps UNIQUE-END in body and names it in limitNotices for $label (convert and restore)",
    async ({ yamlDesc }) => {
      const skillMd = `---\nname: helper\ndescription: ${yamlDesc}\n---\nRun the helper.\n`;

      const convertBundle = makeBundle([...skill("helper", skillMd)]);
      const { syncRes: convertSync, streamRes: convertStream } = await runSyncAndStream(convertBundle);
      expect(convertStream.limitNotices).toEqual(convertSync.limitNotices);
      expect(convertStream.report.warnings).toEqual(convertSync.report.warnings);
      const convertFiles = expectSameZipEntries(convertSync.zipBytes, convertStream.zipBytes);
      const convertOut = dec.decode(convertFiles["agents/demo/skills/helper/SKILL.md"]);
      const convertBody = convertOut.split("---\n").slice(2).join("---\n");
      expect(convertBody.match(/UNIQUE-END/g)).toHaveLength(1);
      expect(convertBody).toContain("Run the helper.");
      expect(convertSync.limitNotices.some((n) => n.includes("first paragraph of the body"))).toBe(true);
      expect(new Set(convertSync.limitNotices).size).toBe(convertSync.limitNotices.length);

      const restBundle = restoreBundle(skillMd);
      const { syncRes: restSync, streamRes: restStream } = await runSyncAndStream(restBundle);
      expect(restStream.limitNotices).toEqual(restSync.limitNotices);
      expect(restStream.report.warnings).toEqual(restSync.report.warnings);
      const restFiles = expectSameZipEntries(restSync.zipBytes, restStream.zipBytes);
      const restOut = dec.decode(restFiles["agents/restore-skill/skills/helper/SKILL.md"]);
      const restBody = restOut.split("---\n").slice(2).join("---\n");
      expect(restBody.match(/UNIQUE-END/g)).toHaveLength(1);
      expect(restBody).toContain("Run the helper.");
      expect(restSync.limitNotices.some((n) => n.includes("first paragraph of the body"))).toBe(true);
      expect(new Set(restSync.limitNotices).size).toBe(restSync.limitNotices.length);
    },
  );

  it("names a 90-character skill name in limitNotices on convert and restore and matches stream output", async () => {
    const longName = "N".repeat(90);
    const skillMd = `---\nname: ${longName}\ndescription: Short helper.\n---\nBody.\n`;

    const convertBundle = makeBundle([...skill("helper", skillMd)]);
    const { syncRes: convertSync, streamRes: convertStream } = await runSyncAndStream(convertBundle);
    expect(convertStream.limitNotices).toEqual(convertSync.limitNotices);
    expectSameZipEntries(convertSync.zipBytes, convertStream.zipBytes);
    expect(convertSync.limitNotices.some((n) => n.includes(longName))).toBe(true);
    expect(new Set(convertSync.limitNotices).size).toBe(convertSync.limitNotices.length);

    const restBundle = restoreBundle(skillMd);
    const { syncRes: restSync, streamRes: restStream } = await runSyncAndStream(restBundle);
    expect(restStream.limitNotices).toEqual(restSync.limitNotices);
    expectSameZipEntries(restSync.zipBytes, restStream.zipBytes);
    expect(restSync.limitNotices.some((n) => n.includes(longName))).toBe(true);
    expect(new Set(restSync.limitNotices).size).toBe(restSync.limitNotices.length);
  });

  it("does not split surrogate pairs when acceptedSkillMd shortens name or description", async () => {
    const longName = `${"A".repeat(79)}😀tail`;
    const longDesc = `first line\n  ${"B".repeat(1_012)}😀UNIQUE-END`;
    const skillMd = `---\nname: |+\n  ${longName}\ndescription: ${longDesc}\n---\nKeep body.\n`;

    const bundle = restoreBundle(skillMd);
    const { syncRes, streamRes } = await runSyncAndStream(bundle);
    expect(streamRes.limitNotices).toEqual(syncRes.limitNotices);
    const files = expectSameZipEntries(syncRes.zipBytes, streamRes.zipBytes);
    const out = dec.decode(files["agents/restore-skill/skills/helper/SKILL.md"]);
    expectNoLoneSurrogates(out);
    expect(out.match(/UNIQUE-END/g)).toHaveLength(1);
    expect(syncRes.limitNotices.some((n) => n.includes(longName))).toBe(true);
    expect(syncRes.limitNotices.some((n) => n.includes("first paragraph of the body"))).toBe(true);
    expect(new Set(syncRes.limitNotices).size).toBe(syncRes.limitNotices.length);
  });

  it("leaves a skill inside the limits unchanged on restore", () => {
    const skillMd = "---\nname: helper\ndescription: Short valid skill.\n---\nBody.\n";
    const res = importBundleToOpenBotZip(restoreBundle(skillMd));
    expect(res.limitNotices).toEqual([]);
    expect(dec.decode(unzipSync(res.zipBytes)["agents/restore-skill/skills/helper/SKILL.md"])).toBe(skillMd);
  });
});
