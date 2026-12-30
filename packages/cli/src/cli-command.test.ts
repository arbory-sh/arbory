import { describe, expect, it } from "vitest";
import { cliCommand } from "./cli-command.js";

describe("the command discover suggests", () => {
  const notOnPath = { PATH: "/nonexistent" };

  it("is how the CLI was started when arbory is not on the PATH", () => {
    expect(cliCommand(notOnPath, "/opt/x/bin.js")).toBe("node /opt/x/bin.js");
    expect(cliCommand(notOnPath, "/opt/my tools/bin.js")).toBe("node '/opt/my tools/bin.js'");
    expect(cliCommand(notOnPath, "/home/a/.npm/_npx/1a2b/node_modules/.bin/arbory")).toBe("npx @arbory/cli");
  });

  it("is the path of the arbory link that started it, when that is not on the PATH", () => {
    expect(cliCommand(notOnPath, "/repo/node_modules/.bin/arbory")).toBe("/repo/node_modules/.bin/arbory");
    expect(cliCommand(notOnPath, "/opt/my tools/bin/arbory")).toBe("'/opt/my tools/bin/arbory'");
  });

  it("is left out when there is no command the user could type", () => {
    expect(cliCommand(notOnPath, "/repo/packages/cli/src/bin.ts")).toBeNull();
    expect(cliCommand(notOnPath, "")).toBeNull();
  });
});
