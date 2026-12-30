import {
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  buildBundle,
  NESTED_REPOSITORY_DETAIL,
  type CollectionResult,
} from "@arbory/core";
import { unzipSync } from "fflate";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportFromOpenBotWorkspace,
  exportFromOpenBotZip,
  importBundleToOpenBotZip,
  OPENBOT_MAX_FILE_BYTES,
  OpenBotAdapter,
} from "./index.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const KEY = "agent-11111111-2222-4333-8444-555555555555";
const AGENT_UID = "01940000-0000-7000-8000-000000000873";

function makeWorkspace(
  files: Record<string, string | Uint8Array>,
  links: Record<string, string> = {},
): { home: string; workspace: string; outside: string } {
  // macOS reaches its temp folder through a link (/var to /private/var); the workspace export
  // reports resolved source paths, while the live collection reports them under the home it was given.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "arbory-ws-memory-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "arbory-ws-memory-outside-")));
  tmpDirs.push(home, outside);
  const workspace = join(home, "OpenBot", "Agents", KEY);
  mkdirSync(workspace, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(workspace, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  for (const [rel, target] of Object.entries(links)) {
    const abs = join(workspace, rel);
    mkdirSync(dirname(abs), { recursive: true });
    symlinkSync(target, abs);
  }
  return { home, workspace, outside };
}

async function liveCollect(home: string): Promise<CollectionResult> {
  const adapter = new OpenBotAdapter({ homeDir: home, env: {} });
  const discovered = await adapter.discover();
  return adapter.collect(discovered[0]!);
}

function isMemoryPath(p: string): boolean {
  return p === "memory" || p.startsWith("memory/");
}

function memoryCandidates(collection: CollectionResult) {
  return collection.candidates.filter((c) => isMemoryPath(c.runtime_path));
}

function memorySkipped(collection: CollectionResult) {
  return collection.skipped.filter((s) => isMemoryPath(s.path));
}

describe("exportFromOpenBotWorkspace memory/**/*.md collection", () => {
  it("collects memory/2026-12-01.md and memory/notes/sub.md with exact bytes and round-trips through bundle and ZIP", () => {
    const dailyBytes = new TextEncoder().encode("# Daily Log\n\nMet with the fixture team.\n");
    const nestedBytes = new TextEncoder().encode("# Sub Note\n\nChecksums verified: 100% — café.\n");
    const { workspace } = makeWorkspace({
      "AGENTS.md": "# Fixture Agent\n",
      "memory/2026-12-01.md": dailyBytes,
      "memory/notes/sub.md": nestedBytes,
    });

    const collection = exportFromOpenBotWorkspace(workspace, "Memory Bot");
    const mem = memoryCandidates(collection);
    expect(mem).toHaveLength(2);
    expect(mem.map((c) => ({ bundle_path: c.bundle_path, runtime_path: c.runtime_path, slot: c.slot }))).toEqual([
      { bundle_path: "openbot/memory/2026-12-01.md", runtime_path: "memory/2026-12-01.md", slot: "memory_daily" },
      { bundle_path: "openbot/memory/notes/sub.md", runtime_path: "memory/notes/sub.md", slot: "memory_daily" },
    ]);
    expect(mem[0]!.bytes).toEqual(dailyBytes);
    expect(mem[1]!.bytes).toEqual(nestedBytes);
    expect(collection.oversize_files).toBeUndefined();

    // Round trip: collection -> buildBundle -> importBundleToOpenBotZip -> ZIP contents -> exportFromOpenBotZip
    const bundle = buildBundle({
      agent_uid: AGENT_UID,
      actor: { kind: "cli" },
      collection,
    });
    const imported = importBundleToOpenBotZip(bundle);
    const zipEntries = unzipSync(imported.zipBytes);
    expect(zipEntries["agents/memory-bot/workspace/imported/memory/2026-12-01.md"]).toEqual(dailyBytes);
    expect(zipEntries["agents/memory-bot/workspace/imported/memory/notes/sub.md"]).toEqual(nestedBytes);

    const reexported = exportFromOpenBotZip(imported.zipBytes);
    expect(reexported).toHaveLength(1);
    const reexportedDaily = reexported[0]!.candidates.find(
      (c) => c.runtime_path === "agents/memory-bot/workspace/imported/memory/2026-12-01.md",
    );
    const reexportedNested = reexported[0]!.candidates.find(
      (c) => c.runtime_path === "agents/memory-bot/workspace/imported/memory/notes/sub.md",
    );
    expect(reexportedDaily?.bytes).toEqual(dailyBytes);
    expect(reexportedNested?.bytes).toEqual(nestedBytes);
  });

  it("skips non-md, symlinks, ignored, nested .git, hard-denied, oversize, and binary files with matching reasons", () => {
    const { workspace, outside } = makeWorkspace({
      ".arboryignore": "memory/ignored.md\n",
      "AGENTS.md": "# Fixture Agent\n",
      "memory/kept.md": "# Kept\n",
      "memory/ignored.md": "# Ignored\n",
      "memory/notes.txt": "plain text\n",
      "memory/.env.md": "FAKE_KEY=1\n",
      "memory/repo/.git/HEAD": "ref: refs/heads/main\n",
      "memory/repo/inside.md": "# Nested repo doc\n",
      "memory/big.md": "a".repeat(OPENBOT_MAX_FILE_BYTES + 1),
      "memory/binary.md": new Uint8Array([0x23, 0x20, 0x00, 0xff]),
    });

    const outsideTarget = join(outside, "outside.md");
    writeFileSync(outsideTarget, "# Outside\n");
    symlinkSync(join("..", "AGENTS.md"), join(workspace, "memory", "link-inside.md"));
    symlinkSync(outsideTarget, join(workspace, "memory", "link-outside.md"));

    const collection = exportFromOpenBotWorkspace(workspace, "Filter Bot");
    const keptPaths = memoryCandidates(collection).map((c) => c.bundle_path);
    expect(keptPaths).toEqual(["openbot/memory/kept.md"]);

    const skippedByPath = new Map(memorySkipped(collection).map((s) => [s.path, s]));
    expect(skippedByPath.get("memory/notes.txt")?.reason).toBe("outside_allowlist");
    expect(skippedByPath.get("memory/link-inside.md")?.reason).toBe("symlink_escape");
    expect(skippedByPath.get("memory/link-outside.md")?.reason).toBe("symlink_escape");
    expect(skippedByPath.get("memory/ignored.md")?.reason).toBe("excluded_by_ignore");
    expect(skippedByPath.get("memory/repo")?.reason).toBe("excluded_by_adapter");
    expect(skippedByPath.get("memory/repo")?.detail).toBe(NESTED_REPOSITORY_DETAIL);
    expect(skippedByPath.get("memory/.env.md")?.reason).toBe("excluded_by_adapter");
    expect(skippedByPath.get("memory/big.md")?.reason).toBe("size_limit");
    expect(skippedByPath.get("memory/binary.md")?.reason).toBe("excluded_by_adapter");
    expect(skippedByPath.get("memory/binary.md")?.detail).toBe("Binary file excluded");

    expect(collection.oversize_files).toEqual([
      {
        path: "memory/big.md",
        bytes: OPENBOT_MAX_FILE_BYTES + 1,
        limit: OPENBOT_MAX_FILE_BYTES,
      },
    ]);
  });

  it("skips memory when memory itself is a symlink", () => {
    const { workspace, outside } = makeWorkspace({ "AGENTS.md": "# Fixture Agent\n" });
    writeFileSync(join(outside, "2026-12-01.md"), "# Linked memory\n");
    symlinkSync(outside, join(workspace, "memory"));

    const collection = exportFromOpenBotWorkspace(workspace, "Symlink Memory Bot");
    expect(memoryCandidates(collection)).toEqual([]);
    expect(memorySkipped(collection)).toEqual([
      {
        path: "memory",
        reason: "symlink_escape",
        detail: "Symlink excluded (OpenBot never follows symlinks)",
      },
    ]);
    expect(collection.oversize_files).toBeUndefined();
  });

  it("matches live OpenBotAdapter collection for memory candidates, skipped entries, and oversize files", async () => {
    const { home, workspace, outside } = makeWorkspace({
      ".arboryignore": "memory/ignored.md\n",
      "AGENTS.md": "# Fixture Agent\n",
      "MEMORY.md": "# Curated\n",
      "memory/2026-12-01.md": "# Day 1\n",
      "memory/notes/sub.md": "# Sub\n",
      "memory/ignored.md": "# Ignored\n",
      "memory/plain.txt": "not markdown\n",
      "memory/.env.md": "FAKE=value\n",
      "memory/repo/.git/HEAD": "ref: refs/heads/main\n",
      "memory/repo/doc.md": "# Repo doc\n",
      "memory/oversize.md": "x".repeat(OPENBOT_MAX_FILE_BYTES + 10),
      "memory/bin.md": new Uint8Array([0x00, 0x01, 0x02]),
    });

    const outsideTarget = join(outside, "secret.md");
    writeFileSync(outsideTarget, "# Outside\n");
    symlinkSync("../AGENTS.md", join(workspace, "memory", "inside-link.md"));
    symlinkSync(outsideTarget, join(workspace, "memory", "outside-link.md"));

    const live = await liveCollect(home);
    const exported = exportFromOpenBotWorkspace(workspace, KEY);

    expect(memoryCandidates(exported)).toEqual(memoryCandidates(live));
    expect(memorySkipped(exported)).toEqual(memorySkipped(live));
    expect(exported.oversize_files).toEqual(live.oversize_files);
  });

  it("exports a workspace with no memory/ directory without adding skipped entries", () => {
    const { workspace } = makeWorkspace({
      "AGENTS.md": "# Fixture Agent\n",
      "MEMORY.md": "# Curated\n",
    });

    const collection = exportFromOpenBotWorkspace(workspace, "No Memory Bot");
    expect(memoryCandidates(collection)).toEqual([]);
    expect(collection.skipped).toEqual([]);
    expect(collection.oversize_files).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "skips unsafe file and directory names containing backslashes under memory/",
    async () => {
      const { home, workspace } = makeWorkspace({
        "AGENTS.md": "# Fixture Agent\n",
        "memory/good.md": "# Good\n",
        "memory/bad\\name.md": "# Bad file\n",
        "memory/bad\\dir/inside.md": "# Inside bad dir\n",
      });

      const exported = exportFromOpenBotWorkspace(workspace, "Unsafe Name Bot");
      expect(memoryCandidates(exported).map((c) => c.runtime_path)).toEqual(["memory/good.md"]);
      expect(memorySkipped(exported)).toEqual([
        {
          path: "memory/bad\\dir",
          reason: "excluded_by_adapter",
          detail: BACKSLASH_FOLDER_DETAIL,
        },
        {
          path: "memory/bad\\name.md",
          reason: "excluded_by_adapter",
          detail: BACKSLASH_NAME_DETAIL,
        },
      ]);

      const live = await liveCollect(home);
      expect(memoryCandidates(live)).toEqual(memoryCandidates(exported));
      expect(memorySkipped(live)).toEqual(memorySkipped(exported));

      expect(() =>
        buildBundle({
          agent_uid: AGENT_UID,
          actor: { kind: "cli" },
          collection: exported,
        }),
      ).not.toThrow();
    },
  );
});
