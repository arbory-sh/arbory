import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "./hash.js";

const hooks = vi.hoisted(() => ({
  onLinkSync: null as null | ((existingPath: string, newPath: string) => void),
  onAfterRenameSync: null as null | ((oldPath: string, newPath: string) => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync(existingPath: Parameters<typeof actual.linkSync>[0], newPath: Parameters<typeof actual.linkSync>[1]) {
      hooks.onLinkSync?.(String(existingPath), String(newPath));
      return actual.linkSync(existingPath, newPath);
    },
    renameSync(oldPath: Parameters<typeof actual.renameSync>[0], newPath: Parameters<typeof actual.renameSync>[1]) {
      actual.renameSync(oldPath, newPath);
      hooks.onAfterRenameSync?.(String(oldPath), String(newPath));
    },
  };
});

import { createFileInsideRoot, removeFileInsideRootIfUnchanged } from "./atomic-write.js";

const tmpDirs: string[] = [];

function makeTmp(prefix = "arbory-atomic-notes-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function tempFilesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith(".arbory-") && name.endsWith(".tmp"));
}

afterEach(() => {
  hooks.onLinkSync = null;
  hooks.onAfterRenameSync = null;
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("createFileInsideRoot", () => {
  it("creates a new file with nlink 1, mode 0600, exact bytes, and no leftover temp files", () => {
    const root = makeTmp();
    const bytes = new TextEncoder().encode("hello note\n");
    const rel = "memory/2026-12-24-note-0a1b2c3d.md";

    createFileInsideRoot(root, rel, bytes, { mode: 0o600 });

    const abs = join(root, rel);
    expect(readFileSync(abs).equals(Buffer.from(bytes))).toBe(true);
    const st = lstatSync(abs);
    expect(st.isFile()).toBe(true);
    expect(st.nlink).toBe(1);
    if (process.platform !== "win32") {
      expect(st.mode & 0o777).toBe(0o600);
    }
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });

  it("refuses with EEXIST when a regular file already exists and leaves it unchanged", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-11111111.md";
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "existing\n");

    expect(() => createFileInsideRoot(root, rel, new TextEncoder().encode("new\n"))).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(readFileSync(abs, "utf8")).toBe("existing\n");
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });

  it("refuses a dangling symlink (path guard) and leaves it unchanged", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-22222222.md";
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    symlinkSync("missing-target", abs);

    expect(() => createFileInsideRoot(root, rel, new TextEncoder().encode("new\n"))).toThrow(/symlink/i);
    expect(lstatSync(abs).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dirname(abs), "missing-target"))).toBe(false);
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });

  it("refuses with EEXIST when a directory exists at the path and leaves it unchanged", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-33333333.md";
    const abs = join(root, rel);
    mkdirSync(abs, { recursive: true });

    expect(() => createFileInsideRoot(root, rel, new TextEncoder().encode("new\n"))).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(lstatSync(abs).isDirectory()).toBe(true);
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });

  it("refuses when parent directory is a symlink pointing outside root", () => {
    const root = makeTmp();
    const outside = makeTmp("arbory-outside-");
    symlinkSync(outside, join(root, "memory"));

    expect(() =>
      createFileInsideRoot(root, "memory/2026-12-24-note-44444444.md", new TextEncoder().encode("escape\n")),
    ).toThrow(/symlink|root|outside/i);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses with EEXIST and cleans temp file if another file appears during create", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-55555555.md";
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });

    let raced = false;
    hooks.onLinkSync = (_existing, target) => {
      if (basename(target) === basename(abs) && !raced) {
        raced = true;
        writeFileSync(abs, "appeared first\n");
      }
    };

    expect(() => createFileInsideRoot(root, rel, new TextEncoder().encode("remote note\n"))).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(raced).toBe(true);
    expect(readFileSync(abs, "utf8")).toBe("appeared first\n");
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });
});

describe("removeFileInsideRootIfUnchanged", () => {
  const bytes = new TextEncoder().encode("agreed note text\n");
  const digest = sha256Hex(bytes);

  it("removes file when sha256 matches and leaves no temp files", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-66666661.md";
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes, { mode: 0o600 });

    const res = removeFileInsideRootIfUnchanged(root, rel, digest);
    expect(res).toEqual({ outcome: "removed" });
    expect(existsSync(abs)).toBe(false);
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });

  it("returns changed and keeps text at original name when content differs", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-66666662.md";
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "modified by agent\n", { mode: 0o600 });

    const res = removeFileInsideRootIfUnchanged(root, rel, digest);
    expect(res).toEqual({ outcome: "changed" });
    expect(readFileSync(abs, "utf8")).toBe("modified by agent\n");
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });

  it("returns changed and leaves a symlink untouched", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-66666663.md";
    const abs = join(root, rel);
    const target = join(root, "real.md");
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(target, bytes);
    symlinkSync(target, abs);

    const res = removeFileInsideRootIfUnchanged(root, rel, digest);
    expect(res).toEqual({ outcome: "changed" });
    expect(lstatSync(abs).isSymbolicLink()).toBe(true);
    expect(readFileSync(target).equals(Buffer.from(bytes))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "returns changed and leaves an executable file untouched",
    () => {
      const root = makeTmp();
      const rel = "memory/2026-12-24-note-66666664.md";
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, bytes, { mode: 0o700 });
      chmodSync(abs, 0o700);

      const res = removeFileInsideRootIfUnchanged(root, rel, digest);
      expect(res).toEqual({ outcome: "changed" });
      expect(existsSync(abs)).toBe(true);
      expect(statSync(abs).mode & 0o111).not.toBe(0);
    },
  );

  it("returns changed when the file is missing", () => {
    const root = makeTmp();
    mkdirSync(join(root, "memory"), { recursive: true });
    const rel = "memory/2026-12-24-note-66666665.md";

    const res = removeFileInsideRootIfUnchanged(root, rel, digest);
    expect(res).toEqual({ outcome: "changed" });
  });

  it("refuses when parent folder is a symlink pointing outside root", () => {
    const root = makeTmp();
    const outside = makeTmp("arbory-outside-");
    const target = join(outside, "2026-12-24-note-66666666.md");
    writeFileSync(target, bytes);
    symlinkSync(outside, join(root, "memory"));

    expect(() => removeFileInsideRootIfUnchanged(root, "memory/2026-12-24-note-66666666.md", digest)).toThrow(
      /symlink|root|outside/i,
    );
    expect(readFileSync(target).equals(Buffer.from(bytes))).toBe(true);
  });

  it("keeps moved text under kept_as when original name is taken again during restore", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-66666667.md";
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "agent changed text\n", { mode: 0o600 });

    let raced = false;
    hooks.onLinkSync = (_existing, target) => {
      if (basename(target) === basename(abs) && !raced) {
        raced = true;
        writeFileSync(abs, "new file took name\n");
      }
    };

    const res = removeFileInsideRootIfUnchanged(root, rel, digest);
    expect(raced).toBe(true);
    expect(res.outcome).toBe("changed");
    if (res.outcome !== "changed" || !res.kept_as) {
      throw new Error(`Expected kept_as in result, got ${JSON.stringify(res)}`);
    }
    expect(res.kept_as).toMatch(/^memory\/2026-12-24-note-66666667-kept-[0-9a-f]{8}\.md$/);
    expect(readFileSync(abs, "utf8")).toBe("new file took name\n");
    expect(readFileSync(join(root, res.kept_as), "utf8")).toBe("agent changed text\n");
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });

  it("leaves changed text under a visible -kept- name with no hidden temp file if killed after move and restore fails", () => {
    const root = makeTmp();
    const rel = "memory/2026-12-24-note-66666668.md";
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "changed just before kill\n", { mode: 0o600 });

    hooks.onAfterRenameSync = () => {
      throw new Error("simulated crash after rename");
    };
    hooks.onLinkSync = () => {
      throw new Error("simulated restore failure");
    };

    expect(() => removeFileInsideRootIfUnchanged(root, rel, digest)).toThrow("simulated crash after rename");
    const entries = readdirSync(dirname(abs));
    const kept = entries.filter((name) => /^2026-12-24-note-66666668-kept-[0-9a-f]{8}\.md$/.test(name));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dirname(abs), kept[0]!), "utf8")).toBe("changed just before kill\n");
    expect(tempFilesIn(dirname(abs))).toEqual([]);
  });
});
