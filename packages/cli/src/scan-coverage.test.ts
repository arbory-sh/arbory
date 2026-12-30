import { OpenBotAdapter, OPENBOT_TRANSFER_FORMAT, OPENBOT_TRANSFER_MANIFEST } from "@arbory/adapter-openbot";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { AgentIdentityRegistry, type DiscoveredAgent, type RuntimeAdapter } from "@arbory/core";
import { zipSync } from "fflate";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeScanAgentCoverage, describePartialCopy } from "./scan-protocol.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const KEY = "agent-11111111-2222-4333-8444-555555555555";

interface Tree {
  files?: Record<string, string>;
  /** link path -> target, both relative to the workspace. */
  links?: Record<string, string>;
}

function writeTree(root: string, tree: Tree): void {
  for (const [path, content] of Object.entries(tree.files ?? {})) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  for (const [path, target] of Object.entries(tree.links ?? {})) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(join(root, target), join(root, path));
  }
}

async function report(adapter: RuntimeAdapter, agent: DiscoveredAgent) {
  const collection = await adapter.collect(agent);
  const coverage = computeScanAgentCoverage({ agent, collection });
  return {
    coverage,
    collection,
    partialCopy: describePartialCopy({ agent, collection, coverage, exportConfigured: true }),
  };
}

/** An OpenBot agent with a folder and an export that lists it, so memories and routines are known. */
async function openbot(tree: Tree, exportFiles: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "arbory-coverage-"));
  tmpDirs.push(root);
  writeTree(join(root, "OpenBot", "Agents", KEY), tree);
  const manifest = {
    format: OPENBOT_TRANSFER_FORMAT,
    version: 1,
    source: { appVersion: "0.94.0" },
    agents: [{ key: KEY, name: "Atlas", title: "", description: "", skills: [], routines: [], memories: [] }],
  };
  const enc = new TextEncoder();
  const zipPath = join(root, "export.zip");
  writeFileSync(
    zipPath,
    zipSync({
      [OPENBOT_TRANSFER_MANIFEST]: enc.encode(JSON.stringify(manifest)),
      ...Object.fromEntries(Object.entries(exportFiles).map(([p, c]) => [p, enc.encode(c)])),
    }),
  );
  const adapter = new OpenBotAdapter({ homeDir: root, env: {}, openbotExport: zipPath });
  return report(adapter, (await adapter.discover())[0]!);
}

async function openclaw(tree: Tree) {
  const root = mkdtempSync(join(tmpdir(), "arbory-coverage-oc-"));
  tmpDirs.push(root);
  const stateDir = join(root, ".openclaw");
  const workspace = join(stateDir, "workspace");
  writeTree(workspace, tree);
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { entries: { alpha: { name: "Alpha", workspace } } } }),
  );
  const adapter = new OpenClawAdapter({
    stateDir,
    identityRegistry: new AgentIdentityRegistry(join(root, "identities.json")),
  });
  return report(adapter, (await adapter.discover({ stateDir })).find((a) => a.runtime_agent_id === "alpha")!);
}

const base = { "AGENTS.md": "# Rules\n", ".agents/skills/good/SKILL.md": "good\n" };

describe("coverage says what was left out inside a kept category", () => {
  it("makes skills partial for a skill that is a git checkout", async () => {
    const res = await openbot({
      files: { ...base, ".agents/skills/repo/SKILL.md": "s", ".agents/skills/repo/.git/HEAD": "ref" },
    });
    expect(res.coverage.skills).toBe("partial");
    expect(res.partialCopy).toBe("Partial copy: 1 skill left out (it is a git checkout): \"repo\".");
  });

  it("counts several skills and says partial even when no skill was copied", async () => {
    const res = await openbot({
      files: {
        "AGENTS.md": "# Rules\n",
        ".agents/skills/a/.git/HEAD": "ref",
        ".agents/skills/b/.git/HEAD": "ref",
      },
    });
    expect(res.coverage.skills).toBe("partial");
    expect(res.partialCopy).toBe("Partial copy: 2 skills left out (they are git checkouts): \"a\", \"b\".");
  });

  it("reports symlinks that were not followed, in skills, memories and instructions", async () => {
    const res = await openbot({
      files: {
        ".agents/skills/good/SKILL.md": "good\n",
        "memory/real.md": "r",
        "elsewhere/x.md": "x",
        "elsewhere/skill/SKILL.md": "s",
      },
      links: {
        ".agents/skills/linked": "elsewhere/skill",
        ".agents/skills/good/ref.md": "elsewhere/x.md",
        "memory/linked.md": "elsewhere/x.md",
        "AGENTS.md": "elsewhere/x.md",
      },
    });
    expect(res.coverage).toMatchObject({ skills: "partial", memories: "partial", instructions: "missing" });
    expect(res.partialCopy).toContain("1 skill left out (it is a symlink, which is not followed)");
    expect(res.partialCopy).toContain("1 item inside a skill left out (it is a symlink, which is not followed)");
    expect(res.partialCopy).toContain("1 item in memories left out (it is a symlink, which is not followed)");
    expect(res.partialCopy).toContain("1 instructions file left out (it is a symlink, which is not followed)");
  });

  it("does not count a link to content that is copied from its own place", async () => {
    const res = await openbot({
      files: base,
      links: { "CLAUDE.md": "AGENTS.md", ".claude/skills": ".agents/skills" },
    });
    expect(res.coverage).toMatchObject({ skills: "included", instructions: "included" });
    expect(res.partialCopy).toBeNull();
  });

  it("does not count a link that is outside what OpenBot agents copy", async () => {
    const res = await openbot({
      files: { ...base, "elsewhere/x.md": "x" },
      links: { "SOUL.md": "elsewhere/x.md", skills: "elsewhere" },
    });
    expect(res.coverage).toMatchObject({ skills: "included", instructions: "included" });
    expect(res.partialCopy).toBeNull();
  });

  it("counts one skill once when both skill folders hold it as a git checkout", async () => {
    const res = await openbot({
      files: { "AGENTS.md": "# Rules\n", ".agents/skills/a/.git/HEAD": "ref", ".claude/skills/a/.git/HEAD": "ref" },
    });
    expect(res.partialCopy).toBe("Partial copy: 1 skill left out (it is a git checkout): \"a\".");
  });

  it("leaves the export copy of a folder git checkout out too, and stays partial", async () => {
    const res = await openbot(
      { files: { ...base, ".agents/skills/repo/SKILL.md": "s", ".agents/skills/repo/.git/HEAD": "ref" } },
      { [`agents/${KEY}/skills/repo/SKILL.md`]: "s" },
    );
    expect(res.coverage.skills).toBe("partial");
    expect(res.partialCopy).toContain("1 skill left out (it is a git checkout)");
  });

  it("does not count a symlinked skill that comes from the export", async () => {
    const res = await openbot(
      { files: { ...base, "elsewhere/repo/SKILL.md": "s" }, links: { ".agents/skills/repo": "elsewhere/repo" } },
      { [`agents/${KEY}/skills/repo/SKILL.md`]: "s" },
    );
    expect(res.coverage.skills).toBe("included");
  });

  it("does not change coverage for policy exclusions", async () => {
    const res = await openbot(
      {
        files: {
        ...base,
        "tmp/x": "x",
        ".secrets/t": "t",
        "memory/a.md": "a",
        "memory/tmp/repo/.git/HEAD": "ref",
        ".agents/skills/good/tmp/repo/.git/HEAD": "ref",
        ".agents/skills/good/notes.bak1": "b",
      },
        links: { ".agents/skills/good/cache/l": "memory/a.md", "browser-screenshots": "memory" },
      },
      { [`agents/${KEY}/skills/good/tmp/repo/.git/HEAD`]: "ref" },
    );
    expect(res.coverage).toMatchObject({ skills: "included", memories: "included", instructions: "included" });
    expect(res.partialCopy).toBeNull();
  });

  it("reports a symlinked OpenClaw skill that was not followed", async () => {
    const res = await openclaw({
      files: { "AGENTS.md": "# Rules\n", "skills/good/SKILL.md": "good\n", "vendor/linked/SKILL.md": "v\n" },
      links: { "skills/linked": "vendor/linked" },
    });
    expect(res.coverage.skills).toBe("partial");
    expect(res.partialCopy).toContain("1 skill left out (it is a symlink, which is not followed)");
  });

  it("does not count an OpenClaw skill link whose skill is copied from another skill folder", async () => {
    const res = await openclaw({
      files: { "AGENTS.md": "# Rules\n", ".agents/skills/shared/SKILL.md": "s\n" },
      links: { "skills/shared": ".agents/skills/shared" },
    });
    expect(res.coverage.skills).toBe("included");
  });
});

describe("a skill folder named tmp or cache is a skill", () => {
  const files = {
    ".agents/skills/tmp/SKILL.md": "tmp skill\n",
    ".claude/skills/cache/SKILL.md": "cache skill\n",
    ".agents/skills/tmp/tmp/no.md": "no",
    ".agents/skills/good/cache/no.md": "no",
    ".agents/skills/good/SKILL.md": "good\n",
    "tmp/no.md": "no",
    "memory/cache/no.md": "no",
  };

  it("is copied from the agent folder, while tmp and cache inside skills and workspaces are not", async () => {
    const res = await openbot({ files });
    expect(res.collection.candidates.map((c) => c.runtime_path).filter((p) => !p.startsWith("agents/")).sort()).toEqual([
      ".agents/skills/good/SKILL.md",
      ".agents/skills/tmp/SKILL.md",
      ".claude/skills/cache/SKILL.md",
    ]);
  });

  it("is copied from the export", async () => {
    const skills = `agents/${KEY}/skills`;
    const res = await openbot(
      { files: {} },
      {
        [`${skills}/tmp/SKILL.md`]: "tmp",
        [`${skills}/cache/SKILL.md`]: "cache",
        [`${skills}/cache/cache/no.md`]: "no",
        [`agents/${KEY}/workspace/.agents/skills/tmp/SKILL.md`]: "tmp",
        [`agents/${KEY}/workspace/tmp/no.md`]: "no",
      },
    );
    expect(res.collection.candidates.map((c) => c.runtime_path).filter((p) => p.includes("/skills/")).sort()).toEqual([
      `${skills}/cache/SKILL.md`,
      `${skills}/tmp/SKILL.md`,
    ]);
    expect(res.collection.skipped.map((s) => s.path)).toContain(`${skills}/cache/cache/no.md`);
    expect(res.collection.skipped.filter((s) => s.reason === "excluded_by_adapter").map((s) => s.path)).not.toContain(
      `agents/${KEY}/workspace/.agents/skills/tmp/SKILL.md`,
    );
  });
});

describe("files the user excluded with .arboryignore", () => {
  it("are counted, and make their category partial", async () => {
    const res = await openbot(
      {
        files: {
          ...base,
          ".arboryignore": ".agents/skills/good/private.md\n",
          ".agents/skills/good/private.md": "p",
        },
      },
      { [`agents/${KEY}/skills/good/private.md`]: "p" },
    );
    expect(res.coverage).toMatchObject({ skills: "partial", instructions: "included" });
    expect(res.partialCopy).toBe("Partial copy: skills partial: 1 file excluded by you (.arboryignore).");
  });

  it("counts folders, files only in the export and several categories", async () => {
    const res = await openbot(
      {
        files: {
          ...base,
          ".arboryignore": ".agents/skills/mine\nmemory/a.md\nmemory/b.md\n.agents/skills/export-only\nnotes.txt\n",
          ".agents/skills/mine/SKILL.md": "m",
          "memory/a.md": "a",
          "memory/b.md": "b",
          "notes.txt": "never copied anyway",
        },
      },
      { [`agents/${KEY}/skills/export-only/SKILL.md`]: "e" },
    );
    expect(res.coverage).toMatchObject({ skills: "partial", memories: "partial" });
    expect(res.partialCopy).toContain("skills partial: 1 file and 1 folder excluded by you (.arboryignore)");
    expect(res.partialCopy).toContain("memories partial: 2 files excluded by you (.arboryignore)");
    expect(res.partialCopy).not.toContain("workspace files");
  });

  it("makes OpenClaw instructions partial, not missing without a reason", async () => {
    const res = await openclaw({ files: { "AGENTS.md": "# Rules\n", ".arboryignore": "AGENTS.md\n" } });
    expect(res.coverage.instructions).toBe("partial");
    expect(res.partialCopy).toContain("instructions partial: 1 file excluded by you (.arboryignore)");
  });
});

describe("what is left out is named", () => {
  it("names each skill that is a git checkout", async () => {
    const res = await openbot({
      files: { ...base, ".agents/skills/a/.git/HEAD": "ref", ".claude/skills/b/.git/HEAD": "ref" },
    });
    expect(res.partialCopy).toBe("Partial copy: 2 skills left out (they are git checkouts): \"a\", \"b\".");
  });

  it("names a pack skill once when the export holds it inside its pack", async () => {
    const res = await openbot(
      { files: { ...base, ".agents/skills/child/.git/HEAD": "ref" } },
      { [`agents/${KEY}/skills/pack/skills/child/SKILL.md`]: "c" },
    );
    expect(res.partialCopy).toBe("Partial copy: 1 skill left out (it is a git checkout): \"child\".");
  });

  it("names a file that is too large, with its size and the limit", async () => {
    const res = await openbot(
      { files: { ...base, "memory/big.md": "x".repeat(600 * 1024), ".agents/skills/good/edge.md": "y".repeat(524_289) } },
      // Random text: the export reader rejects an entry that compresses like a bomb.
      { [`agents/${KEY}/skills/good/huge.md`]: randomBytes(525 * 1024).toString("base64") },
    );
    expect(res.partialCopy).toContain("memory/big.md is 600.0 KiB, the limit is 512.0 KiB");
    expect(res.partialCopy).toContain(".agents/skills/good/edge.md is 524289 bytes, the limit is 524288 bytes");
    expect(res.partialCopy).toContain("skills/good/huge.md is 700.0 KiB, the limit is 512.0 KiB");
    expect(res.partialCopy).toContain('The rest of skill "good" is included. To add the files, make them smaller.');
    // The sizes are for this machine only: the uploaded skip ledger does not change.
    expect(res.collection.skipped.map((entry) => entry.detail).join()).not.toContain("614400");
  });

  it("does not print a name that looks like a secret", async () => {
    const secretName = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const res = await openbot({ files: { ...base, [`.agents/skills/${secretName}/.git/HEAD`]: "ref" } });
    expect(res.partialCopy).toContain("1 skill left out (it is a git checkout): (name not shown)");
    expect(res.partialCopy).not.toContain(secretName);
  });
});
