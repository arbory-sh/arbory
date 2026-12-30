import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { generateUuidV7 } from "./hash.js";
import type { RuntimeKind } from "./types.js";

export interface AgentIdentityRecord {
  agent_uid: string;
  runtime: RuntimeKind;
  runtime_agent_id: string;
  canonical_workspace: string;
  copied_from_uid?: string;
  previous_uids?: string[];
  created_at: string;
  updated_at: string;
}

interface IdentityRegistryFile {
  version: 1;
  records: AgentIdentityRecord[];
}

/**
 * Resolves or assigns a stable agent_uid that persists across workspace moves,
 * runtime ID renames, and cross-machine usage (avoiding collisions when every
 * default OpenClaw install uses agentId "main").
 */
export class AgentIdentityRegistry {
  private readonly registryPath: string;

  constructor(registryPath: string) {
    this.registryPath = resolve(registryPath);
  }

  private load(): IdentityRegistryFile {
    if (!existsSync(this.registryPath)) {
      return { version: 1, records: [] };
    }
    const raw = readFileSync(this.registryPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<IdentityRegistryFile>;
    if (!Array.isArray(parsed.records)) {
      return { version: 1, records: [] };
    }
    return { version: 1, records: parsed.records };
  }

  private save(data: IdentityRegistryFile): void {
    mkdirSync(dirname(this.registryPath), { recursive: true, mode: 0o700 });
    writeFileSync(this.registryPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  }

  private resolveInternal(params: {
    runtime: RuntimeKind;
    runtime_agent_id: string;
    workspace_path: string;
    preferred_uid?: string;
    copied_from_uid?: string;
  }): AgentIdentityRecord {
    const canonical = resolve(params.workspace_path);
    const reg = this.load();
    const now = new Date().toISOString();

    // 1. Explicit preferred_uid takes priority over stale workspace mappings (e.g. restore/import)
    if (params.preferred_uid) {
      // Never take over an identity that belongs to another runtime.
      const heldByOtherRuntime = reg.records.find(
        (r) => r.agent_uid === params.preferred_uid && r.runtime !== params.runtime,
      );
      const preferredUid = heldByOtherRuntime ? generateUuidV7() : params.preferred_uid;

      const staleMatches = reg.records.filter(
        (r) =>
          r.runtime === params.runtime &&
          r.canonical_workspace === canonical &&
          r.agent_uid !== preferredUid,
      );
      const collectedPreviousUids = new Set<string>();
      for (const stale of staleMatches) {
        collectedPreviousUids.add(stale.agent_uid);
        for (const prev of stale.previous_uids ?? []) {
          if (prev !== preferredUid) collectedPreviousUids.add(prev);
        }
      }

      const beforeLen = reg.records.length;
      reg.records = reg.records.filter(
        (r) =>
          !(
            r.runtime === params.runtime &&
            r.canonical_workspace === canonical &&
            r.agent_uid !== preferredUid
          ),
      );
      const removedStale = reg.records.length !== beforeLen;
      const byUid = reg.records.find((r) => r.agent_uid === preferredUid);
      if (byUid) {
        for (const prev of byUid.previous_uids ?? []) {
          if (prev !== preferredUid) collectedPreviousUids.add(prev);
        }
        const mergedPrev = [...collectedPreviousUids].filter((u) => u !== preferredUid);
        const prevChanged =
          mergedPrev.length !== (byUid.previous_uids?.length ?? 0) ||
          mergedPrev.some((u, i) => byUid.previous_uids?.[i] !== u);
        const copyOriginChanged =
          params.copied_from_uid !== undefined && byUid.copied_from_uid !== params.copied_from_uid;
        const changed =
          removedStale ||
          prevChanged ||
          copyOriginChanged ||
          byUid.runtime !== params.runtime ||
          byUid.canonical_workspace !== canonical ||
          byUid.runtime_agent_id !== params.runtime_agent_id;
        if (changed) {
          byUid.runtime = params.runtime;
          byUid.canonical_workspace = canonical;
          byUid.runtime_agent_id = params.runtime_agent_id;
          if (params.copied_from_uid !== undefined) {
            byUid.copied_from_uid = params.copied_from_uid;
          }
          if (mergedPrev.length > 0) {
            byUid.previous_uids = mergedPrev;
          }
          byUid.updated_at = now;
          this.save(reg);
        }
        return byUid;
      }

      const previous_uids = [...collectedPreviousUids].filter((u) => u !== preferredUid);
      const record: AgentIdentityRecord = {
        agent_uid: preferredUid,
        runtime: params.runtime,
        runtime_agent_id: params.runtime_agent_id,
        canonical_workspace: canonical,
        ...(params.copied_from_uid !== undefined ? { copied_from_uid: params.copied_from_uid } : {}),
        ...(previous_uids.length > 0 ? { previous_uids } : {}),
        created_at: now,
        updated_at: now,
      };
      reg.records.push(record);
      this.save(reg);
      return record;
    }

    // 2. Exact workspace match (survives runtime_agent_id rename)
    const existing = reg.records.find(
      (r) => r.runtime === params.runtime && r.canonical_workspace === canonical,
    );
    if (existing) {
      if (existing.runtime_agent_id !== params.runtime_agent_id) {
        existing.runtime_agent_id = params.runtime_agent_id;
        existing.updated_at = now;
        this.save(reg);
      }
      return existing;
    }

    const record: AgentIdentityRecord = {
      agent_uid: generateUuidV7(),
      runtime: params.runtime,
      runtime_agent_id: params.runtime_agent_id,
      canonical_workspace: canonical,
      created_at: now,
      updated_at: now,
    };
    reg.records.push(record);
    this.save(reg);
    return record;
  }

  resolveOrCreate(params: {
    runtime: RuntimeKind;
    runtime_agent_id: string;
    workspace_path: string;
    preferred_uid?: string;
  }): AgentIdentityRecord {
    return this.resolveInternal(params);
  }

  /**
   * Resolves a stable identity for a copy made from another platform without touching the original.
   */
  resolveCopyIdentity(params: {
    runtime: RuntimeKind;
    runtime_agent_id: string;
    workspace_path: string;
    copied_from_uid: string;
  }): AgentIdentityRecord {
    const canonical = resolve(params.workspace_path);
    const existing = this.load().records.find(
      (r) => r.runtime === params.runtime && r.canonical_workspace === canonical,
    );
    const preferredUid =
      existing &&
      existing.copied_from_uid === params.copied_from_uid &&
      existing.agent_uid !== params.copied_from_uid
        ? existing.agent_uid
        : generateUuidV7();
    return this.resolveInternal({
      runtime: params.runtime,
      runtime_agent_id: params.runtime_agent_id,
      workspace_path: params.workspace_path,
      preferred_uid: preferredUid,
      copied_from_uid: params.copied_from_uid,
    });
  }

  /**
   * Explicitly mints a new agent_uid for cloning an agent.
   */
  cloneIdentity(params: {
    runtime: RuntimeKind;
    runtime_agent_id: string;
    workspace_path: string;
  }): AgentIdentityRecord {
    return this.resolveOrCreate({
      ...params,
      preferred_uid: generateUuidV7(),
    });
  }

  findByUid(agent_uid: string): AgentIdentityRecord | undefined {
    return this.load().records.find((r) => r.agent_uid === agent_uid);
  }

  list(): AgentIdentityRecord[] {
    return this.load().records;
  }
}
