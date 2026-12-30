// A restore never gives an OpenBot agent more access than the copy says.
import { buildBundle, type CollectedCandidateFile, type CollectionResult } from "@arbory/core";
import { unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  exportFromOpenBotZip,
  importBundleToOpenBotZip,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
} from "./index.js";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

const LIMITED = {
  access: "workspace",
  computerUse: false,
  autoApprove: false,
  allowAutomation: false,
  allowNewChat: false,
  hidden: true,
  hiddenWorks: true,
};
const OPEN = { access: "full", computerUse: true, autoApprove: true, allowAutomation: true, allowNewChat: true };
const STRICTEST = {
  access: "workspace",
  computerUse: false,
  autoApprove: false,
  allowAutomation: false,
  allowNewChat: false,
  hidden: true,
};
const PREFIX = "This copy does not record every limit";

function fromExport(preferences: unknown): CollectionResult {
  const agent = {
    key: "agent-1",
    name: "Atlas",
    title: "",
    description: "",
    provider: "codex",
    model: "m",
    skills: [],
    files: null,
    routines: [],
    memories: [],
    ...(preferences === undefined ? {} : { preferences }),
  };
  const zip = zipSync({
    [OPENBOT_TRANSFER_MANIFEST]: enc.encode(
      JSON.stringify({ format: OPENBOT_TRANSFER_FORMAT, version: 1, source: { appVersion: "0.94.0" }, agents: [agent] }),
    ),
  });
  return exportFromOpenBotZip(zip)[0]!;
}

function restore(collection: CollectionResult) {
  const result = importBundleToOpenBotZip(
    buildBundle({ agent_uid: "01940000-0000-7000-8000-000000000401", actor: { kind: "cli" }, collection }),
  );
  const manifest = JSON.parse(dec.decode(unzipSync(result.zipBytes)[OPENBOT_TRANSFER_MANIFEST]!)) as {
    agents: Array<{ preferences: Record<string, unknown> }>;
  };
  return { preferences: manifest.agents[0]!.preferences, warnings: result.report.warnings, result };
}

const storedRecord = (collection: CollectionResult) =>
  dec.decode(collection.candidates.find((c) => c.bundle_path === "openbot/agent.json")!.bytes);

const notFilled = (warnings: readonly string[]) => expect(warnings.filter((w) => w.startsWith(PREFIX))).toEqual([]);

describe("the limits of an agent are kept and restored", () => {
  it("restores a limited agent as limited, with nothing to say about it", () => {
    const res = restore(fromExport(LIMITED));
    expect(res.preferences).toEqual(LIMITED);
    notFilled(res.warnings);
  });

  it("restores an open agent as the copy says, and keeps it visible", () => {
    // OpenBot leaves `hidden` out for a visible agent.
    const res = restore(fromExport(OPEN));
    expect(res.preferences).toEqual(OPEN);
    notFilled(res.warnings);
  });

  it("keeps a hidden agent with stopped routines stopped", () => {
    const res = restore(fromExport({ ...OPEN, hidden: true }));
    expect(res.preferences).toEqual({ ...OPEN, hidden: true });
  });

  it("keeps no key names, folders or other preferences in the copy", () => {
    const record = storedRecord(
      fromExport({
        ...LIMITED,
        apiKeyNames: ["MADE_UP_KEY_NAME"],
        folderCount: 3,
        folders: ["/made/up/folder"],
        pinned: true,
        notificationLevel: "all",
        memory: false,
      }),
    );
    expect((JSON.parse(record) as { preferences: unknown }).preferences).toEqual(LIMITED);
    expect(record).not.toMatch(/MADE_UP_KEY_NAME|made\/up|folderCount|pinned|notificationLevel/);
  });

  const texts: Record<string, string> = {
    access: 'Access "Workspace only"',
    computerUse: "Computer Use off",
    autoApprove: "no automatic approval",
    allowAutomation: "Local scripts off",
    allowNewChat: "no new chats",
  };
  for (const [field, text] of Object.entries(texts)) {
    for (const [kind, value] of [["missing", undefined], ["unknown", "everything"], ["of the wrong type", 1]] as const) {
      it(`sets the strictest ${field} when it is ${kind}`, () => {
        const res = restore(fromExport({ ...OPEN, [field]: value }));
        expect(res.preferences[field]).toBe(STRICTEST[field as keyof typeof STRICTEST]);
        const line = res.warnings.find((w) => w.startsWith(PREFIX))!;
        expect(line).toContain(`"Atlas"`);
        expect(line).toContain(text);
        for (const other of Object.values(texts).filter((t) => t !== text)) expect(line).not.toContain(other);
        // Without one of the fields that OpenBot always writes, a missing `hidden` means nothing.
        const always = ["access", "computerUse", "autoApprove"].includes(field);
        expect(res.preferences.hidden).toBe(always ? true : undefined);
      });
    }
  }

  it("hides the agent when `hidden` cannot be read", () => {
    for (const hidden of ["no", 0, null]) {
      const res = restore(fromExport({ ...OPEN, hidden }));
      expect(res.preferences.hidden, String(hidden)).toBe(true);
      expect(res.preferences).not.toHaveProperty("hiddenWorks");
      expect(res.warnings.join("\n")).toContain("hidden, with its routines off");
    }
  });

  it("switches the routines of a hidden agent off when `hiddenWorks` cannot be read", () => {
    const res = restore(fromExport({ ...OPEN, hidden: true, hiddenWorks: "yes" }));
    expect(res.preferences).toEqual({ ...OPEN, hidden: true });
    expect(res.warnings.find((w) => w.startsWith(PREFIX))).toContain("its routines off");
  });

  it("sets the strictest value for every limit of a copy without settings", () => {
    for (const preferences of [undefined, {}, "full", [OPEN]]) {
      const res = restore(fromExport(preferences));
      expect(res.preferences, JSON.stringify(preferences)).toEqual(STRICTEST);
    }
    expect(restore(fromExport(undefined)).warnings).toContain(
      'This copy does not record every limit of "Atlas", so the restore set the strictest value: Access "Workspace only", Computer Use off, no automatic approval, Local scripts off, no new chats, hidden, with its routines off. To change this in OpenBot after the import: "Permissions" in the agent\'s settings has "Access", "Computer Use" and "Local scripts". "Advanced" in the agent\'s settings has "Agent starts new chats". A hidden agent is under "Hidden" in the sidebar: right-click it, choose "Restore", then turn its routines on.',
    );
  });

  const folderCopy = (runtime: "openbot" | "openclaw"): CollectionResult => ({
    source: { runtime, runtime_agent_id: "folder-only" },
    agent: { name: "folder-only", display_name: "Folder only" },
    candidates: [
      {
        bundle_path: `${runtime}/AGENTS.md`,
        runtime_path: "AGENTS.md",
        slot: "instructions",
        bytes: enc.encode("Rules.\n"),
        executable: false,
        trust_state: "trusted",
      } satisfies CollectedCandidateFile,
    ],
    skipped: [],
    unrestorable: [],
  });

  it("restores a folder-only OpenBot copy with every limit, in the format that applies them", () => {
    const res = restore(folderCopy("openbot"));
    expect(res.preferences).toEqual(STRICTEST);
    expect(res.result.manifest.format).toBe(OPENBOT_TRANSFER_FORMAT);
    // The files stay where OpenBot's other import put them.
    expect(Object.keys(unzipSync(res.result.zipBytes))).toContain("agents/folder-only/workspace/imported/AGENTS.md");
  });

  it("limits an agent from another platform, and keeps it visible", () => {
    const res = restore(folderCopy("openclaw"));
    const { hidden: _hidden, ...limits } = STRICTEST;
    expect(res.preferences).toEqual(limits);
    expect(res.warnings.join("\n")).not.toContain("hidden");
  });

  it("says that OpenBot enforces Workspace only for some providers on macOS only", () => {
    const collection = fromExport(LIMITED);
    const file = collection.candidates.find((c) => c.bundle_path === "openbot/agent.json")!;
    file.bytes = enc.encode(dec.decode(file.bytes).replace('"codex"', '"opencode"'));
    expect(restore(collection).warnings.join("\n")).toContain("on macOS only");
    expect(restore(fromExport(LIMITED)).warnings.join("\n")).not.toContain("on macOS only");
  });
});

/** A copy as it is stored, changed after it was read from the export. */
function changedRecord(preferences: unknown, change: (record: Record<string, any>) => void): CollectionResult {
  const collection = fromExport(preferences);
  const file = collection.candidates.find((c) => c.bundle_path === "openbot/agent.json")!;
  const record = JSON.parse(dec.decode(file.bytes)) as Record<string, any>;
  change(record);
  file.bytes = enc.encode(JSON.stringify(record));
  return collection;
}

const kept = (preferences: unknown) =>
  (JSON.parse(storedRecord(fromExport(preferences))) as { preferences: Record<string, unknown> }).preferences;

describe("what an export says by leaving a field out is written into the copy", () => {
  it("records a visible agent, stopped routines and server defaults", () => {
    const { access, computerUse, autoApprove } = OPEN;
    const always = { access, computerUse, autoApprove };
    expect(kept(always)).toEqual({ ...always, hidden: false, allowAutomation: "default", allowNewChat: "default" });
    expect(kept({ ...always, hidden: true })).toMatchObject({ hidden: true, hiddenWorks: false });
  });

  it("records nothing of the kind when the export's settings are incomplete", () => {
    expect(kept({ access: "full", computerUse: true })).toEqual({ access: "full", computerUse: true });
  });

  it("hides an agent whose stored copy does not say whether it is hidden", () => {
    const res = restore(
      changedRecord(OPEN, (record) => {
        delete record.preferences.hidden;
        record.preferences.hiddenWorks = false;
      }),
    );
    expect(res.preferences).toEqual({ ...OPEN, hidden: true });
    expect(res.warnings.find((w) => w.startsWith(PREFIX))).toContain("hidden, with its routines off");
  });

  for (const field of ["allowAutomation", "allowNewChat"] as const) {
    it(`sets ${field} off and says so when the stored copy lost it`, () => {
      const res = restore(changedRecord(OPEN, (record) => delete record.preferences[field]));
      expect(res.preferences[field]).toBe(false);
      expect(res.warnings.find((w) => w.startsWith(PREFIX))).toBeDefined();
    });
  }

  it("switches the routines of a hidden agent off and says so when the stored copy lost `hiddenWorks`", () => {
    const res = restore(changedRecord(LIMITED, (record) => delete record.preferences.hiddenWorks));
    expect(res.preferences).not.toHaveProperty("hiddenWorks");
    expect(res.warnings.find((w) => w.startsWith(PREFIX))).toContain("its routines off");
  });

  it("says nothing about routines that were already stopped in the source", () => {
    notFilled(restore(fromExport({ ...OPEN, hidden: true })).warnings);
  });
});

describe("nothing else is switched on or lost without a line in the report", () => {
  const routine = { key: "r1", name: "Nightly", instruction: "Count.", timezone: "UTC", schedule: { kind: "daily", time: "09:00" } };

  it("restores a routine off when the stored copy does not say whether it was on", () => {
    for (const active of [undefined, "yes"]) {
      const res = restore(
        changedRecord(OPEN, (record) => {
          record.routines = [{ ...routine, active }, { ...routine, key: "r2", name: "Morning", active: true }];
        }),
      );
      const agent = res.result.manifest.agents[0]!;
      expect(agent.routines.map((r) => r.active)).toEqual([false, true]);
      expect(res.warnings.join("\n")).toContain('"Nightly"');
      expect(res.warnings.join("\n")).not.toContain('"Morning"');
    }
  });

  it("reads a routine of an openbot-import.json archive without `active` as on, as OpenBot does", () => {
    const zip = zipSync({
      "openbot-import.json": enc.encode(
        JSON.stringify({
          format: "openbot-agent-import",
          version: 1,
          source: { app: "x", exportedAt: "2026-12-01T00:00:00.000Z" },
          agents: [{ key: "plain", name: "Plain", title: "", description: "", avatar: null, skills: [], files: null, memories: [], routines: [{ name: "r", instruction: "go", schedule: { kind: "daily", time: "09:00" } }] }],
          channels: [],
        }),
      ),
    });
    const res = restore(exportFromOpenBotZip(zip)[0]!);
    expect(res.result.manifest.agents[0]!.routines.map((r) => r.active)).toEqual([true]);
    expect(res.warnings.join("\n")).not.toContain("on or off");
  });

  it("says what is lost when the agent record cannot be read", () => {
    const collection = fromExport(OPEN);
    collection.candidates.find((c) => c.bundle_path === "openbot/agent.json")!.bytes = enc.encode("{ broken");
    const res = restore(collection);
    expect(res.preferences).toEqual(STRICTEST);
    expect(res.warnings.join("\n")).toContain("The agent record in this copy cannot be read");
  });
});
