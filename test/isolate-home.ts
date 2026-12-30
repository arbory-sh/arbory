/**
 * Runs before every test file (see vitest.config.ts). Discovery, the identity registry and the CLI
 * all default to the user's home, so a test that forgets one option would read or change real files.
 * This gives the test process, and every child that inherits its environment, an empty home.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const testHome = mkdtempSync(join(tmpdir(), "arbory-test-home-"));

for (const key of Object.keys(process.env)) {
  // XDG_CONFIG_HOME and APPDATA would lead to the OpenBot app data of the person who runs the tests.
  if (/^(ARBORY|OPENCLAW|OPENBOT|BUZZ)_/i.test(key) || /^(XDG_CONFIG_HOME|APPDATA)$/i.test(key)) delete process.env[key];
}
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.VITEST_TEST_HOME = testHome;

afterAll(() => {
  rmSync(testHome, { recursive: true, force: true });
});
