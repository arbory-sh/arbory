import { bundleSourceOf, type AgentIdentityRegistry, type BundlePayload, type RuntimeKind } from "@arbory/core";
import { makeMoveList, type MoveList } from "@arbory/move";
import { lstatSync, readdirSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import { shownPath } from "./cli-command.js";
import { BlockError } from "./display.js";
import {
  resolveOpenBotZipPath,
  runExport,
  runImport,
  type ImportCommandResult,
} from "./index.js";

export interface MigrateCommandParams {
  from: RuntimeKind;
  sourcePath: string;
  to: RuntimeKind;
  outPath: string;
  agentKey?: string;
  engramsPath?: string;
  stateDir?: string;
  openbotRoot?: string;
  allowlistHashes?: ReadonlySet<string>;
  arboryHome?: string;
  identityRegistry?: AgentIdentityRegistry;
  signal?: AbortSignal;
  onWarning?: (message: string) => void;
  onList?: (list: MoveList) => void;
  onSkipped?: (skipped: BundlePayload["manifest"]["skipped"]) => void;
  confirmMove?: (list: MoveList, targetPath: string) => Promise<boolean>;
  confirmOverwrite?: (targetPath: string) => Promise<boolean>;
}

export interface MigrateCommandResult extends ImportCommandResult {
  bundle: BundlePayload;
  list: MoveList;
  notes: string[];
  exportWarnings: string[];
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function resolvedTargetPath(to: RuntimeKind, outPath: string, bundle: BundlePayload): string {
  return to === "openbot" ? resolveOpenBotZipPath(outPath, bundle) : resolve(outPath);
}

function existingTarget(to: RuntimeKind, outPath: string, bundle: BundlePayload): string | null {
  if (to === "openbot") {
    const zipPath = resolveOpenBotZipPath(outPath, bundle);
    return lstatOrNull(zipPath) ? zipPath : null;
  }
  // OpenClaw and Buzz: a link, a file, or a non-empty folder can hold existing content.
  const absOut = resolve(outPath);
  const st = lstatOrNull(absOut);
  if (!st) return null;
  if (!st.isDirectory()) return absOut;
  return readdirSync(absOut).length > 0 ? absOut : null;
}

/**
 * Secret-scanned migration from one runtime to another in memory. No temporary bundle is written
 * to disk, and existing target files are never replaced without explicit confirmation.
 */
export async function runMigrate(params: MigrateCommandParams): Promise<MigrateCommandResult> {
  const exportRes = await runExport({
    from: params.from,
    sourcePath: params.sourcePath,
    stateDir: params.stateDir,
    openbotRoot: params.openbotRoot,
    agentKey: params.agentKey,
    engramsPath: params.engramsPath,
    allowlistHashes: params.allowlistHashes,
    arboryHome: params.arboryHome,
    identityRegistry: params.identityRegistry,
    onWarning: params.onWarning,
  });

  const now = new Date();
  const list = await makeMoveList(bundleSourceOf(exportRes.bundle), params.to, { now });
  params.onList?.(list);

  const conflictPath = existingTarget(params.to, params.outPath, exportRes.bundle);
  if (conflictPath !== null) {
    const allowed = params.confirmOverwrite ? await params.confirmOverwrite(conflictPath) : false;
    if (!allowed) {
      throw new BlockError(
        `Nothing was written: ${shownPath(conflictPath)} already has files. Choose an empty folder or a new file name.`,
      );
    }
  } else if (list.refused === null && params.confirmMove) {
    const targetPath = resolvedTargetPath(params.to, params.outPath, exportRes.bundle);
    const allowed = await params.confirmMove(list, targetPath);
    if (!allowed) {
      throw new BlockError("Nothing was written.");
    }
  }

  let importRes: ImportCommandResult;
  try {
    importRes = await runImport({
      to: params.to,
      bundle: exportRes.bundle,
      outPath: params.outPath,
      force: conflictPath !== null,
      noReplace: conflictPath === null,
      arboryHome: params.arboryHome,
      identityRegistry: params.identityRegistry,
      signal: params.signal,
      now,
      onWarning: params.onWarning,
    });
  } catch (err) {
    if (conflictPath === null && (err as NodeJS.ErrnoException).code === "EEXIST") {
      const fallback = resolvedTargetPath(params.to, params.outPath, exportRes.bundle);
      const errPath = (err as NodeJS.ErrnoException).path;
      const target = typeof errPath === "string" && errPath ? errPath : fallback;
      throw new BlockError(
        `A file appeared at ${shownPath(target)} while migrate was running, so it was not replaced. Choose an empty folder or a new file name.`,
      );
    }
    throw err;
  }

  return {
    ...importRes,
    bundle: exportRes.bundle,
    list,
    notes: exportRes.notes,
    exportWarnings: exportRes.warnings,
  };
}
