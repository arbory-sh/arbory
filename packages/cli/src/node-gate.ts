export interface ParsedNodeVersion {
  major: number;
  minor: number;
  patch: number;
}

export const REQUIRED_NODE_RANGE = "^22.13.0 || >=23.4.0";

export function parseNodeVersion(versionString: string): ParsedNodeVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(versionString.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Checks whether `versionString` satisfies `^22.13.0 || >=23.4.0`
 * (the minimum Node.js versions with unflagged `node:sqlite` DatabaseSync,
 * global `fetch`, and global `WebSocket`).
 */
export function isSupportedNodeVersion(versionString: string): boolean {
  const parsed = parseNodeVersion(versionString);
  if (!parsed) return false;
  if (parsed.major >= 24) return true;
  if (parsed.major === 23) return parsed.minor >= 4;
  if (parsed.major === 22) return parsed.minor >= 13;
  return false;
}

export function formatUnsupportedNodeMessage(versionString: string): string {
  const cleaned = versionString.trim().replace(/^v/, "") || "unknown";
  const parsed = parseNodeVersion(versionString);
  if (parsed && parsed.major === 23 && parsed.minor < 4) {
    return `Arbory needs Node.js 23.4 or newer on the 23.x line (found v${cleaned}). Install Node 22 LTS or 24 LTS from https://nodejs.org and try again.`;
  }
  return `Arbory needs Node.js 22.13 or newer (found v${cleaned}). Install Node 22 LTS or 24 LTS from https://nodejs.org and try again.`;
}

/**
 * Suppresses only Node.js's ExperimentalWarning for `node:sqlite` on Node 22.13+ / 23.4+,
 * leaving all other warnings intact.
 */
export function installSqliteWarningFilter(): void {
  const originalEmitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const message = typeof warning === "string" ? warning : (warning?.message ?? "");
    const typeArg =
      typeof args[0] === "string"
        ? args[0]
        : (args[0] as { type?: string } | undefined)?.type;
    const warningName =
      typeof warning === "object" && warning !== null ? warning.name : typeArg;
    if (
      (warningName === "ExperimentalWarning" || typeArg === "ExperimentalWarning") &&
      message.includes("SQLite is an experimental feature")
    ) {
      return;
    }
    return (originalEmitWarning as (...a: unknown[]) => void)(warning, ...args);
  }) as typeof process.emitWarning;
}
