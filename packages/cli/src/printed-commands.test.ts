/** Commands and paths are printed so that a person or an agent can paste them into a shell as they are. */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cliCommand, HIDDEN_PATH, shownPath } from "./cli-command.js";
import { renderDaemonServiceConfig } from "./index.js";
import { agentWord, formatConflict, formatKeptForExport, type Conflict } from "./kept-copy.js";
import { formatNoAgentsMessage, formatUnsupportedRuntimeMessage } from "./runtime-registry.js";
import { formatHeldBackReport } from "./scan-protocol.js";

const synthToken = () => ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const CLI_BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "bin.js");
const HIDDEN = "(path not shown: it looks like a secret)";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbory-printed-")));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

/** Runs a printed line the way a pasted one runs. */
const paste = (line: string, cwd: string) =>
  execFileSync("/bin/sh", ["-c", line], {
    cwd,
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd },
    encoding: "utf8",
  });

/** Folder names that a shell would split, expand or run when they are not quoted. */
const FOLDERS = ["my tools", "it's", 'say "hi"', "$(touch ran)", "`touch ran`", "two\nlines", "a;b&c|d"];

describe("the command that runs this CLI again", () => {
  const notOnPath = { PATH: "/nonexistent" };

  it.each(FOLDERS)("runs the script, and nothing else, from a folder named %j", (name) => {
    const tmp = makeTmp();
    mkdirSync(join(tmp, name, "bin"), { recursive: true });
    writeFileSync(join(tmp, name, "bin.js"), "process.stdout.write(process.argv.slice(2).join())");
    writeFileSync(join(tmp, name, "bin", "arbory"), '#!/bin/sh\nprintf %s "$1"\n');
    chmodSync(join(tmp, name, "bin", "arbory"), 0o755);

    for (const script of [join(tmp, name, "bin.js"), join(tmp, name, "bin", "arbory")]) {
      expect(paste(`${cliCommand(notOnPath, script)} scan`, tmp)).toBe("scan");
    }
    expect(existsSync(join(tmp, "ran"))).toBe(false);
  });

  it("never lets a script path that starts with a dash be read as an option", () => {
    const tmp = makeTmp();
    mkdirSync(join(tmp, "-dash"));
    writeFileSync(join(tmp, "-dash", "bin.js"), "process.stdout.write(process.argv.slice(2).join())");
    expect(paste(`${cliCommand(notOnPath, "-dash/bin.js")} scan`, tmp)).toBe("scan");
  });

  it("is not suggested when the path of the script looks like it contains a secret", () => {
    const token = synthToken();
    expect(cliCommand(notOnPath, `/opt/${token}/bin.js`)).toBeNull();
    expect(cliCommand(notOnPath, `/opt/${token}/bin/arbory`)).toBeNull();
    vi.spyOn(process, "cwd").mockReturnValue(`/home/a/${token}`);
    expect(cliCommand(notOnPath, "dist/bin.js")).toBeNull();
    // npx names no path.
    expect(cliCommand(notOnPath, `/home/${token}/.npm/_npx/1/node_modules/.bin/arbory`)).toBe("npx @arbory/cli");
  });
});

const CONFLICT = {
  label: "Atlas",
  agent: { runtime: "openclaw", runtime_agent_id: "main", agent_uid: "uid-1" },
  cause: "web_edit",
  remote: { files: [] },
  local: { candidates: [], source: { runtime: "openclaw" } },
} as unknown as Conflict;

describe("a path option in a printed command", () => {
  it.each(["stateDir", "openbotRoot", "openbotExport"] as const)(
    "is checked as a complete path: %s",
    (option) => {
      const token = synthToken();
      vi.spyOn(process, "cwd").mockReturnValue(`/home/a/${token}`);
      const message = formatConflict(CONFLICT, { [option]: "state" });
      expect(message).not.toContain(token);
      // No command is printed that would read other state or ask a shell to redirect.
      expect(message).not.toContain("Run:");
      expect(message).not.toContain("<path>");
      expect(message).toContain("add --replace-copy");
      expect(message).toContain("Not shown, because it looks like a secret: the path of --");
    },
  );

  it("is quoted when it can be shown", () => {
    const message = formatConflict(CONFLICT, { stateDir: "/srv/$(touch ran)" });
    expect(message).toContain("Run: arbory sync openclaw:main --state-dir '/srv/$(touch ran)' --replace-copy");
  });

  it("gives words, not a command, for an export whose path cannot be shown", () => {
    const token = synthToken();
    vi.spyOn(process, "cwd").mockReturnValue(`/home/a/${token}`);
    const message = formatKeptForExport(
      "Atlas",
      { runtime_agent_id: "agent-7" },
      { rule: "older", reason: "it is older" },
      "export.zip",
    );
    expect(message).not.toContain(token);
    expect(message).not.toContain("arbory sync");
    expect(message).not.toContain("<file>");
    expect(message).toContain("give the export's path with --openbot-export");
  });
});

describe("the word that names an agent in a command", () => {
  const agent = (id: string) => ({ runtime: "openclaw" as const, runtime_agent_id: id, agent_uid: "uid-1" });

  it("is the quoted id, or the uid when the id cannot be printed as it is", () => {
    expect(agentWord(agent("main"))).toBe("openclaw:main");
    expect(agentWord(agent("$(touch ran)"))).toBe("'openclaw:$(touch ran)'");
    expect(agentWord(agent(synthToken()))).toBe("uid-1");
    expect(agentWord(agent("two\nlines"))).toBe("uid-1");
  });
});

describe("a path in a printed message", () => {
  const found = (path: string) => formatUnsupportedRuntimeMessage({ runtime: "buzz", path });

  it("is one shell word in the Buzz backup command", () => {
    const line = found("/home/a/$(touch ran)/.buzz").split("To back it up, use: ")[1]!;
    expect(line).toBe("arbory export --from buzz --source '/home/a/$(touch ran)/.buzz' --out ./buzz-backup.zip");
  });

  it("is hidden, with words for the command, when it looks like a secret", () => {
    const token = synthToken();
    const message = found(`/home/${token}/.buzz`);
    expect(message).not.toContain(token);
    expect(message).toContain(HIDDEN);
    expect(message).not.toContain("arbory export");
    expect(formatNoAgentsMessage({ stateDir: `/x/${token}`, openbotRoot: `/y/${token}` })).not.toContain(token);
  });

  it("is hidden when only a part that .. cancels looks like a secret", () => {
    const token = synthToken();
    expect(shownPath(`/tmp/${token}/../backup.zip`)).toBe(HIDDEN_PATH);
    expect(shownPath("/tmp/plain/../backup.zip")).toBe("/tmp/plain/../backup.zip");
    expect(cliCommand({ PATH: "" }, `/tmp/${token}/../bin.js`)).toBeNull();
    expect(found(`/tmp/${token}/../.buzz`)).not.toContain(token);
  });

  it("is hidden in the .arboryignore advice, as is a file name that looks like a secret", () => {
    const token = synthToken();
    const report = formatHeldBackReport({
      agent: {
        runtime: "openclaw",
        display_name: "Atlas",
        workspace_path: `/home/${token}/ws`,
      } as Parameters<typeof formatHeldBackReport>[0]["agent"],
      paths: [`notes-${token}.md`, "plain.md"],
      labels: { [`notes-${token}.md`]: "a file whose name looks like a secret" },
      findings: [],
      verb: "Added",
    });
    expect(report.details).not.toContain(token);
    expect(report.details).toContain("    plain.md");
  });

  it("stops a service definition that would hold a secret", () => {
    const token = synthToken();
    vi.spyOn(process, "cwd").mockReturnValue(`/home/a/${token}`);
    for (const platform of ["linux", "macos"] as const) {
      expect(() => renderDaemonServiceConfig(platform, { binPath: "/usr/bin/arbory", stateDir: "state" })).toThrow(
        /No service definition is printed/,
      );
    }
  });

  it("is hidden in what discover, export and restore print", () => {
    const token = synthToken();
    const tmp = join(makeTmp(), token);
    const ws = join(tmp, "openclaw", "workspace");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), "# One\n");
    const cli = (...args: string[]) =>
      execFileSync(process.execPath, [CLI_BIN_PATH, ...args], {
        cwd: tmp,
        env: { ...process.env, ARBORY_HOME: join(tmp, "home") },
        encoding: "utf8",
      });

    const discovered = cli("discover", "--state-dir", "openclaw");
    expect(discovered).toContain(`workspace path: ${HIDDEN}`);
    expect(discovered).not.toContain(token);

    const exported = cli("export", "main", "--state-dir", "openclaw", "--out", join(tmp, "backup.zip"));
    expect(exported).toContain(`to ${HIDDEN}`);
    expect(exported).not.toContain(token);

    const restored = cli("restore", "backup.zip", "--target", "restored");
    expect(restored).toContain(`to ${HIDDEN}`);
    expect(restored).toContain("Add an OpenClaw agent");
    expect(restored).not.toContain("openclaw agents add main");
    expect(restored).not.toContain(token);
  });
});
