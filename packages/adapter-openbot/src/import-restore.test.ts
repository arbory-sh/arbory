import { buildBundle } from "@arbory/core";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  exportFromOpenBotZip,
  importBundleToOpenBotZip,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OpenBotAdapter,
  validateOpenBotImportZip,
} from "./index.js";

const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures");
const dec = new TextDecoder("utf-8", { fatal: true });

/** What a restore sets when the copy holds no limit settings. */
const STRICTEST = {
  access: "workspace",
  computerUse: false,
  autoApprove: false,
  allowAutomation: false,
  allowNewChat: false,
  hidden: true,
};

describe("OpenBot import restores from the canonical openbot/agent.json", () => {
  for (const fixture of ["openbot-0.94-transfer-files-off", "openbot-0.94-transfer-files-on"]) {
    it(`export -> bundle -> import is equal on ${fixture}`, () => {
      const zipBytes = new Uint8Array(readFileSync(join(FIXTURES_DIR, `${fixture}.zip`)));
      const original = JSON.parse(readFileSync(join(FIXTURES_DIR, `${fixture}.manifest.json`), "utf8")) as {
        agents: Array<Record<string, unknown> & { key: string }>;
      };
      const originalEntries = unzipSync(zipBytes);

      const collections = exportFromOpenBotZip(zipBytes);
      expect(collections).toHaveLength(original.agents.length);

      collections.forEach((collection, i) => {
        const expected = original.agents[i]!;
        const bundle = buildBundle({
          agent_uid: `01940000-0000-7000-8000-00000000020${i}`,
          actor: { kind: "migration" },
          collection,
        });
        const imported = importBundleToOpenBotZip(bundle);
        expect(validateOpenBotImportZip(imported.zipBytes)).toEqual({ valid: true, errors: [] });

        const entries = unzipSync(imported.zipBytes);
        const manifest = JSON.parse(dec.decode(entries[OPENBOT_TRANSFER_MANIFEST]!)) as {
          format: string;
          agents: Array<Record<string, unknown>>;
        };
        expect(manifest.format).toBe(OPENBOT_TRANSFER_FORMAT);
        // Memories with inclusion, archived memories, all routine kinds, keys and policies.
        expect(manifest.agents).toEqual([{ ...expected, preferences: STRICTEST }]);

        // Skill and workspace files come back at their original paths with the original bytes.
        const prefix = `agents/${expected.key}/`;
        const originalFiles = Object.keys(originalEntries).filter(
          (p) => p.startsWith(prefix) && !p.includes("/.secrets/"),
        );
        expect(Object.keys(entries).filter((p) => p.startsWith(prefix)).sort()).toEqual(originalFiles.sort());
        for (const p of originalFiles) expect(dec.decode(entries[p]!)).toBe(dec.decode(originalEntries[p]!));

        // A second export of the imported archive produces the same canonical record.
        const again = exportFromOpenBotZip(imported.zipBytes)[0]!;
        const record = (c: typeof collection) =>
          dec.decode(c.candidates.find((f) => f.bundle_path === "openbot/agent.json")!.bytes);
        const { preferences, ...rest } = JSON.parse(record(again)) as Record<string, unknown>;
        // Read back, a hidden agent without `hiddenWorks` is one with stopped routines.
        expect(preferences).toEqual({ ...STRICTEST, hiddenWorks: false });
        expect(rest).toEqual(JSON.parse(record(collection)));
      });
    });
  }

  it("restores a live bundle that merges the agent folder with the export", async () => {
    const root = mkdtempSync(join(tmpdir(), "arbory-restore-"));
    try {
      const zipPath = join(FIXTURES_DIR, "openbot-0.94-transfer-files-off.zip");
      const original = JSON.parse(
        readFileSync(join(FIXTURES_DIR, "openbot-0.94-transfer-files-off.manifest.json"), "utf8"),
      ) as { agents: Array<Record<string, unknown> & { key: string }> };
      const expected = original.agents[0]!;
      const ws = join(root, "OpenBot", "Agents", expected.key);
      mkdirSync(join(ws, ".agents", "skills", "local"), { recursive: true });
      writeFileSync(join(ws, "AGENTS.md"), "# Folder rules\n");
      writeFileSync(join(ws, ".agents", "skills", "local", "SKILL.md"), "local skill\n");

      const adapter = new OpenBotAdapter({ homeDir: root, env: {}, openbotExport: zipPath });
      const agent = (await adapter.discover()).find((a) => a.runtime_agent_id === expected.key)!;
      const bundle = buildBundle({
        agent_uid: agent.agent_uid,
        actor: { kind: "cli" },
        collection: await adapter.collect(agent),
      });
      const imported = importBundleToOpenBotZip(bundle);
      expect(validateOpenBotImportZip(imported.zipBytes)).toEqual({ valid: true, errors: [] });
      // The export had no workspace files; the folder files add a workspace. OpenBot skips skill
      // folders in a workspace, so the folder's skill is restored as a skill of the agent.
      const workspace = `agents/${expected.key}/workspace`;
      const localSkill = `agents/${expected.key}/skills/local`;
      expect(imported.manifest.agents[0]).toEqual({
        ...expected,
        files: workspace,
        skills: [...(expected.skills as string[]), localSkill],
        preferences: STRICTEST,
      });
      const entries = unzipSync(imported.zipBytes);
      expect(dec.decode(entries[`${workspace}/AGENTS.md`]!)).toBe("# Folder rules\n");
      expect(dec.decode(entries[`${localSkill}/SKILL.md`]!)).toContain("local skill\n");
      expect(entries[`${workspace}/.agents/skills/local/SKILL.md`]).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still imports bundles without openbot/agent.json", () => {
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000299",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openbot", runtime_agent_id: "plain" },
        agent: { name: "plain", display_name: "Plain" },
        candidates: [
          {
            bundle_path: "openbot/MEMORY.md",
            runtime_path: "MEMORY.md",
            slot: "memory_curated",
            bytes: new TextEncoder().encode("- one fact\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const res = importBundleToOpenBotZip(bundle);
    expect(res.manifest.format).toBe(OPENBOT_TRANSFER_FORMAT);
    expect(res.manifest.agents[0]!.memories).toEqual([{ text: "one fact" }]);
    expect(validateOpenBotImportZip(res.zipBytes)).toEqual({ valid: true, errors: [] });
  });
});
