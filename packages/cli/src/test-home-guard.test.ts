import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { OpenBotAdapter, resolveOpenBotRoot } from "@arbory/adapter-openbot";
import { OpenClawAdapter, resolveOpenClawStateDir } from "@arbory/adapter-openclaw";
import { describe, expect, it } from "vitest";
import { getArboryHome } from "./index.js";
import { RuntimeRegistry } from "./runtime-registry.js";

// The password database still names the real home after HOME is replaced.
const REAL_HOME = userInfo().homedir;
const OVERRIDE_PREFIX = /^(ARBORY|OPENCLAW|OPENBOT|BUZZ)_/;

function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + sep);
}

describe("test isolation: the suite never touches the real home", () => {
  it("replaces HOME and USERPROFILE and clears runtime overrides", () => {
    const testHome = process.env.VITEST_TEST_HOME;
    expect(testHome, "the test-wide home setup did not run").toBeTruthy();
    expect(testHome).not.toBe(REAL_HOME);
    expect(isInside(testHome!, tmpdir())).toBe(true);
    expect(homedir()).toBe(testHome);
    expect(process.env.HOME).toBe(testHome);
    expect(process.env.USERPROFILE).toBe(testHome);
    expect(Object.keys(process.env).filter((key) => OVERRIDE_PREFIX.test(key))).toEqual([]);
  });

  it("gives child processes the same home and no overrides", () => {
    const out = execFileSync(process.execPath, [
      "-e",
      "process.stdout.write(JSON.stringify({ home: require('node:os').homedir(), keys: Object.keys(process.env) }))",
    ]).toString();
    const child = JSON.parse(out) as { home: string; keys: string[] };
    expect(process.env.VITEST_TEST_HOME).toBeTruthy();
    expect(child.home).toBe(process.env.VITEST_TEST_HOME);
    expect(child.keys.filter((key) => OVERRIDE_PREFIX.test(key))).toEqual([]);
  });

  it("resolves discovery and the identity registry inside the test home", async () => {
    const testHome = process.env.VITEST_TEST_HOME;
    expect(testHome).toBeTruthy();
    const resolved = [resolveOpenClawStateDir(), resolveOpenBotRoot(), getArboryHome()];
    for (const path of resolved) {
      expect(isInside(path, testHome!), path).toBe(true);
    }

    // Discovery with no options at all is the call that could reach the real home.
    const workspace = join(testHome!, ".openclaw", "workspace");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# Rules\n");
    const found = await new OpenClawAdapter().discover();
    expect(found.map((a) => a.workspace_path)).toEqual([workspace]);
    expect(existsSync(join(testHome!, ".arbory", "identities.json"))).toBe(true);
    for (const agent of await new OpenBotAdapter().discover()) {
      expect(isInside(agent.workspace_path, testHome!), agent.workspace_path).toBe(true);
    }
    const registry = new RuntimeRegistry();
    for (const agent of await registry.discoverAll()) {
      expect(isInside(agent.workspace_path, testHome!), agent.workspace_path).toBe(true);
    }
  });
});
