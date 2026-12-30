import { describe, expect, it } from "vitest";
import { mergeOpenBotMemories, type ExportMemorySet, type PreviousMemorySet } from "./memory-merge.js";

const AT = "2026-12-01T10:00:00.000Z";
const READ = "2026-12-02T10:00:00.000Z";
const LATER = "2026-12-03T10:00:00.000Z";

const exported = (memories: string[], archived: string[] = [], exportedAt: string | null = AT): ExportMemorySet => ({
  memories: memories.map((text) => ({ text })),
  archived,
  exportedAt,
});

/** The stored result of an earlier merge. */
const stored = (
  result: { memories: PreviousMemorySet["memories"]; archived: string[] },
  exportedAt: string | null = AT,
  readAt: string | null = READ,
): PreviousMemorySet => ({ memories: result.memories, archived: result.archived, exportedAt, readAt });

const texts = (result: { memories: Array<{ text: string }> }) => result.memories.map((m) => m.text);

describe("merging the live list into the export's memories", () => {
  it("keeps exact text where OpenBot masked it, and keeps the export's inclusion", () => {
    const result = mergeOpenBotMemories({
      exported: {
        memories: [
          { text: "Write to ana@example.test on Fridays", inclusion: "essential" },
          { text: "password: hunter2 opens the shed", inclusion: "searchable" },
        ],
        archived: [],
        exportedAt: AT,
      },
      live: ["password: [redacted] opens the shed", "Write to [redacted-email] on Fridays"],
      previous: null,
    });
    expect(result.memories).toEqual([
      { text: "Write to ana@example.test on Fridays", inclusion: "essential" },
      { text: "password: hunter2 opens the shed", inclusion: "searchable" },
    ]);
    expect(result.archived).toEqual([]);
    expect(result.report).toEqual({ added: 0, hidden: 0, missing: 0, revived: 0 });
  });

  it("adds new memories without an inclusion, and flags and counts a masked one", () => {
    const result = mergeOpenBotMemories({
      exported: exported(["Old fact"]),
      live: ["Old fact", "Plain new fact", "Mail [redacted-email] weekly"],
      previous: null,
    });
    expect(result.memories).toEqual([
      { text: "Old fact" },
      { text: "Mail [redacted-email] weekly", hidden_by_openbot: true },
      { text: "Plain new fact" },
    ]);
    expect(result.report).toEqual({ added: 2, hidden: 1, missing: 0, revived: 0 });
  });

  it("keeps a memory that left the list as an archived one, and takes an archived one back", () => {
    const result = mergeOpenBotMemories({
      exported: exported(["Stays", "Was edited"], ["Comes back", "Stays away"]),
      live: ["Stays", "Was edited, now longer", "Comes back"],
      previous: null,
    });
    expect(texts(result)).toEqual(["Stays", "Comes back", "Was edited, now longer"]);
    expect(result.archived).toEqual(["Was edited", "Stays away"]);
    expect(result.report).toEqual({ added: 1, hidden: 0, missing: 1, revived: 1 });
  });

  it("does not guess when a masked text fits more than one memory", () => {
    const input = exported(["Mail ana@example.test", "Mail bo@example.test"]);
    const both = mergeOpenBotMemories({
      exported: input,
      live: ["Mail [redacted-email]", "Mail [redacted-email]"],
      previous: null,
    });
    expect(texts(both)).toEqual(["Mail ana@example.test", "Mail bo@example.test"]);

    const one = mergeOpenBotMemories({ exported: input, live: ["Mail [redacted-email]"], previous: null });
    expect(texts(one)).toEqual(["Mail ana@example.test", "Mail bo@example.test"]);
    expect(one.archived).toEqual([]);
    expect(one.report).toEqual({ added: 0, hidden: 0, missing: 0, revived: 0 });
  });

  it("decides a masked text that fits two memories once one of them is in the list as it is", () => {
    const result = mergeOpenBotMemories({
      exported: exported(["Key is token=abc123", "Key is under the mat"]),
      live: ["Key is [redacted]", "Key is under the mat"],
      previous: null,
    });
    expect(texts(result)).toEqual(["Key is token=abc123", "Key is under the mat"]);
    expect(result.archived).toEqual([]);
  });

  it("adds the second of two equal masked texts when only one memory fits", () => {
    const result = mergeOpenBotMemories({
      exported: exported(["Mail ana@example.test"]),
      live: ["Mail [redacted-email]", "Mail [redacted-email]"],
      previous: null,
    });
    expect(result.memories).toEqual([
      { text: "Mail ana@example.test" },
      { text: "Mail [redacted-email]", hidden_by_openbot: true },
    ]);
  });

  it("matches a JSON text that OpenBot wrote again", () => {
    const json = '{\n  "user": "ana@example.test",\n  "count": 1.50,\n  "note": "caf\\u00e9"\n}';
    const result = mergeOpenBotMemories({
      exported: exported([json]),
      live: ['{"user":"[redacted-email]","count":1.5,"note":"café"}'],
      previous: null,
    });
    expect(texts(result)).toEqual([json]);
    expect(result.archived).toEqual([]);
  });

  it("lets what OpenBot could not read stand only for a JSON part", () => {
    const result = mergeOpenBotMemories({
      exported: exported(['Config {"a": broken', "Config is in the drawer"]),
      live: ["Config [redacted-unscanned]"],
      previous: null,
    });
    expect(texts(result)).toEqual(['Config {"a": broken']);
    expect(result.archived).toEqual(["Config is in the drawer"]);
  });
});

describe("the stored result", () => {
  const first = mergeOpenBotMemories({
    exported: exported(["One", "Two"]),
    live: ["One", "Three", "Mail [redacted-email]"],
    previous: null,
  });

  it("gives the same result for the same input, in any order of the list", () => {
    const again = mergeOpenBotMemories({
      exported: exported(["One", "Two"]),
      live: ["Mail [redacted-email]", "Three", "One"],
      previous: stored(first),
    });
    expect(again.memories).toEqual(first.memories);
    expect(again.archived).toEqual(first.archived);
    expect(again.report).toEqual(first.report);
  });

  it("is kept as it is without a live list, with and without the export", () => {
    for (const input of [exported(["One", "Two"]), null]) {
      const kept = mergeOpenBotMemories({ exported: input, live: null, previous: stored(first) });
      expect(kept.memories).toEqual(first.memories);
      expect(kept.archived).toEqual(first.archived);
    }
  });

  it("keeps a memory that was added by the connection and then left the list", () => {
    const next = mergeOpenBotMemories({ exported: null, live: ["One"], previous: stored(first) });
    expect(texts(next)).toEqual(["One"]);
    expect(next.archived).toEqual(["Mail [redacted-email]", "Three", "Two"]);
  });

  it("is replaced as a whole by a newer export, and then the live list is applied again", () => {
    const next = mergeOpenBotMemories({
      exported: exported(["One", "Mail ana@example.test", "Four"], [], LATER),
      live: ["One", "Mail [redacted-email]", "Five"],
      previous: stored(first),
    });
    expect(next.memories).toEqual([{ text: "One" }, { text: "Mail ana@example.test" }, { text: "Five" }]);
    expect(next.archived).toEqual(["Four"]);
  });

  it("is not undone by an older export", () => {
    const next = mergeOpenBotMemories({
      exported: exported(["One", "Two", "Zero"], [], "2026-11-01T10:00:00.000Z"),
      live: null,
      previous: stored(first),
    });
    expect(next.memories).toEqual(first.memories);
    expect(next.archived).toEqual(["Two", "Zero"]);
  });

  it("is not undone by an export that was made before the last read", () => {
    const next = mergeOpenBotMemories({
      exported: exported(["One", "Two"], [], "2026-12-01T18:00:00.000Z"),
      live: null,
      previous: stored(first),
    });
    expect(next.memories).toEqual(first.memories);
    expect(next.archived).toEqual(["Two"]);
  });

  it("takes the exact text from an export that it did not have before", () => {
    const fromFolder = mergeOpenBotMemories({ exported: null, live: ["Mail [redacted-email]"], previous: null });
    const next = mergeOpenBotMemories({
      exported: exported(["Mail ana@example.test"]),
      live: ["Mail [redacted-email]"],
      previous: stored(fromFolder, null),
    });
    expect(next.memories).toEqual([{ text: "Mail ana@example.test" }]);
    expect(next.archived).toEqual([]);
  });

  it("matches a memory that was held back as a secret, and so is not in the stored result", () => {
    const next = mergeOpenBotMemories({
      exported: exported(["One", "password: hunter2"]),
      live: ["One", "password: [redacted]"],
      previous: stored({ memories: [{ text: "One" }], archived: [] }),
    });
    expect(texts(next)).toEqual(["One", "password: hunter2"]);
  });

  it("keeps the order of the export when a held-back memory is not in the stored result", () => {
    const input = exported(["One", "password: hunter2", "Three"]);
    const live = ["One", "password: [redacted]", "Three", "Four"];
    const firstPass = mergeOpenBotMemories({ exported: input, live, previous: null });
    const next = mergeOpenBotMemories({
      exported: input,
      live,
      previous: stored({ memories: firstPass.memories.filter((m) => m.text !== "password: hunter2"), archived: [] }),
    });
    expect(next.memories).toEqual(firstPass.memories);
    expect(texts(next)).toEqual(["One", "password: hunter2", "Three", "Four"]);
  });

  it("is empty for an agent that has no memories anywhere", () => {
    const result = mergeOpenBotMemories({ exported: null, live: [], previous: null });
    expect(result).toEqual({ memories: [], archived: [], report: { added: 0, hidden: 0, missing: 0, revived: 0 } });
  });
});
