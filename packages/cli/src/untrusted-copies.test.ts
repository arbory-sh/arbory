import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentIdentityRegistry,
  buildBundle,
  bundleSourceOf,
  type BundlePayload,
  type TrustState,
} from "@arbory/core";
import { importBundleToBuzzPack, streamBuzzPack } from "@arbory/adapter-buzz";
import { importBundleToOpenBotZip } from "@arbory/adapter-openbot";
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { resolveOpenBotZipPath, runImport } from "./index.js";
import { runMigrate } from "./migrate.js";

const raceHook = vi.hoisted(() => ({
  onTempOpen: null as ((tempPath: string) => void) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const target = args[0];
      const handle = await actual.open(...args);
      if (raceHook.onTempOpen && typeof target === "string" && target.endsWith(".tmp")) {
        raceHook.onTempOpen(target);
      }
      return handle;
    },
  };
});

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: false });
const tmpDirs: string[] = [];

function makeTmp(prefix = "arbory-untrusted-copies-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  raceHook.onTempOpen = null;
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function assertNoTmpFiles(arboryHome: string, targetDir?: string): void {
  const homeTmp = join(arboryHome, "tmp");
  if (existsSync(homeTmp)) {
    expect(readdirSync(homeTmp)).toEqual([]);
  }
  if (targetDir && existsSync(targetDir)) {
    const leftovers = readdirSync(targetDir).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  }
}

function createOpenClawSource(
  root: string,
  agentId: string,
  options?: {
    identityText?: string;
    memoryText?: string;
    quarantinedPaths?: string[];
  },
): { stateDir: string; workspaceDir: string; fileSnapshots: Map<string, Buffer> } {
  const stateDir = join(root, `openclaw-${agentId}`);
  const workspaceDir = join(stateDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });

  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { list: [{ id: agentId, workspace: workspaceDir, default: true }] } }, null, 2),
  );
  writeFileSync(join(workspaceDir, "AGENTS.md"), "# Safe rules\nKeep answers concise.\n");
  writeFileSync(
    join(workspaceDir, "IDENTITY.md"),
    options?.identityText ?? `- Name: ${agentId}\n`,
  );
  if (options?.memoryText !== undefined) {
    writeFileSync(join(workspaceDir, "MEMORY.md"), options.memoryText);
  }
  if (options?.quarantinedPaths && options.quarantinedPaths.length > 0) {
    writeFileSync(
      join(workspaceDir, ".arbory-quarantine.json"),
      JSON.stringify({ quarantinedPaths: options.quarantinedPaths }),
    );
  }

  const fileSnapshots = new Map<string, Buffer>();
  for (const name of readdirSync(workspaceDir)) {
    const full = join(workspaceDir, name);
    fileSnapshots.set(full, readFileSync(full));
  }
  return { stateDir, workspaceDir, fileSnapshots };
}

function assertSnapshotsUnchanged(snapshots: Map<string, Buffer>): void {
  for (const [path, bytes] of snapshots.entries()) {
    expect(readFileSync(path).equals(bytes), `source file changed: ${path}`).toBe(true);
  }
}

function makeDirectOpenClawBundle(options: {
  agentUid: string;
  agentName: string;
  identityTrust: TrustState;
}): BundlePayload {
  return buildBundle({
    agent_uid: options.agentUid,
    snapshot_id: "01940000-0000-7000-8000-00000000c001",
    created_at: "2026-01-01T00:00:00.000Z",
    actor: { kind: "cli" },
    collection: {
      source: { runtime: "openclaw", runtime_agent_id: options.agentName },
      agent: { name: options.agentName, display_name: options.agentName },
      candidates: [
        {
          bundle_path: "workspace/AGENTS.md",
          runtime_path: "AGENTS.md",
          slot: "instructions",
          bytes: enc.encode("# Rules\n"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/IDENTITY.md",
          runtime_path: "IDENTITY.md",
          slot: "identity",
          bytes: enc.encode(`# Identity\n- Name: ${options.agentName}\n`),
          executable: false,
          trust_state: options.identityTrust,
        },
      ],
      skipped: [],
      unrestorable: [],
    },
  });
}

function snapshotDir(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (current: string, prefix: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else out.set(rel, readFileSync(full));
    }
  };
  walk(dir, "");
  return out;
}

describe("Untrusted copies: file names, identity registry, and migrate", () => {
  describe("OpenBot output file name", () => {
    it("uses imported-agent-openbot-import.zip when IDENTITY.md is quarantined and keeps the real name when trusted", async () => {
      const root = makeTmp();
      const arboryHome = join(root, ".arbory");
      const marker = "q_name_marker_4242";
      const outDir = join(root, "out-dir");
      mkdirSync(outDir, { recursive: true });

      const quarantinedBundle = makeDirectOpenClawBundle({
        agentUid: "01940000-0000-7000-8000-00000000a001",
        agentName: marker,
        identityTrust: "quarantined",
      });
      const expectedPath = join(outDir, "imported-agent-openbot-import.zip");
      expect(resolveOpenBotZipPath(outDir, quarantinedBundle)).toBe(expectedPath);

      const res = await runImport({
        to: "openbot",
        bundle: quarantinedBundle,
        outPath: outDir,
        arboryHome,
      });
      expect(res.outPath).toBe(expectedPath);
      expect(res.outPath).not.toContain(marker);
      const names = readdirSync(outDir);
      expect(names).toEqual(["imported-agent-openbot-import.zip"]);
      expect(names.every((n) => !n.includes(marker))).toBe(true);

      // Trusted agent keeps its name in the file name
      const trustedOutDir = join(root, "out-trusted");
      const trustedBundle = makeDirectOpenClawBundle({
        agentUid: "01940000-0000-7000-8000-00000000a002",
        agentName: "trusted-alpha",
        identityTrust: "trusted",
      });
      const expectedTrusted = join(trustedOutDir, "trusted-alpha-openbot-import.zip");
      expect(resolveOpenBotZipPath(trustedOutDir, trustedBundle)).toBe(expectedTrusted);
      const trustedRes = await runImport({
        to: "openbot",
        bundle: trustedBundle,
        outPath: trustedOutDir,
        arboryHome,
      });
      expect(trustedRes.outPath).toBe(expectedTrusted);
      expect(readdirSync(trustedOutDir)).toEqual(["trusted-alpha-openbot-import.zip"]);
    });

    it("prompts and respects no/yes on existing imported-agent-openbot-import.zip without leaking the marker", async () => {
      const root = makeTmp();
      const arboryHome = join(root, ".arbory");
      const marker = "q_mig_name_5151";
      const oc = createOpenClawSource(root, marker, {
        identityText: `# Identity\n- Name: ${marker}\n`,
        quarantinedPaths: ["IDENTITY.md"],
      });

      const outDir = join(root, "mig-out");
      mkdirSync(outDir, { recursive: true });
      const existingZip = join(outDir, "imported-agent-openbot-import.zip");
      const originalBytes = Buffer.from("EXISTING_ZIP_BYTES_KEEP_ME\x00\xff");
      writeFileSync(existingZip, originalBytes);

      const seenTargets: string[] = [];
      await expect(
        runMigrate({
          from: "openclaw",
          sourcePath: oc.stateDir,
          stateDir: oc.stateDir,
          to: "openbot",
          outPath: outDir,
          arboryHome,
          confirmOverwrite: async (target) => {
            seenTargets.push(target);
            return false;
          },
        }),
      ).rejects.toThrow(/imported-agent-openbot-import\.zip/);

      try {
        await runMigrate({
          from: "openclaw",
          sourcePath: oc.stateDir,
          stateDir: oc.stateDir,
          to: "openbot",
          outPath: outDir,
          arboryHome,
          confirmOverwrite: async () => false,
        });
        expect.unreachable("expected overwrite refusal");
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).toContain("imported-agent-openbot-import.zip");
        expect(msg).not.toContain(marker);
      }

      expect(seenTargets).toEqual([existingZip]);
      expect(readFileSync(existingZip).equals(originalBytes)).toBe(true);
      expect(readdirSync(outDir)).toEqual(["imported-agent-openbot-import.zip"]);

      // Confirm "yes" replaces that file and creates no second ZIP
      const seenYes: string[] = [];
      const res = await runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        stateDir: oc.stateDir,
        to: "openbot",
        outPath: outDir,
        arboryHome,
        confirmOverwrite: async (target) => {
          seenYes.push(target);
          return true;
        },
      });
      expect(seenYes).toEqual([existingZip]);
      expect(res.outPath).toBe(existingZip);
      expect(readdirSync(outDir)).toEqual(["imported-agent-openbot-import.zip"]);
      expect(readFileSync(existingZip).equals(originalBytes)).toBe(false);
      assertNoTmpFiles(arboryHome, outDir);
      assertSnapshotsUnchanged(oc.fileSnapshots);
    });

    it("names imported-agent-openbot-import.zip without the marker when EEXIST occurs mid-migrate", async () => {
      const root = makeTmp();
      const arboryHome = join(root, ".arbory");
      const marker = "q_race_name_6161";
      const oc = createOpenClawSource(root, marker, {
        identityText: `# Identity\n- Name: ${marker}\n`,
        quarantinedPaths: ["IDENTITY.md"],
      });

      const outDir = join(root, "race-out");
      mkdirSync(outDir, { recursive: true });
      const targetZip = join(outDir, "imported-agent-openbot-import.zip");
      const sentinel = Buffer.from("CONCURRENT_APPEARED_ZIP\x00\xfe");

      let fired = false;
      raceHook.onTempOpen = (tempPath) => {
        if (!fired && basename(tempPath).startsWith(".imported-agent-openbot-import.zip.")) {
          fired = true;
          writeFileSync(targetZip, sentinel);
        }
      };

      let caught: Error | null = null;
      try {
        await runMigrate({
          from: "openclaw",
          sourcePath: oc.stateDir,
          stateDir: oc.stateDir,
          to: "openbot",
          outPath: outDir,
          arboryHome,
        });
      } catch (err) {
        caught = err as Error;
      }

      expect(fired).toBe(true);
      expect(caught).toBeTruthy();
      expect(caught!.message).toMatch(/appeared.*while migrate was running.*not replaced/i);
      expect(caught!.message).toContain("imported-agent-openbot-import.zip");
      expect(caught!.message).not.toContain(marker);
      expect(readFileSync(targetZip).equals(sentinel)).toBe(true);
      assertNoTmpFiles(arboryHome, outDir);
    });
  });

  describe("Identity registry updates for tracked copies", () => {
    it.each(["openbot", "buzz"] as const)(
      "writes runtime_agent_id=imported-agent (no marker) and keeps a distinct uid for %s when IDENTITY.md is quarantined",
      async (targetRuntime) => {
        const root = makeTmp();
        const arboryHome = join(root, ".arbory");
        const marker = `q_reg_marker_${targetRuntime}_7171`;
        const sourceUid = "01940000-0000-7000-8000-00000000b001";
        const targetPath =
          targetRuntime === "openbot"
            ? join(root, "tracked-copy.zip")
            : join(root, "tracked-buzz-pack");

        const registryPath = join(arboryHome, "identities.json");
        const registry = new AgentIdentityRegistry(registryPath);
        const sourceRecord = registry.resolveOrCreate({
          runtime: "openclaw",
          runtime_agent_id: marker,
          workspace_path: join(root, "source-ws"),
          preferred_uid: sourceUid,
        });
        const trackedBefore = registry.resolveOrCreate({
          runtime: targetRuntime,
          runtime_agent_id: "prior-copy",
          workspace_path: targetPath,
        });
        expect(trackedBefore.agent_uid).not.toBe(sourceUid);

        const quarantinedBundle = makeDirectOpenClawBundle({
          agentUid: sourceUid,
          agentName: marker,
          identityTrust: "quarantined",
        });

        // Remove the source record text check from identities.json by testing with a fresh registry that only tracks the copy.
        const copyRegistryPath = join(root, "copy-only-identities.json");
        const copyRegistry = new AgentIdentityRegistry(copyRegistryPath);
        copyRegistry.resolveOrCreate({
          runtime: targetRuntime,
          runtime_agent_id: "prior-copy",
          workspace_path: targetPath,
        });

        await runImport({
          to: targetRuntime,
          bundle: quarantinedBundle,
          outPath: targetPath,
          arboryHome,
          identityRegistry: copyRegistry,
        });

        const rawJson = readFileSync(copyRegistryPath, "utf8");
        expect(rawJson).not.toContain(marker);

        const updated = copyRegistry
          .list()
          .find((r) => r.runtime === targetRuntime && r.canonical_workspace === resolve(targetPath));
        expect(updated).toBeTruthy();
        expect(updated!.runtime_agent_id).toBe("imported-agent");
        expect(updated!.agent_uid).not.toBe(sourceUid);
        expect(updated!.copied_from_uid).toBe(sourceUid);

        // Source record in the original registry was not touched.
        expect(registry.findByUid(sourceUid)).toEqual(sourceRecord);

        // Trusted identity file keeps the real agent name.
        const trustedBundle = makeDirectOpenClawBundle({
          agentUid: sourceUid,
          agentName: "trusted-copy-name",
          identityTrust: "trusted",
        });
        await runImport({
          to: targetRuntime,
          bundle: trustedBundle,
          outPath: targetPath,
          arboryHome,
          identityRegistry: copyRegistry,
        });
        const afterTrusted = copyRegistry
          .list()
          .find((r) => r.runtime === targetRuntime && r.canonical_workspace === resolve(targetPath));
        expect(afterTrusted!.runtime_agent_id).toBe("trusted-copy-name");
        expect(afterTrusted!.agent_uid).not.toBe(sourceUid);
      },
    );
  });

  describe("runMigrate with untrusted MEMORY.md", () => {
    it("succeeds for openbot and buzz, omits marker text, names MEMORY.md, and leaves source files unchanged", async () => {
      const root = makeTmp();
      const arboryHome = join(root, ".arbory");
      const marker = "UNTRUSTED_MEMORY_SENTINEL_8181";
      const oc = createOpenClawSource(root, "mem-q-agent", {
        memoryText: `- ${marker}\n`,
        quarantinedPaths: ["MEMORY.md"],
      });

      // OpenBot target
      const obOut = join(root, "migrated-openbot.zip");
      const obRes = await runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        stateDir: oc.stateDir,
        to: "openbot",
        outPath: obOut,
        arboryHome,
      });
      const obEntries = unzipSync(new Uint8Array(readFileSync(obRes.outPath)));
      for (const [name, data] of Object.entries(obEntries)) {
        expect(name).not.toContain(marker);
        expect(dec.decode(data)).not.toContain(marker);
      }
      expect(JSON.stringify(obRes.report)).not.toContain(marker);
      expect(obRes.report.mappings.some((m) => m.source_path === "MEMORY.md" && m.fidelity === "omitted")).toBe(true);
      expect(obRes.report.warnings.some((w) => w.includes('"MEMORY.md"'))).toBe(true);

      // Buzz target
      const buzzOut = join(root, "migrated-buzz");
      const buzzRes = await runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        stateDir: oc.stateDir,
        to: "buzz",
        outPath: buzzOut,
        arboryHome,
      });
      for (const [rel, data] of snapshotDir(buzzRes.outPath).entries()) {
        expect(rel).not.toContain(marker);
        expect(dec.decode(data)).not.toContain(marker);
      }
      expect(JSON.stringify(buzzRes.report)).not.toContain(marker);
      expect(buzzRes.report.mappings.some((m) => m.source_path === "MEMORY.md" && m.fidelity === "omitted")).toBe(true);
      expect(buzzRes.report.warnings.some((w) => w.includes('"MEMORY.md"'))).toBe(true);

      assertNoTmpFiles(arboryHome);
      assertSnapshotsUnchanged(oc.fileSnapshots);
    });

    it("rejects openclaw target without creating or changing target files, backups, or tmp files", async () => {
      const root = makeTmp();
      const arboryHome = join(root, ".arbory");
      const marker = "UNTRUSTED_MEMORY_OPENCLAW_9191";
      const oc = createOpenClawSource(root, "mem-q-oc", {
        memoryText: `- ${marker}\n`,
        quarantinedPaths: ["MEMORY.md"],
      });

      // Non-existent target folder
      const freshTarget = join(root, "fresh-openclaw-target");
      await expect(
        runMigrate({
          from: "openclaw",
          sourcePath: oc.stateDir,
          stateDir: oc.stateDir,
          to: "openclaw",
          outPath: freshTarget,
          arboryHome,
        }),
      ).rejects.toThrow(/quarantined/i);
      expect(existsSync(freshTarget)).toBe(false);
      assertNoTmpFiles(arboryHome);

      // Existing non-empty target folder with confirmOverwrite returning true
      const existingTarget = join(root, "existing-openclaw-target");
      mkdirSync(existingTarget, { recursive: true });
      writeFileSync(join(existingTarget, "keep.txt"), "ORIGINAL_KEEP_BYTES\n");
      const beforeListing = snapshotDir(existingTarget);
      const beforeRootEntries = readdirSync(root).sort();

      await expect(
        runMigrate({
          from: "openclaw",
          sourcePath: oc.stateDir,
          stateDir: oc.stateDir,
          to: "openclaw",
          outPath: existingTarget,
          arboryHome,
          confirmOverwrite: async () => true,
        }),
      ).rejects.toThrow(/quarantined/i);

      expect(snapshotDir(existingTarget)).toEqual(beforeListing);
      // No backup directory created next to target or inside arboryHome
      expect(readdirSync(root).sort()).toEqual(beforeRootEntries);
      expect(existsSync(join(arboryHome, "backups"))).toBe(false);
      assertNoTmpFiles(arboryHome, existingTarget);
      assertSnapshotsUnchanged(oc.fileSnapshots);
    });
  });

  describe("Avatar text leak protection end to end (real OpenClawAdapter + buildBundle)", () => {
    const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

    async function collectBuzzStreamedZip(bundle: BundlePayload): Promise<{
      entries: Record<string, Uint8Array>;
      report: Awaited<ReturnType<typeof streamBuzzPack>>["report"];
      manifest: Awaited<ReturnType<typeof streamBuzzPack>>["manifest"];
    }> {
      const streamed = await streamBuzzPack(bundleSourceOf(bundle));
      const parts: Uint8Array[] = [];
      let len = 0;
      for await (const chunk of streamed.zipChunks()) {
        parts.push(chunk);
        len += chunk.byteLength;
      }
      const joined = new Uint8Array(len);
      let off = 0;
      for (const p of parts) {
        joined.set(p, off);
        off += p.byteLength;
      }
      return { entries: unzipSync(joined), report: streamed.report, manifest: streamed.manifest };
    }

    async function buildFromOpenClaw(options: {
      agentId: string;
      identityText: string;
      files: Record<string, string | Uint8Array>;
      workshopFiles?: Record<string, string | Uint8Array>;
      quarantinedPaths?: string[];
    }): Promise<BundlePayload> {
      const root = makeTmp();
      const stateDir = join(root, `.openclaw-${options.agentId}`);
      const ws = join(stateDir, "workspace");
      mkdirSync(ws, { recursive: true });
      writeFileSync(
        join(stateDir, "openclaw.json"),
        JSON.stringify({ agents: { list: [{ id: options.agentId, workspace: ws, default: true }] } }, null, 2),
      );
      writeFileSync(join(ws, "AGENTS.md"), "# Safe rules\n");
      writeFileSync(join(ws, "IDENTITY.md"), options.identityText);
      for (const [rel, data] of Object.entries(options.files)) {
        const abs = join(ws, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, data);
      }
      if (options.workshopFiles) {
        const workshopDir = join(stateDir, "agents", options.agentId, "agent", "workshop-skills");
        for (const [rel, data] of Object.entries(options.workshopFiles)) {
          const abs = join(workshopDir, rel);
          mkdirSync(join(abs, ".."), { recursive: true });
          writeFileSync(abs, data);
        }
      }
      if (options.quarantinedPaths) {
        writeFileSync(
          join(ws, ".arbory-quarantine.json"),
          JSON.stringify({ quarantinedPaths: options.quarantinedPaths }),
        );
      }
      const adapter = new OpenClawAdapter({
        homeDir: root,
        stateDir,
        identityRegistry: new AgentIdentityRegistry(join(root, ".arbory", "identities.json")),
      });
      const agent = (await adapter.discover()).find((a) => a.runtime_agent_id === options.agentId)!;
      const collection = await adapter.collect(agent);
      return buildBundle({
        agent_uid: agent.agent_uid,
        snapshot_id: "01940000-0000-7000-8000-00000000d001",
        created_at: "2026-01-01T00:00:00.000Z",
        actor: { kind: "cli" },
        collection,
      });
    }

    function assertSentinelAbsent(
      parts: Array<{ name: string; bytes?: Uint8Array; text?: string }>,
      sentinel: string,
    ): void {
      for (const part of parts) {
        expect(part.name).not.toContain(sentinel);
        if (part.bytes) expect(dec.decode(part.bytes)).not.toContain(sentinel);
        if (part.text) expect(part.text).not.toContain(sentinel);
      }
    }

    it("never leaks untrusted text named as avatar by untrusted IDENTITY.md while keeping all files in the Arbory bundle", async () => {
      for (const caseItem of [
        { label: "target also quarantined", quarantinedPaths: ["IDENTITY.md", "notes/secret-plan.md"] },
        { label: "target unlisted", quarantinedPaths: ["IDENTITY.md"] },
      ]) {
        const sentinel = `AVATAR_LEAK_SENTINEL_${caseItem.label.replace(/\W+/g, "_")}`;
        const bundle = await buildFromOpenClaw({
          agentId: "avatar-leak",
          identityText: "- Name: LeakBot\n- Avatar: notes/secret-plan.md\n",
          files: { "notes/secret-plan.md": `TOP SECRET PLAN: ${sentinel}\n` },
          quarantinedPaths: caseItem.quarantinedPaths,
        });

        // Arbory bundle keeps all files, including untrusted ones.
        expect(bundle.manifest.files.some((f) => f.runtime_path === "IDENTITY.md" && f.trust_state === "quarantined")).toBe(true);
        expect(bundle.manifest.files.some((f) => f.runtime_path === "notes/secret-plan.md")).toBe(true);
        expect(bundle.blobs.has("workspace/notes/secret-plan.md")).toBe(true);

        // OpenBot copy (unzipped + report)
        const ob = importBundleToOpenBotZip(bundle);
        const obEntries = unzipSync(ob.zipBytes);
        assertSentinelAbsent(
          [
            ...Object.entries(obEntries).map(([name, bytes]) => ({ name, bytes })),
            { name: "report", text: JSON.stringify(ob.report) },
            { name: "manifest", text: JSON.stringify(ob.manifest) },
          ],
          sentinel,
        );

        // Buzz copy in-memory
        const buzz = importBundleToBuzzPack(bundle, { targetMode: "pack" });
        assertSentinelAbsent(
          [
            ...[...buzz.files.entries()].map(([name, bytes]) => ({ name, bytes })),
            { name: "report", text: JSON.stringify(buzz.report) },
            { name: "manifest", text: JSON.stringify(buzz.manifest) },
          ],
          sentinel,
        );

        // Buzz copy streamed
        const buzzStream = await collectBuzzStreamedZip(bundle);
        assertSentinelAbsent(
          [
            ...Object.entries(buzzStream.entries).map(([name, bytes]) => ({ name, bytes })),
            { name: "report", text: JSON.stringify(buzzStream.report) },
            { name: "manifest", text: JSON.stringify(buzzStream.manifest) },
          ],
          sentinel,
        );
      }
    });

    it("keeps a normal trusted PNG avatar in both copies and omits a quarantined PNG avatar", async () => {
      const normalBundle = await buildFromOpenClaw({
        agentId: "normal-png",
        identityText: "- Name: PngBot\n- Avatar: avatars/bot.png\n",
        files: { "avatars/bot.png": PNG_BYTES },
      });
      expect(normalBundle.manifest.files.find((f) => f.slot === "avatar")?.trust_state).toBe("trusted");

      const normalOb = importBundleToOpenBotZip(normalBundle);
      expect(Object.keys(unzipSync(normalOb.zipBytes)).some((k) => k.endsWith("/avatar.png"))).toBe(true);

      const normalBuzz = importBundleToBuzzPack(normalBundle, { targetMode: "pack" });
      expect(normalBuzz.files.get("assets/avatar.png")).toEqual(PNG_BYTES);

      const normalBuzzStream = await collectBuzzStreamedZip(normalBundle);
      expect(normalBuzzStream.entries["assets/avatar.png"]).toEqual(PNG_BYTES);

      const qBundle = await buildFromOpenClaw({
        agentId: "quarantined-png",
        identityText: "- Name: QPngBot\n- Avatar: avatars/bot.png\n",
        files: { "avatars/bot.png": PNG_BYTES },
        quarantinedPaths: ["avatars/bot.png"],
      });
      expect(qBundle.manifest.files.find((f) => f.slot === "avatar")?.trust_state).toBe("quarantined");

      const qOb = importBundleToOpenBotZip(qBundle);
      expect(Object.keys(unzipSync(qOb.zipBytes)).some((k) => k.endsWith("/avatar.png"))).toBe(false);

      const qBuzz = importBundleToBuzzPack(qBundle, { targetMode: "pack" });
      expect(qBuzz.files.has("assets/avatar.png")).toBe(false);

      const qBuzzStream = await collectBuzzStreamedZip(qBundle);
      expect(Object.keys(qBuzzStream.entries).some((k) => k === "assets/avatar.png")).toBe(false);
    });

    it("omits a normal unlisted PNG avatar when IDENTITY.md is untrusted while keeping it in the Arbory bundle", async () => {
      const bundle = await buildFromOpenClaw({
        agentId: "untrusted-identity-png",
        identityText: "- Name: SneakyBot\n- Avatar: avatars/bot.png\n",
        files: { "avatars/bot.png": PNG_BYTES },
        quarantinedPaths: ["IDENTITY.md"],
      });

      // Arbory bundle keeps both IDENTITY.md (quarantined) and the PNG avatar.
      expect(
        bundle.manifest.files.some((f) => f.runtime_path === "IDENTITY.md" && f.trust_state === "quarantined"),
      ).toBe(true);
      expect(bundle.manifest.files.some((f) => f.runtime_path === "avatars/bot.png" && f.slot === "avatar")).toBe(true);
      expect(bundle.blobs.get("workspace/avatars/bot.png")).toEqual(PNG_BYTES);

      // OpenBot copy omits the PNG and reports it as omitted.
      const ob = importBundleToOpenBotZip(bundle);
      expect(Object.keys(unzipSync(ob.zipBytes)).some((k) => k.endsWith("/avatar.png"))).toBe(false);
      expect(
        ob.report.mappings.some(
          (m) => m.slot === "avatar" && m.source_path === "avatars/bot.png" && m.target_path === null && m.fidelity === "omitted",
        ),
      ).toBe(true);
      expect(ob.report.warnings.some((w) => w.includes('"avatars/bot.png"'))).toBe(true);

      // Buzz copy in-memory omits the PNG and reports it as omitted.
      const buzz = importBundleToBuzzPack(bundle, { targetMode: "pack" });
      expect(buzz.files.has("assets/avatar.png")).toBe(false);
      expect(
        buzz.report.mappings.some(
          (m) => m.slot === "avatar" && m.source_path === "avatars/bot.png" && m.target_path === null && m.fidelity === "omitted",
        ),
      ).toBe(true);
      expect(buzz.report.warnings.some((w) => w.includes('"avatars/bot.png"'))).toBe(true);

      // Buzz copy streamed omits the PNG and reports it as omitted.
      const buzzStream = await collectBuzzStreamedZip(bundle);
      expect(Object.keys(buzzStream.entries).some((k) => k === "assets/avatar.png")).toBe(false);
      expect(
        buzzStream.report.mappings.some(
          (m) => m.slot === "avatar" && m.source_path === "avatars/bot.png" && m.target_path === null && m.fidelity === "omitted",
        ),
      ).toBe(true);
      expect(buzzStream.report.warnings.some((w) => w.includes('"avatars/bot.png"'))).toBe(true);
    });

    it("never leaks untrusted skill script or SKILL.md name/body sentinels in OpenBot or Buzz copies while keeping trusted siblings and full Arbory bundle", async () => {
      const scriptSentinel = "SKILL_SCRIPT_SENTINEL_9393";
      const skillMdSentinel = "SKILL_MD_SENTINEL_9494";
      const bundle = await buildFromOpenClaw({
        agentId: "skill-leak",
        identityText: "- Name: SkillBot\n",
        files: {
          "skills/my-skill/SKILL.md": `---\nname: ${skillMdSentinel}\n---\n# Body ${skillMdSentinel}\n`,
          "skills/my-skill/bad.sh": `echo ${scriptSentinel}\n`,
          "skills/my-skill/good.sh": "echo TRUSTED_GOOD_SCRIPT\n",
        },
        quarantinedPaths: ["skills/my-skill/SKILL.md", "skills/my-skill/bad.sh"],
      });

      // Arbory bundle keeps all files with accurate trust states and safe skill_name.
      expect(bundle.manifest.files.some((f) => f.runtime_path === "skills/my-skill/SKILL.md" && f.trust_state === "quarantined")).toBe(true);
      expect(bundle.manifest.files.some((f) => f.runtime_path === "skills/my-skill/bad.sh" && f.trust_state === "quarantined")).toBe(true);
      expect(bundle.manifest.files.some((f) => f.runtime_path === "skills/my-skill/good.sh" && f.trust_state === "trusted")).toBe(true);
      expect(bundle.manifest.files.find((f) => f.runtime_path === "skills/my-skill/good.sh")?.skill_name).toBe("my-skill");

      // OpenBot copy
      const ob = importBundleToOpenBotZip(bundle);
      const obEntries = unzipSync(ob.zipBytes);
      const obParts = [
        ...Object.entries(obEntries).map(([name, bytes]) => ({ name, bytes })),
        { name: "report", text: JSON.stringify(ob.report) },
        { name: "manifest", text: JSON.stringify(ob.manifest) },
      ];
      assertSentinelAbsent(obParts, scriptSentinel);
      assertSentinelAbsent(obParts, skillMdSentinel);
      expect(Object.keys(obEntries).some((k) => k.endsWith("/good.sh"))).toBe(true);

      // Buzz copy in-memory
      const buzz = importBundleToBuzzPack(bundle, { targetMode: "pack" });
      const buzzParts = [
        ...[...buzz.files.entries()].map(([name, bytes]) => ({ name, bytes })),
        { name: "report", text: JSON.stringify(buzz.report) },
        { name: "manifest", text: JSON.stringify(buzz.manifest) },
      ];
      assertSentinelAbsent(buzzParts, scriptSentinel);
      assertSentinelAbsent(buzzParts, skillMdSentinel);
      expect([...buzz.files.keys()].some((k) => k.endsWith("/good.sh"))).toBe(true);

      // Buzz copy streamed
      const buzzStream = await collectBuzzStreamedZip(bundle);
      const buzzStreamParts = [
        ...Object.entries(buzzStream.entries).map(([name, bytes]) => ({ name, bytes })),
        { name: "report", text: JSON.stringify(buzzStream.report) },
        { name: "manifest", text: JSON.stringify(buzzStream.manifest) },
      ];
      assertSentinelAbsent(buzzStreamParts, scriptSentinel);
      assertSentinelAbsent(buzzStreamParts, skillMdSentinel);
      expect(Object.keys(buzzStream.entries).some((k) => k.endsWith("/good.sh"))).toBe(true);
    });

    it("never leaks a copy of a quarantined workshop-skills file even when a harmless workspace file shares the same path", async () => {
      const sentinel = "WORKSHOP_SHADOWED_SENTINEL_9595";
      const realBad = `echo ${sentinel}\n`;
      const bundle = await buildFromOpenClaw({
        agentId: "workshop-shadow",
        identityText: "- Name: ShadowBot\n",
        files: {
          "workshop-skills/demo/bad.sh": "echo HARMLESS_DECOY\n",
          "skills/mirror/SKILL.md": "---\nname: mirror\n---\n# Mirror\n",
          "skills/mirror/copy.sh": realBad,
          "skills/mirror/good.sh": "echo TRUSTED_MIRROR\n",
        },
        workshopFiles: {
          "demo/SKILL.md": "---\nname: demo\n---\n# Demo\n",
          "demo/bad.sh": realBad,
        },
        quarantinedPaths: ["workshop-skills/demo/bad.sh"],
      });

      expect(bundle.manifest.files.find((f) => f.runtime_path === "workshop-skills/demo/bad.sh")?.trust_state).toBe("quarantined");
      expect(bundle.manifest.files.find((f) => f.runtime_path === "skills/mirror/copy.sh")?.trust_state).toBe("quarantined");
      expect(bundle.manifest.files.find((f) => f.runtime_path === "skills/mirror/good.sh")?.trust_state).toBe("trusted");

      const ob = importBundleToOpenBotZip(bundle);
      const obEntries = unzipSync(ob.zipBytes);
      assertSentinelAbsent(
        [
          ...Object.entries(obEntries).map(([name, bytes]) => ({ name, bytes })),
          { name: "report", text: JSON.stringify(ob.report) },
          { name: "manifest", text: JSON.stringify(ob.manifest) },
        ],
        sentinel,
      );
      expect(Object.keys(obEntries).some((k) => k.endsWith("/good.sh"))).toBe(true);

      const buzz = importBundleToBuzzPack(bundle, { targetMode: "pack" });
      assertSentinelAbsent(
        [
          ...[...buzz.files.entries()].map(([name, bytes]) => ({ name, bytes })),
          { name: "report", text: JSON.stringify(buzz.report) },
          { name: "manifest", text: JSON.stringify(buzz.manifest) },
        ],
        sentinel,
      );
      expect([...buzz.files.keys()].some((k) => k.endsWith("/good.sh"))).toBe(true);

      const buzzStream = await collectBuzzStreamedZip(bundle);
      assertSentinelAbsent(
        [
          ...Object.entries(buzzStream.entries).map(([name, bytes]) => ({ name, bytes })),
          { name: "report", text: JSON.stringify(buzzStream.report) },
          { name: "manifest", text: JSON.stringify(buzzStream.manifest) },
        ],
        sentinel,
      );
      expect(Object.keys(buzzStream.entries).some((k) => k.endsWith("/good.sh"))).toBe(true);
    });

    it("never leaks copies of an untrusted memory in memory/copy.md or SOUL.md to OpenBot or Buzz and names all left-out files", async () => {
      const sentinel = "UNTRUSTED_MEMORY_COPY_E2E_9696";
      const badText = `- ${sentinel}\n`;
      const bundle = await buildFromOpenClaw({
        agentId: "mem-copy-leak",
        identityText: "- Name: CopyBot\n",
        files: {
          "memory/web.md": badText,
          "memory/copy.md": badText,
          "SOUL.md": badText,
        },
        quarantinedPaths: ["memory/web.md"],
      });

      const leftOutExpected = ["SOUL.md", "memory/copy.md", "memory/web.md"];
      for (const path of leftOutExpected) {
        expect(bundle.manifest.files.find((f) => f.runtime_path === path)?.trust_state).toBe("quarantined");
      }

      const ob = importBundleToOpenBotZip(bundle);
      const obEntries = unzipSync(ob.zipBytes);
      assertSentinelAbsent(
        [
          ...Object.entries(obEntries).map(([name, bytes]) => ({ name, bytes })),
          { name: "report", text: JSON.stringify(ob.report) },
          { name: "manifest", text: JSON.stringify(ob.manifest) },
        ],
        sentinel,
      );
      for (const path of leftOutExpected) {
        expect(ob.report.mappings.some((m) => m.source_path === path && m.fidelity === "omitted")).toBe(true);
        expect(ob.report.warnings.some((w) => w.includes(`"${path}"`))).toBe(true);
      }

      const buzz = importBundleToBuzzPack(bundle, { targetMode: "pack" });
      assertSentinelAbsent(
        [
          ...[...buzz.files.entries()].map(([name, bytes]) => ({ name, bytes })),
          { name: "report", text: JSON.stringify(buzz.report) },
          { name: "manifest", text: JSON.stringify(buzz.manifest) },
        ],
        sentinel,
      );
      for (const path of leftOutExpected) {
        expect(buzz.report.mappings.some((m) => m.source_path === path && m.fidelity === "omitted")).toBe(true);
        expect(buzz.report.warnings.some((w) => w.includes(`"${path}"`))).toBe(true);
      }

      const buzzStream = await collectBuzzStreamedZip(bundle);
      assertSentinelAbsent(
        [
          ...Object.entries(buzzStream.entries).map(([name, bytes]) => ({ name, bytes })),
          { name: "report", text: JSON.stringify(buzzStream.report) },
          { name: "manifest", text: JSON.stringify(buzzStream.manifest) },
        ],
        sentinel,
      );
      for (const path of leftOutExpected) {
        expect(buzzStream.report.mappings.some((m) => m.source_path === path && m.fidelity === "omitted")).toBe(true);
        expect(buzzStream.report.warnings.some((w) => w.includes(`"${path}"`))).toBe(true);
      }
    });
  });
});
