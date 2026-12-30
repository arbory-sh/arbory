import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentIdentityRegistry,
  assertPathInsideRoot,
  BUNDLE_MANIFEST_FILENAME,
  buildBundle,
  decodeBundleZip,
  diffBundles,
  encodeBundleZip,
  LocalSnapshotStore,
  MAX_BUNDLE_ZIP_BYTES,
  MAX_BUNDLE_ZIP_ENTRIES,
  parseManifest,
  readBundleDirectory,
  serializeManifest,
  verifyBundlePayload,
  writeBundleDirectory,
  type CollectionResult,
} from "./index.js";

const tmpDirs: string[] = [];
/** The real path: on macOS the temporary folder is `/var/...`, a link to `/private/var/...`. */
function makeTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-core-test-")));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function mockGenericCollection(text = "Be helpful and concise."): CollectionResult {
  const enc = new TextEncoder();
  return {
    source: { runtime: "generic", runtime_agent_id: "helper-bot", host_name: "test-host" },
    agent: { name: "helper-bot", display_name: "Helper Bot" },
    candidates: [
      {
        bundle_path: "workspace/AGENTS.md",
        runtime_path: "AGENTS.md",
        slot: "instructions",
        bytes: enc.encode(text),
        executable: false,
        mime_type: "text/markdown",
        trust_state: "trusted",
      },
    ],
    skipped: [],
    unrestorable: [],
  };
}

describe("Arbory Core — Bundle v0.1, UID Registry, Store, Diff & Purge", () => {
  it("builds, verifies, detects tampering, and round-trips via directory and ZIP", () => {
    const dir = makeTmp();
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000001",
      actor: { kind: "cli" },
      collection: mockGenericCollection(),
    });

    expect(verifyBundlePayload(bundle).valid).toBe(true);

    // Directory round-trip
    const outDir = join(dir, "bundle-dir");
    writeBundleDirectory(bundle, outDir);
    const fromDir = readBundleDirectory(outDir);
    expect(verifyBundlePayload(fromDir).valid).toBe(true);
    expect(fromDir.manifest.agent.display_name).toBe("Helper Bot");

    // Tamper detection
    writeFileSync(join(outDir, "files", "workspace", "AGENTS.md"), "TAMPERED!");
    const tampered = readBundleDirectory(outDir);
    const check = verifyBundlePayload(tampered);
    expect(check.valid).toBe(false);
    expect(check.errors.some((e) => e.includes("SHA-256 mismatch"))).toBe(true);

    // ZIP round-trip
    const zipBytes = encodeBundleZip(bundle);
    const fromZip = decodeBundleZip(zipBytes);
    expect(verifyBundlePayload(fromZip).valid).toBe(true);
    expect(fromZip.manifest.snapshot_id).toBe(bundle.manifest.snapshot_id);
  });

  it("maintains stable agent_uid across rename/move and mints a fresh UID on clone", () => {
    const dir = makeTmp();
    const reg = new AgentIdentityRegistry(join(dir, "identities.json"));
    const wsA = join(dir, "ws-a");
    const wsB = join(dir, "ws-b");

    const rec1 = reg.resolveOrCreate({ runtime: "openclaw", runtime_agent_id: "main", workspace_path: wsA });
    // Rename agentId at same workspace -> preserves UID
    const rec2 = reg.resolveOrCreate({ runtime: "openclaw", runtime_agent_id: "ops", workspace_path: wsA });
    expect(rec2.agent_uid).toBe(rec1.agent_uid);

    // Second workspace with same default "main" ID -> distinct UID (no collision!)
    const rec3 = reg.resolveOrCreate({ runtime: "openclaw", runtime_agent_id: "main", workspace_path: wsB });
    expect(rec3.agent_uid).not.toBe(rec1.agent_uid);

    // Explicit clone mints a brand-new UID
    const cloned = reg.cloneIdentity({ runtime: "openclaw", runtime_agent_id: "ops-clone", workspace_path: join(dir, "ws-c") });
    expect(cloned.agent_uid).not.toBe(rec1.agent_uid);
  });

  it("commits snapshots, computes unified diffs, and hard-purges unreferenced blobs", () => {
    const dir = makeTmp();
    const store = new LocalSnapshotStore(join(dir, "store"));
    const uid = "01940000-0000-7000-8000-000000000002";

    const b1 = buildBundle({
      agent_uid: uid,
      created_at: "2026-12-16T01:00:00.000Z",
      actor: { kind: "cli" },
      collection: mockGenericCollection("Rule 1: Always cite sources."),
    });
    const b2 = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: b1.manifest.snapshot_id,
      created_at: "2026-12-16T02:00:00.000Z",
      actor: { kind: "cli" },
      collection: mockGenericCollection("Rule 1: Always cite sources.\nRule 2: Keep backups offline."),
    });

    store.commit(b1);
    store.commit(b2);

    const history = store.listSnapshots(uid);
    expect(history).toHaveLength(2);
    expect(history[0]!.snapshot_id).toBe(b2.manifest.snapshot_id);

    const diff = diffBundles(store.loadBundle(uid, b1.manifest.snapshot_id), store.loadBundle(uid, b2.manifest.snapshot_id));
    expect(diff.modified).toBe(1);
    expect(diff.entries[0]!.unified_diff).toContain("+Rule 2: Keep backups offline.");

    // Purge snapshot 1 -> blob 1 is unreferenced and GC'd, snapshot 2 remains loadable
    const purge1 = store.purge(uid, b1.manifest.snapshot_id);
    expect(purge1.purged_snapshots).toEqual([b1.manifest.snapshot_id]);
    expect(purge1.purged_blobs).toBe(1);
    expect(purge1.guidance).toContain("rotate");
    expect(verifyBundlePayload(store.loadBundle(uid, b2.manifest.snapshot_id)).valid).toBe(true);

    // Purge remaining agent snapshots -> blob 2 also GC'd
    const purgeAll = store.purge(uid);
    expect(purgeAll.purged_blobs).toBe(1);
    expect(store.listSnapshots(uid)).toHaveLength(0);
  });

  it("rejects unsafe and path-traversal entries inside ZIP archives", () => {
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000003",
      actor: { kind: "cli" },
      collection: mockGenericCollection(),
    });
    const manifestBytes = new TextEncoder().encode(serializeManifest(bundle.manifest));
    const payload = new TextEncoder().encode("evil");

    const unsafeEntries = [
      "../evil.txt",
      "files/../evil.txt",
      "/etc/passwd",
      "files//etc/passwd",
      "files/sub\\evil.txt",
      "../evil-dir/",
    ];

    for (const badPath of unsafeEntries) {
      const zipBytes = zipSync({
        [BUNDLE_MANIFEST_FILENAME]: manifestBytes,
        [badPath]: payload,
      });
      expect(() => decodeBundleZip(zipBytes), `Expected rejection for ${badPath}`).toThrow();
    }
  });

  it("preserves preferred agent_uid when a workspace moves or restores to a new directory", () => {
    const dir = makeTmp();
    const reg = new AgentIdentityRegistry(join(dir, "identities.json"));
    const wsOriginal = join(dir, "ws-original");
    const wsMoved = join(dir, "ws-moved");

    const initial = reg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "main",
      workspace_path: wsOriginal,
    });

    // Restore/move to new directory while supplying preferred_uid
    const moved = reg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "main-restored",
      workspace_path: wsMoved,
      preferred_uid: initial.agent_uid,
    });
    expect(moved.agent_uid).toBe(initial.agent_uid);
    expect(moved.canonical_workspace).toBe(wsMoved);
    expect(moved.runtime_agent_id).toBe("main-restored");

    // Subsequent discovery at the new workspace without preferred_uid resolves the same UID
    const rediscovered = reg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "main-restored",
      workspace_path: wsMoved,
    });
    expect(rediscovered.agent_uid).toBe(initial.agent_uid);
    expect(reg.list()).toHaveLength(1);
  });

  it("validates generated manifest required fields and types against arbory-bundle-v0.1.schema.json", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const schemaPath = join(here, "..", "spec", "arbory-bundle-v0.1.schema.json");
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      required: string[];
      properties: Record<
        string,
        {
          const?: string;
          enum?: string[];
          type?: string;
          minLength?: number;
          required?: string[];
          properties?: Record<string, { enum?: string[]; type?: string; minLength?: number; pattern?: string; minimum?: number }>;
          items?: {
            required?: string[];
            properties?: Record<string, { enum?: string[]; type?: string; minLength?: number; pattern?: string; minimum?: number }>;
          };
        }
      >;
    };

    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000004",
      actor: { kind: "cli", host_id: "laptop-1", user_id: "casey" },
      collection: mockGenericCollection(),
    });
    const roundTripped = parseManifest(serializeManifest(bundle.manifest));
    const obj = roundTripped as unknown as Record<string, unknown>;

    for (const reqKey of schema.required) {
      expect(obj[reqKey], `Missing required top-level field: ${reqKey}`).toBeDefined();
    }
    expect(roundTripped.format).toBe(schema.properties.format!.const);
    expect(roundTripped.version).toBe(schema.properties.version!.const);
    expect(typeof roundTripped.snapshot_id).toBe("string");
    expect(roundTripped.snapshot_id.length).toBeGreaterThanOrEqual(schema.properties.snapshot_id!.minLength!);
    expect(typeof roundTripped.agent_uid).toBe("string");
    expect(roundTripped.agent_uid.length).toBeGreaterThanOrEqual(schema.properties.agent_uid!.minLength!);
    expect(Number.isFinite(Date.parse(roundTripped.created_at))).toBe(true);
    expect(schema.properties.status!.enum).toContain(roundTripped.status);

    // Source & agent required fields
    for (const k of schema.properties.source!.required!) {
      expect((roundTripped.source as unknown as Record<string, unknown>)[k]).toBeDefined();
    }
    expect(schema.properties.source!.properties!.runtime!.enum).toContain(roundTripped.source.runtime);
    for (const k of schema.properties.agent!.required!) {
      const val = (roundTripped.agent as unknown as Record<string, unknown>)[k];
      expect(typeof val).toBe("string");
      expect((val as string).length).toBeGreaterThanOrEqual(1);
    }

    // File entry schema constraints
    const fileProps = schema.properties.files!.items!.properties!;
    const shaPattern = new RegExp(fileProps.sha256!.pattern!);
    expect(roundTripped.files.length).toBeGreaterThan(0);
    for (const f of roundTripped.files) {
      for (const reqFileKey of schema.properties.files!.items!.required!) {
        expect((f as unknown as Record<string, unknown>)[reqFileKey]).toBeDefined();
      }
      expect(fileProps.slot!.enum).toContain(f.slot);
      expect(fileProps.trust_state!.enum).toContain(f.trust_state);
      expect(shaPattern.test(f.sha256)).toBe(true);
      expect(Number.isInteger(f.bytes)).toBe(true);
      expect(f.bytes).toBeGreaterThanOrEqual(fileProps.bytes!.minimum!);
      expect(typeof f.executable).toBe("boolean");
    }

    // Invalid manifest fields should be rejected by parseManifest
    expect(() => parseManifest(serializeManifest({ ...roundTripped, status: "bogus" as never }))).toThrow();
    expect(() => parseManifest(serializeManifest({ ...roundTripped, agent_uid: "short" }))).toThrow();
  });

  it("rejects symlinked intermediate parent directories in assertPathInsideRoot even for nonexistent or regular leaf files", () => {
    const dir = makeTmp();
    const root = join(dir, "root");
    const outside = join(dir, "outside");
    mkdirSync(join(root, "sub"), { recursive: true });
    mkdirSync(join(outside, "nested"), { recursive: true });
    writeFileSync(join(outside, "real.txt"), "outside-secret");
    writeFileSync(join(outside, "nested", "deep.txt"), "deep-secret");

    symlinkSync(outside, join(root, "escape-parent"));
    symlinkSync(outside, join(root, "sub", "escape-nested"));
    symlinkSync(join(dir, "does-not-exist"), join(root, "dangling-parent"));

    // Existing regular file under a symlinked parent
    expect(() => assertPathInsideRoot(root, "escape-parent/real.txt")).toThrow(/symlink escapes/i);
    expect(() => assertPathInsideRoot(root, join(root, "escape-parent", "nested", "deep.txt"))).toThrow(
      /symlink escapes/i,
    );
    // Nonexistent leaf under a symlinked intermediate directory
    expect(() => assertPathInsideRoot(root, "escape-parent/not-yet-created.txt")).toThrow(/symlink escapes/i);
    expect(() => assertPathInsideRoot(root, "sub/escape-nested/new-dir/file.txt")).toThrow(/symlink escapes/i);
    // Dangling symlink parent
    expect(() => assertPathInsideRoot(root, "dangling-parent/file.txt")).toThrow(/symlink escapes/i);

    // Legitimate symlink staying strictly inside root is allowed
    mkdirSync(join(root, "real-sub"), { recursive: true });
    symlinkSync(join(root, "real-sub"), join(root, "safe-link"));
    expect(assertPathInsideRoot(root, "safe-link/ok.txt")).toBe(join(root, "safe-link", "ok.txt"));
  });

  it("accepts a name that starts with two dots, and still refuses each path that leaves the root", () => {
    const dir = makeTmp();
    const root = join(dir, "root");
    mkdirSync(join(root, "..demo"), { recursive: true });
    mkdirSync(join(dir, "..demo"), { recursive: true });
    expect(assertPathInsideRoot(root, "..demo/file.txt")).toBe(join(root, "..demo", "file.txt"));
    expect(assertPathInsideRoot(root, "...")).toBe(join(root, "..."));
    for (const bad of ["..", "../", "../x.txt", "../..demo/x.txt", "..demo/../../x.txt", join(dir, "..demo", "x.txt"), dir]) {
      expect(() => assertPathInsideRoot(root, bad), bad).toThrow(/escapes root/i);
    }
    symlinkSync(join(dir, "..demo"), join(root, "..link"));
    expect(() => assertPathInsideRoot(root, "..link/x.txt")).toThrow(/symlink escapes/i);
  });

  it("works for a root that is reached through a link: relative paths work, an escape is refused, and the answer is made from the real root", () => {
    const dir = makeTmp();
    const realRoot = join(dir, "real-root");
    const outside = join(dir, "outside");
    mkdirSync(join(realRoot, "sub"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(realRoot, "escape"));
    // The root that a caller holds is a link, as `/var` is on macOS.
    const linkedRoot = join(dir, "linked-root");
    symlinkSync(realRoot, linkedRoot);

    expect(assertPathInsideRoot(linkedRoot, "sub/file.txt")).toBe(join(realRoot, "sub", "file.txt"));
    expect(assertPathInsideRoot(linkedRoot, "new/dir/file.txt")).toBe(join(realRoot, "new", "dir", "file.txt"));
    expect(assertPathInsideRoot(linkedRoot, "")).toBe(realRoot);
    expect(() => assertPathInsideRoot(linkedRoot, "../outside/x.txt")).toThrow(/escapes root/i);
    expect(() => assertPathInsideRoot(linkedRoot, "sub/../../outside/x.txt")).toThrow(/escapes root/i);
    expect(() => assertPathInsideRoot(linkedRoot, "escape/x.txt")).toThrow(/symlink escapes/i);
    expect(() => assertPathInsideRoot(linkedRoot, join(outside, "x.txt"))).toThrow(/escapes root/i);

    // An absolute path must be made from the real root. One that is made from the link is refused, so no
    // caller may build an absolute path from a root that it has not made canonical first.
    expect(assertPathInsideRoot(linkedRoot, join(realRoot, "sub", "file.txt"))).toBe(join(realRoot, "sub", "file.txt"));
    expect(() => assertPathInsideRoot(linkedRoot, join(linkedRoot, "sub", "file.txt"))).toThrow(/escapes root/i);
  });

  it("rejects '.' and '..' and '..'-containing IDs in LocalSnapshotStore without damaging store", () => {
    const dir = makeTmp();
    const store = new LocalSnapshotStore(join(dir, "store"));
    const uid = "01940000-0000-7000-8000-000000000009";
    const bundle = buildBundle({
      agent_uid: uid,
      actor: { kind: "cli" },
      collection: mockGenericCollection("Preserved snapshot content."),
    });
    store.commit(bundle);

    expect(() => store.purge("..")).toThrow(/Invalid agent_uid/);
    expect(() => store.purge(".")).toThrow(/Invalid agent_uid/);
    expect(() => store.purge("foo..bar")).toThrow(/Invalid agent_uid/);
    expect(() => store.purge(uid, "..")).toThrow(/Invalid snapshot_id/);
    expect(() => store.purge(uid, ".")).toThrow(/Invalid snapshot_id/);
    expect(() => store.listSnapshots("..")).toThrow(/Invalid agent_uid/);
    expect(() => store.loadBundle(uid, "..")).toThrow(/Invalid snapshot_id/);

    // Existing snapshot and blob remain intact
    expect(store.listSnapshots(uid)).toHaveLength(1);
    expect(verifyBundlePayload(store.loadBundle(uid, bundle.manifest.snapshot_id)).valid).toBe(true);
  });

  it("enforces entry count and expanded size limits in decodeBundleZip", () => {
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000010",
      actor: { kind: "cli" },
      collection: mockGenericCollection(),
    });
    const manifestBytes = new TextEncoder().encode(serializeManifest(bundle.manifest));

    // 1. Too many entries (> MAX_BUNDLE_ZIP_ENTRIES)
    const manyEntries: Record<string, Uint8Array> = {
      [BUNDLE_MANIFEST_FILENAME]: manifestBytes,
    };
    const empty = new Uint8Array(0);
    for (let i = 0; i < MAX_BUNDLE_ZIP_ENTRIES + 5; i++) {
      manyEntries[`files/workspace/f-${i}.txt`] = empty;
    }
    const tooManyZip = zipSync(manyEntries, { level: 0 });
    expect(() => decodeBundleZip(tooManyZip)).toThrow(/maximum entry limit/i);

    // 2. Zip bomb exceeding MAX_BUNDLE_ZIP_BYTES (highly compressible zero-filled buffer)
    const oversized = new Uint8Array(MAX_BUNDLE_ZIP_BYTES + 1024);
    const bombZip = zipSync(
      {
        [BUNDLE_MANIFEST_FILENAME]: manifestBytes,
        "files/workspace/bomb.bin": oversized,
      },
      { level: 9 },
    );
    expect(() => decodeBundleZip(bombZip)).toThrow(/maximum expanded size limit/i);
  });

  it("redacts raw YAML source lines and embedded secrets on malformed YAML in parseManifest", () => {
    const syntheticAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const malformedYaml = `format: arbory-bundle\nagent:\n  name: "ops"\n  secret_note: "${syntheticAwsKey}"\n  broken: [unclosed\n`;

    let caughtError: unknown;
    try {
      parseManifest(malformedYaml);
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const msg = (caughtError as Error).message;
    expect(msg).toMatch(/malformed YAML syntax/i);
    expect(msg).not.toContain(syntheticAwsKey);
    expect(msg).not.toContain("secret_note");
    expect(msg).not.toContain("[unclosed");
  });

  it("prioritizes explicit preferred_uid over a stale workspace entry in AgentIdentityRegistry", () => {
    const dir = makeTmp();
    const reg = new AgentIdentityRegistry(join(dir, "identities.json"));
    const ws = join(dir, "restored-ws");
    const importedUid = "01940000-0000-7000-8000-00000000beef";

    // Workspace was previously discovered with a locally minted UID
    const stale = reg.resolveOrCreate({ runtime: "openclaw", runtime_agent_id: "main", workspace_path: ws });
    expect(stale.agent_uid).not.toBe(importedUid);

    // Restoring an imported bundle with preferred_uid replaces/overrides the stale workspace record
    const restored = reg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "imported-agent",
      workspace_path: ws,
      preferred_uid: importedUid,
    });
    expect(restored.agent_uid).toBe(importedUid);

    // Subsequent discovery at that workspace continues returning importedUid
    const rediscovered = reg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "imported-agent",
      workspace_path: ws,
    });
    expect(rediscovered.agent_uid).toBe(importedUid);
    expect(reg.list().filter((r) => r.canonical_workspace === restored.canonical_workspace)).toHaveLength(1);
    expect(restored.previous_uids).toEqual([stale.agent_uid]);

    // Replacing again preserves both prior UIDs without duplicates and never includes current agent_uid
    const secondImportUid = "01940000-0000-7000-8000-00000000cafe";
    const secondRestored = reg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "imported-agent",
      workspace_path: ws,
      preferred_uid: secondImportUid,
    });
    expect(secondRestored.agent_uid).toBe(secondImportUid);
    expect(secondRestored.previous_uids).toEqual([importedUid, stale.agent_uid]);

    // Rolling back to stale.agent_uid keeps secondImportUid and importedUid, excluding stale.agent_uid itself
    const rolledBack = reg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "imported-agent",
      workspace_path: ws,
      preferred_uid: stale.agent_uid,
    });
    expect(rolledBack.agent_uid).toBe(stale.agent_uid);
    expect(rolledBack.previous_uids).toEqual([secondImportUid, importedUid]);
  });

  it("never lets preferred_uid take over an identity held by another runtime", () => {
    const dir = makeTmp();
    const reg = new AgentIdentityRegistry(join(dir, "identities.json"));
    const openbotWs = join(dir, "openbot-agent");
    const openclawWs = join(dir, "openclaw-ws");

    const original = reg.resolveOrCreate({
      runtime: "openbot",
      runtime_agent_id: "scout",
      workspace_path: openbotWs,
    });

    const copy = reg.resolveOrCreate({
      runtime: "openclaw",
      runtime_agent_id: "scout",
      workspace_path: openclawWs,
      preferred_uid: original.agent_uid,
    });

    expect(copy.agent_uid).not.toBe(original.agent_uid);
    expect(copy.runtime).toBe("openclaw");
    expect(reg.findByUid(original.agent_uid)).toEqual(original);
  });

  it("gives copies their own stable identity with resolveCopyIdentity", () => {
    const dir = makeTmp();
    const reg = new AgentIdentityRegistry(join(dir, "identities.json"));
    const srcA = reg.resolveOrCreate({ runtime: "openbot", runtime_agent_id: "a", workspace_path: join(dir, "src-a") });
    const srcB = reg.resolveOrCreate({ runtime: "buzz", runtime_agent_id: "b", workspace_path: join(dir, "src-b") });
    const targetWs = join(dir, "openclaw-copy");

    // 1. New copy mints its own uid and records copied_from_uid without touching source
    const copy1 = reg.resolveCopyIdentity({
      runtime: "openclaw",
      runtime_agent_id: "a-copy",
      workspace_path: targetWs,
      copied_from_uid: srcA.agent_uid,
    });
    expect(copy1.agent_uid).not.toBe(srcA.agent_uid);
    expect(copy1.copied_from_uid).toBe(srcA.agent_uid);
    expect(reg.findByUid(srcA.agent_uid)).toEqual(srcA);

    // 2. Same source copied again into the same place keeps the copy uid (and updates runtime_agent_id)
    const copy1Again = reg.resolveCopyIdentity({
      runtime: "openclaw",
      runtime_agent_id: "a-copy-renamed",
      workspace_path: targetWs,
      copied_from_uid: srcA.agent_uid,
    });
    expect(copy1Again.agent_uid).toBe(copy1.agent_uid);
    expect(copy1Again.runtime_agent_id).toBe("a-copy-renamed");
    expect(copy1Again.copied_from_uid).toBe(srcA.agent_uid);

    // 3. Another source copied into the same place mints a new uid and keeps the replaced copy uid in previous_uids
    const copy2 = reg.resolveCopyIdentity({
      runtime: "openclaw",
      runtime_agent_id: "b-copy",
      workspace_path: targetWs,
      copied_from_uid: srcB.agent_uid,
    });
    expect(copy2.agent_uid).not.toBe(copy1.agent_uid);
    expect(copy2.agent_uid).not.toBe(srcB.agent_uid);
    expect(copy2.copied_from_uid).toBe(srcB.agent_uid);
    expect(copy2.previous_uids).toEqual([copy1.agent_uid]);
    expect(reg.findByUid(srcA.agent_uid)).toEqual(srcA);
    expect(reg.findByUid(srcB.agent_uid)).toEqual(srcB);
  });
});
