import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseManifest, serializeManifest, verifyBundlePayload } from "./bundle.js";
import { sha256Hex } from "./hash.js";
import type { BundleManifest, BundlePayload } from "./types.js";

export interface PurgeResult {
  purged_snapshots: string[];
  purged_blobs: number;
  guidance: string;
}

/**
 * Local content-addressed snapshot store (100% offline, zero Cloud dependency).
 * Layout:
 *   <root>/blobs/<sha256[0..2]>/<sha256>
 *   <root>/snapshots/<agent_uid>/<snapshot_id>.yaml
 */
const SAFE_STORE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertSafeStoreId(id: string, label: string): void {
  if (!id || id === "." || id === ".." || id.includes("..") || !SAFE_STORE_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: ${id}`);
  }
}

export class LocalSnapshotStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  private blobPath(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`Invalid sha256 digest: ${sha256}`);
    }
    return join(this.rootDir, "blobs", sha256.slice(0, 2), sha256);
  }

  private agentSnapshotsDir(agentUid: string): string {
    assertSafeStoreId(agentUid, "agent_uid");
    return join(this.rootDir, "snapshots", agentUid);
  }

  private manifestPath(agentUid: string, snapshotId: string): string {
    assertSafeStoreId(snapshotId, "snapshot_id");
    return join(this.agentSnapshotsDir(agentUid), `${snapshotId}.yaml`);
  }

  commit(bundle: BundlePayload): BundleManifest {
    const check = verifyBundlePayload(bundle);
    if (!check.valid) {
      throw new Error(`Refusing to commit invalid bundle: ${check.errors.join("; ")}`);
    }

    for (const entry of bundle.manifest.files) {
      const bytes = bundle.blobs.get(entry.bundle_path);
      if (!bytes) {
        throw new Error(`Missing blob bytes for ${entry.bundle_path}`);
      }
      const dest = this.blobPath(entry.sha256);
      if (!existsSync(dest)) {
        mkdirSync(join(this.rootDir, "blobs", entry.sha256.slice(0, 2)), {
          recursive: true,
          mode: 0o700,
        });
        writeFileSync(dest, bytes, { mode: 0o600 });
      }
    }

    const dir = this.agentSnapshotsDir(bundle.manifest.agent_uid);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const mPath = this.manifestPath(bundle.manifest.agent_uid, bundle.manifest.snapshot_id);
    if (existsSync(mPath)) {
      throw new Error(`Snapshot ${bundle.manifest.snapshot_id} already exists (snapshots are immutable).`);
    }
    writeFileSync(mPath, serializeManifest(bundle.manifest), { mode: 0o600 });
    return bundle.manifest;
  }

  listAgents(): string[] {
    const base = join(this.rootDir, "snapshots");
    if (!existsSync(base)) return [];
    return readdirSync(base).sort();
  }

  listSnapshots(agentUid: string): BundleManifest[] {
    const dir = this.agentSnapshotsDir(agentUid);
    if (!existsSync(dir)) return [];
    const manifests: BundleManifest[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".yaml")) continue;
      const content = readFileSync(join(dir, file), "utf8");
      manifests.push(parseManifest(content));
    }
    // Newest first by created_at, tie-broken by snapshot_id descending
    return manifests.sort((a, b) => {
      const cmp = b.created_at.localeCompare(a.created_at);
      return cmp !== 0 ? cmp : b.snapshot_id.localeCompare(a.snapshot_id);
    });
  }

  getLatestSnapshot(agentUid: string): BundleManifest | null {
    const list = this.listSnapshots(agentUid);
    return list[0] ?? null;
  }

  loadBundle(agentUid: string, snapshotId: string): BundlePayload {
    const mPath = this.manifestPath(agentUid, snapshotId);
    if (!existsSync(mPath)) {
      throw new Error(`Snapshot not found: ${agentUid}/${snapshotId}`);
    }
    const manifest = parseManifest(readFileSync(mPath, "utf8"));
    const blobs = new Map<string, Uint8Array>();

    for (const entry of manifest.files) {
      const bPath = this.blobPath(entry.sha256);
      if (!existsSync(bPath)) {
        throw new Error(`Corrupt local store: missing blob ${entry.sha256} for ${entry.bundle_path}`);
      }
      const bytes = new Uint8Array(readFileSync(bPath));
      if (sha256Hex(bytes) !== entry.sha256) {
        throw new Error(`Corrupt local store: SHA-256 mismatch on blob ${entry.sha256}`);
      }
      blobs.set(entry.bundle_path, bytes);
    }

    return { manifest, blobs };
  }

  /**
   * Hard-deletes a specific snapshot (or all snapshots for an agent when snapshotId is omitted)
   * and garbage-collects all unreferenced blobs from disk.
   */
  purge(agentUid: string, snapshotId?: string): PurgeResult {
    const purgedSnapshots: string[] = [];

    if (snapshotId) {
      const mPath = this.manifestPath(agentUid, snapshotId);
      if (existsSync(mPath)) {
        rmSync(mPath, { force: true });
        purgedSnapshots.push(snapshotId);
      }
    } else {
      const existing = this.listSnapshots(agentUid);
      for (const s of existing) {
        purgedSnapshots.push(s.snapshot_id);
      }
      const dir = this.agentSnapshotsDir(agentUid);
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Recompute live blob set across all remaining snapshots
    const referenced = new Set<string>();
    for (const uid of this.listAgents()) {
      for (const snap of this.listSnapshots(uid)) {
        for (const f of snap.files) {
          referenced.add(f.sha256);
        }
      }
    }

    let purgedBlobs = 0;
    const blobsRoot = join(this.rootDir, "blobs");
    if (existsSync(blobsRoot)) {
      for (const prefix of readdirSync(blobsRoot)) {
        const sub = join(blobsRoot, prefix);
        for (const digest of readdirSync(sub)) {
          if (!referenced.has(digest)) {
            rmSync(join(sub, digest), { force: true });
            purgedBlobs++;
          }
        }
      }
    }

    return {
      purged_snapshots: purgedSnapshots,
      purged_blobs: purgedBlobs,
      guidance:
        "Purged local snapshot data and unreferenced blobs. If this purge was due to a leaked secret, rotate the credential immediately — deletion cannot undo prior exposure.",
    };
  }
}
