import {
  formatUnsupportedNodeMessage,
  installSqliteWarningFilter,
  isSupportedNodeVersion,
} from "./node-gate.js";

if (!isSupportedNodeVersion(process.versions.node)) {
  process.stderr.write(`${formatUnsupportedNodeMessage(process.versions.node)}\n`);
  process.exit(1);
}

installSqliteWarningFilter();
// @ts-expect-error -- ./cli.js is emitted alongside ./bin.js in the bundled release package
await import("./cli.js");
