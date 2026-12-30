import { buildBundle, writeBundleDirectory } from "@arbory/core";
import { validateBuzzPersonaPack } from "@arbory/adapter-buzz";
import { validateOpenBotImportZip } from "@arbory/adapter-openbot";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runImport } from "./index.js";

const enc = new TextEncoder();
const tmpDirs: string[] = [];
const makeTmp = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-cli-stream-")));
  tmpDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function createSampleBundleDir(root: string): string {
  const bundleDir = join(root, "bundle");
  const bundle = buildBundle({
    agent_uid: "01940000-0000-7000-8000-0000000000e1",
    snapshot_id: "01940000-0000-7000-8000-0000000000e2",
    created_at: "2026-01-01T00:00:00.000Z",
    actor: { kind: "migration" },
    collection: {
      source: { runtime: "openclaw", runtime_agent_id: "cli-demo" },
      agent: { name: "cli-demo", display_name: "CLI Demo" },
      candidates: [
        {
          bundle_path: "workspace/SOUL.md",
          runtime_path: "SOUL.md",
          slot: "persona",
          bytes: enc.encode("Helpful synthetic agent.\n"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "workspace/MEMORY.md",
          runtime_path: "MEMORY.md",
          slot: "memory_curated",
          bytes: enc.encode("- Fact one about the made-up service.\n"),
          executable: false,
          trust_state: "trusted",
        },
        {
          bundle_path: "skills/check/SKILL.md",
          runtime_path: "skills/check/SKILL.md",
          slot: "skill",
          bytes: enc.encode("---\nname: check\ndescription: Run check\n---\nBody.\n"),
          executable: false,
          trust_state: "trusted",
          skill_name: "check",
        },
      ],
      skipped: [],
      unrestorable: [],
    },
  });
  writeBundleDirectory(bundle, bundleDir);
  return bundleDir;
}

describe("runImport streaming writers", () => {
  it("writes OpenBot ZIP atomically, preserves mode of existing target, and replaces behind symlinks", async () => {
    const dir = makeTmp();
    const bundleDir = createSampleBundleDir(dir);

    const outZip = join(dir, "out.zip");
    writeFileSync(outZip, "old-zip", { mode: 0o644 });
    const res = await runImport({ to: "openbot", bundlePath: bundleDir, outPath: outZip });
    expect(res.outPath).toBe(outZip);
    expect(statSync(outZip).mode & 0o777).toBe(0o644);
    expect(validateOpenBotImportZip(new Uint8Array(readFileSync(outZip)))).toEqual({ valid: true, errors: [] });
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    const realTarget = join(dir, "real.zip");
    const linkTarget = join(dir, "link.zip");
    writeFileSync(realTarget, "previous", { mode: 0o640 });
    symlinkSync(realTarget, linkTarget);
    await runImport({ to: "openbot", bundlePath: bundleDir, outPath: linkTarget });
    expect(statSync(realTarget).mode & 0o777).toBe(0o640);
    expect(validateOpenBotImportZip(new Uint8Array(readFileSync(realTarget)))).toEqual({ valid: true, errors: [] });
  });

  it("leaves no temp file and preserves earlier target when OpenBot import is aborted", async () => {
    const dir = makeTmp();
    const bundleDir = createSampleBundleDir(dir);
    const outZip = join(dir, "keep.zip");
    writeFileSync(outZip, "original-bytes", { mode: 0o644 });

    const ac = new AbortController();
    ac.abort(new Error("cancelled by user"));
    await expect(runImport({ to: "openbot", bundlePath: bundleDir, outPath: outZip, signal: ac.signal })).rejects.toThrow(
      "cancelled by user",
    );
    expect(readFileSync(outZip, "utf8")).toBe("original-bytes");
    expect(statSync(outZip).mode & 0o777).toBe(0o644);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("writes a valid Buzz Persona Pack with streamBuzzPack and refuses when aborted", async () => {
    const dir = makeTmp();
    const bundleDir = createSampleBundleDir(dir);
    const packDir = join(dir, "buzz-pack");

    await runImport({ to: "buzz", bundlePath: bundleDir, outPath: packDir });
    expect(validateBuzzPersonaPack(packDir)).toEqual({ valid: true, errors: [] });
    expect(existsSync(join(packDir, ".plugin", "plugin.json"))).toBe(true);

    const abortedPackDir = join(dir, "aborted-buzz");
    const ac = new AbortController();
    ac.abort(new Error("stopped"));
    await expect(runImport({ to: "buzz", bundlePath: bundleDir, outPath: abortedPackDir, signal: ac.signal })).rejects.toThrow(
      "stopped",
    );
    expect(existsSync(abortedPackDir)).toBe(false);
  });

  it("calls onWarning for OpenBot limit notices before creating the target directory or ZIP file", async () => {
    const dir = makeTmp();
    const bundleDir = join(dir, "big-bundle");
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-0000000000f1",
      snapshot_id: "01940000-0000-7000-8000-0000000000f2",
      created_at: "2026-01-01T00:00:00.000Z",
      actor: { kind: "migration" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "big-demo" },
        agent: { name: "big-demo", display_name: "Big Demo" },
        candidates: [
          {
            bundle_path: "workspace/AGENTS.md",
            runtime_path: "AGENTS.md",
            slot: "instructions",
            bytes: enc.encode("X".repeat(33_000)),
            executable: false,
            trust_state: "trusted",
          },
        ],
        skipped: [],
        unrestorable: [],
      },
    });
    writeBundleDirectory(bundle, bundleDir);

    const outDir = join(dir, "nested-out");
    const outZip = join(outDir, "result.zip");
    const seen: Array<{ msg: string; dirExists: boolean; zipExists: boolean }> = [];
    await runImport({
      to: "openbot",
      bundlePath: bundleDir,
      outPath: outZip,
      onWarning: (msg) => {
        seen.push({ msg, dirExists: existsSync(outDir), zipExists: existsSync(outZip) });
      },
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s.dirExists && !s.zipExists)).toBe(true);
    expect(seen.some((s) => s.msg.includes("AGENTS.md"))).toBe(true);
    expect(existsSync(outZip)).toBe(true);
  });
});
