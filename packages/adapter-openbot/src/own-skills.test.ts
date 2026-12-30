// Which skills are OpenBot's own, and so are not the agent's.
import { buildBundle, type CollectionResult } from "@arbory/core";
import { unzipSync } from "fflate";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportFromOpenBotWorkspace, importBundleToOpenBotZip, OpenBotAdapter } from "./index.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const KEY = "agent-11111111-2222-4333-8444-555555555555";
const MARKER = ".openbot-managed.json";
const skill = (name: string) => `---\nname: ${name}\ndescription: ${name}.\n---\n`;

function folder(files: Record<string, string>, links: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "arbory-own-"));
  tmpDirs.push(home);
  const workspace = join(home, "OpenBot", "Agents", KEY);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), text);
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    symlinkSync(target, join(workspace, path));
  }
  return { home, workspace };
}

async function scanned(home: string): Promise<CollectionResult> {
  const adapter = new OpenBotAdapter({ homeDir: home, env: {} });
  return adapter.collect((await adapter.discover())[0]!);
}

const skillFiles = (collection: CollectionResult) =>
  collection.candidates.filter((c) => c.slot === "skill" && c.runtime_path.endsWith("/SKILL.md")).map((c) => c.runtime_path).sort();

/** The skills that a restore of the collection writes. */
function restored(collection: CollectionResult): string[] {
  const bundle = buildBundle({ agent_uid: "01940000-0000-7000-8000-000000000501", actor: { kind: "cli" }, collection });
  return Object.keys(unzipSync(importBundleToOpenBotZip(bundle).zipBytes))
    .filter((path) => path.endsWith("/SKILL.md"))
    .map((path) => path.split("/").at(-2)!)
    .sort();
}

/** A collection as it would be stored by a version that copied everything. */
function stored(files: string[]): CollectionResult {
  return {
    source: { runtime: "openbot", runtime_agent_id: KEY },
    agent: { name: "stored", display_name: "Stored" },
    candidates: files.map((path) => ({
      bundle_path: `openbot/${path}`,
      runtime_path: path,
      slot: "skill" as const,
      bytes: new TextEncoder().encode(path.endsWith("SKILL.md") ? skill(path.split("/").at(-2)!) : "{}\n"),
      executable: false,
      trust_state: "trusted" as const,
    })),
    skipped: [],
    unrestorable: [],
  };
}

describe("a marker of OpenBot counts only directly inside one skill folder", () => {
  for (const root of [".agents/skills", ".claude/skills"]) {
    it(`keeps the user's skills beside a marker at the top of ${root}`, async () => {
      const files = { [`${root}/${MARKER}`]: "{}\n", [`${root}/mine/SKILL.md`]: skill("mine") };
      const { home, workspace } = folder(files);
      const own = [`${root}/mine/SKILL.md`];
      expect(skillFiles(await scanned(home))).toEqual(own);
      expect(skillFiles(exportFromOpenBotWorkspace(workspace))).toEqual(own);
      // The loose file itself is restored as any other loose file is; the user's skill is there.
      expect(restored(stored(Object.keys(files)))).toContain("mine");
    });

    it(`keeps a skill with a marker deeper inside it under ${root}`, async () => {
      const files = { [`${root}/mine/SKILL.md`]: skill("mine"), [`${root}/mine/copied/${MARKER}`]: "{}\n" };
      const { home, workspace } = folder(files);
      expect(skillFiles(await scanned(home))).toEqual([`${root}/mine/SKILL.md`]);
      expect(skillFiles(exportFromOpenBotWorkspace(workspace))).toEqual([`${root}/mine/SKILL.md`]);
      expect(restored(stored(Object.keys(files)))).toEqual(["mine"]);
    });

    it(`keeps a skill whose marker under ${root} is a link`, async () => {
      const { home, workspace } = folder(
        { [`${root}/mine/SKILL.md`]: skill("mine"), "notes/marker.json": "{}\n" },
        { [`${root}/mine/${MARKER}`]: "../../../notes/marker.json" },
      );
      expect(skillFiles(await scanned(home))).toEqual([`${root}/mine/SKILL.md`]);
      expect(skillFiles(exportFromOpenBotWorkspace(workspace))).toEqual([`${root}/mine/SKILL.md`]);
    });
  }
});

describe("what is left out is named", () => {
  it("lists OpenBot's own skills once, and the skills switched off in OpenBot", async () => {
    const own = Object.fromEntries(
      [".agents", ".claude"].flatMap((root) => [
        [`${root}/skills/openbot-data/SKILL.md`, skill("openbot-data")],
        [`${root}/skills/openbot-data/${MARKER}`, "{}\n"],
      ]),
    );
    const { home, workspace } = folder({
      ...own,
      ".agents/skills/mine/SKILL.md": skill("mine"),
      ".openbot/skills-disabled/paused/SKILL.md": skill("paused"),
    });
    for (const collection of [await scanned(home), exportFromOpenBotWorkspace(workspace)]) {
      expect(collection.own_skills_left_out).toEqual(["openbot-data"]);
      expect(collection.disabled_skills).toEqual(["paused"]);
      expect(collection.candidates.some((c) => c.runtime_path.includes("paused"))).toBe(false);
    }
  });

  it("lists nothing when nothing is left out", async () => {
    const collection = await scanned(folder({ ".agents/skills/mine/SKILL.md": skill("mine") }).home);
    expect(collection.own_skills_left_out).toBeUndefined();
    expect(collection.disabled_skills).toBeUndefined();
  });
});
