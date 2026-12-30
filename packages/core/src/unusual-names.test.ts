import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasNonUtf8Path, isNamedLeftOut, realPathText } from "./unusual-names.js";
import {
  BACKSLASH_FOLDER_DETAIL,
  BACKSLASH_NAME_DETAIL,
  DRIVE_NAME_DETAIL,
  LINK_THROUGH_NOT_UTF8_DETAIL,
  MEMORY_SLUG_DETAIL,
  NESTED_REPOSITORY_DETAIL,
  NOT_UTF8_FOLDER_DETAIL,
  NOT_UTF8_LINK_DETAIL,
  NOT_UTF8_NAME_DETAIL,
} from "./types.js";

const itLinux = process.platform === "linux" ? it : it.skip;

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-core-unusual-")));
  tmpDirs.push(dir);
  return dir;
}

function bufJoin(...parts: Array<string | Uint8Array>): Buffer {
  return Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "utf8") : Buffer.from(p))));
}

describe("hasNonUtf8Path", () => {
  it("returns false when relPath has no U+FFFD or contains bad segments or NUL", () => {
    const root = makeTmp();
    writeFileSync(join(root, "plain.txt"), "ok");
    expect(hasNonUtf8Path(root, "plain.txt")).toBe(false);
    expect(hasNonUtf8Path(root, "a/../b\uFFFD.txt")).toBe(false);
    expect(hasNonUtf8Path(root, "./b\uFFFD.txt")).toBe(false);
    expect(hasNonUtf8Path(root, "/b\uFFFD.txt")).toBe(false);
    expect(hasNonUtf8Path(root, "a//b\uFFFD.txt")).toBe(false);
    expect(hasNonUtf8Path(root, "b\uFFFD\0.txt")).toBe(false);
    expect(hasNonUtf8Path(join(root, "does-not-exist"), "b\uFFFD.txt")).toBe(false);
  });

  itLinux("matches raw non-UTF-8 files and directories without following symlinks", () => {
    const root = makeTmp();
    const outside = makeTmp();
    writeFileSync(bufJoin(root, "/a", [0xff], ".png"), "bad");
    writeFileSync(join(root, "real\uFFFD.png"), "utf8");
    mkdirSync(bufJoin(root, "/dir", [0xff]), { recursive: true });
    writeFileSync(bufJoin(root, "/dir", [0xff], "/inside.md"), "inside");

    expect(hasNonUtf8Path(root, "a\uFFFD.png")).toBe(true);
    expect(hasNonUtf8Path(root, "missing\uFFFD.png")).toBe(false);
    expect(hasNonUtf8Path(root, "real\uFFFD.png")).toBe(false);
    expect(hasNonUtf8Path(root, "dir\uFFFD/inside.md")).toBe(true);
    expect(hasNonUtf8Path(root, "dir\uFFFD/nope.md")).toBe(false);

    // Intermediate symlink with invalid UTF-8 name must not be traversed.
    mkdirSync(join(outside, "sub"));
    writeFileSync(join(outside, "sub", "secret.md"), "secret");
    symlinkSync(join(outside, "sub"), bufJoin(root, "/link", [0xff]));
    expect(hasNonUtf8Path(root, "link\uFFFD/secret.md")).toBe(false);

    // Leaf symlink with invalid UTF-8 name still matches itself.
    symlinkSync(join(outside, "sub", "secret.md"), bufJoin(root, "/leaf", [0xff]));
    expect(hasNonUtf8Path(root, "leaf\uFFFD")).toBe(true);
  });

  itLinux("throws in realPathText when target real path is not valid UTF-8", () => {
    const root = makeTmp();
    const badFile = bufJoin(root, "/x", [0xff]);
    writeFileSync(badFile, "x");
    const link = join(root, "link");
    symlinkSync(badFile, link);
    expect(() => realPathText(link)).toThrow(/not valid UTF-8/i);
    expect(realPathText(root)).toBe(root);
  });
});

describe("isNamedLeftOut", () => {
  it("includes isNameSkip entries plus link/memory name details and excludes unrelated skips", () => {
    expect(isNamedLeftOut({ path: "a\\b", reason: "excluded_by_adapter", detail: BACKSLASH_NAME_DETAIL })).toBe(true);
    expect(isNamedLeftOut({ path: "a\\b", reason: "excluded_by_adapter", detail: BACKSLASH_FOLDER_DETAIL })).toBe(true);
    expect(isNamedLeftOut({ path: "C:x", reason: "excluded_by_adapter", detail: DRIVE_NAME_DETAIL })).toBe(true);
    expect(isNamedLeftOut({ path: "a\uFFFD", reason: "excluded_by_adapter", detail: NOT_UTF8_NAME_DETAIL })).toBe(true);
    expect(isNamedLeftOut({ path: "d\uFFFD", reason: "excluded_by_adapter", detail: NOT_UTF8_FOLDER_DETAIL })).toBe(true);
    expect(isNamedLeftOut({ path: "l\uFFFD", reason: "symlink_escape", detail: NOT_UTF8_LINK_DETAIL })).toBe(true);
    expect(isNamedLeftOut({ path: "l", reason: "symlink_escape", detail: LINK_THROUGH_NOT_UTF8_DETAIL })).toBe(true);
    expect(isNamedLeftOut({ path: "nip-ae:mem/a\\b", reason: "excluded_by_adapter", detail: MEMORY_SLUG_DETAIL })).toBe(true);

    expect(isNamedLeftOut({ path: "repo", reason: "excluded_by_adapter", detail: NESTED_REPOSITORY_DETAIL })).toBe(false);
    expect(isNamedLeftOut({ path: ".mcp.json", reason: "excluded_by_adapter", detail: "Raw .mcp.json excluded" })).toBe(false);
    expect(isNamedLeftOut({ path: "big.md", reason: "size_limit", detail: "too big" })).toBe(false);
  });
});
