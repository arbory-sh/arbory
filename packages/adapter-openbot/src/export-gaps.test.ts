import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportFromOpenBotZip,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  OpenBotAdapter,
} from "./index.js";
import { arrangeArchiveFiles, type ArchiveFile } from "./transfer-import-rules.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const enc = new TextEncoder();
const dec = new TextDecoder();
const KEY = "agent-11111111-2222-4333-8444-555555555555";
const SKILLS = `agents/${KEY}/skills`;
const WS = `agents/${KEY}/workspace`;

function exportZip(entries: string[]): Uint8Array {
  const manifest = {
    format: OPENBOT_TRANSFER_FORMAT,
    version: OPENBOT_TRANSFER_VERSION,
    source: { appVersion: "0.94.0" },
    agents: [
      {
        key: KEY,
        name: "Atlas",
        skills: [...new Set(entries.map((e) => /^agents\/[^/]+\/skills\/[^/]+/.exec(e)?.[0]).filter(Boolean))],
        files: WS,
        routines: [],
        memories: [],
      },
    ],
  };
  const files: Record<string, Uint8Array> = { [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(manifest)) };
  for (const e of entries) files[e] = enc.encode(`content of ${e}\n`);
  return zipSync(files);
}

/** The agent folder with `folderFiles`, merged with an export that holds `exportEntries`. */
async function collectMerged(folderFiles: string[], exportEntries: string[]) {
  const root = mkdtempSync(join(tmpdir(), "arbory-gaps-"));
  tmpDirs.push(root);
  const ws = join(root, "OpenBot", "Agents", KEY);
  for (const file of ["AGENTS.md", ...folderFiles]) {
    mkdirSync(dirname(join(ws, file)), { recursive: true });
    writeFileSync(join(ws, file), `folder ${file}\n`);
  }
  const zipPath = join(root, "export.zip");
  writeFileSync(zipPath, exportZip(exportEntries));
  const adapter = new OpenBotAdapter({ homeDir: root, env: {}, openbotExport: zipPath });
  return adapter.collect((await adapter.discover())[0]!);
}

describe("a git checkout in the agent folder is also left out of the export", () => {
  it("leaves out the matching export skill, a pack child and a nested directory", async () => {
    const collected = await collectMerged(
      [
        ".agents/skills/repo/.git/HEAD",
        ".agents/skills/repo/SKILL.md",
        ".claude/skills/child/.git/HEAD",
        ".agents/skills/outer/SKILL.md",
        ".agents/skills/outer/vendor/.git/HEAD",
      ],
      [
        `${SKILLS}/repo/SKILL.md`,
        `${SKILLS}/repo/run.sh`,
        `${SKILLS}/pack/skills/child/SKILL.md`,
        `${SKILLS}/pack/SKILL.md`,
        `${SKILLS}/outer/vendor/lib.md`,
        `${SKILLS}/kept/SKILL.md`,
      ],
    );
    const fromExport = collected.candidates.map((c) => c.runtime_path).filter((p) => p.startsWith("agents/"));
    expect(fromExport.filter((p) => p.startsWith(SKILLS)).sort()).toEqual([
      `${SKILLS}/kept/SKILL.md`,
      `${SKILLS}/pack/SKILL.md`,
    ]);
    expect(collected.skipped.filter((s) => s.path.startsWith(SKILLS)).map((s) => s.path).sort()).toEqual([
      `${SKILLS}/outer/vendor`,
      `${SKILLS}/pack/skills/child`,
      `${SKILLS}/repo`,
    ]);
  });
});

describe("only the chat history locations of an export are left out", () => {
  const CHAT_HISTORY = ["history/chat.json", `agents/${KEY}/history/log.json`, `agents/${KEY}/chat-history.json`];
  const CONTENT = [
    `${SKILLS}/history/SKILL.md`,
    `${SKILLS}/notes/history/2026.md`,
    `${SKILLS}/notes/chat-history.md`,
    `${WS}/memory/history/2026.md`,
  ];

  it("keeps a skill or folder named history", async () => {
    const collected = await collectMerged([], [...CHAT_HISTORY, ...CONTENT]);
    const paths = collected.candidates.map((c) => c.runtime_path);
    for (const kept of CONTENT) expect(paths).toContain(kept);
    for (const chat of CHAT_HISTORY) expect(paths).not.toContain(chat);
    const offline = exportFromOpenBotZip(exportZip([...CHAT_HISTORY, ...CONTENT]))[0]!;
    const offlinePaths = offline.candidates.map((c) => c.runtime_path);
    for (const kept of CONTENT) expect(offlinePaths).toContain(kept);
  });

  it("reports content of a nested repository inside an excluded skill directory", async () => {
    const collected = await collectMerged(
      [],
      [`${SKILLS}/notes/node_modules/pkg/.git/HEAD`, `${SKILLS}/notes/node_modules/pkg/index.md`],
    );
    expect(collected.skipped.map((s) => s.path)).toContain(`${SKILLS}/notes/node_modules/pkg`);
  });
});

function archiveFile(source: string, content: string, target = source): ArchiveFile {
  return { source, target, bytes: enc.encode(content), executable: false };
}

function arrange(files: ArchiveFile[]) {
  const warnings: string[] = [];
  const skills = arrangeArchiveFiles({ files, agentKey: KEY, workspaceDir: WS, listedSkills: [], warnings });
  return { skills, warnings };
}

describe("no archive path is written twice", () => {
  it("keeps both files when a moved skill lands on a workspace file", () => {
    const files = [
      archiveFile("arbory-skills/notes/a.md", "workspace copy", `${WS}/arbory-skills/notes/a.md`),
      archiveFile("arbory-skills/loose.md", "workspace loose", `${WS}/arbory-skills/loose.md`),
      // A skill without SKILL.md and a loose file both move into arbory-skills.
      archiveFile(".agents/skills/notes/a.md", "skill copy", `${WS}/.agents/skills/notes/a.md`),
      archiveFile(`${SKILLS}/loose.md`, "export loose"),
    ];
    const { warnings } = arrange(files);
    const targets = files.map((f) => f.target);
    expect(new Set(targets).size).toBe(files.length);
    expect(targets).toContain(`${WS}/arbory-skills/notes/a-2.md`);
    expect(targets).toContain(`${WS}/arbory-skills/loose-2.md`);
    expect(files.map((f) => dec.decode(f.bytes))).toEqual(["workspace copy", "workspace loose", "skill copy", "export loose"]);
    expect(warnings.join("\n")).toContain("a-2.md");
  });

  it("does not give a file the name of a folder", () => {
    const files = [
      archiveFile(".agents/skills/notes", "a file", `${WS}/.agents/skills/notes`),
      archiveFile(".claude/skills/notes/a.md", "a folder", `${WS}/.claude/skills/notes/a.md`),
    ];
    arrange(files);
    expect(files.map((f) => f.target)).toEqual([`${WS}/arbory-skills/notes-2`, `${WS}/arbory-skills/notes/a.md`]);
  });
});

describe("skills with the same long name", () => {
  it("renames them within the 64 characters OpenBot tells names apart by", () => {
    const prefix = "very-long-skill-name-".repeat(4);
    const files = ["one", "two", "three"].map((dir) =>
      archiveFile(`${SKILLS}/${dir}/SKILL.md`, `---\nname: ${prefix}${dir}\ndescription: d\n---\nBody.\n`),
    );
    const { skills } = arrange(files);
    expect(skills).toHaveLength(3);
    const names = files.map((f) => /^name: "?(.*?)"?$/m.exec(dec.decode(f.bytes))![1]!);
    const keys = names.map((n) => n.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64));
    expect(new Set(keys).size).toBe(3);
  }, 10_000);
});
