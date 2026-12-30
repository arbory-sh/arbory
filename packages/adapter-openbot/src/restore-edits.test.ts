import { buildBundle, type CollectionResult } from "@arbory/core";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { exportFromOpenBotZip, importBundleToOpenBotZip, OPENBOT_TRANSFER_MANIFEST } from "./index.js";

const FIXTURE = join(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures"),
  "openbot-0.94-transfer-files-on.zip",
);
const dec = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();

type Memory = { text: string; inclusion?: string };
type Agent = { name: string; title: string; description: string; memories: Memory[]; archivedMemories: string[] };

/** The first fixture agent as a bundle, after `edit` changed its files like the web app would. */
function restore(edit: (files: Files) => void = () => {}) {
  const collection = exportFromOpenBotZip(new Uint8Array(readFileSync(FIXTURE)))[0]!;
  edit(new Files(collection));
  const bundle = buildBundle({
    agent_uid: "01940000-0000-7000-8000-000000000301",
    actor: { kind: "cli" },
    collection,
  });
  const result = importBundleToOpenBotZip(bundle);
  const agent = (
    JSON.parse(dec.decode(unzipSync(result.zipBytes)[OPENBOT_TRANSFER_MANIFEST]!)) as { agents: Agent[] }
  ).agents[0]!;
  // What a restore says about limits is covered in limits.test.ts.
  const warnings = result.report.warnings.filter((w) => !w.startsWith("This copy does not record every limit"));
  return { agent, warnings, report: result.report };
}

class Files {
  constructor(private readonly collection: CollectionResult) {}
  change(path: string, to: (text: string) => string): void {
    const file = this.collection.candidates.find((c) => c.bundle_path === path)!;
    const next = to(dec.decode(file.bytes));
    expect(next, `${path} must change`).not.toBe(dec.decode(file.bytes));
    file.bytes = enc.encode(next);
  }
  remove(path: string): void {
    this.collection.candidates = this.collection.candidates.filter((c) => c.bundle_path !== path);
  }
}

const original = restore().agent;
const IDENTITY = "openbot/IDENTITY.md";
const INSTRUCTIONS = "openbot/INSTRUCTIONS.md";
const MEMORY = "openbot/MEMORY.md";

describe("restore keeps edits made to the generated Markdown", () => {
  it("restores the original record with no warning when nothing was edited", () => {
    const unchanged = restore();
    expect(unchanged.warnings).toEqual([]);
    expect(unchanged.agent).toEqual(original);
  });

  it("treats different line endings and a missing final newline as unchanged", () => {
    const res = restore((f) => {
      f.change(IDENTITY, (t) => t.replace(/\n/g, "\r\n"));
      f.change(INSTRUCTIONS, (t) => t.trimEnd());
      f.change(MEMORY, (t) => `${t}\n\n`);
    });
    expect(res.warnings).toEqual([]);
    expect(res.agent).toEqual(original);
  });

  it("uses edited instructions", () => {
    const res = restore((f) => f.change(INSTRUCTIONS, () => "Edited instructions.\n\nSecond paragraph.\n"));
    expect(res.agent.description).toBe("Edited instructions.\n\nSecond paragraph.");
    expect(res.warnings).toEqual([]);
    expect(res.report.mappings.find((m) => m.source_path.endsWith("/instructions.md"))?.note).toContain("edited");
  });

  it("keeps the original instructions and warns when the edit is longer than OpenBot holds", () => {
    const res = restore((f) => f.change(INSTRUCTIONS, () => "x".repeat(2001)));
    expect(res.agent.description).toBe(original.description);
    expect(res.warnings).toEqual([expect.stringMatching(/openbot\/INSTRUCTIONS\.md.*2001.*2000.*original/)]);
  });

  it("warns when the instructions file was removed", () => {
    const res = restore((f) => f.remove(INSTRUCTIONS));
    expect(res.agent.description).toBe(original.description);
    expect(res.warnings).toEqual([expect.stringMatching(/openbot\/INSTRUCTIONS\.md.*removed.*original/)]);
  });

  it("warns for each profile file when both were removed", () => {
    const res = restore((f) => {
      f.remove(IDENTITY);
      f.remove(INSTRUCTIONS);
    });
    expect(res.agent).toEqual(original);
    expect(res.warnings).toEqual([
      expect.stringMatching(/openbot\/IDENTITY\.md.*removed/),
      expect.stringMatching(/openbot\/INSTRUCTIONS\.md.*removed/),
    ]);
  });

  it("uses an edited name and title", () => {
    const res = restore((f) =>
      f.change(IDENTITY, (t) => t.replace("Name: Atlas", "Name: Atlas Two").replace("Research Lead", "Editor")),
    );
    expect(res.agent).toMatchObject({ name: "Atlas Two", title: "Editor" });
    expect(res.warnings).toEqual([]);
  });

  it("clears the title when the Theme line was removed", () => {
    const res = restore((f) => f.change(IDENTITY, (t) => t.replace("- Theme: Research Lead\n", "")));
    expect(res.agent).toMatchObject({ name: "Atlas", title: "" });
  });

  it("applies what identity can hold and warns about the rest", () => {
    const res = restore((f) =>
      f.change(IDENTITY, (t) => `${t.replace("Name: Atlas", "Name: Nova")}- Vibe: calm\nSpeaks softly.\n`),
    );
    expect(res.agent).toMatchObject({ name: "Nova", title: "Research Lead" });
    expect(res.warnings).toEqual([expect.stringMatching(/openbot\/IDENTITY\.md.*2 lines.*not restored/)]);
  });

  it("keeps the original identity and warns when the edit has no usable name", () => {
    for (const edited of ["Just call me Nova.\n", `- Name: ${"n".repeat(81)}\n- Theme: Research Lead\n`]) {
      const res = restore((f) => f.change(IDENTITY, () => edited));
      expect(res.agent).toMatchObject({ name: "Atlas", title: "Research Lead" });
      expect(res.warnings).toEqual([expect.stringMatching(/openbot\/IDENTITY\.md/)]);
    }
  });

  it("applies an edit to exactly one memory, with its inclusion", () => {
    const res = restore((f) =>
      f.change(MEMORY, (t) => t.replace("[searchable] Atlas searchable memory: prefers UTC", "[essential] Prefers CET")),
    );
    expect(res.warnings).toEqual([]);
    expect(res.agent.memories).toEqual([
      original.memories[0],
      { text: "Prefers CET timestamps.", inclusion: "essential" },
      original.memories[2],
    ]);
    expect(res.agent.archivedMemories).toEqual(original.archivedMemories);
  });

  it.each([
    ["two memories changed", (t: string) => t.replace("synthetic sources", "real sources").replace("metric", "SI")],
    ["a memory was added", (t: string) => `${t}- A new fact.\n`],
    ["a memory was removed", (t: string) => t.replace("- Atlas default memory: uses metric units.\n", "")],
    ["the heading changed", (t: string) => t.replace("# Curated Memories", "# My Memories")],
    ["a memory is too long", (t: string) => t.replace("uses metric units.", "y".repeat(501))],
    ["a memory line was emptied", (t: string) => t.replace("- Atlas default memory: uses metric units.", "-")],
  ])("keeps the original memories and warns when %s", (_label, change) => {
    const res = restore((f) => f.change(MEMORY, change));
    expect(res.agent.memories).toEqual(original.memories);
    expect(res.warnings).toEqual([expect.stringMatching(/openbot\/MEMORY\.md.*original memories/)]);
    expect(res.report.mappings.find((m) => m.source_path.endsWith("/memories.md"))?.fidelity).toBe("omitted");
  });

  it("warns when the memory file was removed", () => {
    const res = restore((f) => f.remove(MEMORY));
    expect(res.agent.memories).toEqual(original.memories);
    expect(res.warnings).toEqual([expect.stringMatching(/openbot\/MEMORY\.md.*removed.*original memories/)]);
  });
});

describe("a memory edit is applied to the memory of that line only", () => {
  /** The bundle of an agent with these memories, with the memory file changed. */
  function restoreMemories(memories: Memory[], change: (lines: string[]) => void) {
    const collection = exportFromOpenBotZip(new Uint8Array(readFileSync(FIXTURE)))[0]!;
    const record = collection.candidates.find((c) => c.bundle_path === "openbot/agent.json")!;
    const agent = { ...(JSON.parse(dec.decode(record.bytes)) as Agent), memories };
    record.bytes = enc.encode(JSON.stringify(agent));
    const rendered = `# Curated Memories (Exported from OpenBot)\n\n${memories.map((m) => `- ${m.text}`).join("\n")}\n`;
    const lines = rendered.split("\n");
    change(lines);
    collection.candidates.find((c) => c.bundle_path === MEMORY)!.bytes = enc.encode(lines.join("\n"));
    const result = importBundleToOpenBotZip(
      buildBundle({ agent_uid: "01940000-0000-7000-8000-000000000305", actor: { kind: "cli" }, collection }),
    );
    const restored = JSON.parse(dec.decode(unzipSync(result.zipBytes)[OPENBOT_TRANSFER_MANIFEST]!)) as {
      agents: Agent[];
    };
    return { memories: restored.agents[0]!.memories, warnings: result.report.warnings.filter((w) => !w.startsWith("This copy does not record every limit")) };
  }

  it("changes the second of two equal memories when its line was edited", () => {
    const res = restoreMemories([{ text: "same" }, { text: "same" }], (lines) => (lines[3] = "- other"));
    expect(res.memories).toEqual([{ text: "same" }, { text: "other" }]);
    expect(res.warnings).toEqual([]);
  });

  it("does not take a line inside a longer memory for another memory", () => {
    const memories = [{ text: "first\n- same" }, { text: "same" }];
    // Line 3 is the second line of the first memory.
    const res = restoreMemories(memories, (lines) => (lines[3] = "- other"));
    expect(res.memories).toEqual(memories);
    expect(res.warnings).toEqual([expect.stringMatching(/original memories/)]);
  });
});

describe("the report for a file that two sources hold alike", () => {
  it("maps both to the restored file instead of counting one as omitted", () => {
    const collection = exportFromOpenBotZip(new Uint8Array(readFileSync(FIXTURE)))[0]!;
    const skill = collection.candidates.find((c) => c.bundle_path === "openbot/skills/atlas-report/SKILL.md")!;
    collection.candidates.push({
      ...skill,
      bundle_path: "openbot/.agents/skills/atlas-report/SKILL.md",
      runtime_path: ".agents/skills/atlas-report/SKILL.md",
    });
    const res = importBundleToOpenBotZip(
      buildBundle({ agent_uid: "01940000-0000-7000-8000-000000000306", actor: { kind: "cli" }, collection }),
    );
    const mappings = res.report.mappings.filter((m) => m.source_path.endsWith("atlas-report/SKILL.md"));
    expect(mappings.map((m) => m.fidelity)).toEqual(["exact", "exact"]);
    expect(new Set(mappings.map((m) => m.target_path)).size).toBe(1);
    expect(res.report.warnings.filter((w) => !w.startsWith("This copy does not record every limit"))).toEqual([]);
  });
});
