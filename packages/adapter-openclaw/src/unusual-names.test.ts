import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentIdentityRegistry,
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  buildBundle,
  compareCopies,
  decodeBundleZip,
  diffBundles,
  DRIVE_NAME_DETAIL,
  encodeBundleZip,
  isNameSkip,
  LocalSnapshotStore,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
  NOT_UTF8_NAME_NOTE,
  quarantinedFilesRefusalMessage,
  sha256Hex,
  verifyBundlePayload,
  type BundlePayload,
  type FileSlot,
} from "@arbory/core";
import { scanCollection } from "@arbory/scanner";
import { afterEach, describe, expect, it } from "vitest";
import { OpenClawAdapter } from "./index.js";
import { listOpenClawMove } from "./restore-plan.js";

const tmpDirs: string[] = [];
function makeTmp(prefix = "arbory-unusual-names-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const isWin = process.platform === "win32";
const isLinux = process.platform === "linux";
const itPosix = isWin ? it.skip : it;
const itLinux = isLinux ? it : it.skip;

const B = (s: string) => Buffer.from(s, "latin1");
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeWorkspace(extraAgentDir = false) {
  const home = makeTmp();
  const stateDir = join(home, ".openclaw");
  const ws = join(stateDir, "workspace");
  const agentDir = join(stateDir, "agents", "main", "agent");
  mkdirSync(ws, { recursive: true });
  if (extraAgentDir) mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(ws, "AGENTS.md"), "# Agent\nNormal instructions.\n");
  writeFileSync(join(ws, "SOUL.md"), "# Soul\nNormal persona.\n");
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { list: [{ id: "main", workspace: ws, ...(extraAgentDir ? { agentDir } : {}) }] } }),
  );
  const adapter = new OpenClawAdapter({
    homeDir: home,
    env: {},
    identityRegistry: new AgentIdentityRegistry(join(home, "identities.json")),
  });
  return { home, stateDir, ws, agentDir, adapter };
}

function assertNoSentinelInBundle(bundle: BundlePayload, sentinel: string) {
  const manifestText = JSON.stringify(bundle.manifest);
  expect(manifestText).not.toContain(sentinel);
  for (const bytes of bundle.blobs.values()) {
    expect(Buffer.from(bytes).toString("utf8")).not.toContain(sentinel);
  }
  const zipBytes = encodeBundleZip(bundle);
  expect(Buffer.from(zipBytes).toString("latin1")).not.toContain(sentinel);
}

async function roundTrip(adapter: OpenClawAdapter, home: string, ws: string) {
  const [agent] = await adapter.discover();
  expect(agent).toBeDefined();
  const collected = await adapter.collect(agent!);
  const scanned = scanCollection(collected, { mode: "daemon" });
  const bundle = buildBundle({
    agent_uid: agent!.agent_uid,
    actor: { kind: "cli" },
    collection: scanned.collection,
  });
  const store = new LocalSnapshotStore(join(home, "store"));
  store.commit(bundle);
  const reloaded = store.loadBundle(agent!.agent_uid, bundle.manifest.snapshot_id);
  const zipRound = decodeBundleZip(encodeBundleZip(reloaded));
  expect(zipRound.blobs.size).toBe(bundle.blobs.size);
  const restoreTarget = join(home, "restored");
  const restored = await adapter.restore(zipRound, { target_dir: restoreTarget });
  expect(restored.restored_files).toContain("AGENTS.md");
  expect(readFileSync(join(restoreTarget, "AGENTS.md"), "utf8")).toContain("Normal instructions.");
  expect(ws).toBeTruthy();
  return { agent: agent!, collected, bundle, restored };
}

describe("OpenClaw unusual file names", () => {
  const backslashForms: Array<[string, string]> = [
    ["inside", "a\\b"],
    ["leading", "\\a"],
    ["trailing", "a\\"],
    ["dotdot", "..\\..\\x"],
  ];

  for (const [form, name] of backslashForms) {
    itPosix(`skips backslash (${form}) names in memory/, users/, skills/, workshop-skills/ and completes full round-trip`, async () => {
      const { home, ws, agentDir, adapter } = makeWorkspace(true);
      const sentinel = `SENTINEL-${form}-DO-NOT-COPY`;

      // memory/
      mkdirSync(join(ws, "memory"), { recursive: true });
      writeFileSync(join(ws, "memory", "good.md"), "good memory\n");
      writeFileSync(join(ws, "memory", `${name}.md`), sentinel);

      // users/
      mkdirSync(join(ws, "users", "good-user"), { recursive: true });
      writeFileSync(join(ws, "users", "good-user", "USER.md"), "good user\n");
      mkdirSync(join(ws, "users", name), { recursive: true });
      writeFileSync(join(ws, "users", name, "USER.md"), sentinel);

      // skills/: plain file inside a normal skill + bad skill folder
      mkdirSync(join(ws, "skills", "good-skill"), { recursive: true });
      writeFileSync(join(ws, "skills", "good-skill", "SKILL.md"), "---\nname: good-skill\n---\n");
      writeFileSync(join(ws, "skills", "good-skill", `${name}.md`), sentinel);
      mkdirSync(join(ws, "skills", name), { recursive: true });
      writeFileSync(join(ws, "skills", name, "SKILL.md"), `---\nname: bad\n---\n${sentinel}`);

      // workshop-skills/: bad skill file inside learned skill + bad learned skill folder
      mkdirSync(join(agentDir, "workshop-skills", "learned-ok"), { recursive: true });
      writeFileSync(join(agentDir, "workshop-skills", "learned-ok", "SKILL.md"), "---\nname: learned-ok\n---\n");
      writeFileSync(join(agentDir, "workshop-skills", "learned-ok", `${name}.md`), sentinel);
      mkdirSync(join(agentDir, "workshop-skills", name), { recursive: true });
      writeFileSync(join(agentDir, "workshop-skills", name, "SKILL.md"), `---\nname: bad-learned\n---\n${sentinel}`);

      const { collected, bundle } = await roundTrip(adapter, home, ws);

      const captured = collected.candidates.map((c) => c.runtime_path);
      expect(captured).toContain("memory/good.md");
      expect(captured).toContain("users/good-user/USER.md");
      expect(captured).toContain("skills/good-skill/SKILL.md");
      expect(captured).toContain("workshop-skills/learned-ok/SKILL.md");

      const nameSkips = collected.skipped.filter(isNameSkip);
      const nameSkipPaths = nameSkips.map((s) => s.path);
      expect(nameSkipPaths).toContain(`memory/${name}.md`);
      expect(nameSkipPaths).toContain(`users/${name}/USER.md`);
      expect(nameSkipPaths).toContain(`skills/good-skill/${name}.md`);
      expect(nameSkipPaths).toContain(`skills/${name}`);
      expect(nameSkipPaths).toContain(`workshop-skills/learned-ok/${name}.md`);
      expect(nameSkipPaths).toContain(`workshop-skills/${name}`);
      expect(nameSkips).toEqual(
        expect.arrayContaining([
          { path: `memory/${name}.md`, reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
          { path: `skills/good-skill/${name}.md`, reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
          { path: `workshop-skills/learned-ok/${name}.md`, reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
          { path: `users/${name}/USER.md`, reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL },
          { path: `skills/${name}`, reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL },
          { path: `workshop-skills/${name}`, reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL },
        ]),
      );

      assertNoSentinelInBundle(bundle, sentinel);
    });
  }

  itLinux("skips non-UTF-8 names across all areas without ENOENT and keeps literal U+FFFD files", async () => {
    const { home, ws, agentDir, adapter } = makeWorkspace(true);
    const badBuf = Buffer.from([0x61, 0xff, 0x62]); // a<0xff>b
    const sentinel = "NON-UTF8-SENTINEL-CONTENT";

    // workspace root: non-UTF-8 becomes outside_allowlist
    writeFileSync(Buffer.concat([Buffer.from(ws + "/"), badBuf]), sentinel);

    // memory/: non-UTF-8 .md beside literal U+FFFD .md, plus non-md, folder, and symlink
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(Buffer.concat([Buffer.from(ws + "/memory/"), badBuf, B(".md")]), sentinel);
    writeFileSync(join(ws, "memory", "a\uFFFDb.md"), "literal replacement char ok\n");
    writeFileSync(Buffer.concat([Buffer.from(ws + "/memory/"), badBuf, B(".txt")]), sentinel);
    mkdirSync(Buffer.concat([Buffer.from(ws + "/memory/dir-"), badBuf]));
    symlinkSync("a\uFFFDb.md", Buffer.concat([Buffer.from(ws + "/memory/link-"), badBuf]));

    // users/: non-UTF-8 profile folder with USER.md
    const badUserDir = Buffer.concat([Buffer.from(ws + "/users/"), badBuf]);
    mkdirSync(badUserDir, { recursive: true });
    writeFileSync(Buffer.concat([badUserDir, B("/USER.md")]), sentinel);

    // skills/: non-UTF-8 file beside literal U+FFFD file inside skill, plain file above skill ignored, bad folder skipped
    mkdirSync(join(ws, "skills", "s"), { recursive: true });
    writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    writeFileSync(Buffer.concat([Buffer.from(ws + "/skills/s/"), badBuf, B(".md")]), sentinel);
    writeFileSync(join(ws, "skills", "s", "a\uFFFDb.md"), "literal skill file ok\n");
    writeFileSync(Buffer.concat([Buffer.from(ws + "/skills/plain-"), badBuf]), sentinel);
    const badSkillDir = Buffer.concat([Buffer.from(ws + "/skills/"), badBuf]);
    mkdirSync(badSkillDir, { recursive: true });
    writeFileSync(Buffer.concat([badSkillDir, B("/SKILL.md")]), `---\nname: bad\n---\n${sentinel}`);

    // workshop-skills/
    mkdirSync(join(agentDir, "workshop-skills", "w"), { recursive: true });
    writeFileSync(join(agentDir, "workshop-skills", "w", "SKILL.md"), "---\nname: w\n---\n");
    writeFileSync(Buffer.concat([Buffer.from(agentDir + "/workshop-skills/w/"), badBuf, B(".md")]), sentinel);

    const { collected, bundle } = await roundTrip(adapter, home, ws);

    const captured = collected.candidates.map((c) => c.runtime_path);
    expect(captured).toContain("memory/a\uFFFDb.md");
    expect(captured).toContain("skills/s/a\uFFFDb.md");

    const nameSkips = collected.skipped.filter(isNameSkip);
    expect(nameSkips).toEqual(
      expect.arrayContaining([
        { path: "memory/a\uFFFDb.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
        { path: "skills/s/a\uFFFDb.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
        { path: "workshop-skills/w/a\uFFFDb.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
        { path: "users/a\uFFFDb/USER.md", reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL },
        { path: "skills/a\uFFFDb", reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL },
      ]),
    );

    // Non-md, dir, and symlink in memory/ keep their existing skip reasons
    expect(collected.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "memory/a\uFFFDb.txt",
          reason: "outside_allowlist",
          detail: `Non-markdown item inside memory/${NOT_UTF8_NAME_NOTE}`,
        }),
        expect.objectContaining({
          path: "memory/dir-a\uFFFDb",
          reason: "outside_allowlist",
          detail: "Non-markdown item inside memory/",
        }),
        expect.objectContaining({ path: "memory/link-a\uFFFDb", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL }),
        expect.objectContaining({
          path: "a\uFFFDb",
          reason: "outside_allowlist",
          detail: `Non-allowlisted workspace item (not a standard OpenClaw durable file)${NOT_UTF8_NAME_NOTE}`,
        }),
      ]),
    );
    // Plain file above skill folder stays ignored
    expect(collected.skipped.some((s) => s.path === "skills/plain-a\uFFFDb")).toBe(false);

    assertNoSentinelInBundle(bundle, sentinel);
  });

  itPosix("keeps a\\b.md out and collects real a/b.md in the same skill without duplicate bundle_path", async () => {
    const { home, ws, adapter } = makeWorkspace();
    mkdirSync(join(ws, "skills", "s", "a"), { recursive: true });
    writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    writeFileSync(join(ws, "skills", "s", "a", "b.md"), "real nested file\n");
    writeFileSync(join(ws, "skills", "s", "a\\b.md"), "BACKSLASH-SENTINEL");

    const { collected, bundle } = await roundTrip(adapter, home, ws);
    expect(collected.candidates.map((c) => c.runtime_path)).toContain("skills/s/a/b.md");
    expect(collected.skipped).toEqual(
      expect.arrayContaining([
        { path: "skills/s/a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
      ]),
    );
    assertNoSentinelInBundle(bundle, "BACKSLASH-SENTINEL");
  });

  itPosix("handles backslash and drive-prefix avatars cleanly without duplicate outside_allowlist", async () => {
    // 1. Backslash avatar at root (and with ./ prefix)
    for (const ref of ["a\\b.png", "./a\\b.png"]) {
      const { home, ws, adapter } = makeWorkspace();
      writeFileSync(join(ws, "a\\b.png"), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), `- **Name:** Scout\n- **Avatar:** ${ref}\n`);
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      const matching = collected.skipped.filter((s) => s.path === ref || s.path === "a\\b.png");
      expect(matching).toEqual([
        { path: ref, reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
      ]);
    }
    // 1b. Backslash avatar in assets/ keeps root `assets` outside_allowlist entry
    {
      const { home, ws, adapter } = makeWorkspace();
      mkdirSync(join(ws, "assets"), { recursive: true });
      writeFileSync(join(ws, "assets", "a\\b.png"), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** assets/a\\b.png\n");
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      expect(collected.skipped).toEqual(
        expect.arrayContaining([
          { path: "assets/a\\b.png", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
          expect.objectContaining({ path: "assets", reason: "outside_allowlist" }),
        ]),
      );
    }
    // 1c. Backslash avatar inside skills/ or memory/ produces exactly one name-skip
    {
      const { home, ws, adapter } = makeWorkspace();
      mkdirSync(join(ws, "skills", "s"), { recursive: true });
      writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
      writeFileSync(join(ws, "skills", "s", "a\\b.png"), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** skills/s/a\\b.png\n");
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.skipped.filter((s) => s.path === "skills/s/a\\b.png")).toEqual([
        { path: "skills/s/a\\b.png", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
      ]);
    }
    {
      const { home, ws, adapter } = makeWorkspace();
      mkdirSync(join(ws, "memory"), { recursive: true });
      writeFileSync(join(ws, "memory", "a\\b.md"), "note\n");
      writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** memory/a\\b.md\n");
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.skipped.filter((s) => s.path === "memory/a\\b.md")).toEqual([
        { path: "memory/a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
      ]);
    }
    // 2. Drive-prefix avatar
    {
      const { home, ws, adapter } = makeWorkspace();
      writeFileSync(join(ws, "C:pic.png"), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** C:pic.png\n");
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      const matching = collected.skipped.filter((s) => s.path === "C:pic.png");
      expect(matching).toEqual([
        { path: "C:pic.png", reason: "excluded_by_adapter", detail: DRIVE_NAME_DETAIL },
      ]);
    }
    // 3. Ignored backslash avatar produces exactly one excluded_by_ignore
    for (const ref of ["a\\b.png", "./a\\b.png"]) {
      for (const pattern of ["a/b.png", "a\\b.png"]) {
        const { home, ws, adapter } = makeWorkspace();
        writeFileSync(join(ws, "a\\b.png"), PNG_BYTES);
        writeFileSync(join(ws, "IDENTITY.md"), `- **Name:** Scout\n- **Avatar:** ${ref}\n`);
        writeFileSync(join(ws, ".arboryignore"), `${pattern}\n`);
        const { collected } = await roundTrip(adapter, home, ws);
        const matching = collected.skipped.filter((s) => s.path === ref || s.path === "a\\b.png");
        expect(matching).toEqual([
          { path: ref, reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
        ]);
      }
    }
    // 4. Traversal avatar keeps symlink_escape
    {
      const { home, ws, adapter } = makeWorkspace();
      writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** ../outside.png\n");
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.skipped).toEqual(
        expect.arrayContaining([
          { path: "../outside.png", reason: "symlink_escape", detail: "Unsafe relative avatar path" },
        ]),
      );
    }
  });

  itLinux("handles non-UTF-8 avatars (root, subfolder, inside skills/) and keeps literal U+FFFD avatars", async () => {
    const badAvatar = Buffer.concat([Buffer.from("a"), Buffer.from([0xff]), Buffer.from("b.png")]);

    // 1. Root non-UTF-8 avatar replaces its outside_allowlist entry
    {
      const { home, ws, adapter } = makeWorkspace();
      writeFileSync(Buffer.concat([Buffer.from(ws + "/"), badAvatar]), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), Buffer.concat([B("- **Name:** Scout\n- **Avatar:** "), badAvatar, B("\n")]));
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      expect(collected.skipped.filter((s) => s.path === "a\uFFFDb.png")).toEqual([
        { path: "a\uFFFDb.png", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
      ]);
    }
    // 2. Subfolder non-UTF-8 avatar keeps root `assets` outside_allowlist entry
    {
      const { home, ws, adapter } = makeWorkspace();
      mkdirSync(join(ws, "assets"), { recursive: true });
      writeFileSync(Buffer.concat([Buffer.from(ws + "/assets/"), badAvatar]), PNG_BYTES);
      writeFileSync(
        join(ws, "IDENTITY.md"),
        Buffer.concat([B("- **Name:** Scout\n- **Avatar:** assets/"), badAvatar, B("\n")]),
      );
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      expect(collected.skipped).toEqual(
        expect.arrayContaining([
          { path: "assets/a\uFFFDb.png", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
          expect.objectContaining({ path: "assets", reason: "outside_allowlist" }),
        ]),
      );
    }
    // 3. Non-UTF-8 avatar inside skills/ emits exactly one name-skip entry
    {
      const { home, ws, adapter } = makeWorkspace();
      mkdirSync(join(ws, "skills", "s"), { recursive: true });
      writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
      writeFileSync(Buffer.concat([Buffer.from(ws + "/skills/s/"), badAvatar]), PNG_BYTES);
      writeFileSync(
        join(ws, "IDENTITY.md"),
        Buffer.concat([B("- **Name:** Scout\n- **Avatar:** skills/s/"), badAvatar, B("\n")]),
      );
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      expect(collected.skipped.filter((s) => s.path === "skills/s/a\uFFFDb.png")).toEqual([
        { path: "skills/s/a\uFFFDb.png", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
      ]);
    }
    // 4. Literal U+FFFD avatar that exists is still backed up
    {
      const { home, ws, adapter } = makeWorkspace();
      writeFileSync(join(ws, "a\uFFFDb.png"), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** a\uFFFDb.png\n");
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBe("workspace/a\uFFFDb.png");
      expect(collected.candidates.some((c) => c.slot === "avatar" && c.runtime_path === "a\uFFFDb.png")).toBe(true);
      expect(collected.skipped.some((s) => isNameSkip(s) && s.path === "a\uFFFDb.png")).toBe(false);
    }
    // 5. Non-UTF-8 avatar combined with backslash or drive prefix (root and subfolder)
    {
      const { home, ws, adapter } = makeWorkspace();
      const badBs = Buffer.concat([Buffer.from("a"), Buffer.from([0xff]), Buffer.from("b\\c.png")]);
      writeFileSync(Buffer.concat([Buffer.from(ws + "/"), badBs]), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), Buffer.concat([B("- **Name:** Scout\n- **Avatar:** "), badBs, B("\n")]));
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      expect(collected.skipped.filter((s) => s.path === "a\uFFFDb\\c.png")).toEqual([
        { path: "a\uFFFDb\\c.png", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
      ]);
    }
    {
      const { home, ws, adapter } = makeWorkspace();
      const badDrive = Buffer.concat([Buffer.from("C:"), Buffer.from([0xff]), Buffer.from(".png")]);
      writeFileSync(Buffer.concat([Buffer.from(ws + "/"), badDrive]), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), Buffer.concat([B("- **Name:** Scout\n- **Avatar:** "), badDrive, B("\n")]));
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      expect(collected.skipped.filter((s) => s.path === "C:\uFFFD.png")).toEqual([
        { path: "C:\uFFFD.png", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
      ]);
    }
    {
      const { home, ws, adapter } = makeWorkspace();
      mkdirSync(join(ws, "assets"), { recursive: true });
      const badBs = Buffer.concat([Buffer.from("a"), Buffer.from([0xff]), Buffer.from("b\\c.png")]);
      writeFileSync(Buffer.concat([Buffer.from(ws + "/assets/"), badBs]), PNG_BYTES);
      writeFileSync(
        join(ws, "IDENTITY.md"),
        Buffer.concat([B("- **Name:** Scout\n- **Avatar:** assets/"), badBs, B("\n")]),
      );
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.agent.avatar_path).toBeNull();
      expect(collected.skipped).toEqual(
        expect.arrayContaining([
          { path: "assets/a\uFFFDb\\c.png", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
          expect.objectContaining({ path: "assets", reason: "outside_allowlist" }),
        ]),
      );
    }
    // 6. Traversal with non-UTF-8 keeps symlink_escape and never walks `..`
    for (const ref of ["../x\uFFFD.png", "../x\uFFFD\\c.png"]) {
      const { home, ws, adapter } = makeWorkspace();
      writeFileSync(join(ws, "IDENTITY.md"), `- **Name:** Scout\n- **Avatar:** ${ref}\n`);
      const { collected } = await roundTrip(adapter, home, ws);
      expect(collected.skipped).toEqual(
        expect.arrayContaining([
          { path: ref, reason: "symlink_escape", detail: "Unsafe relative avatar path" },
        ]),
      );
    }
  });

  itLinux("untrusted non-UTF-8 files still quarantine copies and hard links (sidecar, SQLite, dual raw names, workshop-skills)", async () => {
    const { home, stateDir, ws, agentDir, adapter } = makeWorkspace(true);
    const badText1 = "poisoned non-utf8 text ONE\n";
    const badText2 = "poisoned non-utf8 text TWO\n";
    const badWkText = "poisoned workshop non-utf8 text\n";
    const cleanUnlistedText = "unlisted non-utf8 text must stay trusted\n";

    mkdirSync(join(ws, "memory"), { recursive: true });
    const raw1 = Buffer.concat([Buffer.from(ws + "/memory/a"), Buffer.from([0xff]), Buffer.from("b.md")]);
    const raw2 = Buffer.concat([Buffer.from(ws + "/memory/a"), Buffer.from([0xfe]), Buffer.from("b.md")]);
    const rawUnlisted = Buffer.concat([Buffer.from(ws + "/memory/u"), Buffer.from([0xff]), Buffer.from("n.md")]);
    writeFileSync(raw1, badText1);
    writeFileSync(raw2, badText2);
    writeFileSync(rawUnlisted, cleanUnlistedText);

    mkdirSync(join(agentDir, "workshop-skills", "w"), { recursive: true });
    writeFileSync(join(agentDir, "workshop-skills", "w", "SKILL.md"), "---\nname: w\n---\n");
    const rawWk = Buffer.concat([
      Buffer.from(agentDir + "/workshop-skills/w/a"),
      Buffer.from([0xff]),
      Buffer.from("b.md"),
    ]);
    writeFileSync(rawWk, badWkText);

    mkdirSync(join(ws, "skills", "s"), { recursive: true });
    writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    writeFileSync(join(ws, "skills", "s", "copy1.md"), badText1);
    writeFileSync(join(ws, "skills", "s", "copy2.md"), badText2);
    writeFileSync(join(ws, "skills", "s", "copy-wk.md"), badWkText);
    writeFileSync(join(ws, "skills", "s", "copy-unlisted.md"), cleanUnlistedText);
    linkSync(raw1, join(ws, "skills", "s", "hardlink.md"));

    // Avatar copy of poisoned text
    writeFileSync(join(ws, "avatar.bin"), badText1);
    writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** avatar.bin\n");

    // 1. Sidecar listing decoded names
    writeFileSync(
      join(ws, ".arbory-quarantine.json"),
      JSON.stringify(["memory/a\uFFFDb.md", "workshop-skills/w/a\uFFFDb.md"]),
    );
    const [agent] = await adapter.discover();
    const viaSidecar = await adapter.collect(agent!, { verifiedProvenance: true });
    expect(viaSidecar.candidates.find((c) => c.runtime_path === "skills/s/copy1.md")?.trust_state).toBe("quarantined");
    expect(viaSidecar.candidates.find((c) => c.runtime_path === "skills/s/copy2.md")?.trust_state).toBe("quarantined");
    expect(viaSidecar.candidates.find((c) => c.runtime_path === "skills/s/copy-wk.md")?.trust_state).toBe("quarantined");
    expect(viaSidecar.candidates.find((c) => c.runtime_path === "skills/s/hardlink.md")?.trust_state).toBe("quarantined");
    expect(viaSidecar.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
    expect(viaSidecar.candidates.find((c) => c.runtime_path === "skills/s/copy-unlisted.md")?.trust_state).toBe("trusted");

    // 2. SQLite plugin_state_entries record (no sidecar)
    rmSync(join(ws, ".arbory-quarantine.json"));
    mkdirSync(join(stateDir, "state"), { recursive: true });
    const canonicalWs = realpathSync(ws);
    const wsKey = sha256Hex(canonicalWs);
    const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
    try {
      db.exec(`
        CREATE TABLE plugin_state_entries (
          plugin_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          entry_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          PRIMARY KEY (plugin_id, namespace, entry_key)
        );
      `);
      db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json) VALUES (?, ?, ?, ?)",
      ).run(
        "core:memory-artifact-provenance",
        "workspace-files",
        `${wsKey}:${sha256Hex("memory/a\uFFFDb.md")}`,
        JSON.stringify({
          version: 1,
          workspaceKey: wsKey,
          relativePath: "memory/a\uFFFDb.md",
          originClass: "untrusted",
          observedAt: 1765353600000,
        }),
      );
    } finally {
      db.close();
    }

    const viaSqlite = await adapter.collect(agent!);
    expect(viaSqlite.candidates.find((c) => c.runtime_path === "skills/s/copy1.md")?.trust_state).toBe("quarantined");
    expect(viaSqlite.candidates.find((c) => c.runtime_path === "skills/s/copy2.md")?.trust_state).toBe("quarantined");
    expect(viaSqlite.candidates.find((c) => c.runtime_path === "skills/s/hardlink.md")?.trust_state).toBe("quarantined");
    expect(viaSqlite.candidates.find((c) => c.slot === "avatar")?.trust_state).toBe("quarantined");
    expect(viaSqlite.candidates.find((c) => c.runtime_path === "skills/s/copy-unlisted.md")?.trust_state).toBe("trusted");
  });

  itLinux("caches directory listings per collect() call so many U+FFFD listed names do not re-read folders, and sees new files on the next call", async () => {
    const rawFs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

    // (a) 300 valid names containing literal U+FFFD, all listed as untrusted:
    // directory reads must stay constant (1 root + 1 memory for walk, not 2*300).
    {
      const { ws, adapter } = makeWorkspace();
      mkdirSync(join(ws, "memory"), { recursive: true });
      const listed: string[] = [];
      for (let i = 0; i < 300; i++) {
        const rel = `memory/n${i}\uFFFD.md`;
        writeFileSync(join(ws, rel), `content ${i}\n`);
        listed.push(rel);
      }
      writeFileSync(join(ws, ".arbory-quarantine.json"), JSON.stringify(listed));
      const [agent] = await adapter.discover();

      const original = rawFs.readdirSync;
      let calls = 0;
      let entries = 0;
      rawFs.readdirSync = ((...args: Parameters<typeof rawFs.readdirSync>) => {
        const result = original(...args);
        calls++;
        entries += result.length;
        return result;
      }) as typeof rawFs.readdirSync;
      syncBuiltinESMExports();
      try {
        const collected = await adapter.collect(agent!);
        const memories = collected.candidates.filter((c) => c.slot === "memory_daily");
        expect(memories).toHaveLength(300);
        expect(memories.every((c) => c.trust_state === "quarantined")).toBe(true);
        // 1 root + 1 memory (normal walk) + 1 root + 1 memory (cached non-UTF-8 lookup)
        expect(calls).toBeLessThanOrEqual(4);
        expect(entries).toBeLessThanOrEqual(2 * (300 + 10));
      } finally {
        rawFs.readdirSync = original;
        syncBuiltinESMExports();
      }
    }

    // (b) Two collect() calls on the same adapter object: a non-UTF-8 untrusted file
    // added between calls must take effect on the second call (no stale cache).
    {
      const { ws, adapter } = makeWorkspace();
      mkdirSync(join(ws, "memory"), { recursive: true });
      mkdirSync(join(ws, "skills", "s"), { recursive: true });
      writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
      const injectedText = "added between collect calls\n";
      writeFileSync(join(ws, "skills", "s", "copy.md"), injectedText);
      writeFileSync(join(ws, ".arbory-quarantine.json"), JSON.stringify(["memory/late\uFFFD.md"]));

      const [agent] = await adapter.discover();
      const first = await adapter.collect(agent!, { verifiedProvenance: true });
      expect(first.candidates.find((c) => c.runtime_path === "skills/s/copy.md")?.trust_state).toBe("trusted");

      // Add the raw non-UTF-8 file matching the listed name after the first collect().
      const rawLate = Buffer.concat([Buffer.from(ws + "/memory/late"), Buffer.from([0xff]), Buffer.from(".md")]);
      writeFileSync(rawLate, injectedText);

      const second = await adapter.collect(agent!, { verifiedProvenance: true });
      expect(second.candidates.find((c) => c.runtime_path === "skills/s/copy.md")?.trust_state).toBe("quarantined");
    }
  });

  itLinux("finds an untrusted non-UTF-8 file through a link that leads back to the workspace root", async () => {
    const { ws, adapter } = makeWorkspace();
    const text = "poisoned text behind a link\n";
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(join(ws, "memory", "note.md"), text);
    symlinkSync(ws, Buffer.concat([Buffer.from(ws + "/l"), Buffer.from([0xff])]));
    mkdirSync(join(ws, "skills", "s"), { recursive: true });
    writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    writeFileSync(join(ws, "skills", "s", "copy.md"), text);
    writeFileSync(join(ws, ".arbory-quarantine.json"), JSON.stringify(["l\uFFFD/memory/note.md"]));

    const [agent] = await adapter.discover();
    const collected = await adapter.collect(agent!);
    expect(collected.candidates.find((c) => c.runtime_path === "skills/s/copy.md")?.trust_state).toBe("quarantined");
  });

  itLinux("does not merge two distinct non-UTF-8 files that decode to the same U+FFFD name", async () => {
    const { home, ws, adapter } = makeWorkspace();
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(Buffer.concat([Buffer.from(ws + "/memory/"), Buffer.from([0x61, 0xff]), B(".md")]), "one");
    writeFileSync(Buffer.concat([Buffer.from(ws + "/memory/"), Buffer.from([0x61, 0xfe]), B(".md")]), "two");
    const { collected } = await roundTrip(adapter, home, ws);
    const matching = collected.skipped.filter(
      (s) => isNameSkip(s) && s.path === "memory/a\uFFFD.md",
    );
    expect(matching).toHaveLength(2);
  });

  itPosix("honors .arboryignore and hard-blocks secret names before name skip, and keeps symlink handling", async () => {
    const { home, ws, adapter } = makeWorkspace();
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(join(ws, "memory", "ignored\\a.md"), "ignored");
    writeFileSync(join(ws, "memory", "secret\\a.key"), "key");
    symlinkSync("good.md", join(ws, "memory", "link\\a.md"));
    writeFileSync(join(ws, "memory", "good.md"), "ok\n");
    writeFileSync(join(ws, ".arboryignore"), "memory/ignored/a.md\nusers/ignored/u/USER.md\n");

    mkdirSync(join(ws, "users", "ignored\\u"), { recursive: true });
    writeFileSync(join(ws, "users", "ignored\\u", "USER.md"), "ignored user");

    mkdirSync(join(ws, "skills", "s"), { recursive: true });
    writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    symlinkSync("SKILL.md", join(ws, "skills", "s", "link\\b.md"));
    writeFileSync(join(ws, "skills", "s", "a\\.env"), "SECRET=1");

    const { collected } = await roundTrip(adapter, home, ws);

    expect(collected.skipped).toEqual(
      expect.arrayContaining([
        { path: "memory/ignored\\a.md", reason: "excluded_by_ignore", detail: "Matched .arboryignore" },
        { path: "memory/secret\\a.key", reason: "excluded_by_adapter", detail: "private key material" },
        expect.objectContaining({ path: "memory/link\\a.md", reason: "symlink_escape" }),
        expect.objectContaining({ path: "skills/s/link\\b.md", reason: "symlink_escape" }),
        { path: "skills/s/a\\.env", reason: "excluded_by_adapter", detail: "environment secret file (.env)" },
      ]),
    );
    expect(collected.skipped.some((s) => s.path === "users/ignored\\u/USER.md")).toBe(false);
  });

  itPosix("untrusted left-out memory file still marks a skill copy of its text as quarantined", async () => {
    const { home, ws, adapter } = makeWorkspace();
    const sharedText = "poisoned prompt injection copied into skill\n";
    mkdirSync(join(ws, "memory"), { recursive: true });
    writeFileSync(join(ws, "memory", "bad\\note.md"), sharedText);
    mkdirSync(join(ws, "skills", "s"), { recursive: true });
    writeFileSync(join(ws, "skills", "s", "SKILL.md"), "---\nname: s\n---\n");
    writeFileSync(join(ws, "skills", "s", "copy.md"), sharedText);
    writeFileSync(join(ws, ".arbory-quarantine.json"), JSON.stringify(["memory/bad\\note.md"]));

    const [agent] = await adapter.discover();
    const collected = await adapter.collect(agent!);
    expect(collected.skipped).toEqual(
      expect.arrayContaining([
        { path: "memory/bad\\note.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
      ]),
    );
    const copy = collected.candidates.find((c) => c.runtime_path === "skills/s/copy.md");
    expect(copy?.trust_state).toBe("quarantined");
  });

  it("compareCopies and diffBundles mark backslash-renamed legacy path as left out, not deleted", async () => {
    const uid = "01940000-0000-7000-8000-0000000000cc";
    const before = buildBundle({
      agent_uid: uid,
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: [
          {
            bundle_path: "workspace/skills/s/a/b.md",
            runtime_path: "skills/s/a/b.md",
            slot: "skill",
            bytes: Buffer.from("legacy\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "s",
          },
          {
            bundle_path: "workspace/skills/s/a/b.md/child.md",
            runtime_path: "skills/s/a/b.md/child.md",
            slot: "skill",
            bytes: Buffer.from("real deleted child under file name\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "s",
          },
          {
            bundle_path: "workspace/skills/f/g/SKILL.md",
            runtime_path: "skills/f/g/SKILL.md",
            slot: "skill",
            bytes: Buffer.from("legacy folder\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "g",
          },
          {
            bundle_path: "workspace/skills/k/SKILL.md",
            runtime_path: "skills/k/SKILL.md",
            slot: "skill",
            bytes: Buffer.from("real deleted child under trailing-backslash folder\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "k",
          },
          {
            bundle_path: "workspace/skills/t/x",
            runtime_path: "skills/t/x",
            slot: "skill",
            bytes: Buffer.from("trailing exact\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "t",
          },
          {
            bundle_path: "workspace/skills/t/x/child.md",
            runtime_path: "skills/t/x/child.md",
            slot: "skill",
            bytes: Buffer.from("real deleted child\n"),
            executable: false,
            trust_state: "trusted",
            skill_name: "t",
          },
          {
            bundle_path: "workspace/memory/gone.md",
            runtime_path: "memory/gone.md",
            slot: "memory_daily",
            bytes: Buffer.from("deleted\n"),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    const after = buildBundle({
      agent_uid: uid,
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main" },
        agent: { name: "main", display_name: "Main" },
        candidates: [],
        skipped: [
          { path: "skills/s/a\\b.md", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
          { path: "skills/f\\g", reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL },
          { path: "skills/k\\", reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL },
          { path: "skills/t/x\\", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL },
        ],
        unrestorable: [],
      },
    });

    const cmp = await compareCopies(before, after);
    expect(cmp.changes.find((c) => c.bundle_path === "workspace/skills/s/a/b.md")?.action).toBe("check_by_hand");
    expect(cmp.changes.find((c) => c.bundle_path === "workspace/skills/s/a/b.md/child.md")?.action).toBe("delete");
    expect(cmp.changes.find((c) => c.bundle_path === "workspace/skills/f/g/SKILL.md")?.action).toBe("check_by_hand");
    expect(cmp.changes.find((c) => c.bundle_path === "workspace/skills/k/SKILL.md")?.action).toBe("delete");
    expect(cmp.changes.find((c) => c.bundle_path === "workspace/skills/t/x")?.action).toBe("check_by_hand");
    expect(cmp.changes.find((c) => c.bundle_path === "workspace/skills/t/x/child.md")?.action).toBe("delete");
    expect(cmp.changes.find((c) => c.bundle_path === "workspace/memory/gone.md")?.action).toBe("delete");

    const diff = diffBundles(before, after);
    expect(diff.removed).toBe(7);
    expect(diff.entries.find((e) => e.bundle_path === "workspace/skills/s/a/b.md")?.left_out).toEqual({
      path: "skills/s/a\\b.md",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_NAME_DETAIL,
    });
    expect(diff.entries.find((e) => e.bundle_path === "workspace/skills/s/a/b.md/child.md")).not.toHaveProperty("left_out");
    expect(diff.entries.find((e) => e.bundle_path === "workspace/skills/f/g/SKILL.md")?.left_out).toEqual({
      path: "skills/f\\g",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_FOLDER_DETAIL,
    });
    expect(diff.entries.find((e) => e.bundle_path === "workspace/skills/k/SKILL.md")).not.toHaveProperty("left_out");
    expect(diff.entries.find((e) => e.bundle_path === "workspace/skills/t/x")?.left_out).toEqual({
      path: "skills/t/x\\",
      reason: "excluded_by_adapter",
      detail: BACKSLASH_NAME_DETAIL,
    });
    expect(diff.entries.find((e) => e.bundle_path === "workspace/skills/t/x/child.md")).not.toHaveProperty("left_out");
    expect(diff.entries.find((e) => e.bundle_path === "workspace/memory/gone.md")).not.toHaveProperty("left_out");
  });

  it("a file left out for its name does not hide a deleted folder that shows the same name", async () => {
    const make = (withFolder: boolean) =>
      buildBundle({
        agent_uid: "01940000-0000-7000-8000-0000000000ee",
        actor: { kind: "cli" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "main" },
          agent: { name: "main", display_name: "Main" },
          candidates: (withFolder ? ["skills/s/a\uFFFDb.md/child.md", "skills/d\uFFFD/SKILL.md"] : []).map((path) => ({
            bundle_path: `workspace/${path}`,
            runtime_path: path,
            slot: "skill" as const,
            bytes: Buffer.from("made-up text\n"),
            executable: false,
            trust_state: "trusted" as const,
            skill_name: "s",
          })),
          skipped: [
            { path: "skills/s/a\uFFFDb.md", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL },
            { path: "skills/d\uFFFD", reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL },
          ],
          unrestorable: [],
        },
      });
    const before = make(true);
    const after = make(false);
    const fileChild = "workspace/skills/s/a\uFFFDb.md/child.md";
    const folderChild = "workspace/skills/d\uFFFD/SKILL.md";

    const cmp = await compareCopies(before, after);
    expect(cmp.changes.find((c) => c.bundle_path === fileChild)?.action).toBe("delete");
    expect(cmp.changes.find((c) => c.bundle_path === folderChild)?.action).toBe("check_by_hand");

    const diff = diffBundles(before, after);
    expect(diff.entries.find((e) => e.bundle_path === fileChild)).not.toHaveProperty("left_out");
    expect(diff.entries.find((e) => e.bundle_path === folderChild)?.left_out?.path).toBe("skills/d\uFFFD");
  });

  itLinux("a non-UTF-8 symlink does not hide a deleted valid folder with the same decoded name, while a valid symlink still does", async () => {
    // (a) Raw non-UTF-8 link beside valid folder: delete the folder -> compareCopies says delete, diff has no left_out
    {
      const { ws, adapter } = makeWorkspace();
      const skillDir = join(ws, "skills", "s");
      mkdirSync(join(skillDir, "a\uFFFDb.md"), { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), "---\nname: s\n---\n");
      writeFileSync(join(skillDir, "target.md"), "target text\n");
      writeFileSync(join(skillDir, "a\uFFFDb.md", "child.md"), "real child text\n");
      const rawLink = Buffer.concat([Buffer.from(skillDir + "/a"), Buffer.from([0xff]), Buffer.from("b.md")]);
      symlinkSync("target.md", rawLink);

      const [agent] = await adapter.discover();
      const colBefore = await adapter.collect(agent!);
      expect(colBefore.skipped).toEqual(
        expect.arrayContaining([
          { path: "skills/s/a\uFFFDb.md", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL },
        ]),
      );
      expect(
        isNameSkip({ path: "skills/s/a\uFFFDb.md", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL }),
      ).toBe(false);
      const before = buildBundle({
        agent_uid: agent!.agent_uid,
        actor: { kind: "cli" },
        collection: colBefore,
      });

      rmSync(join(skillDir, "a\uFFFDb.md"), { recursive: true, force: true });
      const colAfter = await adapter.collect(agent!);
      const after = buildBundle({
        agent_uid: agent!.agent_uid,
        actor: { kind: "cli" },
        collection: colAfter,
      });

      const childPath = "workspace/skills/s/a\uFFFDb.md/child.md";
      const cmp = await compareCopies(before, after);
      expect(cmp.changes.find((c) => c.bundle_path === childPath)?.action).toBe("delete");
      const diff = diffBundles(before, after);
      expect(diff.entries.find((e) => e.bundle_path === childPath)).not.toHaveProperty("left_out");
    }

    // (b) Valid folder replaced by a valid symlink with the same name: still check_by_hand for its children
    {
      const { ws, adapter } = makeWorkspace();
      const skillDir = join(ws, "skills", "s");
      mkdirSync(join(skillDir, "sub"), { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), "---\nname: s\n---\n");
      writeFileSync(join(skillDir, "sub", "child.md"), "child text\n");

      const [agent] = await adapter.discover();
      const before = buildBundle({
        agent_uid: agent!.agent_uid,
        actor: { kind: "cli" },
        collection: await adapter.collect(agent!),
      });

      rmSync(join(skillDir, "sub"), { recursive: true, force: true });
      symlinkSync("SKILL.md", join(skillDir, "sub"));
      const after = buildBundle({
        agent_uid: agent!.agent_uid,
        actor: { kind: "cli" },
        collection: await adapter.collect(agent!),
      });

      const childPath = "workspace/skills/s/sub/child.md";
      const cmp = await compareCopies(before, after);
      expect(cmp.changes.find((c) => c.bundle_path === childPath)?.action).toBe("check_by_hand");
    }
  });

  itLinux("non-UTF-8 raw files and links (hard-blocked in skill, root item beside avatar folder) do not hide deleted valid folders, while raw directories still do", async () => {
    const cases: Array<{ entryKind: "file" | "link"; area: "skill-hard-block" | "avatar-hard-block" | "root-avatar-folder" }> = [
      { entryKind: "file", area: "skill-hard-block" },
      { entryKind: "link", area: "skill-hard-block" },
      { entryKind: "file", area: "avatar-hard-block" },
      { entryKind: "link", area: "avatar-hard-block" },
      { entryKind: "file", area: "root-avatar-folder" },
      { entryKind: "link", area: "root-avatar-folder" },
    ];
    for (const { entryKind, area } of cases) {
      const { ws, adapter } = makeWorkspace();
      let validFolder: string;
      let childBundlePath: string;
      let expectedSkipPath: string;

      if (area !== "root-avatar-folder") {
        if (area === "avatar-hard-block") {
          writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** skills/s/a\uFFFDb.key\n");
        }
        const skillDir = join(ws, "skills", "s");
        validFolder = join(skillDir, "a\uFFFDb.key");
        mkdirSync(validFolder, { recursive: true });
        writeFileSync(join(skillDir, "SKILL.md"), "---\nname: s\n---\n");
        writeFileSync(join(skillDir, "target.md"), "target\n");
        writeFileSync(join(validFolder, "child.md"), "real child\n");
        const rawEntry = Buffer.concat([Buffer.from(skillDir + "/a"), Buffer.from([0xff]), Buffer.from("b.key")]);
        if (entryKind === "file") writeFileSync(rawEntry, "key");
        else symlinkSync("target.md", rawEntry);
        childBundlePath = "workspace/skills/s/a\uFFFDb.key/child.md";
        expectedSkipPath = "skills/s/a\uFFFDb.key";
      } else {
        validFolder = join(ws, "a\uFFFDb");
        mkdirSync(validFolder, { recursive: true });
        writeFileSync(join(validFolder, "image.png"), PNG_BYTES);
        writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** a\uFFFDb/image.png\n");
        writeFileSync(join(ws, "target.txt"), "target\n");
        const rawEntry = Buffer.concat([Buffer.from(ws + "/a"), Buffer.from([0xff]), Buffer.from("b")]);
        if (entryKind === "file") writeFileSync(rawEntry, "root file");
        else symlinkSync("target.txt", rawEntry);
        childBundlePath = "workspace/a\uFFFDb/image.png";
        expectedSkipPath = "a\uFFFDb";
      }

      const [agent] = await adapter.discover();
      const colBefore = await adapter.collect(agent!);
      const before = buildBundle({ agent_uid: agent!.agent_uid, actor: { kind: "cli" }, collection: colBefore });
      rmSync(validFolder, { recursive: true, force: true });
      const colAfter = await adapter.collect(agent!);
      const skips = colAfter.skipped.filter((s) => s.path === expectedSkipPath);
      expect(skips.length).toBeGreaterThan(0);
      expect(skips.every((s) => s.detail?.endsWith(NOT_UTF8_NAME_NOTE))).toBe(true);
      expect(skips.some(isNameSkip)).toBe(false);
      const after = buildBundle({
        agent_uid: agent!.agent_uid,
        actor: { kind: "cli" },
        collection: colAfter,
      });

      const cmp = await compareCopies(before, after);
      expect(cmp.changes.find((c) => c.bundle_path === childBundlePath)?.action).toBe("delete");
      const diff = diffBundles(before, after);
      expect(diff.entries.find((e) => e.bundle_path === childBundlePath)).not.toHaveProperty("left_out");
    }

    // Raw non-UTF-8 DIRECTORY still covers children with the same shown path (safe answer)
    {
      const { ws, adapter } = makeWorkspace();
      const validFolder = join(ws, "a\uFFFDb");
      mkdirSync(validFolder, { recursive: true });
      writeFileSync(join(validFolder, "image.png"), PNG_BYTES);
      writeFileSync(join(ws, "IDENTITY.md"), "- **Name:** Scout\n- **Avatar:** a\uFFFDb/image.png\n");
      const rawDir = Buffer.concat([Buffer.from(ws + "/a"), Buffer.from([0xff]), Buffer.from("b")]);
      mkdirSync(rawDir, { recursive: true });

      const [agent] = await adapter.discover();
      const colBefore = await adapter.collect(agent!);
      const before = buildBundle({ agent_uid: agent!.agent_uid, actor: { kind: "cli" }, collection: colBefore });
      rmSync(validFolder, { recursive: true, force: true });
      const colAfter = await adapter.collect(agent!);
      const dirSkip = colAfter.skipped.find((s) => s.path === "a\uFFFDb");
      expect(dirSkip).toBeDefined();
      expect(dirSkip!.detail?.endsWith(NOT_UTF8_NAME_NOTE)).toBe(false);
      const after = buildBundle({
        agent_uid: agent!.agent_uid,
        actor: { kind: "cli" },
        collection: colAfter,
      });

      const cmp = await compareCopies(before, after);
      expect(cmp.changes.find((c) => c.bundle_path === "workspace/a\uFFFDb/image.png")?.action).toBe("check_by_hand");
    }
  });

  it("uses shared untrusted (quarantined) file(s) wording for memory, skill, and avatar slots", async () => {
    const cases: Array<[FileSlot, string, string]> = [
      ["memory_daily", "workspace/memory/note.md", "memory/note.md"],
      ["skill", "workspace/skills/s/copy.md", "skills/s/copy.md"],
      ["avatar", "workspace/avatar.png", "avatar.png"],
    ];
    for (const [slot, bundlePath, runtimePath] of cases) {
      const home = makeTmp();
      const adapter = new OpenClawAdapter({ homeDir: home, env: {} });
      const bundle = buildBundle({
        agent_uid: "01940000-0000-7000-8000-0000000000dd",
        actor: { kind: "cli" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "main" },
          agent: { name: "main", display_name: "Main" },
          candidates: [
            {
              bundle_path: bundlePath,
              runtime_path: runtimePath,
              slot,
              bytes: slot === "avatar" ? PNG_BYTES : Buffer.from("content\n"),
              executable: false,
              trust_state: "quarantined",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });
      const expected = quarantinedFilesRefusalMessage("restore", [bundlePath]);
      expect(expected).toContain("untrusted (quarantined) file(s)");
      expect(expected).toContain(bundlePath);
      expect(expected).toContain("--allow-quarantined");
      expect(expected).not.toContain("quarantined memory file");

      const check = verifyBundlePayload(bundle);
      expect(check.warnings.some((w) => w.includes(`Quarantined file in bundle (${bundlePath})`))).toBe(true);
      expect(check.warnings.some((w) => w.includes("Quarantined memory file in bundle"))).toBe(false);

      await expect(adapter.restore(bundle, { target_dir: join(home, "r") })).rejects.toThrow(expected);
      const move = await listOpenClawMove(bundle);
      expect(move.refused).toBe(expected);
    }
  });
});
