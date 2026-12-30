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
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runExport, runImport } from "./index.js";
import { runMigrate } from "./migrate.js";

const raceHook = vi.hoisted(() => ({
  onTempOpen: null as ((tempPath: string) => void) | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const target = args[0];
      const fd = actual.openSync(...args);
      if (raceHook.onTempOpen && typeof target === "string" && target.endsWith(".tmp")) {
        raceHook.onTempOpen(target);
      }
      return fd;
    },
  };
});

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

const tmpDirs: string[] = [];
function makeTmp(prefix = "arbory-mig-race-"): string {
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

function createOpenClawSource(root: string, id: string, marker: string): { stateDir: string; workspaceDir: string } {
  const stateDir = join(root, `openclaw-${id}`);
  const workspaceDir = join(stateDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(
    join(stateDir, "openclaw.json"),
    JSON.stringify({ agents: { list: [{ id, workspace: workspaceDir, default: true }] } }, null, 2),
  );
  writeFileSync(join(workspaceDir, "AGENTS.md"), `# ${id}\n${marker}\n`);
  writeFileSync(join(workspaceDir, "IDENTITY.md"), `- Name: ${id}\n`);
  return { stateDir, workspaceDir };
}

function assertNoTmpFiles(arboryHome: string, targetDir: string): void {
  expect(existsSync(join(arboryHome, "tmp"))).toBe(false);
  if (existsSync(targetDir)) {
    const leftovers = readdirSync(targetDir).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  }
}

describe("runMigrate noReplace protection against concurrent target creation", () => {
  it("preserves an OpenBot .zip that appears while migrate writes", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const oc = createOpenClawSource(root, "race-ob", "OC_SRC");
    const outDir = join(root, "out-ob");
    mkdirSync(outDir, { recursive: true });
    const zipTarget = join(outDir, "agent.zip");
    const sentinel = Buffer.from("CONCURRENT_OPENBOT_ZIP\x00\xff");

    let fired = false;
    raceHook.onTempOpen = (tempPath) => {
      if (!fired && basename(tempPath).startsWith(".agent.zip.")) {
        fired = true;
        writeFileSync(zipTarget, sentinel);
      }
    };

    await expect(
      runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        to: "openbot",
        outPath: zipTarget,
        arboryHome,
      }),
    ).rejects.toThrow(/appeared.*while migrate was running.*not replaced.*empty folder or a new file name/i);

    expect(fired).toBe(true);
    expect(readFileSync(zipTarget).equals(sentinel)).toBe(true);
    assertNoTmpFiles(arboryHome, outDir);
  });

  it("preserves a Buzz pack file that appears while migrate writes", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const oc = createOpenClawSource(root, "race-buzz", "OC_SRC");
    const buzzDir = join(root, "out-buzz");
    const sentinel = Buffer.from("CONCURRENT_BUZZ_FILE\n");

    const buzzPersona = join(buzzDir, "personas", "race-buzz.persona.md");
    let fired = false;
    raceHook.onTempOpen = (tempPath) => {
      if (!fired && tempPath.endsWith(".tmp")) {
        fired = true;
        mkdirSync(join(buzzDir, "personas"), { recursive: true });
        writeFileSync(buzzPersona, sentinel);
      }
    };

    await expect(
      runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        to: "buzz",
        outPath: buzzDir,
        arboryHome,
      }),
    ).rejects.toThrow(/appeared.*while migrate was running.*not replaced.*empty folder or a new file name/i);

    expect(fired).toBe(true);
    expect(readFileSync(buzzPersona).equals(sentinel)).toBe(true);
    assertNoTmpFiles(arboryHome, buzzDir);
    assertNoTmpFiles(arboryHome, join(buzzDir, "personas"));
  });

  it("preserves an OpenClaw planned file that appears while migrate writes", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const oc = createOpenClawSource(root, "race-oc", "OC_SRC");
    const targetDir = join(root, "out-oc");
    const sentinel = Buffer.from("CONCURRENT_OPENCLAW_FILE\n");

    let fired = false;
    raceHook.onTempOpen = (tempPath) => {
      if (!fired && basename(tempPath).startsWith(".arbory-")) {
        fired = true;
        writeFileSync(join(targetDir, "AGENTS.md"), sentinel);
      }
    };

    await expect(
      runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        to: "openclaw",
        outPath: targetDir,
        arboryHome,
      }),
    ).rejects.toThrow(/appeared.*while migrate was running.*not replaced.*empty folder or a new file name/i);

    expect(fired).toBe(true);
    expect(readFileSync(join(targetDir, "AGENTS.md")).equals(sentinel)).toBe(true);
    assertNoTmpFiles(arboryHome, targetDir);
  });

  it("preserves generated IDENTITY.md in OpenClaw restore if it appears while migrate writes", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const oc = createOpenClawSource(root, "race-oc-id", "OC_SRC");
    rmSync(join(oc.workspaceDir, "IDENTITY.md"));
    const targetDir = join(root, "out-oc-id");
    const sentinel = Buffer.from("CONCURRENT_IDENTITY_MD\n");

    let openCount = 0;
    raceHook.onTempOpen = (tempPath) => {
      if (basename(tempPath).startsWith(".arbory-")) {
        openCount += 1;
        // Inject IDENTITY.md on the first write so it exists before IDENTITY.md is generated at the end.
        if (openCount === 1) {
          writeFileSync(join(targetDir, "IDENTITY.md"), sentinel);
        }
      }
    };

    await expect(
      runMigrate({
        from: "openclaw",
        sourcePath: oc.stateDir,
        to: "openclaw",
        outPath: targetDir,
        arboryHome,
      }),
    ).rejects.toThrow(/appeared.*while migrate was running.*not replaced.*empty folder or a new file name/i);

    expect(openCount).toBeGreaterThan(0);
    expect(readFileSync(join(targetDir, "IDENTITY.md")).equals(sentinel)).toBe(true);
    assertNoTmpFiles(arboryHome, targetDir);
  });

  it("keeps plain runImport overwriting existing OpenBot .zip and Buzz pack by default", async () => {
    const root = makeTmp();
    const arboryHome = join(root, ".arbory");
    const oc = createOpenClawSource(root, "plain-imp", "NEW_DATA");
    const exp = await runExport({ from: "openclaw", sourcePath: oc.stateDir, arboryHome });

    const zipOut = join(root, "existing.zip");
    writeFileSync(zipOut, "OLD_ZIP");
    await runImport({ to: "openbot", bundle: exp.bundle, outPath: zipOut, arboryHome });
    expect(readFileSync(zipOut, "utf8")).not.toBe("OLD_ZIP");

    const buzzOut = join(root, "existing-buzz");
    const buzzPersonaOut = join(buzzOut, "personas", "plain-imp.persona.md");
    mkdirSync(join(buzzOut, "personas"), { recursive: true });
    writeFileSync(buzzPersonaOut, "OLD_PERSONA");
    await runImport({ to: "buzz", bundle: exp.bundle, outPath: buzzOut, arboryHome });
    expect(readFileSync(buzzPersonaOut, "utf8")).not.toBe("OLD_PERSONA");
  });
});
