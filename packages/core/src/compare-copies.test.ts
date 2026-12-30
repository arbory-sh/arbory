import { describe, expect, it } from "vitest";
import { buildBundle } from "./bundle.js";
import { bundleSourceOf } from "./bundle-source.js";
import { compareCopies } from "./compare-copies.js";
import { OPENCLAW_JOBS_BUNDLE_PATH, OPENCLAW_JOBS_FORMAT, OPENCLAW_JOBS_VERSION } from "./openclaw-jobs.js";
import {
  BACKSLASH_NAME_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  type BundlePayload,
  type CollectedCandidateFile,
  type RuntimeKind,
  type SkippedEntry,
} from "./types.js";

const ENC = new TextEncoder();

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

function makeBundle(params: {
  snapshot_id: string;
  runtime?: RuntimeKind;
  agent_uid?: string;
  display_name?: string;
  created_at?: string;
  status?: "complete" | "incomplete_secret_blocked";
  candidates: CollectedCandidateFile[];
  skipped?: SkippedEntry[];
  routines_metadata?: BundlePayload["manifest"]["agent"]["routines_metadata"];
}): BundlePayload {
  return buildBundle({
    snapshot_id: params.snapshot_id,
    created_at: params.created_at ?? "2026-12-01T10:00:00.000Z",
    agent_uid: params.agent_uid ?? "agent-compare-1",
    status: params.status ?? "complete",
    collection: {
      source: { runtime: params.runtime ?? "openclaw", runtime_agent_id: "cmp-agent" },
      agent: {
        name: "cmp-agent",
        display_name: params.display_name ?? "Compare Agent",
        ...(params.routines_metadata ? { routines_metadata: params.routines_metadata } : {}),
      },
      candidates: params.candidates,
      skipped: params.skipped ?? [],
      unrestorable: [],
    },
  });
}

function jobsBytes(jobs: unknown[]): Uint8Array {
  return ENC.encode(
    JSON.stringify({
      format: OPENCLAW_JOBS_FORMAT,
      version: OPENCLAW_JOBS_VERSION,
      jobs,
    }),
  );
}

describe("compareCopies", () => {
  it("throws when agent_uid differs", async () => {
    const a = makeBundle({ snapshot_id: "s1", agent_uid: "uid-a", candidates: [] });
    const b = makeBundle({ snapshot_id: "s2", agent_uid: "uid-b", candidates: [] });
    await expect(compareCopies(bundleSourceOf(a), bundleSourceOf(b))).rejects.toThrow(/different agents/);
  });

  it("reports same text that became untrusted as remove, never add or update", async () => {
    const secretText = "TRUSTED_THEN_QUARANTINED_CONTENT";
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [cand("workspace/MEMORY.md", "MEMORY.md", "memory_curated", secretText)],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand("workspace/MEMORY.md", "MEMORY.md", "memory_curated", secretText, { trust_state: "quarantined" }),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toEqual([
      {
        kind: "memory",
        name: "MEMORY.md",
        action: "remove",
        bundle_path: "workspace/MEMORY.md",
        reasons: ["untrusted"],
      },
    ]);
    expect(cmp.untrusted_left_out).toEqual([]);
  });

  it("never lists untrusted text as add or update even under another name", async () => {
    const badContent = "UNTRUSTED_COPY_TEXT_MARKER";
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [cand("workspace/notes.md", "notes.md", "runtime_asset", "clean old text")],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand("workspace/bad.md", "bad.md", "runtime_asset", badContent, { trust_state: "quarantined" }),
        cand("workspace/copy.md", "copy.md", "runtime_asset", badContent, { trust_state: "trusted" }),
        cand("workspace/notes.md", "notes.md", "runtime_asset", badContent, { trust_state: "trusted" }),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    // copy.md is never added; notes.md becomes remove; bad.md and copy.md are in untrusted_left_out
    expect(cmp.changes.some((c) => c.action === "add" || c.action === "update")).toBe(false);
    expect(cmp.changes).toContainEqual({
      kind: "file",
      name: "notes.md",
      action: "remove",
      bundle_path: "workspace/notes.md",
      reasons: ["tied_to_untrusted"],
    });
    expect(cmp.untrusted_left_out).toEqual(["bad.md", "copy.md"]);
  });

  it("does not treat empty trusted files as matching an empty untrusted file", async () => {
    const before = makeBundle({ snapshot_id: "s1", candidates: [] });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand("workspace/empty-bad.md", "empty-bad.md", "runtime_asset", "", { trust_state: "quarantined" }),
        cand("workspace/empty-good.md", "empty-good.md", "runtime_asset", "", { trust_state: "trusted" }),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toContainEqual({
      kind: "file",
      name: "empty-good.md",
      action: "add",
      bundle_path: "workspace/empty-good.md",
      reasons: [],
    });
    expect(cmp.untrusted_left_out).toEqual(["empty-bad.md"]);
  });

  it("reports avatar tied to an untrusted IDENTITY.md as remove and drops agent details without placeholder name", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [
        cand("workspace/IDENTITY.md", "IDENTITY.md", "identity", "- Name: Real Agent\n"),
        cand("workspace/avatar.png", "avatar.png", "avatar", pngBytes),
      ],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand("workspace/IDENTITY.md", "IDENTITY.md", "identity", "- Name: Evil Agent\n", {
          trust_state: "quarantined",
        }),
        cand("workspace/avatar.png", "avatar.png", "avatar", pngBytes),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toContainEqual({
      kind: "name",
      name: "Agent name and details",
      action: "remove",
      reasons: ["tied_to_untrusted"],
    });
    expect(cmp.changes).toContainEqual({
      kind: "avatar",
      name: "avatar.png",
      action: "remove",
      bundle_path: "workspace/avatar.png",
      reasons: ["tied_to_untrusted"],
    });
    expect(cmp.changes.some((c) => c.name === "Imported agent")).toBe(false);
  });

  it("reports trusted -> unknown same digest as review, and update to unknown with unknown_source", async () => {
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [
        cand("workspace/same.md", "same.md", "memory_curated", "same"),
        cand("workspace/chg.md", "chg.md", "memory_curated", "old"),
      ],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand("workspace/same.md", "same.md", "memory_curated", "same", { trust_state: "unknown" }),
        cand("workspace/chg.md", "chg.md", "memory_curated", "new", { trust_state: "unknown" }),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toContainEqual({
      kind: "memory",
      name: "same.md",
      action: "review",
      bundle_path: "workspace/same.md",
      reasons: ["unknown_source"],
    });
    expect(cmp.changes).toContainEqual({
      kind: "memory",
      name: "chg.md",
      action: "update",
      bundle_path: "workspace/chg.md",
      reasons: ["unknown_source"],
    });
  });

  it("matches by bundle_path even when two files share one runtime_path", async () => {
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [
        cand("a/note.md", "shared.md", "runtime_asset", "alpha"),
        cand("b/note.md", "shared.md", "runtime_asset", "beta"),
      ],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand("a/note.md", "shared.md", "runtime_asset", "alpha", { trust_state: "quarantined" }),
        cand("b/note.md", "shared.md", "runtime_asset", "beta", { trust_state: "trusted" }),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toEqual([
      {
        kind: "file",
        name: "shared.md",
        action: "remove",
        bundle_path: "a/note.md",
        reasons: ["untrusted"],
      },
    ]);
  });

  it("reports held-back files as check_by_hand (exact path or parent folder) and truly gone files as delete", async () => {
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [
        cand("workspace/held.md", "held.md", "runtime_asset", "a"),
        cand("workspace/skills/my-skill/SKILL.md", "skills/my-skill/SKILL.md", "skill", "b"),
        cand("workspace/gone.md", "gone.md", "runtime_asset", "c"),
      ],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      status: "incomplete_secret_blocked",
      candidates: [],
      skipped: [
        { path: "held.md", reason: "secret_blocked" },
        { path: "skills/my-skill", reason: "excluded_by_ignore" },
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.complete).toBe(false);
    expect(cmp.changes).toContainEqual({
      kind: "file",
      name: "held.md",
      action: "check_by_hand",
      bundle_path: "workspace/held.md",
      reasons: ["secret_blocked"],
    });
    expect(cmp.changes).toContainEqual({
      kind: "skill",
      name: "skills/my-skill/SKILL.md",
      action: "check_by_hand",
      bundle_path: "workspace/skills/my-skill/SKILL.md",
      reasons: ["excluded_by_ignore"],
    });
    expect(cmp.changes).toContainEqual({
      kind: "file",
      name: "gone.md",
      action: "delete",
      bundle_path: "workspace/gone.md",
      reasons: [],
    });
  });

  it("ignores job enabled/disabled toggles and matches duplicate names as a multiset", async () => {
    const jobBase = {
      name: "Daily",
      kind: "prompt",
      instruction: "Check inbox",
      schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
      delivery: null,
      own_model: false,
      tool_limits: false,
      private_notes: false,
      condition: false,
      active_hours: false,
    };
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [
        cand(OPENCLAW_JOBS_BUNDLE_PATH, OPENCLAW_JOBS_BUNDLE_PATH, "runtime_asset", jobsBytes([
          { ...jobBase, enabled: true },
          { ...jobBase, name: "Weekly", enabled: false, instruction: "Old" },
          { ...jobBase, name: "Dup", enabled: true, instruction: "One" },
          { ...jobBase, name: "Dup", enabled: true, instruction: "Two" },
        ])),
      ],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand(OPENCLAW_JOBS_BUNDLE_PATH, OPENCLAW_JOBS_BUNDLE_PATH, "runtime_asset", jobsBytes([
          { ...jobBase, enabled: false },
          { ...jobBase, name: "Weekly", enabled: true, instruction: "New", own_model: true },
          { ...jobBase, name: "Dup", enabled: false, instruction: "Two" },
          { ...jobBase, name: "Dup", enabled: false, instruction: "One" },
        ])),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.jobs.compared).toBe(true);
    expect(cmp.jobs.total).toBe(4);
    expect(cmp.jobs.off).toBe(3);
    expect(cmp.jobs.still_on).toEqual(["Weekly"]);
    expect(cmp.changes).toEqual([
      {
        kind: "job",
        name: "Weekly",
        action: "update",
        reasons: [],
        fields: ["instruction", "own_model"],
      },
    ]);
  });

  it("reports no job add/delete when either jobs file was not read or is untrusted", async () => {
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [
        cand(OPENCLAW_JOBS_BUNDLE_PATH, OPENCLAW_JOBS_BUNDLE_PATH, "runtime_asset", jobsBytes([
          { name: "Job1", kind: "prompt", instruction: "Go", enabled: true, schedule: null },
        ])),
      ],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand(OPENCLAW_JOBS_BUNDLE_PATH, OPENCLAW_JOBS_BUNDLE_PATH, "runtime_asset", jobsBytes([]), {
          trust_state: "quarantined",
        }),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.jobs.compared).toBe(false);
    expect(cmp.jobs.after.status).toBe("not_read");
    expect(cmp.jobs.total).toBeNull();
    expect(cmp.jobs.off).toBeNull();
    expect(cmp.changes.some((c) => c.kind === "job")).toBe(false);
  });

  it("treats OpenBot record where only routine active flags changed as no file change", async () => {
    const recA = {
      key: "ob",
      name: "OB",
      routines: [{ name: "R1", instruction: "Do", active: true, schedule: { kind: "daily", time: "09:00" } }],
      oneTimeRoutines: [],
      webhookRoutines: [],
    };
    const recB = {
      ...recA,
      routines: [{ name: "R1", instruction: "Do", active: false, schedule: { kind: "daily", time: "09:00" } }],
    };
    const before = makeBundle({
      snapshot_id: "s1",
      runtime: "openbot",
      routines_metadata: [{ name: "R1", instruction: "Do", active: true, schedule: { kind: "daily", time: "09:00" } }],
      candidates: [cand("openbot/agent.json", "agents/ob/agent.json", "runtime_asset", JSON.stringify(recA))],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      runtime: "openbot",
      routines_metadata: [{ name: "R1", instruction: "Do", active: false, schedule: { kind: "daily", time: "09:00" } }],
      candidates: [cand("openbot/agent.json", "agents/ob/agent.json", "runtime_asset", JSON.stringify(recB))],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toEqual([]);
    expect(cmp.jobs.compared).toBe(true);
    expect(cmp.jobs.total).toBe(1);
    expect(cmp.jobs.off).toBe(1);
  });

  it("reads no non-jobs, non-openbot-record files", async () => {
    const readPaths: string[] = [];
    const makeSpy = (b: BundlePayload) => ({
      manifest: b.manifest,
      read(file: BundlePayload["manifest"]["files"][number]) {
        readPaths.push(file.bundle_path);
        return b.blobs.get(file.bundle_path)!;
      },
    });
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [cand("workspace/AGENTS.md", "AGENTS.md", "instructions", "big text 1")],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [cand("workspace/AGENTS.md", "AGENTS.md", "instructions", "big text 2")],
    });
    await compareCopies(makeSpy(before), makeSpy(after));
    expect(readPaths).toEqual([]);
  });

  it("does not report OpenBot jobs as deleted when record becomes untrusted", async () => {
    const rec = { key: "ob", name: "OB", routines: [{ name: "R1", instruction: "Do", active: true }] };
    const before = makeBundle({
      snapshot_id: "s1",
      runtime: "openbot",
      routines_metadata: [{ name: "R1", instruction: "Do", active: true, timezone: "UTC", schedule: { kind: "daily", time: "09:00" } }],
      candidates: [cand("openbot/agent.json", "agents/ob/agent.json", "runtime_asset", JSON.stringify(rec))],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      runtime: "openbot",
      routines_metadata: [{ name: "R1", instruction: "Do", active: true, timezone: "UTC", schedule: { kind: "daily", time: "09:00" } }],
      candidates: [
        cand("openbot/agent.json", "agents/ob/agent.json", "runtime_asset", JSON.stringify(rec), {
          trust_state: "quarantined",
        }),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.jobs.after.status).toBe("not_read");
    expect(cmp.jobs.compared).toBe(false);
    expect(cmp.jobs.total).toBeNull();
    expect(cmp.changes.some((c) => c.kind === "job" && c.action === "delete")).toBe(false);
  });

  it("detects timezone changes on OpenBot routines as schedule updates", async () => {
    const before = makeBundle({
      snapshot_id: "s1",
      runtime: "openbot",
      routines_metadata: [{ name: "Morning", instruction: "Go", active: true, timezone: "UTC", schedule: { kind: "daily", time: "08:00" } }],
      candidates: [],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      runtime: "openbot",
      routines_metadata: [{ name: "Morning", instruction: "Go", active: true, timezone: "Europe/Stockholm", schedule: { kind: "daily", time: "08:00" } }],
      candidates: [],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toContainEqual({
      kind: "job",
      name: "Morning",
      action: "update",
      reasons: [],
      fields: ["schedule"],
    });
  });

  it("rethrows read errors and abort errors when reading OpenClaw jobs file", async () => {
    const jBytes = jobsBytes([]);
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [cand(OPENCLAW_JOBS_BUNDLE_PATH, OPENCLAW_JOBS_BUNDLE_PATH, "runtime_asset", jBytes)],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [cand(OPENCLAW_JOBS_BUNDLE_PATH, OPENCLAW_JOBS_BUNDLE_PATH, "runtime_asset", jBytes)],
    });
    const failingSource = {
      manifest: after.manifest,
      read() {
        throw new Error("storage offline");
      },
    };
    await expect(compareCopies(bundleSourceOf(before), failingSource)).rejects.toThrow("storage offline");

    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await expect(
      compareCopies(bundleSourceOf(before), bundleSourceOf(after), { signal: ac.signal }),
    ).rejects.toThrow(/cancelled|abort/i);
  });

  it("does not read the jobs file when it has the same content as an untrusted file", async () => {
    const bytes = jobsBytes([{ name: "Hidden", kind: "prompt", instruction: "x", enabled: true, schedule: { kind: "every", every_ms: 60000 } }]);
    const jobs = { ...cand("openclaw/automations.json", "openclaw/automations.json", "runtime_asset", ""), bytes };
    const before = makeBundle({ snapshot_id: "s1", candidates: [jobs] });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [jobs, { ...cand("workspace/evil.md", "evil.md", "runtime_asset", "", { trust_state: "quarantined" }), bytes }],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.jobs.before.status).toBe("read");
    expect(cmp.jobs.after.status).toBe("not_read");
    expect(cmp.changes.some((c) => c.kind === "job")).toBe(false);
  });

  it("reports an unchanged trusted non-empty file matching an untrusted file in after as remove", async () => {
    const sharedText = "SAME_TEXT_UNDER_UNTRUSTED_PATH";
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [cand("workspace/trusted.md", "trusted.md", "runtime_asset", sharedText)],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [
        cand("workspace/trusted.md", "trusted.md", "runtime_asset", sharedText, { trust_state: "trusted" }),
        cand("workspace/evil.md", "evil.md", "runtime_asset", sharedText, { trust_state: "quarantined" }),
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toContainEqual({
      kind: "file",
      name: "trusted.md",
      action: "remove",
      bundle_path: "workspace/trusted.md",
      reasons: ["tied_to_untrusted"],
    });
    expect(cmp.untrusted_left_out).toEqual(["evil.md"]);
  });

  it("uses exact and parent folder matching with skipped index for many skipped entries", async () => {
    const skipped: SkippedEntry[] = Array.from({ length: 50 }, (_, i) => ({
      path: `folder-${i}`,
      reason: "excluded_by_ignore" as const,
    }));
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [
        cand("workspace/folder-42/deep/a.md", "folder-42/deep/a.md", "runtime_asset", "a"),
        cand("workspace/other/b.md", "other/b.md", "runtime_asset", "b"),
      ],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [],
      skipped,
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    expect(cmp.changes).toContainEqual({
      kind: "file",
      name: "folder-42/deep/a.md",
      action: "check_by_hand",
      bundle_path: "workspace/folder-42/deep/a.md",
      reasons: ["excluded_by_ignore"],
    });
    expect(cmp.changes).toContainEqual({
      kind: "file",
      name: "other/b.md",
      action: "delete",
      bundle_path: "workspace/other/b.md",
      reasons: [],
    });
  });

  it("handles backslash alias for excluded_by_ignore and keeps name-skips from hiding deleted sibling folders", async () => {
    const before = makeBundle({
      snapshot_id: "s1",
      candidates: [
        cand("workspace/skills/s/a/b.md", "skills/s/a/b.md", "skill", "ignored file alias"),
        cand("workspace/skills/s/d/sub/child.md", "skills/s/d/sub/child.md", "skill", "deleted folder, ignored file d\\sub"),
        cand("workspace/skills/s/t/x", "skills/s/t/x", "skill", "trailing backslash exact"),
        cand("workspace/skills/s/t/x/child.md", "skills/s/t/x/child.md", "skill", "trailing backslash child"),
        cand("workspace/skills/s/n/f.md", "skills/s/n/f.md", "skill", "name skip alias"),
        cand("workspace/skills/s/u\uFFFDf/child.md", "skills/s/u\uFFFDf/child.md", "skill", "deleted folder same decoded name"),
        cand("workspace/memory/real-delete.md", "memory/real-delete.md", "memory_daily", "gone"),
      ],
    });
    const after = makeBundle({
      snapshot_id: "s2",
      candidates: [],
      skipped: [
        { path: "skills/s/a\\b.md", reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
        { path: "skills/s/d\\sub", reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
        { path: "skills/s/t/x\\", reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
        { path: "skills/s/n\\f.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
        { path: "skills/s/u\uFFFDf", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
      ],
    });
    const cmp = await compareCopies(bundleSourceOf(before), bundleSourceOf(after));
    const byName = new Map(cmp.changes.map((c) => [c.name, c]));
    expect(byName.get("skills/s/a/b.md")).toMatchObject({ action: "check_by_hand", reasons: ["excluded_by_ignore"] });
    expect(byName.get("skills/s/d/sub/child.md")).toMatchObject({ action: "delete", reasons: [] });
    expect(byName.get("skills/s/t/x")).toMatchObject({ action: "check_by_hand", reasons: ["excluded_by_ignore"] });
    expect(byName.get("skills/s/t/x/child.md")).toMatchObject({ action: "delete", reasons: [] });
    expect(byName.get("skills/s/n/f.md")).toMatchObject({ action: "check_by_hand", reasons: ["excluded_by_adapter"] });
    expect(byName.get("skills/s/u\uFFFDf/child.md")).toMatchObject({ action: "delete", reasons: [] });
    expect(byName.get("memory/real-delete.md")).toMatchObject({ action: "delete", reasons: [] });
  });
});
