import { shellWord } from "@arbory/core";
import { accessSync, constants } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { containsSecret } from "./outbound.js";

function isOnPath(name: string, env: Record<string, string | undefined>): boolean {
  const names = process.platform === "win32" ? [`${name}.cmd`, `${name}.exe`] : [name];
  return (env.PATH ?? env.Path ?? "")
    .split(delimiter)
    // npx and package scripts add these for their own process only; the user's shell has neither.
    .filter((dir) => dir && !/node_modules|_npx/.test(dir))
    .some((dir) =>
      names.some((file) => {
        try {
          accessSync(join(dir, file), constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }),
    );
}

export const HIDDEN_PATH = "(path not shown: it looks like a secret)";

/**
 * Whether a path may be printed. The complete path is checked: a relative one is printed by some
 * callers only after it is resolved, and the folder it is resolved from can hold the secret. The
 * path as given is checked too: resolving drops a part that `..` cancels.
 */
export function isSecretPath(path: string): boolean {
  return containsSecret(path) || containsSecret(resolve(path));
}

/** A path for a message, as it was given, or a note in its place when it looks like a secret. */
export function shownPath(path: string): string {
  return isSecretPath(path) ? HIDDEN_PATH : path;
}

/**
 * How the user can run this CLI again, for suggested commands: `arbory` when it is on the PATH,
 * otherwise the way it was started. Null when neither is known, or when the path it was started
 * from looks like a secret: then no command is suggested.
 */
export function cliCommand(
  env: Record<string, string | undefined> = process.env,
  script: string | undefined = process.argv[1],
): string | null {
  if (isOnPath("arbory", env)) return "arbory";
  if (!script) return null;
  if (/[\\/]_npx[\\/]/.test(script)) return "npx @arbory/cli";
  // An installed `arbory` link whose folder is not on the PATH.
  const link = basename(script) === "arbory";
  if (!link && !script.endsWith(".js")) return null;
  if (isSecretPath(script)) return null;
  // Quoting does not stop a leading dash from being read as an option.
  const word = shellWord(script.startsWith("-") ? `./${script}` : script);
  return link ? word : `node ${word}`;
}

let suggested: string | null = "arbory";

/** Set by the binary to `cliCommand()`. A program that uses the library suggests `arbory`. */
export function useCliCommand(command: string | null): void {
  suggested = command;
}

/** A command to suggest, such as `arbory scan`; null when the user has none that they could type. */
export function suggestCommand(args: string): string | null {
  return suggested === null ? null : `${suggested} ${args}`;
}
