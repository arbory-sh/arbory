import { importBundleToOpenBotZip } from "@arbory/adapter-openbot";
import { buildBundle, type BundlePayload } from "@arbory/core";
import { formatJobSchedule, type MoveList } from "@arbory/move";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runMigrate } from "./migrate.js";
import { formatMoveList } from "./move-output.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = resolve(__dirname, "..", "dist", "bin.js");

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arbory-move-cli-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function fakeToken(): string {
  return ["sk", "-", "ant", "-", "api03", "-", "9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj"].join("");
}

function makeOpenClawFixture(root: string, id = "cli-agent"): { stateDir: string; workspaceDir: string } {
  const stateDir = join(root, `openclaw-${id}`);
  const workspaceDir = join(stateDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { list: [{ id, workspace: workspaceDir, default: true }] } }, null, 2),
  );
  writeFileSync(join(workspaceDir, "AGENTS.md"), "# Agent\nBe helpful.\n");
  writeFileSync(join(workspaceDir, "IDENTITY.md"), "- Name: Test Agent\n");
  writeFileSync(join(workspaceDir, "MEMORY.md"), "- Fact one\n");
  return { stateDir, workspaceDir };
}

describe("formatMoveList", () => {
  it("keeps hostile names and notes on one safe line and hides synthetic tokens", () => {
    const token = fakeToken();
    const list: MoveList = {
      source_runtime: "openclaw",
      target_runtime: "openbot",
      snapshot_id: "snap-1",
      copied_at: "2026-12-20T00:00:00.000Z",
      agent_uid: "uid-1",
      agent_name: `Agent\nInjected\u001b[31m\u202e[md](https://x) ${token}`,
      complete: true,
      refused: null,
      jobs: { status: "not_read", reason: `bad\nline\u001b[2J ${token}` },
      counts: {
        files: 1,
        skills: 0,
        more_skills: 0,
        memories: 0,
        memories_to_file: 0,
        archived_memories: 0,
        jobs: 0,
        jobs_on: 0,
        jobs_stay_behind: 0,
      },
      items: [
        {
          kind: "file",
          name: `bad\nname\r\u001b[31m\u202e[click](http://evil) ${token}`,
          group: "stays_behind",
          reasons: ["untrusted"],
          notes: [`note\nline2\u001b[0m ${token}`],
          bundle_paths: ["workspace/bad.md"],
          target_path: null,
        },
      ],
    };

    const lines = formatMoveList(list);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toMatch(/[\n\r\u001b\u202e]/);
      expect(line).not.toContain(token);
      expect(line).not.toContain("9kLm2nPq7rSt4vWx8yZa3bCd6eFg1hIj");
    }
    expect(lines.some((l) => l.includes("Scheduled jobs status: not read"))).toBe(true);
  });

  it("caps output at 100 items per kind and group while keeping true totals", () => {
    const list: MoveList = {
      source_runtime: "openclaw",
      target_runtime: "openbot",
      snapshot_id: "snap-cap",
      copied_at: "2026-12-20T00:00:00.000Z",
      agent_uid: "uid-cap",
      agent_name: "Cap Agent",
      complete: true,
      refused: null,
      jobs: { status: "read", reason: null },
      counts: {
        files: 120,
        skills: 0,
        more_skills: 0,
        memories: 0,
        memories_to_file: 0,
        archived_memories: 0,
        jobs: 0,
        jobs_on: 0,
        jobs_stay_behind: 0,
      },
      items: Array.from({ length: 120 }, (_, i) => ({
        kind: "file" as const,
        name: `file-${i}.md`,
        group: "comes_along" as const,
        reasons: [],
        notes: [],
        bundle_paths: [`workspace/file-${i}.md`],
        target_path: `file-${i}.md`,
      })),
    };

    const lines = formatMoveList(list);
    expect(lines.some((l) => l.includes("Totals: 120 files"))).toBe(true);
    expect(lines.some((l) => l.includes("Files (120):"))).toBe(true);
    expect(lines.some((l) => l.includes("...and 20 more"))).toBe(true);
  });

  it("formats known job schedules and cuts texts over 80 characters", () => {
    expect(formatJobSchedule({ kind: "cron", expr: "0 9 * * *", tz: "UTC" })).toBe("cron 0 9 * * * UTC");
    expect(formatJobSchedule({ kind: "custom", expression: "0 8 * * *" }, "Europe/Stockholm")).toBe(
      "cron 0 8 * * * Europe/Stockholm",
    );
    expect(formatJobSchedule({ kind: "every", every_ms: 3_600_000 })).toBe("every hour");
    expect(formatJobSchedule({ kind: "interval", amount: 15, unit: "minutes" })).toBe("every 15 minutes");
    expect(formatJobSchedule({ kind: "at", at: "2027-01-15T10:00:00Z" })).toBe("once at 2027-01-15 10:00 UTC");
    expect(formatJobSchedule({ kind: "once", date: "2027-01-15", time: "10:00" }, "UTC")).toBe(
      "once on 2027-01-15 at 10:00 UTC",
    );
    expect(formatJobSchedule({ kind: "daily", time: "08:00" }, "UTC")).toBe("every day at 08:00 UTC");
    expect(formatJobSchedule({ kind: "weekly", days: [1, 3, 5], hour: 9, minute: 30 }, "UTC")).toBe(
      "every Mon, Wed, Fri at 09:30 UTC",
    );
    expect(formatJobSchedule({ kind: "mystery" })).toBeNull();
    const longText = formatJobSchedule({ kind: "cron", expr: "0 9 * * *", tz: "Z".repeat(120) });
    expect(longText).not.toBeNull();
    expect(longText!.length).toBeLessThanOrEqual(80);
  });

  it("prints readable job lines without repeats, memories kept in a file, jobs unknown, and quiet comes_along notes", () => {
    const list: MoveList = {
      source_runtime: "openclaw",
      target_runtime: "openbot",
      snapshot_id: "snap-pretty",
      copied_at: "2026-12-20T00:00:00.000Z",
      agent_uid: "uid-pretty",
      agent_name: "Helper",
      complete: true,
      refused: null,
      jobs: { status: "not_read", reason: "database locked" },
      counts: {
        files: 4,
        skills: 1,
        more_skills: 0,
        memories: 10,
        memories_to_file: 3,
        archived_memories: 0,
        jobs: 0,
        jobs_on: 0,
        jobs_stay_behind: 1,
      },
      items: [
        {
          kind: "name",
          name: "Helper",
          group: "comes_along",
          reasons: [],
          notes: ["Agent display name comes along."],
          bundle_paths: [],
        },
        {
          kind: "job",
          name: "Morning brief",
          group: "changes",
          reasons: ["switched_off", "job_loses_settings"],
          notes: ["Comes along switched off.", "Comes along without: own model."],
          bundle_paths: [],
          job: {
            was_on: true,
            schedule: { kind: "daily", time: "08:00" },
            timezone: "UTC",
            loses: ["own_model"],
          },
        },
        {
          kind: "job",
          name: "Shell job",
          group: "stays_behind",
          reasons: ["job_not_supported"],
          notes: ["Stays behind: it is not a prompt job."],
          bundle_paths: [],
          job: { was_on: true, schedule: null, timezone: null, loses: [] },
        },
      ],
    };

    const lines = formatMoveList(list);
    expect(lines).toContain("Totals: 4 files, 1 skill, 10 memories, 3 memories kept in a file, jobs unknown");
    expect(lines.join("\n")).not.toContain("0 jobs (0 on)");
    expect(lines).toContain("    - Helper");
    expect(lines).toContain("    - Morning brief: every day at 08:00 UTC; was on, arrives switched off; loses its own model");
    expect(lines).toContain("    - Shell job: was on; it is not a prompt job");
    expect(lines.find((l) => l.includes("Morning brief"))!.match(/switched off/g)).toHaveLength(1);
  });

  it("omits jobs from Totals when jobs status is not_applicable", () => {
    const list: MoveList = {
      source_runtime: "buzz",
      target_runtime: "openbot",
      snapshot_id: "snap-na",
      copied_at: "2026-12-20T00:00:00.000Z",
      agent_uid: "uid-na",
      agent_name: "Buzz Agent",
      complete: true,
      refused: null,
      jobs: { status: "not_applicable", reason: null },
      counts: {
        files: 2,
        skills: 0,
        more_skills: 0,
        memories: 0,
        memories_to_file: 0,
        archived_memories: 0,
        jobs: 0,
        jobs_on: 0,
        jobs_stay_behind: 0,
      },
      items: [],
    };
    const lines = formatMoveList(list);
    expect(lines).toContain("Totals: 2 files, 0 skills, 0 memories");
  });
});

describe("runMigrate move list and confirmation", () => {
  for (const target of ["openbot", "buzz", "openclaw"] as const) {
    it(`writes nothing when confirmMove returns false (${target}) and prints list before writing`, async () => {
      const root = makeTmp();
      const oc = makeOpenClawFixture(root, `mig-no-${target}`);
      const outPath = target === "openbot" ? join(root, "out.zip") : join(root, `out-${target}`);
      const events: string[] = [];

      await expect(
        runMigrate({
          from: "openclaw",
          sourcePath: oc.stateDir,
          to: target,
          outPath,
          arboryHome: join(root, ".arbory"),
          onList: () => events.push("list"),
          confirmMove: async () => {
            events.push("confirm");
            return false;
          },
        }),
      ).rejects.toThrow("Nothing was written.");

      expect(events).toEqual(["list", "confirm"]);
      expect(existsSync(outPath)).toBe(false);
    });

    it(`writes when confirmMove returns true (${target})`, async () => {
      const root = makeTmp();
      const oc = makeOpenClawFixture(root, `mig-yes-${target}`);
      const outPath = target === "openbot" ? join(root, "out.zip") : join(root, `out-${target}`);

      const res = await runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        to: target,
        outPath,
        arboryHome: join(root, ".arbory"),
        confirmMove: async () => true,
      });

      expect(res.list.target_runtime).toBe(target);
      expect(existsSync(outPath)).toBe(true);
      if (target !== "openbot") {
        expect(readdirSync(outPath).length).toBeGreaterThan(0);
      }
    });
  }

  it("replaces old Phase 1 automations_and_cron text in OpenBot import reports", () => {
    const bundle: BundlePayload = buildBundle({
      snapshot_id: "snap-old-p1",
      created_at: "2026-12-19T10:00:00.000Z",
      agent_uid: "uid-old-p1",
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "old-agent" },
        agent: { name: "old-agent", display_name: "Old Agent" },
        candidates: [],
        skipped: [],
        unrestorable: [
          {
            category: "automations_and_cron",
            summary: "Gateway scheduled automations live in shared state/openclaw.sqlite and are not restored automatically in Phase 1.",
          },
        ],
      },
    });

    const out = importBundleToOpenBotZip(bundle);
    const json = JSON.stringify(out.report);
    expect(json).not.toContain("Phase 1");
    expect(out.report.unrestorable.some((u) => u.category === "automations_and_cron")).toBe(true);
  });

  it("built CLI without a terminal prints the move list and writes to a new target", async () => {
    expect(existsSync(CLI_BIN_PATH)).toBe(true);
    const root = makeTmp();
    const oc = makeOpenClawFixture(root, "cli-nontty");
    const outZip = join(root, "migrated.zip");
    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_BIN_PATH, "migrate", "--from", "openclaw", "--source", oc.stateDir, "--to", "openbot", "--out", outZip],
      { env: { ...process.env, ARBORY_HOME: join(root, ".arbory") } },
    );
    expect(stdout).toContain("Move preview:");
    expect(stdout).toContain("Comes along");
    expect(stdout).toContain("Changes");
    expect(stdout).toContain("Stays behind");
    expect(existsSync(outZip)).toBe(true);
  });
});
