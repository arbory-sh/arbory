/**
 * Links inside a workspace, for remote edits (EP-8696). A hard link or a symlink between two names of
 * the workspace (for example CLAUDE.md as a link to AGENTS.md) is not a case or Unicode clash: the
 * disk tells the names apart, and the remote pass behaves as it did before names were checked. The
 * expected results below were taken from the code before names were checked (before EP-8696) and are
 * not improved here.
 */
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import { buildBundle, LocalSnapshotStore, type BundlePayload, type DiscoveredAgent } from "@arbory/core";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRemoteSnapshotSafely, previewRemoteSnapshot } from "./index.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});
const enc = new TextEncoder();

type Kind = "hardlink" | "symlink";
const SCENARIOS: Record<string, Record<string, string | null>> = {
  unchanged: {},
  "AGENTS.md edited": { "AGENTS.md": "# Rules v2\n" },
  "SOUL.md edited": { "SOUL.md": "# Soul v2\n" },
  "SOUL.md removed": { "SOUL.md": null },
  "AGENTS.md removed": { "AGENTS.md": null },
};

async function fixture(kind: Kind, edits: Record<string, string | null>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "arbory-remote-links-")));
  tmpDirs.push(root);
  const stateDir = join(root, ".openclaw");
  const ws = join(stateDir, "workspace");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
  if (kind === "hardlink") linkSync(join(ws, "AGENTS.md"), join(ws, "SOUL.md"));
  else symlinkSync("AGENTS.md", join(ws, "SOUL.md"));
  const adapter = new OpenClawAdapter({ stateDir });
  const agent: DiscoveredAgent = (await adapter.discover({ homeDir: root }))[0]!;
  const store = new LocalSnapshotStore(join(root, ".arbory", "store"));
  const collection = await adapter.collect(agent);
  // The agreed copy holds both names, as when they were synced from a disk where they are two files.
  const soul = collection.candidates.find((c) => c.runtime_path === "SOUL.md");
  const candidates = soul
    ? collection.candidates
    : [...collection.candidates, { ...collection.candidates.find((c) => c.runtime_path === "AGENTS.md")!, bundle_path: "workspace/SOUL.md", runtime_path: "SOUL.md" }];
  const base = buildBundle({ agent_uid: agent.agent_uid, actor: { kind: "cli" }, collection: { ...collection, candidates } });
  store.commit(base);
  const kept = candidates.filter((c) => !(c.runtime_path in edits));
  const changed = Object.entries(edits)
    .filter(([, text]) => text !== null)
    .map(([path, text]) => ({ ...candidates.find((c) => c.runtime_path === path)!, bytes: enc.encode(text!) }));
  const remote: BundlePayload = buildBundle({
    agent_uid: agent.agent_uid,
    parent_snapshot_id: base.manifest.snapshot_id,
    actor: { kind: "web", user_id: "user-1" },
    collection: { ...collection, candidates: [...kept, ...changed] },
  });
  return { ws, agent, store, remote };
}

const disk = (ws: string) => ({
  agents: existsSync(join(ws, "AGENTS.md")) ? readFileSync(join(ws, "AGENTS.md"), "utf8") : null,
  soul: existsSync(join(ws, "SOUL.md")) || safeLstat(join(ws, "SOUL.md")) ? (existsSync(join(ws, "SOUL.md")) ? readFileSync(join(ws, "SOUL.md"), "utf8") : "dangling") : null,
  soulIsLink: safeLstat(join(ws, "SOUL.md")) ? lstatSync(join(ws, "SOUL.md")).isSymbolicLink() : null,
});
function safeLstat(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

async function observe(kind: Kind, name: string) {
  const edits = SCENARIOS[name]!;
  const a = await fixture(kind, edits);
  const preview = previewRemoteSnapshot({ agent: a.agent, remoteBundle: a.remote, localStore: a.store });
  const b = await fixture(kind, edits);
  const applied = await applyRemoteSnapshotSafely({ agent: b.agent, remoteBundle: b.remote, localStore: b.store, allowRemoteEdits: true, approveScripts: true });
  return {
    preview: {
      conflicts: [...preview.conflicts].sort(),
      actions: preview.auto_sync_files.map((i) => `${i.action} ${i.runtime_path}`).sort(),
      pending: preview.pending_local_approval.map((i) => `${i.action} ${i.runtime_path}`).sort(),
      notes: preview.name_notes ?? null,
    },
    apply: {
      applied: [...applied.applied].sort(),
      conflicts: [...applied.conflicts].sort(),
      pending: [...applied.pending_local_approval].sort(),
      notes: applied.name_notes ?? null,
      disk: disk(b.ws),
    },
  };
}

// EXPECTED is filled from the run against origin/main.
const EXPECTED: Record<string, unknown> = {
  "hardlink|AGENTS.md edited": {
    "preview": {
      "conflicts": [],
      "actions": [
        "update AGENTS.md"
      ],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [
        "AGENTS.md"
      ],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": "# Rules v2\n",
        "soul": "# Rules\n",
        "soulIsLink": false
      }
    }
  },
  "hardlink|AGENTS.md removed": {
    "preview": {
      "conflicts": [],
      "actions": [
        "delete AGENTS.md"
      ],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [
        "AGENTS.md"
      ],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": null,
        "soul": "# Rules\n",
        "soulIsLink": false
      }
    }
  },
  "hardlink|SOUL.md edited": {
    "preview": {
      "conflicts": [],
      "actions": [
        "update SOUL.md"
      ],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [
        "SOUL.md"
      ],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": "# Rules\n",
        "soul": "# Soul v2\n",
        "soulIsLink": false
      }
    }
  },
  "hardlink|SOUL.md removed": {
    "preview": {
      "conflicts": [],
      "actions": [
        "delete SOUL.md"
      ],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [
        "SOUL.md"
      ],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": "# Rules\n",
        "soul": null,
        "soulIsLink": null
      }
    }
  },
  "hardlink|unchanged": {
    "preview": {
      "conflicts": [],
      "actions": [],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": "# Rules\n",
        "soul": "# Rules\n",
        "soulIsLink": false
      }
    }
  },
  "symlink|AGENTS.md edited": {
    "preview": {
      "conflicts": [],
      "actions": [
        "update AGENTS.md"
      ],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [
        "AGENTS.md"
      ],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": "# Rules v2\n",
        "soul": "# Rules v2\n",
        "soulIsLink": true
      }
    }
  },
  "symlink|AGENTS.md removed": {
    "preview": {
      "conflicts": [],
      "actions": [
        "delete AGENTS.md"
      ],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [
        "AGENTS.md"
      ],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": null,
        "soul": "dangling",
        "soulIsLink": true
      }
    }
  },
  "symlink|SOUL.md edited": {
    "preview": {
      "conflicts": [],
      "actions": [
        "update SOUL.md"
      ],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [
        "SOUL.md"
      ],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": "# Rules\n",
        "soul": "# Soul v2\n",
        "soulIsLink": false
      }
    }
  },
  "symlink|SOUL.md removed": {
    "preview": {
      "conflicts": [],
      "actions": [
        "delete SOUL.md"
      ],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [
        "SOUL.md"
      ],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": "# Rules\n",
        "soul": null,
        "soulIsLink": null
      }
    }
  },
  "symlink|unchanged": {
    "preview": {
      "conflicts": [],
      "actions": [],
      "pending": [],
      "notes": null
    },
    "apply": {
      "applied": [],
      "conflicts": [],
      "pending": [],
      "notes": null,
      "disk": {
        "agents": "# Rules\n",
        "soul": "# Rules\n",
        "soulIsLink": true
      }
    }
  }
};

describe("links between two names of a workspace do not change a remote pass", () => {
  for (const kind of ["hardlink", "symlink"] as const) {
    for (const name of Object.keys(SCENARIOS)) {
      it(`${kind}, ${name}: preview and apply are as before names were checked`, async () => {
        const got = await observe(kind, name);
        if (process.env.DUMP_LINKS) {
          const { appendFileSync } = await import("node:fs");
          appendFileSync(process.env.DUMP_LINKS, `${JSON.stringify([`${kind}|${name}`, got])}\n`);
          return;
        }
        expect(got).toEqual(EXPECTED[`${kind}|${name}`]);
      });
    }
  }
});
