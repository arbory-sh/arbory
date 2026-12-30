import {
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  buildBundle,
  type CollectionResult,
  type SkippedEntry,
} from "@arbory/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportFromOpenBotWorkspace, OpenBotAdapter } from "./index.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const KEY = "agent-11111111-2222-4333-8444-555555555555";
const AGENT_UID = "01940000-0000-7000-8000-000000000874";

function makeWorkspace(files: Record<string, string | Uint8Array>): { home: string; workspace: string } {
  const home = mkdtempSync(join(tmpdir(), "arbory-ws-skills-"));
  tmpDirs.push(home);
  const workspace = join(home, "OpenBot", "Agents", KEY);
  mkdirSync(workspace, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(workspace, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return { home, workspace };
}

async function liveCollect(home: string): Promise<CollectionResult> {
  const adapter = new OpenBotAdapter({ homeDir: home, env: {} });
  const discovered = await adapter.discover();
  return adapter.collect(discovered[0]!);
}

function isSkillPath(p: string, skillRoot: string): boolean {
  return p === skillRoot || p.startsWith(`${skillRoot}/`);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortSkipped(entries: SkippedEntry[]): SkippedEntry[] {
  return [...entries].sort((a, b) => compareStrings(a.path, b.path));
}

describe.each([".agents/skills", ".claude/skills"] as const)(
  "exportFromOpenBotWorkspace %s unsafe name handling",
  (skillRoot) => {
    it.skipIf(process.platform === "win32")(
      "skips unsafe file and folder names containing backslashes without rewriting names or throwing",
      async () => {
        const skillMdBytes = new TextEncoder().encode("# Good Skill\n\nSafe skill entry.\n");
        const guideMdBytes = new TextEncoder().encode("# Guide\n\nNested safe file.\n");

        const { home, workspace } = makeWorkspace({
          "AGENTS.md": "# Fixture Agent\n",
          [`${skillRoot}/good/SKILL.md`]: skillMdBytes,
          [`${skillRoot}/good/notes/guide.md`]: guideMdBytes,
          [`${skillRoot}/good/bad\\name.md`]: "# Unsafe file\n",
          [`${skillRoot}/good/bad\\dir/inside.md`]: "# Inside unsafe dir\n",
          [`${skillRoot}/bad\\skill/SKILL.md`]: "# Inside unsafe top-level skill\n",
          [`${skillRoot}/good/..\\escape.md`]: "# Traversal-like backslash name\n",
          [`${skillRoot}/good/a\\\\b.md`]: "# Double backslash name\n",
        });

        const exported = exportFromOpenBotWorkspace(workspace, "Unsafe Skill Name Bot");
        const skillCandidates = exported.candidates
          .filter((c) => isSkillPath(c.runtime_path, skillRoot))
          .sort((a, b) => compareStrings(a.bundle_path, b.bundle_path));

        expect(skillCandidates.map((c) => c.bundle_path)).toEqual([
          "openbot/skills/good/SKILL.md",
          "openbot/skills/good/notes/guide.md",
        ]);
        expect(skillCandidates.map((c) => c.bundle_path)).not.toContain("openbot/skills/good/bad/name.md");
        expect(skillCandidates[0]!.bytes).toEqual(skillMdBytes);
        expect(skillCandidates[1]!.bytes).toEqual(guideMdBytes);

        const expectedSkipped = sortSkipped([
          {
            path: `${skillRoot}/bad\\skill`,
            reason: "excluded_by_adapter",
            detail: BACKSLASH_FOLDER_DETAIL,
          },
          {
            path: `${skillRoot}/good/..\\escape.md`,
            reason: "excluded_by_adapter",
            detail: BACKSLASH_NAME_DETAIL,
          },
          {
            path: `${skillRoot}/good/a\\\\b.md`,
            reason: "excluded_by_adapter",
            detail: BACKSLASH_NAME_DETAIL,
          },
          {
            path: `${skillRoot}/good/bad\\dir`,
            reason: "excluded_by_adapter",
            detail: BACKSLASH_FOLDER_DETAIL,
          },
          {
            path: `${skillRoot}/good/bad\\name.md`,
            reason: "excluded_by_adapter",
            detail: BACKSLASH_NAME_DETAIL,
          },
        ]);

        const exportedSkipped = sortSkipped(exported.skipped.filter((s) => isSkillPath(s.path, skillRoot)));
        expect(exportedSkipped).toEqual(expectedSkipped);

        const live = await liveCollect(home);
        const liveSkipped = sortSkipped(live.skipped.filter((s) => isSkillPath(s.path, skillRoot)));
        expect(liveSkipped).toEqual(exportedSkipped);

        expect(() =>
          buildBundle({
            agent_uid: AGENT_UID,
            actor: { kind: "cli" },
            collection: exported,
          }),
        ).not.toThrow();
      },
    );
  },
);
