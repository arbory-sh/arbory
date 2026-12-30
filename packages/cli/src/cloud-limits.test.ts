/** Agents with thousands of files against the request limits of the Cloud API. */
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBundle, decodeBundleZip, encodeBundleZip, generateUuidV7, type BundlePayload } from "@arbory/core";
import { fetchWhileMoving, uploadTimeoutMs } from "./cloud-limits.js";
import { CloudSyncClient, reportHostAgentStatus } from "./index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) cleanups.pop()!();
});

const cfg = { server_url: "http://127.0.0.1:1", machine_token: "made-up", host_id: "host" };

function agentWith(files: number): BundlePayload {
  return buildBundle({
    agent_uid: generateUuidV7(),
    actor: { kind: "cli" },
    collection: {
      source: { runtime: "openclaw" },
      agent: { name: "agent", display_name: "Agent" },
      candidates: Array.from({ length: files }, (_, i) => ({
        bundle_path: `workspace/memory/${i}.md`,
        runtime_path: `memory/${i}.md`,
        slot: "memory_daily" as const,
        bytes: new TextEncoder().encode(`note ${i}\n`),
        executable: false,
        trust_state: "trusted" as const,
      })),
      skipped: [],
      unrestorable: [],
    },
  });
}

describe("large agents", () => {
  it.each([
    [999, [999]],
    [1000, [1000]],
    [1001, [1000, 1]],
    [5000, [1000, 1000, 1000, 1000, 1000]],
  ])("asks about %i files in batches and uploads each one", async (files, batches) => {
    const bundle = agentWith(files);
    const asked: number[] = [];
    let uploads = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (url.endsWith("/machine/decisions")) {
        return json({ decisions: [{ agent_uid: bundle.manifest.agent_uid, decision: "accepted" }] });
      }
      if (url.endsWith("/blobs/check")) {
        const { digests } = JSON.parse(String(init!.body)) as { digests: string[] };
        asked.push(digests.length);
        return digests.length > 1000 ? json({ error: "too many" }, 400) : json({ missing: digests });
      }
      if (url.includes("/sync/blobs/")) {
        uploads++;
        return json({ stored: true }, 201);
      }
      return json({ snapshot_id: bundle.manifest.snapshot_id }, 201);
    });

    const result = await new CloudSyncClient(cfg).pushBundle(bundle);
    expect(asked).toEqual(batches);
    expect(uploads).toBe(files);
    expect(result.uploaded_blobs).toBe(files);
  });

  it("sends at most 500 paths in a status report", async () => {
    let sent: { pending_paths: string[]; conflict_paths: string[] } | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      sent = JSON.parse(String(init!.body));
      return new Response("{}");
    });
    const paths = Array.from({ length: 1200 }, (_, i) => `memory/${i}.md`);
    await reportHostAgentStatus(cfg, "agent", {
      host_id: "host",
      host_name: "host",
      remote_edits_enabled: true,
      applied_snapshot_id: null,
      pending_snapshot_id: null,
      pending_paths: paths,
      conflict_paths: ["x".repeat(513), ...paths],
      conflict_agreed: [],
      can_take_notes: true,
      status: "conflict",
      detail: "Conflict in 1201 file(s).",
    });
    expect(sent!.pending_paths).toEqual(paths.slice(0, 500));
    expect(sent!.conflict_paths).toEqual(paths.slice(0, 500));
  });

  it("restores an archive with 5000 files", () => {
    expect(decodeBundleZip(encodeBundleZip(agentWith(5000))).manifest.files).toHaveLength(5000);
  });
});

describe("request time limits", () => {
  it("give a 25 MiB upload the time that a 1 Mbit/s line needs", () => {
    expect(uploadTimeoutMs(25 * 1024 * 1024)).toBeGreaterThan(210_000);
    expect(uploadTimeoutMs(0)).toBe(30_000);
  });

  async function serve(answer: (res: ServerResponse) => void) {
    const server = createServer((_req, res) => answer(res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }

  it("let a slow download finish, however long it takes", async () => {
    const url = await serve((res) => {
      let sent = 0;
      const timer = setInterval(() => {
        res.write("x");
        if (++sent === 12) {
          clearInterval(timer);
          res.end();
        }
      }, 100);
    });
    const { response, text } = await fetchWhileMoving(url, {}, 600);
    expect(response.status).toBe(200);
    expect(text).toBe("x".repeat(12));
  });

  it("give up on a download that stops", async () => {
    const url = await serve((res) => void res.write("half"));
    await expect(fetchWhileMoving(url, {}, 300)).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
