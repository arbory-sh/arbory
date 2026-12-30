import type { BundlePayload, CollectionResult } from "@arbory/core";
import { describe, expect, it } from "vitest";
import { applyOpenBotConnection } from "./connection-copy.js";
import { completeTransferRecord } from "./transfer-import-rules.js";

const ID = "agent-11111111-2222-4333-8444-555555555555";
const bytes = (text: string) => new TextEncoder().encode(text);

const collected: CollectionResult = {
  source: { runtime: "openbot", runtime_agent_id: ID, workspace_label: ID },
  agent: { name: ID, display_name: "OpenBot agent 11111111" },
  candidates: [],
  skipped: [],
  unrestorable: [],
};

/** A copy that was made with an export, in which some things were left out. */
const previous = {
  manifest: {
    created_at: "2026-12-02T10:00:00.000Z",
    source: { runtime: "openbot", runtime_agent_id: ID, workspace_label: ID, exported_at: "2026-12-01T10:00:00.000Z" },
    agent: { name: ID, display_name: "Atlas" },
    files: [
      {
        bundle_path: "openbot/agent.json",
        runtime_path: `agents/${ID}/agent.json`,
        slot: "runtime_asset",
        executable: false,
        trust_state: "trusted",
      },
    ],
    skipped: [
      { path: `agents/${ID}/skills/big/data.txt`, reason: "size_limit" },
      { path: "openbot/routines/0", reason: "secret_blocked" },
      { path: "openbot/memories/1", reason: "secret_blocked" },
      { path: ".secrets", reason: "excluded_by_adapter" },
    ],
    unrestorable: [],
  },
  blobs: new Map([["openbot/agent.json", bytes(JSON.stringify({ key: ID, name: "Atlas", memories: [{ text: "One" }] }))]]),
} as unknown as BundlePayload;

describe("a pass without the export file", () => {
  it("still says what was left out of the export, but not what it reads again", () => {
    const copy = applyOpenBotConnection({
      agent: { runtime_agent_id: ID, sources: ["folder"] },
      collected,
      previous,
      readAt: null,
      live: ["One", "Two"],
    })!;
    expect(copy.collection.skipped.map((s) => s.path)).toEqual([`agents/${ID}/skills/big/data.txt`, "openbot/routines/0"]);
    expect(copy.collection.agent.display_name).toBe("Atlas");
    expect(copy.collection.source.exported_at).toBe("2026-12-01T10:00:00.000Z");
    expect(copy.sources).toEqual(["folder", "openbot_export", "openbot_mcp"]);
  });
});

describe("a restore of memories without a known kind", () => {
  const fact = (i: number, inclusion?: "essential" | "searchable") => ({
    text: `${i} ${"made-up ".repeat(60)}`,
    ...(inclusion ? { inclusion } : {}),
  });
  const restore = (memories: ReturnType<typeof fact>[]) => {
    const warnings: string[] = [];
    const agent = completeTransferRecord({ key: "a", name: "A", model: "default", provider: "codex", memories }, "a", warnings);
    return { kinds: (agent.memories as Array<{ inclusion?: string }>).map((m) => m.inclusion), warnings };
  };

  it("leaves them for OpenBot to choose while there is room", () => {
    expect(restore([fact(0, "essential"), fact(1)])).toEqual({ kinds: ["essential", undefined], warnings: [] });
  });

  it("restores them as searchable when they could take the room of the essential ones", () => {
    const { kinds, warnings } = restore([...Array.from({ length: 13 }, (_, i) => fact(i, "essential")), fact(13), fact(14)]);
    expect(kinds.slice(-3)).toEqual(["essential", "searchable", "searchable"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("2 memories without a known kind are restored as searchable");
  });

  it("chooses nothing when no memory has a kind", () => {
    expect(restore(Array.from({ length: 30 }, (_, i) => fact(i))).kinds.every((k) => k === undefined)).toBe(true);
  });
});
