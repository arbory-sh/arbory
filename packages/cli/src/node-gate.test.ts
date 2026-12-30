import { afterEach, describe, expect, it } from "vitest";
import {
  formatUnsupportedNodeMessage,
  installSqliteWarningFilter,
  isSupportedNodeVersion,
  parseNodeVersion,
} from "./node-gate.js";

describe("Node version gate", () => {
  const originalEmitWarning = process.emitWarning;

  afterEach(() => {
    process.emitWarning = originalEmitWarning;
  });

  it("parses semver strings with or without leading v", () => {
    expect(parseNodeVersion("22.13.0")).toEqual({ major: 22, minor: 13, patch: 0 });
    expect(parseNodeVersion("v24.2.1")).toEqual({ major: 24, minor: 2, patch: 1 });
    expect(parseNodeVersion("not-a-version")).toBeNull();
  });

  it("accepts ^22.13.0 || >=23.4.0 and rejects older versions", () => {
    // Supported
    expect(isSupportedNodeVersion("22.13.0")).toBe(true);
    expect(isSupportedNodeVersion("22.24.0")).toBe(true);
    expect(isSupportedNodeVersion("23.4.0")).toBe(true);
    expect(isSupportedNodeVersion("23.11.0")).toBe(true);
    expect(isSupportedNodeVersion("24.0.0")).toBe(true);
    expect(isSupportedNodeVersion("24.24.0")).toBe(true);
    expect(isSupportedNodeVersion("25.1.0")).toBe(true);

    // Unsupported
    expect(isSupportedNodeVersion("18.20.4")).toBe(false);
    expect(isSupportedNodeVersion("20.11.1")).toBe(false);
    expect(isSupportedNodeVersion("20.20.2")).toBe(false);
    expect(isSupportedNodeVersion("21.7.3")).toBe(false);
    expect(isSupportedNodeVersion("22.0.0")).toBe(false);
    expect(isSupportedNodeVersion("22.12.9")).toBe(false);
    expect(isSupportedNodeVersion("23.0.0")).toBe(false);
    expect(isSupportedNodeVersion("23.3.9")).toBe(false);
    expect(isSupportedNodeVersion("invalid")).toBe(false);
  });

  it("formats clear single-line guidance for unsupported Node versions", () => {
    const msg20 = formatUnsupportedNodeMessage("20.11.1");
    expect(msg20).toBe(
      "Arbory needs Node.js 22.13 or newer (found v20.11.1). Install Node 22 LTS or 24 LTS from https://nodejs.org and try again.",
    );

    const msg23 = formatUnsupportedNodeMessage("23.2.0");
    expect(msg23).toContain("found v23.2.0");
    expect(msg23).toContain("https://nodejs.org");
  });

  it("suppresses only the node:sqlite ExperimentalWarning and preserves other warnings", () => {
    const forwarded: Array<{ warning: string | Error; args: unknown[] }> = [];
    process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
      forwarded.push({ warning, args });
    }) as typeof process.emitWarning;

    installSqliteWarningFilter();

    process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");
    process.emitWarning(
      new Error("SQLite is an experimental feature and might change at any time"),
      { type: "ExperimentalWarning" },
    );
    expect(forwarded).toHaveLength(0);

    process.emitWarning("Some other experimental feature", "ExperimentalWarning");
    process.emitWarning("Custom deprecation", "DeprecationWarning");
    expect(forwarded).toHaveLength(2);
  });
});
