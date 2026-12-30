import { createServer, type Server } from "node:http";
import {
  buildBundle,
  sha256Hex,
  type BundleManifest,
  type BundlePayload,
  type CollectedCandidateFile,
  type FileSlot,
  type SnapshotActor,
  type TrustState,
} from "@arbory/core";

export type NotesMode =
  | "ok"
  | "404"
  | "500"
  | "hang"
  | "bad_json"
  | "html"
  | "redirect"
  | "wrong_agent"
  | "wrong_format"
  | "duplicate_path"
  | "oversize"
  | "missing_request"
  | "old_request";

export interface NoteConfirmationEntry {
  path: string;
  sha256: string;
  action: "accepted" | "undone";
}

export interface FakeRequestRecord {
  method: string;
  path: string;
  authHeader: string | undefined;
  requestId?: string | null;
  cacheControl?: string | undefined;
}

export interface FakeHostStatusPayload {
  host_id: string;
  host_name: string;
  remote_edits_enabled: boolean;
  applied_snapshot_id: string | null;
  pending_snapshot_id: string | null;
  pending_paths: string[];
  conflict_paths: string[];
  conflict_agreed?: Array<{ path: string; agreed_sha256: string | null }>;
  can_take_notes?: boolean;
  status: string;
  detail: string | null;
}

export interface FakeHostStatusReport {
  agentUid: string;
  payload: FakeHostStatusPayload;
  authHeader: string | undefined;
}

export interface FakeDiscoveryStateReport {
  agentUid: string;
  payload: Record<string, unknown>;
  authHeader: string | undefined;
}

export interface FakeArboryServer {
  url: string;
  requests: FakeRequestRecord[];
  pushedSnapshots: Array<{ manifest: BundleManifest; host_id?: string }>;
  hostStatusReports: FakeHostStatusReport[];
  discoveryStates: FakeDiscoveryStateReport[];
  notesRequests: FakeRequestRecord[];
  blobs: Map<string, Buffer>;

  acceptAgent(uid: string): void;
  setDecision(uid: string, decision: "pending" | "accepted" | "declined"): void;
  setHostStatusCode(code: number): void;
  setNotesMode(mode: NotesMode): void;
  setBeforeSnapshotPost(fn: ((manifest: BundleManifest) => void) | null): void;
  setOnLatestRequest(fn: ((uid: string) => void | Promise<void>) | null): void;
  setFailSnapshotPostOnce(status: number, body?: unknown): void;

  getLatest(uid: string): BundlePayload | null;
  getSnapshot(uid: string, snapshotId: string): BundlePayload | null;
  getHistory(uid: string): BundlePayload[];
  setRemoteLatest(uid: string, bundle: BundlePayload): void;

  setNoteConfirmation(uid: string, entry: NoteConfirmationEntry): void;
  deleteNoteConfirmation(uid: string, path: string): void;
  getNoteConfirmations(uid: string): NoteConfirmationEntry[];

  notesRequestCount(uid?: string): number;
  clearNotesRequests(): void;

  acceptText(
    uid: string,
    relPath: string,
    text: string,
    opts?: {
      slot?: FileSlot;
      executable?: boolean;
      mimeType?: string | null;
      trustState?: TrustState;
    },
  ): BundlePayload;
  acceptNote(
    uid: string,
    text: string,
    opts?: {
      date?: string;
      hex?: string;
      executable?: boolean;
      mimeType?: string | null;
      trustState?: TrustState;
      confirm?: boolean;
    },
  ): { path: string; sha256: string; bundle: BundlePayload };
  undoText(uid: string, relPath: string, oldText?: string): BundlePayload;
  undoNote(
    uid: string,
    relPath: string,
    opts?: { confirm?: boolean },
  ): { path: string; sha256: string | null; bundle: BundlePayload };
  putFile(
    uid: string,
    relPath: string,
    content: string | Uint8Array,
    opts?: {
      bundlePath?: string;
      slot?: FileSlot;
      executable?: boolean;
      mimeType?: string | null;
      trustState?: TrustState;
      actor?: SnapshotActor;
    },
  ): BundlePayload;
  removeFile(uid: string, relPath: string, opts?: { bundlePath?: string }): BundlePayload;
  rollback(uid: string, targetSnapshotId: string): BundlePayload;

  close(): Promise<void>;
}

const enc = new TextEncoder();

function bundleToWire(bundle: BundlePayload): { manifest: BundleManifest; blobs: Record<string, string> } {
  const encoded: Record<string, string> = {};
  for (const [bundlePath, bytes] of bundle.blobs.entries()) {
    encoded[bundlePath] = Buffer.from(bytes).toString("base64");
  }
  return { manifest: bundle.manifest, blobs: encoded };
}

function candidatesFromBundle(bundle: BundlePayload): CollectedCandidateFile[] {
  return bundle.manifest.files.map((mf) => {
    const bytes = bundle.blobs.get(mf.bundle_path);
    if (!bytes) {
      throw new Error(`Missing blob for ${mf.bundle_path} in snapshot ${bundle.manifest.snapshot_id}`);
    }
    return {
      bundle_path: mf.bundle_path,
      runtime_path: mf.runtime_path,
      slot: mf.slot,
      bytes: new Uint8Array(bytes),
      executable: mf.executable,
      ...(mf.mime_type !== undefined ? { mime_type: mf.mime_type } : {}),
      trust_state: mf.trust_state,
      ...(mf.skill_name !== undefined ? { skill_name: mf.skill_name } : {}),
      ...(mf.engram_slug !== undefined ? { engram_slug: mf.engram_slug } : {}),
    };
  });
}

function defaultSlotForPath(relPath: string): FileSlot {
  if (relPath === "AGENTS.md" || relPath === "SOUL.md" || relPath === "BOOT.md" || relPath === "IDENTITY.md") {
    return relPath === "SOUL.md" ? "persona" : relPath === "IDENTITY.md" ? "identity" : "instructions";
  }
  if (relPath === "MEMORY.md" || relPath === "memory.md" || relPath === "DREAMS.md") {
    return "memory_curated";
  }
  if (relPath.startsWith("memory/")) {
    return "memory_daily";
  }
  if (relPath.includes("SKILL.md") || relPath.startsWith("skills/") || relPath.startsWith(".agents/skills/")) {
    return "skill";
  }
  return "instructions";
}

export async function startFakeArbory(): Promise<FakeArboryServer> {
  const blobs = new Map<string, Buffer>();
  const requests: FakeRequestRecord[] = [];
  const pushedSnapshots: Array<{ manifest: BundleManifest; host_id?: string }> = [];
  const hostStatusReports: FakeHostStatusReport[] = [];
  const discoveryStates: FakeDiscoveryStateReport[] = [];
  const notesRequests: FakeRequestRecord[] = [];
  const historyByAgent = new Map<string, BundlePayload[]>();
  const decisionsByAgent = new Map<string, "pending" | "accepted" | "declined">();
  const noteConfirmationsByAgent = new Map<string, Map<string, NoteConfirmationEntry>>();

  let hostStatusCode = 200;
  let notesMode: NotesMode = "ok";
  let beforeSnapshotPost: ((manifest: BundleManifest) => void) | null = null;
  let onLatestRequest: ((uid: string) => void | Promise<void>) | null = null;
  let failSnapshotPostOnce: { status: number; body: unknown } | null = null;
  let noteCounter = 0;

  const getLatest = (uid: string): BundlePayload | null => {
    const history = historyByAgent.get(uid);
    return history && history.length > 0 ? history[history.length - 1]! : null;
  };

  const getSnapshot = (uid: string, snapshotId: string): BundlePayload | null => {
    const history = historyByAgent.get(uid) ?? [];
    return history.find((b) => b.manifest.snapshot_id === snapshotId) ?? null;
  };

  const getNoteMap = (uid: string): Map<string, NoteConfirmationEntry> => {
    let map = noteConfirmationsByAgent.get(uid);
    if (!map) {
      map = new Map();
      noteConfirmationsByAgent.set(uid, map);
    }
    return map;
  };

  const getNoteConfirmations = (uid: string): NoteConfirmationEntry[] => [...getNoteMap(uid).values()];

  const storeBundle = (uid: string, bundle: BundlePayload): void => {
    for (const [bundlePath, bytes] of bundle.blobs.entries()) {
      const entry = bundle.manifest.files.find((f) => f.bundle_path === bundlePath);
      if (entry) {
        blobs.set(entry.sha256, Buffer.from(bytes));
      }
    }
    let history = historyByAgent.get(uid);
    if (!history) {
      history = [];
      historyByAgent.set(uid, history);
    }
    history.push(bundle);
  };

  const commitVersion = (
    uid: string,
    candidates: CollectedCandidateFile[],
    actor: SnapshotActor,
    message: string,
  ): BundlePayload => {
    const latest = getLatest(uid);
    if (!latest) {
      throw new Error(`Fake Arbory has no existing snapshot for agent ${uid}`);
    }
    const next = buildBundle({
      agent_uid: uid,
      parent_snapshot_id: latest.manifest.snapshot_id,
      actor,
      message,
      collection: {
        source: latest.manifest.source,
        agent: latest.manifest.agent,
        candidates,
        skipped: latest.manifest.skipped,
        unrestorable: latest.manifest.unrestorable,
      },
    });
    storeBundle(uid, next);
    return next;
  };

  let serverUrl = "";

  const server: Server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const rec: FakeRequestRecord = {
      method: req.method ?? "GET",
      path: parsedUrl.pathname,
      authHeader: req.headers.authorization,
      requestId: parsedUrl.searchParams.get("request"),
      cacheControl: typeof req.headers["cache-control"] === "string" ? req.headers["cache-control"] : undefined,
    };
    requests.push(rec);

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const rawBody = Buffer.concat(chunks);

    const send = (status: number, body: unknown, contentType = "application/json") => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { "Content-Type": contentType });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };

    if (req.method === "POST" && parsedUrl.pathname === "/api/v1/machine/scan") {
      const payload = JSON.parse(rawBody.toString("utf8")) as {
        agents: Array<{ agent_uid: string }>;
      };
      const discoveries = (payload.agents ?? []).map((a) => {
        if (!decisionsByAgent.has(a.agent_uid)) {
          decisionsByAgent.set(a.agent_uid, "accepted");
        }
        return {
          agent_uid: a.agent_uid,
          decision: decisionsByAgent.get(a.agent_uid)!,
          sync_state: "none",
        };
      });
      send(200, { discoveries, web_url: serverUrl });
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/v1/machine/decisions") {
      const decisions = [...decisionsByAgent.entries()].map(([agent_uid, decision]) => ({
        agent_uid,
        decision,
        decided_at: decision === "pending" ? null : new Date().toISOString(),
      }));
      send(200, { decisions });
      return;
    }

    const discoveryStateMatch = /^\/api\/v1\/machine\/discoveries\/([^/]+)\/state$/.exec(parsedUrl.pathname);
    if (req.method === "POST" && discoveryStateMatch) {
      const uid = decodeURIComponent(discoveryStateMatch[1]!);
      const payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      discoveryStates.push({ agentUid: uid, payload, authHeader: req.headers.authorization });
      send(200, { ok: true });
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/api/v1/sync/blobs/check") {
      const { digests } = JSON.parse(rawBody.toString("utf8")) as { digests: string[] };
      const missing = digests.filter((d) => !blobs.has(d));
      send(200, { missing });
      return;
    }

    const putBlobMatch = /^\/api\/v1\/sync\/blobs\/([0-9a-f]{64})$/.exec(parsedUrl.pathname);
    if (req.method === "PUT" && putBlobMatch) {
      blobs.set(putBlobMatch[1]!, rawBody);
      send(201, { stored: true });
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/api/v1/sync/snapshots") {
      const payload = JSON.parse(rawBody.toString("utf8")) as { manifest: BundleManifest; host_id?: string };
      if (beforeSnapshotPost) {
        const hook = beforeSnapshotPost;
        hook(payload.manifest);
      }
      if (failSnapshotPostOnce) {
        const fail = failSnapshotPostOnce;
        failSnapshotPostOnce = null;
        send(fail.status, fail.body);
        return;
      }
      const latestId = getLatest(payload.manifest.agent_uid)?.manifest.snapshot_id ?? null;
      if ((payload.manifest.parent_snapshot_id ?? null) !== latestId) {
        send(409, {
          error: `Stale parent snapshot: latest is "${String(latestId)}", got "${String(payload.manifest.parent_snapshot_id ?? null)}".`,
          latest_snapshot_id: latestId,
        });
        return;
      }
      pushedSnapshots.push(payload);
      const blobMap = new Map<string, Uint8Array>();
      for (const f of payload.manifest.files) {
        const buf = blobs.get(f.sha256);
        if (!buf) {
          send(400, { error: `Missing blob ${f.sha256} for ${f.bundle_path}` });
          return;
        }
        blobMap.set(f.bundle_path, new Uint8Array(buf));
      }
      storeBundle(payload.manifest.agent_uid, { manifest: payload.manifest, blobs: blobMap });
      send(201, { snapshot_id: payload.manifest.snapshot_id });
      return;
    }

    const latestMatch = /^\/api\/v1\/sync\/agents\/([^/]+)\/latest$/.exec(parsedUrl.pathname);
    if (req.method === "GET" && latestMatch) {
      const uid = decodeURIComponent(latestMatch[1]!);
      if (onLatestRequest) {
        await onLatestRequest(uid);
      }
      const latest = getLatest(uid);
      if (!latest) {
        send(404, { error: "Not found" });
        return;
      }
      send(200, bundleToWire(latest));
      return;
    }

    const notesRedirectMatch = /^\/api\/v1\/sync\/agents\/([^/]+)\/notes-redirected$/.exec(parsedUrl.pathname);
    if (req.method === "GET" && notesRedirectMatch) {
      const uid = decodeURIComponent(notesRedirectMatch[1]!);
      const reqId = parsedUrl.searchParams.get("request");
      send(200, {
        format: "arbory-notes/1",
        agent_uid: uid,
        ...(reqId ? { request: reqId } : {}),
        notes: getNoteConfirmations(uid),
      });
      return;
    }

    const notesMatch = /^\/api\/v1\/sync\/agents\/([^/]+)\/notes$/.exec(parsedUrl.pathname);
    if (req.method === "GET" && notesMatch) {
      notesRequests.push(rec);
      if (!req.headers.authorization || !req.headers.authorization.startsWith("Bearer ")) {
        send(401, { error: "unauthorized" });
        return;
      }
      const uid = decodeURIComponent(notesMatch[1]!);
      const reqId = parsedUrl.searchParams.get("request");
      const reqField = reqId ? { request: reqId } : {};
      const entries = getNoteConfirmations(uid);

      switch (notesMode) {
        case "ok":
          send(200, { format: "arbory-notes/1", agent_uid: uid, ...reqField, notes: entries });
          return;
        case "missing_request":
          send(200, { format: "arbory-notes/1", agent_uid: uid, notes: entries });
          return;
        case "old_request": {
          const otherReq =
            reqId && /^[0-9a-f]{32}$/.test(reqId)
              ? `${reqId[0] === "a" ? "b" : "a"}${reqId.slice(1)}`
              : "0123456789abcdef0123456789abcdef";
          send(200, { format: "arbory-notes/1", agent_uid: uid, request: otherReq, notes: entries });
          return;
        }
        case "404":
          send(404, { error: "SECRET_SERVER_TEXT_404" });
          return;
        case "500":
          send(500, { error: "SECRET_SERVER_TEXT_500" });
          return;
        case "hang":
          // Intentionally keep the connection open until aborted by the client or server.close().
          return;
        case "bad_json":
          send(200, "{not valid json SECRET_SERVER_TEXT_BAD_JSON", "application/json");
          return;
        case "html":
          send(200, "<html><body>SECRET_SERVER_TEXT_HTML</body></html>", "text/html");
          return;
        case "redirect":
          res.writeHead(302, {
            Location: `${serverUrl}/api/v1/sync/agents/${encodeURIComponent(uid)}/notes-redirected${reqId ? `?request=${encodeURIComponent(reqId)}` : ""}`,
          });
          res.end();
          return;
        case "wrong_agent":
          send(200, { format: "arbory-notes/1", agent_uid: "other-agent-uid", ...reqField, notes: entries });
          return;
        case "wrong_format":
          send(200, { format: "arbory-notes/2", agent_uid: uid, ...reqField, notes: entries });
          return;
        case "duplicate_path": {
          const dup: NoteConfirmationEntry = entries[0] ?? {
            path: "memory/2026-12-24-note-deadbeef.md",
            sha256: "a".repeat(64),
            action: "accepted",
          };
          send(200, {
            format: "arbory-notes/1",
            agent_uid: uid,
            ...reqField,
            notes: [dup, { ...dup, action: dup.action === "accepted" ? "undone" : "accepted" }],
          });
          return;
        }
        case "oversize": {
          const padding = "x".repeat(4 * 1024 * 1024 + 1024);
          send(200, JSON.stringify({ format: "arbory-notes/1", agent_uid: uid, ...reqField, notes: entries, padding }));
          return;
        }
      }
    }

    const hostStatusMatch = /^\/api\/v1\/agents\/([^/]+)\/host-status$/.exec(parsedUrl.pathname);
    if (req.method === "POST" && hostStatusMatch) {
      const uid = decodeURIComponent(hostStatusMatch[1]!);
      const payload = JSON.parse(rawBody.toString("utf8")) as FakeHostStatusPayload;
      hostStatusReports.push({ agentUid: uid, payload, authHeader: req.headers.authorization });
      if (hostStatusCode >= 400) {
        send(hostStatusCode, { error: `Simulated host-status ${hostStatusCode}` });
        return;
      }
      send(hostStatusCode, { ok: true });
      return;
    }

    send(404, { error: "Unhandled fake Arbory route" });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const addr = server.address() as { port: number };
  serverUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: serverUrl,
    requests,
    pushedSnapshots,
    hostStatusReports,
    discoveryStates,
    notesRequests,
    blobs,

    acceptAgent(uid) {
      decisionsByAgent.set(uid, "accepted");
    },
    setDecision(uid, decision) {
      decisionsByAgent.set(uid, decision);
    },
    setHostStatusCode(code) {
      hostStatusCode = code;
    },
    setNotesMode(mode) {
      notesMode = mode;
    },
    setBeforeSnapshotPost(fn) {
      beforeSnapshotPost = fn;
    },
    setOnLatestRequest(fn) {
      onLatestRequest = fn;
    },
    setFailSnapshotPostOnce(status, body = { error: `Simulated HTTP ${status}` }) {
      failSnapshotPostOnce = { status, body };
    },

    getLatest,
    getSnapshot,
    getHistory(uid) {
      return [...(historyByAgent.get(uid) ?? [])];
    },
    setRemoteLatest(uid, bundle) {
      storeBundle(uid, bundle);
    },

    setNoteConfirmation(uid, entry) {
      getNoteMap(uid).set(entry.path, entry);
    },
    deleteNoteConfirmation(uid, path) {
      getNoteMap(uid).delete(path);
    },
    getNoteConfirmations,

    notesRequestCount(uid) {
      if (!uid) return notesRequests.length;
      const target = `/api/v1/sync/agents/${encodeURIComponent(uid)}/notes`;
      return notesRequests.filter((r) => r.path === target).length;
    },
    clearNotesRequests() {
      notesRequests.length = 0;
    },

    acceptText(uid, relPath, text, opts) {
      const latest = getLatest(uid);
      if (!latest) throw new Error(`No latest snapshot for ${uid}`);
      const bundlePath = `workspace/${relPath}`;
      const existing = candidatesFromBundle(latest).filter((c) => c.bundle_path !== bundlePath);
      const bytes = enc.encode(text);
      existing.push({
        bundle_path: bundlePath,
        runtime_path: relPath,
        slot: opts?.slot ?? defaultSlotForPath(relPath),
        bytes,
        executable: opts?.executable ?? false,
        mime_type: opts?.mimeType ?? "text/markdown",
        trust_state: opts?.trustState ?? "trusted",
      });
      return commitVersion(uid, existing, { kind: "web", user_id: "web-user-1" }, `accept ${relPath}`);
    },

    acceptNote(uid, text, opts) {
      const latest = getLatest(uid);
      if (!latest) throw new Error(`No latest snapshot for ${uid}`);
      const date = opts?.date ?? "2026-12-24";
      const hex = opts?.hex ?? (++noteCounter).toString(16).padStart(8, "0");
      const relPath = `memory/${date}-note-${hex}.md`;
      const bundlePath = `workspace/${relPath}`;
      const bytes = enc.encode(text);
      const sha256 = sha256Hex(bytes);

      const existing = candidatesFromBundle(latest).filter((c) => c.bundle_path !== bundlePath);
      existing.push({
        bundle_path: bundlePath,
        runtime_path: relPath,
        slot: "memory_daily",
        bytes,
        executable: opts?.executable ?? false,
        mime_type: opts?.mimeType ?? "text/markdown",
        trust_state: opts?.trustState ?? "unknown",
      });
      const bundle = commitVersion(uid, existing, { kind: "web", user_id: "web-user-1" }, `accept note ${relPath}`);
      if (opts?.confirm !== false) {
        getNoteMap(uid).set(relPath, { path: relPath, sha256, action: "accepted" });
      }
      return { path: relPath, sha256, bundle };
    },

    undoText(uid, relPath, oldText) {
      const latest = getLatest(uid);
      if (!latest) throw new Error(`No latest snapshot for ${uid}`);
      const bundlePath = `workspace/${relPath}`;
      const existing = candidatesFromBundle(latest).filter((c) => c.bundle_path !== bundlePath);
      if (oldText !== undefined) {
        const prevEntry = latest.manifest.files.find((f) => f.bundle_path === bundlePath);
        existing.push({
          bundle_path: bundlePath,
          runtime_path: relPath,
          slot: prevEntry?.slot ?? defaultSlotForPath(relPath),
          bytes: enc.encode(oldText),
          executable: prevEntry?.executable ?? false,
          mime_type: prevEntry?.mime_type ?? "text/markdown",
          trust_state: prevEntry?.trust_state ?? "trusted",
        });
        return commitVersion(uid, existing, { kind: "web", user_id: "web-user-1" }, `undo ${relPath}`);
      }
      const currentEntry = latest.manifest.files.find((f) => f.bundle_path === bundlePath);
      const history = historyByAgent.get(uid) ?? [];
      let restored: CollectedCandidateFile | null = null;
      for (let i = history.length - 2; i >= 0; i--) {
        const snap = history[i]!;
        const mf = snap.manifest.files.find((f) => f.bundle_path === bundlePath);
        if (!mf) {
          restored = null;
          break;
        }
        if (!currentEntry || mf.sha256 !== currentEntry.sha256) {
          const bytes = snap.blobs.get(bundlePath);
          if (!bytes) break;
          restored = {
            bundle_path: mf.bundle_path,
            runtime_path: mf.runtime_path,
            slot: mf.slot,
            bytes: new Uint8Array(bytes),
            executable: mf.executable,
            ...(mf.mime_type !== undefined ? { mime_type: mf.mime_type } : {}),
            trust_state: mf.trust_state,
            ...(mf.skill_name !== undefined ? { skill_name: mf.skill_name } : {}),
            ...(mf.engram_slug !== undefined ? { engram_slug: mf.engram_slug } : {}),
          };
          break;
        }
      }
      if (restored) {
        existing.push(restored);
      }
      return commitVersion(uid, existing, { kind: "web", user_id: "web-user-1" }, `undo ${relPath}`);
    },

    undoNote(uid, relPath, opts) {
      const latest = getLatest(uid);
      if (!latest) throw new Error(`No latest snapshot for ${uid}`);
      const bundlePath = `workspace/${relPath}`;
      const prevEntry = latest.manifest.files.find((f) => f.bundle_path === bundlePath);
      const sha256 = prevEntry?.sha256 ?? getNoteMap(uid).get(relPath)?.sha256 ?? null;
      const next = candidatesFromBundle(latest).filter((c) => c.bundle_path !== bundlePath);
      const bundle = commitVersion(uid, next, { kind: "web", user_id: "web-user-1" }, `undo note ${relPath}`);
      if (opts?.confirm !== false && sha256) {
        getNoteMap(uid).set(relPath, { path: relPath, sha256, action: "undone" });
      }
      return { path: relPath, sha256, bundle };
    },

    putFile(uid, relPath, content, opts) {
      const latest = getLatest(uid);
      if (!latest) throw new Error(`No latest snapshot for ${uid}`);
      const bundlePath = opts?.bundlePath ?? `workspace/${relPath}`;
      const bytes = typeof content === "string" ? enc.encode(content) : new Uint8Array(content);
      const existing = candidatesFromBundle(latest).filter((c) => c.bundle_path !== bundlePath);
      existing.push({
        bundle_path: bundlePath,
        runtime_path: relPath,
        slot: opts?.slot ?? defaultSlotForPath(relPath),
        bytes,
        executable: opts?.executable ?? false,
        mime_type: opts?.mimeType ?? "text/markdown",
        trust_state: opts?.trustState ?? "trusted",
      });
      return commitVersion(uid, existing, opts?.actor ?? { kind: "cli" }, `put ${relPath}`);
    },

    removeFile(uid, relPath, opts) {
      const latest = getLatest(uid);
      if (!latest) throw new Error(`No latest snapshot for ${uid}`);
      const bundlePath = opts?.bundlePath ?? `workspace/${relPath}`;
      const next = candidatesFromBundle(latest).filter((c) => c.bundle_path !== bundlePath);
      return commitVersion(uid, next, { kind: "cli" }, `remove ${relPath}`);
    },

    rollback(uid, targetSnapshotId) {
      const target = getSnapshot(uid, targetSnapshotId);
      if (!target) {
        throw new Error(`Snapshot ${targetSnapshotId} not found for agent ${uid}`);
      }
      return commitVersion(
        uid,
        candidatesFromBundle(target),
        { kind: "web", user_id: "web-user-1" },
        `rollback to ${targetSnapshotId}`,
      );
    },

    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
