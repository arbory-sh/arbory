import {
  AgentIdentityRegistry,
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  isValidUtf8,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  NOT_UTF8_NAME_NOTE,
  SYMLINK_MIRROR_DETAIL,
} from "@arbory/core";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportFromOpenBotWorkspace,
  exportFromOpenBotZip,
  OpenBotAdapter,
  OPENBOT_TRANSFER_FORMAT,
  OPENBOT_TRANSFER_MANIFEST,
  OPENBOT_TRANSFER_VERSION,
  readOpenBotZipSelectively,
} from "./index.js";

const KEY = "agent-11111111-2222-4333-8444-555555555555";
const isWin = process.platform === "win32";
const itPosix = isWin ? it.skip : it;
const itLinux = process.platform === "linux" ? it : it.skip;

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeEnv(): { home: string; ws: string } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "arbory-openbot-unusual-")));
  tmpDirs.push(home);
  const ws = join(home, "OpenBot", "Agents", KEY);
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "AGENTS.md"), "# Agent\n");
  return { home, ws };
}

async function liveCollect(home: string, openbotExport?: string) {
  const adapter = new OpenBotAdapter({
    homeDir: home,
    openbotRoot: join(home, "OpenBot"),
    openbotExport,
    identityRegistry: new AgentIdentityRegistry(join(home, ".arbory", "identities.json")),
  });
  const agents = await adapter.discover();
  const agent = agents.find((a) => a.runtime_agent_id === KEY);
  expect(agent).toBeTruthy();
  return adapter.collect(agent!);
}

function bufJoin(...parts: Array<string | Uint8Array>): Buffer {
  return Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "utf8") : Buffer.from(p))));
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface RawZipSpec {
  nameBytes: Uint8Array;
  data: Uint8Array;
  utf8Flag: boolean;
}

/** Builds an uncompressed (STORE) ZIP with exact raw entry names and general-purpose UTF-8 flag control. */
function buildRawZip(entries: RawZipSpec[]): Uint8Array {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const flags = e.utf8Flag ? 0x800 : 0;
    const crc = crc32(e.data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(e.data.length, 18);
    localHeader.writeUInt32LE(e.data.length, 22);
    localHeader.writeUInt16LE(e.nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, Buffer.from(e.nameBytes), Buffer.from(e.data));

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(flags, 8);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(e.data.length, 20);
    cdHeader.writeUInt32LE(e.data.length, 24);
    cdHeader.writeUInt16LE(e.nameBytes.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, Buffer.from(e.nameBytes));

    offset += localHeader.length + e.nameBytes.length + e.data.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]));
}

function transferManifest(extraAgent: Record<string, unknown> = {}): Uint8Array {
  return Buffer.from(
    JSON.stringify({
      format: OPENBOT_TRANSFER_FORMAT,
      version: OPENBOT_TRANSFER_VERSION,
      source: { app: "openbot", appVersion: "0.95.0", exportedAt: "2026-12-01T00:00:00.000Z" },
      agents: [{ key: KEY, name: "Fixture Agent", files: `agents/${KEY}/workspace`, ...extraAgent }],
    }),
    "utf8",
  );
}

describe("OpenBot unusual names (folder walks and export ZIP)", () => {
  itPosix("names backslash entries including a\\tmp\\c.md, keeps a\\.env blocked, and honors backslash .arboryignore", async () => {
    const { home, ws } = makeEnv();
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(join(ws, "memory", "good.md"), "ok\n");
    writeFileSync(join(ws, "memory", "a\\tmp\\c.md"), "not really tmp\n");
    writeFileSync(join(ws, "memory", "a\\.env"), "SECRET=1\n");
    writeFileSync(join(ws, "memory", "ign\\ored.md"), "skip me\n");
    mkdirSync(join(ws, "memory", "dir\\tmp"), { recursive: true });
    writeFileSync(join(ws, "memory", "dir\\tmp", "x.md"), "inside\n");
    writeFileSync(join(ws, "root\\file.md"), "root\n");
    writeFileSync(join(ws, ".arboryignore"), "memory/ign\\ored.md\n");

    const live = await liveCollect(home);
    expect(live.candidates.map((c) => c.runtime_path)).toEqual(["AGENTS.md", "memory/good.md"]);
    expect(live.skipped).toContainEqual({
      path: "memory/a\\tmp\\c.md",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_NAME_DETAIL,
    });
    expect(live.skipped).toContainEqual({
      path: "memory/dir\\tmp",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_FOLDER_DETAIL,
    });
    expect(live.skipped).toContainEqual({
      path: "memory/a\\.env",
      reason: "excluded_by_adapter",
      detail: "environment secret file (.env)",
    });
    expect(live.skipped).toContainEqual({
      path: "memory/ign\\ored.md",
      reason: "excluded_by_ignore",
      detail: "Matched .arboryignore",
    });
    expect(live.skipped).toContainEqual({
      path: "root\\file.md",
      reason: "outside_allowlist",
      detail: "Not in OpenBot stage A allowlist",
    });
  });

  itPosix("does not treat a link to a backslash-named file as a mirror", async () => {
    const { home, ws } = makeEnv();
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(join(ws, "memory", "a\\b.md"), "target\n");
    symlinkSync(join(ws, "AGENTS.md"), join(ws, "CLAUDE.md"));
    symlinkSync(join(ws, "memory", "a\\b.md"), join(ws, "memory", "link.md"));

    const live = await liveCollect(home);
    expect(live.skipped).toContainEqual({
      path: "CLAUDE.md",
      reason: "symlink_escape",
      detail: SYMLINK_MIRROR_DETAIL,
    });
    expect(live.skipped).toContainEqual({
      path: "memory/link.md",
      reason: "symlink_escape",
      detail: "Symlink excluded (OpenBot never follows symlinks)",
    });
  });

  itLinux("handles invalid UTF-8 entries across root, memory, and skills without lstat on decoded names", async () => {
    const { home, ws } = makeEnv();
    const wsBuf = Buffer.from(ws, "utf8");
    const memBuf = Buffer.from(join(ws, "memory"), "utf8");
    const agentsSkillBuf = Buffer.from(join(ws, ".agents", "skills", "s"), "utf8");
    const claudeSkillBuf = Buffer.from(join(ws, ".claude", "skills", "c"), "utf8");
    mkdirSync(memBuf, { recursive: true });
    mkdirSync(agentsSkillBuf, { recursive: true });
    mkdirSync(claudeSkillBuf, { recursive: true });

    // Root entries
    symlinkSync(Buffer.from(join(ws, "AGENTS.md")), Buffer.concat([wsBuf, Buffer.from("/bad"), Buffer.from([0xff]), Buffer.from("link")]));
    writeFileSync(Buffer.concat([wsBuf, Buffer.from("/bad"), Buffer.from([0xff]), Buffer.from(".txt")]), "x\n");
    mkdirSync(Buffer.concat([wsBuf, Buffer.from("/bad"), Buffer.from([0xff]), Buffer.from("dir")]));
    writeFileSync(Buffer.concat([wsBuf, Buffer.from("/.env"), Buffer.from([0xff])]), "X=1\n");

    // Memory entries (including valid U+FFFD sibling next to invalid UTF-8)
    writeFileSync(Buffer.concat([memBuf, Buffer.from("/e"), Buffer.from([0xff]), Buffer.from(".md")]), "invalid\n");
    writeFileSync(join(ws, "memory", "e\uFFFD.md"), "valid\n");
    writeFileSync(Buffer.concat([memBuf, Buffer.from("/e"), Buffer.from([0xff]), Buffer.from(".txt")]), "not md\n");
    mkdirSync(Buffer.concat([memBuf, Buffer.from("/d"), Buffer.from([0xfe])]));
    symlinkSync(Buffer.from(join(ws, "memory", "e\uFFFD.md")), Buffer.concat([memBuf, Buffer.from("/l"), Buffer.from([0xfe]), Buffer.from(".md")]));
    writeFileSync(Buffer.concat([memBuf, Buffer.from("/k"), Buffer.from([0xff]), Buffer.from(".key")]), "key\n");

    // Mirror link pointing at invalid UTF-8 file must NOT be a mirror
    symlinkSync(Buffer.concat([memBuf, Buffer.from("/e"), Buffer.from([0xff]), Buffer.from(".md")]), join(ws, "memory", "to-bad.md"));

    // Both skill roots
    writeFileSync(Buffer.concat([agentsSkillBuf, Buffer.from("/a"), Buffer.from([0xff]), Buffer.from(".md")]), "x\n");
    mkdirSync(Buffer.concat([claudeSkillBuf, Buffer.from("/b"), Buffer.from([0xfe])]));

    const live = await liveCollect(home);
    expect(live.candidates.map((c) => c.runtime_path)).toContain("memory/e\uFFFD.md");
    expect(Buffer.from(live.candidates.find((c) => c.runtime_path === "memory/e\uFFFD.md")?.bytes ?? []).toString()).toBe(
      "valid\n",
    );

    expect(live.skipped).toContainEqual({ path: "bad\uFFFDlink", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL });
    expect(live.skipped).toContainEqual({
      path: "bad\uFFFD.txt",
      reason: "outside_allowlist",
      detail: `Not in OpenBot stage A allowlist${NOT_UTF8_NAME_NOTE}`,
    });
    expect(live.skipped).toContainEqual({
      path: "bad\uFFFDdir",
      reason: "outside_allowlist",
      detail: "Not in OpenBot stage A allowlist",
    });
    expect(live.skipped).toContainEqual({
      path: ".env\uFFFD",
      reason: "excluded_by_adapter",
      detail: `environment secret file (.env*)${NOT_UTF8_NAME_NOTE}`,
    });
    expect(live.skipped).toContainEqual({ path: "memory/e\uFFFD.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL });
    expect(live.skipped).toContainEqual({
      path: "memory/e\uFFFD.txt",
      reason: "outside_allowlist",
      detail: `Only Markdown (*.md) files are collected under memory/${NOT_UTF8_NAME_NOTE}`,
    });
    expect(live.skipped).toContainEqual({ path: "memory/d\uFFFD", reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL });
    expect(live.skipped).toContainEqual({ path: "memory/l\uFFFD.md", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL });
    expect(live.skipped).toContainEqual({
      path: "memory/k\uFFFD.key",
      reason: "excluded_by_adapter",
      detail: `private key material (*.key)${NOT_UTF8_NAME_NOTE}`,
    });
    expect(live.skipped).toContainEqual({
      path: "memory/to-bad.md",
      reason: "symlink_escape",
      detail: "Symlink excluded (OpenBot never follows symlinks)",
    });
    expect(live.skipped).toContainEqual({
      path: ".agents/skills/s/a\uFFFD.md",
      reason: "excluded_by_adapter",
      detail: NOT_UTF8_NAME_DETAIL,
    });
    expect(live.skipped).toContainEqual({
      path: ".claude/skills/c/b\uFFFD",
      reason: "excluded_by_adapter",
      detail: NOT_UTF8_FOLDER_DETAIL,
    });
  });

  itLinux("walkDirSafe handles invalid UTF-8, backslash symlinks (file vs folder), and refuses links to raw non-UTF-8 targets", () => {
    const { home, ws } = makeEnv();
    const skillDir = join(ws, ".agents", "skills", "s");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: s\ndescription: d\n---\n");

    // Two distinct raw folders behind valid symlinks: never followed, both left out and named.
    const rawA = Buffer.concat([Buffer.from(ws, "utf8"), Buffer.from("/raw"), Buffer.from([0xff])]);
    const rawB = Buffer.concat([Buffer.from(ws, "utf8"), Buffer.from("/raw"), Buffer.from([0xfe])]);
    mkdirSync(rawA);
    mkdirSync(rawB);
    writeFileSync(Buffer.concat([rawA, Buffer.from("/from-a.md")]), "a\n");
    writeFileSync(Buffer.concat([rawB, Buffer.from("/from-b.md")]), "b\n");
    symlinkSync(rawA, Buffer.from(join(skillDir, "link-a")));
    symlinkSync(rawB, Buffer.from(join(skillDir, "link-b")));

    // Link -> raw non-UTF-8 symlink pointing outside the workspace (or into .secrets), with a harmless U+FFFD decoy file.
    const outsideFile = join(home, "outside-secret.md");
    writeFileSync(outsideFile, "OUTSIDE_CONTENT\n");
    mkdirSync(join(ws, ".secrets"), { recursive: true });
    const secretFile = join(ws, ".secrets", "tok.md");
    writeFileSync(secretFile, "DOT_SECRETS_CONTENT\n");
    writeFileSync(join(ws, "decoy\uFFFD"), "harmless\n");
    writeFileSync(join(ws, "secdecoy\uFFFD"), "harmless\n");
    const rawOutLink = Buffer.concat([Buffer.from(ws, "utf8"), Buffer.from("/decoy"), Buffer.from([0xff])]);
    const rawSecLink = Buffer.concat([Buffer.from(ws, "utf8"), Buffer.from("/secdecoy"), Buffer.from([0xfe])]);
    symlinkSync(Buffer.from(outsideFile, "utf8"), rawOutLink);
    symlinkSync(Buffer.from(secretFile, "utf8"), rawSecLink);
    symlinkSync(rawOutLink, Buffer.from(join(skillDir, "link-out.md")));
    symlinkSync(rawSecLink, Buffer.from(join(skillDir, "link-sec.md")));

    // Backslash symlinks resolved to file vs folder
    writeFileSync(join(ws, "target.md"), "file\n");
    mkdirSync(join(ws, "target-dir"));
    symlinkSync(join(ws, "target.md"), join(skillDir, "bs\\file"));
    symlinkSync(join(ws, "target-dir"), join(skillDir, "bs\\dir"));

    // Invalid UTF-8 file, folder, and symlink inside skill
    const skillBuf = Buffer.from(skillDir, "utf8");
    writeFileSync(Buffer.concat([skillBuf, Buffer.from("/bad"), Buffer.from([0xff]), Buffer.from(".md")]), "bad\n");
    mkdirSync(Buffer.concat([skillBuf, Buffer.from("/bad"), Buffer.from([0xfe])]));
    symlinkSync(Buffer.from(join(ws, "target.md")), Buffer.concat([skillBuf, Buffer.from("/ln"), Buffer.from([0xff])]));

    const exported = exportFromOpenBotWorkspace(ws, "Export Bot");
    const paths = exported.candidates.map((c) => c.runtime_path);
    expect(paths).not.toContain(".agents/skills/s/link-a/from-a.md");
    expect(paths).not.toContain(".agents/skills/s/link-b/from-b.md");
    expect(paths).not.toContain(".agents/skills/s/link-out.md");
    expect(paths).not.toContain(".agents/skills/s/link-sec.md");
    const contents = exported.candidates.map((c) => Buffer.from(c.bytes).toString("utf8"));
    expect(contents).not.toContain("OUTSIDE_CONTENT\n");
    expect(contents).not.toContain("DOT_SECRETS_CONTENT\n");

    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/link-a",
      reason: "symlink_escape",
      detail: "Symlink resolves outside workspace",
    });
    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/link-b",
      reason: "symlink_escape",
      detail: "Symlink resolves outside workspace",
    });
    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/link-out.md",
      reason: "symlink_escape",
      detail: "Symlink resolves outside workspace",
    });
    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/link-sec.md",
      reason: "excluded_by_adapter",
      detail: "Symlink target resolves to hard-blocked path (excluded secret directory (.secrets))",
    });

    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/bs\\file",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_NAME_DETAIL,
    });
    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/bs\\dir",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_FOLDER_DETAIL,
    });
    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/bad\uFFFD.md",
      reason: "excluded_by_adapter",
      detail: NOT_UTF8_NAME_DETAIL,
    });
    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/bad\uFFFD",
      reason: "excluded_by_adapter",
      detail: NOT_UTF8_FOLDER_DETAIL,
    });
    expect(exported.skipped).toContainEqual({
      path: ".agents/skills/s/ln\uFFFD",
      reason: "symlink_escape",
      detail: NOT_UTF8_LINK_DETAIL,
    });
  });

  it("handles ZIP utf8Flag=false valid UTF-8, invalid file/folder, collision with U+FFFD, wrapper, and shared/ cdPaths", async () => {
    const zip = buildRawZip([
      {
        nameBytes: bufJoin("wrap/", OPENBOT_TRANSFER_MANIFEST),
        data: transferManifest(),
        utf8Flag: false,
      },
      // Valid UTF-8 name WITHOUT UTF-8 flag (e.g. macOS re-zip)
      {
        nameBytes: Buffer.from(`wrap/agents/${KEY}/workspace/memory/café.md`, "utf8"),
        data: Buffer.from("coffee\n"),
        utf8Flag: false,
      },
      // Flagged entry with U+FFFD literal colliding with invalid UTF-8 entry (both orders tested)
      {
        nameBytes: Buffer.from(`wrap/agents/${KEY}/workspace/memory/e\uFFFD.md`, "utf8"),
        data: Buffer.from("valid-fffd\n"),
        utf8Flag: true,
      },
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/workspace/memory/e`, new Uint8Array([0xff]), ".md"),
        data: Buffer.from("invalid-ff\n"),
        utf8Flag: true,
      },
      // Unflagged invalid UTF-8 bytes
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/workspace/memory/noflag`, new Uint8Array([0xe9]), ".md"),
        data: Buffer.from("latin1\n"),
        utf8Flag: false,
      },
      // Invalid UTF-8 folder with two files (dedupe -> ONE entry) + second distinct raw folder
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/skills/s/dir`, new Uint8Array([0xff]), "/a.md"),
        data: Buffer.from("1\n"),
        utf8Flag: false,
      },
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/skills/s/dir`, new Uint8Array([0xff]), "/b.md"),
        data: Buffer.from("2\n"),
        utf8Flag: false,
      },
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/skills/s/dir`, new Uint8Array([0xfe]), "/c.md"),
        data: Buffer.from("3\n"),
        utf8Flag: true,
      },
      // Invalid folder containing .git must NOT make findRepositoryRoots treat it as nested repo
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/skills/s/git`, new Uint8Array([0xff]), "/.git/config"),
        data: Buffer.from("git\n"),
        utf8Flag: false,
      },
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/skills/s/git`, new Uint8Array([0xff]), "/SKILL.md"),
        data: Buffer.from("skill\n"),
        utf8Flag: false,
      },
      // Invalid entries in workspace outside memory/ and non-.md inside memory/
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/workspace/notes/bad`, new Uint8Array([0xff]), ".md"),
        data: Buffer.from("note\n"),
        utf8Flag: false,
      },
      {
        nameBytes: bufJoin(`wrap/agents/${KEY}/workspace/memory/bad`, new Uint8Array([0xff]), ".txt"),
        data: Buffer.from("txt\n"),
        utf8Flag: false,
      },
      // shared/ entry must remain in cdPaths
      {
        nameBytes: Buffer.from("wrap/shared/info.txt", "utf8"),
        data: Buffer.from("shared\n"),
        utf8Flag: true,
      },
    ]);

    const parsed = readOpenBotZipSelectively(zip);
    expect(parsed.cdPaths).toContain("shared/info.txt");
    expect(Buffer.from(parsed.files.get(`agents/${KEY}/workspace/memory/café.md`) ?? []).toString()).toBe("coffee\n");
    expect(Buffer.from(parsed.files.get(`agents/${KEY}/workspace/memory/e\uFFFD.md`) ?? []).toString()).toBe("valid-fffd\n");

    const denied = parsed.deniedByAgent.get(KEY) ?? [];
    expect(denied).toContainEqual({
      path: `agents/${KEY}/workspace/memory/e\uFFFD.md`,
      reason: "excluded_by_adapter",
      detail: NOT_UTF8_NAME_DETAIL,
    });
    expect(denied).toContainEqual({
      path: `agents/${KEY}/workspace/memory/noflag\uFFFD.md`,
      reason: "excluded_by_adapter",
      detail: NOT_UTF8_NAME_DETAIL,
    });
    const invalidDirSkips = denied.filter(
      (d) => d.path === `agents/${KEY}/skills/s/dir\uFFFD` && d.detail === NOT_UTF8_FOLDER_DETAIL,
    );
    expect(invalidDirSkips).toHaveLength(2);
    expect(denied).toContainEqual({
      path: `agents/${KEY}/skills/s/git\uFFFD/.git/config`,
      reason: "excluded_by_adapter",
      detail: `git metadata directory (.git)${NOT_UTF8_NAME_NOTE}`,
    });
    expect(denied).toContainEqual({
      path: `agents/${KEY}/skills/s/git\uFFFD`,
      reason: "excluded_by_adapter",
      detail: NOT_UTF8_FOLDER_DETAIL,
    });

    // exportFromOpenBotZip keeps denied entries as-is
    const [exported] = exportFromOpenBotZip(zip);
    expect(exported!.candidates.map((c) => c.runtime_path)).toContain(`agents/${KEY}/workspace/memory/café.md`);

    // live.ts maps non-memory workspace & non-.md memory skips to outside_allowlist (+ note for files)
    const { home, ws } = makeEnv();
    writeFileSync(join(ws, ".arboryignore"), `notes/bad\uFFFD.md\n`);
    const zipPath = join(home, "export.zip");
    writeFileSync(zipPath, zip);
    const live = await liveCollect(home, zipPath);
    expect(live.candidates.map((c) => c.runtime_path)).toContain(`agents/${KEY}/workspace/memory/café.md`);
    expect(live.candidates.map((c) => c.runtime_path)).toContain(`agents/${KEY}/workspace/memory/e\uFFFD.md`);
    expect(live.skipped).toContainEqual({
      path: `agents/${KEY}/workspace/notes/bad\uFFFD.md`,
      reason: "excluded_by_ignore",
      detail: "Matched .arboryignore",
    });
    expect(live.skipped).toContainEqual({
      path: `agents/${KEY}/workspace/memory/bad\uFFFD.txt`,
      reason: "outside_allowlist",
      detail: `Other workspace files are excluded by OpenBot Stage A design${NOT_UTF8_NAME_NOTE}`,
    });
  });

  it("still refuses ZIP entries with backslash or ..", () => {
    const withBackslash = buildRawZip([
      { nameBytes: Buffer.from(OPENBOT_TRANSFER_MANIFEST), data: transferManifest(), utf8Flag: true },
      { nameBytes: Buffer.from(`agents/${KEY}/workspace/a\\b.md`), data: Buffer.from("x"), utf8Flag: true },
    ]);
    expect(() => readOpenBotZipSelectively(withBackslash)).toThrow(/Unsafe archive entry path/);

    const withDotDot = buildRawZip([
      { nameBytes: Buffer.from(OPENBOT_TRANSFER_MANIFEST), data: transferManifest(), utf8Flag: true },
      { nameBytes: Buffer.from(`agents/${KEY}/../evil.md`), data: Buffer.from("x"), utf8Flag: true },
    ]);
    expect(() => readOpenBotZipSelectively(withDotDot)).toThrow(/Unsafe archive entry path/);
  });

  it("flagged and unflagged entries with colliding latin1/UTF-8 names do not overwrite each other", () => {
    // 0xc3 0xa9 unflagged decodes as "Ã©" in latin1 (what fflate returns) and "é" in UTF-8.
    // 0xc3 0x83 0xc2 0xa9 flagged decodes as "Ã©" in UTF-8 (what fflate returns).
    const zip = buildRawZip([
      { nameBytes: Buffer.from(OPENBOT_TRANSFER_MANIFEST), data: transferManifest(), utf8Flag: true },
      {
        nameBytes: Buffer.from(`agents/${KEY}/workspace/memory/café.md`, "utf8"),
        data: Buffer.from("unflagged-utf8\n"),
        utf8Flag: false,
      },
      {
        nameBytes: Buffer.from(`agents/${KEY}/workspace/memory/cafÃ©.md`, "utf8"),
        data: Buffer.from("flagged-mojibake\n"),
        utf8Flag: true,
      },
    ]);
    const parsed = readOpenBotZipSelectively(zip);
    expect(Buffer.from(parsed.files.get(`agents/${KEY}/workspace/memory/café.md`) ?? []).toString()).toBe(
      "unflagged-utf8\n",
    );
    expect(Buffer.from(parsed.files.get(`agents/${KEY}/workspace/memory/cafÃ©.md`) ?? []).toString()).toBe(
      "flagged-mojibake\n",
    );
  });

  it("preserves archive file order when flagged and unflagged entries are mixed, and keeps leading BOM valid", () => {
    expect(isValidUtf8(Buffer.from("\uFEFFbom.md", "utf8"))).toBe(true);
    expect(isValidUtf8(Buffer.from([0xff]))).toBe(false);

    const zip = buildRawZip([
      { nameBytes: Buffer.from(OPENBOT_TRANSFER_MANIFEST), data: transferManifest(), utf8Flag: true },
      { nameBytes: Buffer.from(`agents/${KEY}/workspace/memory/1-flagged.md`, "utf8"), data: Buffer.from("1"), utf8Flag: true },
      { nameBytes: Buffer.from(`agents/${KEY}/workspace/memory/2-unflagged.md`, "utf8"), data: Buffer.from("2"), utf8Flag: false },
      { nameBytes: Buffer.from(`agents/${KEY}/workspace/memory/3-flagged.md`, "utf8"), data: Buffer.from("3"), utf8Flag: true },
      { nameBytes: Buffer.from(`agents/${KEY}/workspace/memory/4-unflagged.md`, "utf8"), data: Buffer.from("4"), utf8Flag: false },
    ]);
    const parsed = readOpenBotZipSelectively(zip);
    expect([...parsed.files.keys()]).toEqual([
      `agents/${KEY}/workspace/memory/1-flagged.md`,
      `agents/${KEY}/workspace/memory/2-unflagged.md`,
      `agents/${KEY}/workspace/memory/3-flagged.md`,
      `agents/${KEY}/workspace/memory/4-unflagged.md`,
    ]);
  });

  it("keeps a U+FEFF after the wrapper folder, so the entry does not replace another file", () => {
    const good = `agents/${KEY}/workspace/memory/good.md`;
    const zip = buildRawZip([
      { nameBytes: Buffer.from(`wrap/${OPENBOT_TRANSFER_MANIFEST}`), data: transferManifest(), utf8Flag: true },
      { nameBytes: Buffer.from(`wrap/${good}`), data: Buffer.from("original"), utf8Flag: true },
      { nameBytes: Buffer.from(`wrap/\uFEFF${good}`, "utf8"), data: Buffer.from("other"), utf8Flag: true },
    ]);
    const parsed = readOpenBotZipSelectively(zip);
    expect(Buffer.from(parsed.files.get(good) ?? []).toString()).toBe("original");
    expect(parsed.cdPaths).toContain(`\uFEFF${good}`);
  });
});
