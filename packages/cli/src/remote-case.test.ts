/**
 * Remote edits, apply and preview, with names that the disk treats as one file (EP-8696).
 * Made-up disks work on a disk that tells case apart; tests marked "real disk" branch on what the
 * disk does, so that on a Mac they prove the real behaviour.
 */
import { OpenClawAdapter } from "@arbory/adapter-openclaw";
import {
  buildBundle,
  foldPath,
  LocalSnapshotStore,
  type BundlePayload,
  type DiscoveredAgent,
  type DiskNameCheck,
} from "@arbory/core";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRemoteSnapshotSafely, previewRemoteSnapshot } from "./index.js";
import { agentWord } from "./kept-copy.js";
import { DISK_TELLS_CASE_APART, itWhereCaseIsApart, renameCase } from "../../../test/real-disk.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const foldingDisk: DiskNameCheck = (_dir, names) => {
  const groups = new Map<string, string[]>();
  for (const name of names) groups.set(foldPath(name), [...(groups.get(foldPath(name)) ?? []), name]);
  return [...groups.values()];
};
const exactDisk: DiskNameCheck = (_dir, names) => names.map((n) => [n]);

const enc = new TextEncoder();

async function fixture(withSkill = false): Promise<{
  root: string;
  ws: string;
  agent: DiscoveredAgent;
  store: LocalSnapshotStore;
  base: BundlePayload;
  remoteWith: (edits: Record<string, string | null>) => BundlePayload;
}> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "arbory-remote-case-")));
  tmpDirs.push(root);
  const stateDir = join(root, ".openclaw");
  const ws = join(stateDir, "workspace");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "AGENTS.md"), "# Rules\n");
  writeFileSync(join(ws, "SOUL.md"), "# Soul\nbase soul\n");
  if (withSkill) {
    mkdirSync(join(ws, "skills", "a"), { recursive: true });
    writeFileSync(join(ws, "skills", "a", "SKILL.md"), "---\nname: a\ndescription: d\n---\nskill\n");
  }
  const adapter = new OpenClawAdapter({ stateDir });
  const agent = (await adapter.discover({ homeDir: root }))[0]!;
  const store = new LocalSnapshotStore(join(root, ".arbory", "store"));
  const collection = await adapter.collect(agent);
  const base = buildBundle({ agent_uid: agent.agent_uid, actor: { kind: "cli" }, collection });
  store.commit(base);
  const remoteWith = (edits: Record<string, string | null>): BundlePayload => {
    const kept = collection.candidates.filter((c) => !(c.runtime_path in edits));
    const changed = Object.entries(edits)
      .filter(([, text]) => text !== null)
      .map(([path, text]) => {
        const old =
          collection.candidates.find((c) => c.runtime_path === path) ??
          collection.candidates.find((c) => c.runtime_path.toLowerCase() === path.toLowerCase());
        return {
          ...(old ?? { slot: "instructions" as const, executable: false, trust_state: "trusted" as const }),
          bundle_path: `workspace/${path}`,
          runtime_path: path,
          bytes: enc.encode(text!),
        };
      });
    return buildBundle({
      agent_uid: agent.agent_uid,
      parent_snapshot_id: base.manifest.snapshot_id,
      actor: { kind: "web", user_id: "user-1" },
      collection: { ...collection, candidates: [...kept, ...changed] },
    });
  };
  return { root, ws, agent, store, base, remoteWith };
}

const apply = (f: Awaited<ReturnType<typeof fixture>>, remote: BundlePayload, nameCheck?: DiskNameCheck) =>
  applyRemoteSnapshotSafely({ agent: f.agent, remoteBundle: remote, localStore: f.store, allowRemoteEdits: true, approveScripts: true, nameCheck });

const realDiskIgnoresCase = (dir: string): boolean => {
  writeFileSync(join(dir, "CaseProbe.txt"), "x");
  try {
    return existsSync(join(dir, "caseprobe.txt"));
  } finally {
    rmSync(join(dir, "CaseProbe.txt"), { force: true });
  }
};

describe("remote edits where this disk treats two names as one file", () => {
  it("(a) writes neither name when the remote snapshot holds two names that are one file here", async () => {
    const f = await fixture();
    const remote = f.remoteWith({ "SOUL.md": "# Soul\nremote upper\n", "soul.md": "# Soul\nremote lower\n" });
    const result = await apply(f, remote, foldingDisk);
    expect(result.applied).toEqual([]);
    expect(result.conflicts.sort()).toEqual(["SOUL.md", "soul.md"]);
    expect(result.pre_write_snapshot_id).toBeNull();
    expect(result.name_notes).toEqual([
      `"SOUL.md" and "soul.md" are one file on this disk (differ only in upper and lower case). The copy in Arbory holds both, and this disk can hold only one of them. Nothing was written or removed for them. ` +
        `To go on, use this computer's files as the newest copy: run "arbory sync ${agentWord(f.agent)} --replace-copy" (with the same --state-dir as before, if you gave one). The copy that is in Arbory now stays in its history.`,
    ]);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("# Soul\nbase soul\n");
    expect(readdirSync(f.ws).sort()).toEqual(["AGENTS.md", "SOUL.md"]);

    const preview = previewRemoteSnapshot({ agent: f.agent, remoteBundle: remote, localStore: f.store, nameCheck: foldingDisk });
    expect(preview.conflicts.sort()).toEqual(["SOUL.md", "soul.md"]);
    expect(preview.auto_sync_files).toEqual([]);
    expect(preview.name_notes).toEqual(result.name_notes);
  });

  itWhereCaseIsApart("(a) changes nothing on a disk that tells the two names apart", async () => {
    const f = await fixture();
    const remote = f.remoteWith({ "SOUL.md": "# Soul\nremote upper\n", "soul.md": "# Soul\nremote lower\n" });
    const result = await apply(f, remote, exactDisk);
    // As before: the changed file is applied; the new `soul.md` is not a safe file and waits for approval or is applied with approval.
    expect(result.conflicts).toEqual([]);
    expect(result.name_notes).toBeUndefined();
    expect(result.applied.sort()).toEqual(["SOUL.md", "soul.md"]);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("# Soul\nremote upper\n");
    expect(readFileSync(join(f.ws, "soul.md"), "utf8")).toBe("# Soul\nremote lower\n");
  });

  it("(b) a file that the snapshot renames only by case is neither written nor removed", async () => {
    // The agreed copy has `SOUL.md`; the snapshot has the same file as `soul.md`.
    const f = await fixture();
    const remote = f.remoteWith({ "SOUL.md": null, "soul.md": "# Soul\nbase soul\n" });
    const result = await apply(f, remote, foldingDisk);
    expect(result.applied).toEqual([]);
    expect(result.conflicts.sort()).toEqual(["SOUL.md", "soul.md"]);
    expect(result.name_notes?.[0]).toContain('The copy in Arbory renamed "SOUL.md" to "soul.md", and the names are one file on this disk');
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("# Soul\nbase soul\n");
    expect(existsSync(join(f.ws, "soul.md")) && !existsSync(join(f.ws, "SOUL.md"))).toBe(false);

    const preview = previewRemoteSnapshot({ agent: f.agent, remoteBundle: remote, localStore: f.store, nameCheck: foldingDisk });
    expect(preview.conflicts.sort()).toEqual(["SOUL.md", "soul.md"]);
    expect(preview.auto_sync_files.filter((i) => i.action === "delete")).toEqual([]);
  });

  itWhereCaseIsApart("(b) on a disk that tells the names apart, the rename is a write and a delete, as before", async () => {
    const f = await fixture();
    const remote = f.remoteWith({ "SOUL.md": null, "soul.md": "# Soul\nbase soul\n" });
    const result = await apply(f, remote, exactDisk);
    expect(result.conflicts).toEqual([]);
    expect(result.applied.sort()).toEqual(["SOUL.md", "soul.md"]);
    expect(existsSync(join(f.ws, "SOUL.md"))).toBe(false);
    expect(readFileSync(join(f.ws, "soul.md"), "utf8")).toBe("# Soul\nbase soul\n");
  });

  it("does not ask the disk when no two names look alike", async () => {
    const f = await fixture();
    const remote = f.remoteWith({ "SOUL.md": "# Soul\nremote\n" });
    const asked: string[][] = [];
    const result = await apply(f, remote, (_d, names) => (asked.push([...names]), names.map((n) => [n])));
    expect(asked).toEqual([]);
    expect(result.applied).toEqual(["SOUL.md"]);
  });

  it("leaves no probe folder in the workspace", async () => {
    const f = await fixture();
    await apply(f, f.remoteWith({ "SOUL.md": "# Soul\nx\n", "soul.md": "y" }));
    expect(readdirSync(f.ws).filter((n) => n.startsWith(".arbory-probe-"))).toEqual([]);
  });

  it("real disk: the real disk decides (a)", async () => {
    const f = await fixture();
    const remote = f.remoteWith({ "SOUL.md": "# Soul\nremote upper\n", "soul.md": "# Soul\nremote lower\n" });
    const ignoresCase = realDiskIgnoresCase(f.root);
    const result = await apply(f, remote);
    if (ignoresCase) {
      expect(result.applied).toEqual([]);
      expect(result.conflicts.sort()).toEqual(["SOUL.md", "soul.md"]);
      expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("# Soul\nbase soul\n");
      expect(readdirSync(f.ws).sort()).toEqual(["AGENTS.md", "SOUL.md"]);
    } else {
      expect(result.applied.sort()).toEqual(["SOUL.md", "soul.md"]);
      expect(readdirSync(f.ws).sort()).toEqual(["AGENTS.md", "SOUL.md", "soul.md"]);
    }
  });

  it("real disk: (c) a file that is only there under another case is a conflict, with its name told", async () => {
    // The person renamed `SOUL.md` to `soul.md` here; the snapshot changes `SOUL.md`.
    const f = await fixture();
    renameCase(join(f.ws, "SOUL.md"), join(f.ws, "soul.md"));
    const remote = f.remoteWith({ "SOUL.md": "# Soul\nremote edit\n" });
    const ignoresCase = realDiskIgnoresCase(f.root);
    const result = await apply(f, remote);
    expect(result.applied).toEqual([]);
    expect(result.conflicts).toEqual(["SOUL.md"]);
    expect(readFileSync(join(f.ws, "soul.md"), "utf8")).toBe("# Soul\nbase soul\n");
    expect(readdirSync(f.ws).filter((n) => n.toLowerCase() === "soul.md")).toEqual(["soul.md"]);
    if (ignoresCase) {
      expect(result.name_notes?.[0]).toContain('This disk has it as "soul.md"');
      expect(result.name_notes?.[0]).toContain('rename "soul.md" back to "SOUL.md" on this computer');
    }
  });

  it("real disk: (c) a file that was removed in the snapshot is not removed when only its other name is here", async () => {
    const f = await fixture();
    renameCase(join(f.ws, "SOUL.md"), join(f.ws, "soul.md"));
    const remote = f.remoteWith({ "SOUL.md": null });
    const result = await apply(f, remote);
    if (realDiskIgnoresCase(f.root)) {
      expect(result.conflicts).toEqual(["SOUL.md"]);
      expect(result.applied).toEqual([]);
      expect(existsSync(join(f.ws, "soul.md"))).toBe(true);
    } else {
      // `SOUL.md` is not there: nothing to remove, as before.
      expect(result.applied).toEqual([]);
      expect(existsSync(join(f.ws, "soul.md"))).toBe(true);
    }
  });
});

describe("every conflict about names has a way out that a person can do on this computer", () => {
  it("1: two names in the copy in Arbory: the note names the command, and nothing was changed", async () => {
    const f = await fixture();
    const remote = f.remoteWith({ "Notes.md": "upper\n", "notes.md": "lower\n" });
    const result = await apply(f, remote, foldingDisk);
    expect(result.conflicts.sort()).toEqual(["Notes.md", "notes.md"]);
    expect(result.name_notes?.[0]).toContain(`run "arbory sync ${agentWord(f.agent)} --replace-copy"`);
    expect(result.name_notes?.[0]).not.toContain("web app");
    expect(readdirSync(f.ws).sort()).toEqual(["AGENTS.md", "SOUL.md"]);
  });

  it("2: the copy in Arbory renamed a file by case: renaming the file here clears the conflict", async () => {
    const f = await fixture();
    const remote = f.remoteWith({ "SOUL.md": null, "soul.md": "# Soul\nbase soul\n" });
    const first = await apply(f, remote, foldingDisk);
    expect(first.conflicts.sort()).toEqual(["SOUL.md", "soul.md"]);
    expect(first.name_notes).toEqual([
      'The copy in Arbory renamed "SOUL.md" to "soul.md", and the names are one file on this disk (differ only in upper and lower case). This disk has the file as "SOUL.md". Nothing was written or removed for it. To go on, rename "SOUL.md" to "soul.md" on this computer, and then pull again (with arbory sync or arbory apply).',
    ]);
    // What the note says: rename the file here.
    renameCase(join(f.ws, "SOUL.md"), join(f.ws, "soul.md"));
    const second = await apply(f, remote, foldingDisk);
    expect(second.conflicts).toEqual([]);
    expect(second.name_notes).toBeUndefined();
    expect(second.applied).toEqual([]);
    expect(readFileSync(join(f.ws, "soul.md"), "utf8")).toBe("# Soul\nbase soul\n");
    const preview = previewRemoteSnapshot({ agent: f.agent, remoteBundle: remote, localStore: f.store, nameCheck: foldingDisk });
    expect(preview.conflicts).toEqual([]);
    expect(preview.auto_sync_files.filter((i) => i.action === "delete")).toEqual([]);
  });

  it("3: the copy in Arbory removed a file that is here under another case: deleting it clears the conflict", async () => {
    const f = await fixture();
    renameCase(join(f.ws, "SOUL.md"), join(f.ws, "soul.md"));
    const remote = f.remoteWith({ "SOUL.md": null });
    const first = await apply(f, remote, foldingDisk);
    expect(first.conflicts).toEqual(["SOUL.md"]);
    expect(first.name_notes).toEqual([
      `The copy in Arbory removed "SOUL.md". This disk has the file as "soul.md", and the disk treats the two names as one file, so it was not removed. ` +
        `To accept the removal, delete "soul.md" on this computer, and then pull again (with arbory sync or arbory apply). To keep the file instead, use this computer's files as the newest copy: run "arbory sync ${agentWord(f.agent)} --replace-copy" (with the same --state-dir as before, if you gave one). The copy that is in Arbory now stays in its history.`,
    ]);
    expect(readFileSync(join(f.ws, "soul.md"), "utf8")).toBe("# Soul\nbase soul\n");
    rmSync(join(f.ws, "soul.md"));
    const second = await apply(f, remote, foldingDisk);
    expect(second.conflicts).toEqual([]);
    expect(second.name_notes).toBeUndefined();
  });

  it("4: a new file in the copy in Arbory against a file here: renaming the file here clears the conflict, and both texts stay", async () => {
    const f = await fixture();
    writeFileSync(join(f.ws, "notes.md"), "my notes\n");
    const remote = f.remoteWith({ "Notes.md": "their notes\n" });
    const first = await apply(f, remote, foldingDisk);
    expect(first.conflicts).toEqual(["Notes.md"]);
    expect(first.applied).toEqual([]);
    expect(first.name_notes).toEqual([
      'The copy in Arbory has a new file "Notes.md". This disk already has a file "notes.md", and the disk treats the two names as one file, so nothing was written for "Notes.md". To go on, rename "notes.md" on this computer to a name that differs by more than upper and lower case, and then pull again (with arbory sync or arbory apply): "Notes.md" is then written as a new file.',
    ]);
    expect(readFileSync(join(f.ws, "notes.md"), "utf8")).toBe("my notes\n");
    renameSync(join(f.ws, "notes.md"), join(f.ws, "notes-mine.md"));
    const second = await apply(f, remote, foldingDisk);
    expect(second.conflicts).toEqual([]);
    expect(second.applied).toEqual(["Notes.md"]);
    expect(readFileSync(join(f.ws, "Notes.md"), "utf8")).toBe("their notes\n");
    expect(readFileSync(join(f.ws, "notes-mine.md"), "utf8")).toBe("my notes\n");
  });

  it("5: a file of the agreed copy that was renamed here by case: renaming it back clears the conflict", async () => {
    const f = await fixture();
    renameCase(join(f.ws, "SOUL.md"), join(f.ws, "soul.md"));
    const remote = f.remoteWith({ "SOUL.md": "# Soul\nremote edit\n" });
    const first = await apply(f, remote, foldingDisk);
    expect(first.conflicts).toEqual(["SOUL.md"]);
    expect(first.name_notes).toEqual([
      'The copy in Arbory has "SOUL.md". This disk has it as "soul.md", and the disk treats the two names as one file. Nothing was written or removed for it. To go on, rename "soul.md" back to "SOUL.md" on this computer, and then pull again (with arbory sync or arbory apply).',
    ]);
    renameCase(join(f.ws, "soul.md"), join(f.ws, "SOUL.md"));
    const second = await apply(f, remote, foldingDisk);
    expect(second.conflicts).toEqual([]);
    expect(second.applied).toEqual(["SOUL.md"]);
    expect(readFileSync(join(f.ws, "SOUL.md"), "utf8")).toBe("# Soul\nremote edit\n");
  });
});

describe("links in the workspace do not count for the name guard", () => {
  it("a hard link and a symlink between two names are no conflict, while two names of another case still are", async () => {
    const f = await fixture();
    linkSync(join(f.ws, "AGENTS.md"), join(f.ws, "HARD.md"));
    symlinkSync("AGENTS.md", join(f.ws, "SYM.md"));
    const remote = f.remoteWith({ "Notes.md": "upper\n", "notes.md": "lower\n", "HARD.md": "hard\n", "SYM.md": "sym\n" });
    const result = await apply(f, remote, foldingDisk);
    // Only the two names that the disk treats as one get a note. The linked names are local files that
    // the agreed copy does not hold, so they are the ordinary conflict of any new remote file over a
    // local one, without a note.
    expect(result.conflicts.sort()).toEqual(["HARD.md", "Notes.md", "SYM.md", "notes.md"]);
    expect(result.name_notes).toHaveLength(1);
    expect(result.name_notes![0]).toContain('"Notes.md" and "notes.md"');
    expect(result.name_notes![0]).not.toContain("link");
    const preview = previewRemoteSnapshot({ agent: f.agent, remoteBundle: remote, localStore: f.store, nameCheck: foldingDisk });
    expect(preview.name_notes).toHaveLength(1);
  });
});

/**
 * The released behaviour: no `nameCheck`, so the real disk of the temporary folder decides. On a disk
 * that ignores case nothing may be written or deleted for these snapshots, and every text stays. On a
 * disk that tells case apart the result is what it was before names were checked.
 */
describe("remote edits on the real disk, with no test check (the released behaviour)", () => {
  const SAME = "# Soul\nbase soul\n";
  const SKILL = "---\nname: a\ndescription: d\n---\nskill\n";
  interface Case {
    name: string;
    edits: Record<string, string | null>;
    renamedHere?: boolean;
  }
  const CASES: Case[] = [
    { name: "rename by case, same text", edits: { "SOUL.md": null, "soul.md": SAME } },
    { name: "rename by case, new text", edits: { "SOUL.md": null, "soul.md": "# Soul\nnew\n" } },
    { name: "both names, one with the old text", edits: { "SOUL.md": SAME, "soul.md": "# Soul\nlower\n" } },
    { name: "both names, new texts", edits: { "SOUL.md": "# Soul\nupper\n", "soul.md": "# Soul\nlower\n" } },
    { name: "rename by case, renamed here too", edits: { "SOUL.md": null, "soul.md": SAME }, renamedHere: true },
    { name: "edit of the old name, renamed here", edits: { "SOUL.md": "# Soul\nnew\n" }, renamedHere: true },
    { name: "removal, renamed here", edits: { "SOUL.md": null }, renamedHere: true },
    { name: "folder renamed by case", edits: { "skills/a/SKILL.md": null, "Skills/a/SKILL.md": SKILL } },
  ];

  const filesOf = (ws: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (dir: string, prefix: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(dir, e.name), `${prefix}${e.name}/`);
        else out[`${prefix}${e.name}`] = readFileSync(join(dir, e.name), "utf8");
      }
    };
    walk(ws, "");
    return out;
  };

  async function start(c: Case) {
    const f = await fixture(true);
    if (c.renamedHere) renameCase(join(f.ws, "SOUL.md"), join(f.ws, "soul.md"));
    const before = filesOf(f.ws);
    return { f, before, remote: f.remoteWith(c.edits) };
  }

  // A disk that tells case apart: what the code did before names were checked (compared with origin/main).
  const EXPECTED_APART: Record<string, unknown> = {
    "apply|both names, new texts": {
      "applied": [
        "SOUL.md",
        "soul.md"
      ],
      "conflicts": [],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "# Soul\nupper\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nlower\n"
      }
    },
    "apply|both names, one with the old text": {
      "applied": [
        "soul.md"
      ],
      "conflicts": [],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "# Soul\nbase soul\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nlower\n"
      }
    },
    "apply|edit of the old name, renamed here": {
      "applied": [],
      "conflicts": [
        "SOUL.md"
      ],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nbase soul\n"
      }
    },
    "apply|folder renamed by case": {
      "applied": [
        "Skills/a/SKILL.md",
        "skills/a/SKILL.md"
      ],
      "conflicts": [],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "# Soul\nbase soul\n",
        "Skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n"
      }
    },
    "apply|removal, renamed here": {
      "applied": [],
      "conflicts": [],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nbase soul\n"
      }
    },
    "apply|rename by case, new text": {
      "applied": [
        "SOUL.md",
        "soul.md"
      ],
      "conflicts": [],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nnew\n"
      }
    },
    "apply|rename by case, renamed here too": {
      "applied": [],
      "conflicts": [],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nbase soul\n"
      }
    },
    "apply|rename by case, same text": {
      "applied": [
        "SOUL.md",
        "soul.md"
      ],
      "conflicts": [],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nbase soul\n"
      }
    },
    "preview|both names, new texts": {
      "conflicts": [],
      "actions": [
        "create soul.md",
        "update SOUL.md"
      ]
    },
    "preview|both names, one with the old text": {
      "conflicts": [],
      "actions": [
        "create soul.md"
      ]
    },
    "preview|edit of the old name, renamed here": {
      "conflicts": [
        "SOUL.md"
      ],
      "actions": []
    },
    "preview|folder renamed by case": {
      "conflicts": [],
      "actions": [
        "create Skills/a/SKILL.md",
        "delete skills/a/SKILL.md"
      ]
    },
    "preview|removal, renamed here": {
      "conflicts": [],
      "actions": []
    },
    "preview|rename by case, new text": {
      "conflicts": [],
      "actions": [
        "create soul.md",
        "delete SOUL.md"
      ]
    },
    "preview|rename by case, renamed here too": {
      "conflicts": [],
      "actions": []
    },
    "preview|rename by case, same text": {
      "conflicts": [],
      "actions": [
        "create soul.md",
        "delete SOUL.md"
      ]
    }
  };
  // A disk that ignores case: nothing is written or deleted.
  const EXPECTED_IGNORES: Record<string, unknown> = {
    "apply|both names, new texts": {
      "applied": [],
      "conflicts": [
        "SOUL.md",
        "soul.md"
      ],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "# Soul\nbase soul\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n"
      }
    },
    "apply|both names, one with the old text": {
      "applied": [],
      "conflicts": [
        "SOUL.md",
        "soul.md"
      ],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "# Soul\nbase soul\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n"
      }
    },
    "apply|edit of the old name, renamed here": {
      "applied": [],
      "conflicts": [
        "SOUL.md"
      ],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nbase soul\n"
      }
    },
    "apply|folder renamed by case": {
      "applied": [],
      "conflicts": [
        "Skills/a/SKILL.md",
        "skills/a/SKILL.md"
      ],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "# Soul\nbase soul\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n"
      }
    },
    "apply|removal, renamed here": {
      "applied": [],
      "conflicts": [
        "SOUL.md"
      ],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nbase soul\n"
      }
    },
    "apply|rename by case, new text": {
      "applied": [],
      "conflicts": [
        "SOUL.md",
        "soul.md"
      ],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "# Soul\nbase soul\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n"
      }
    },
    "apply|rename by case, renamed here too": {
      "applied": [],
      "conflicts": [],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n",
        "soul.md": "# Soul\nbase soul\n"
      }
    },
    "apply|rename by case, same text": {
      "applied": [],
      "conflicts": [
        "SOUL.md",
        "soul.md"
      ],
      "disk": {
        "AGENTS.md": "# Rules\n",
        "SOUL.md": "# Soul\nbase soul\n",
        "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nskill\n"
      }
    },
    "preview|both names, new texts": {
      "conflicts": [
        "SOUL.md",
        "soul.md"
      ],
      "actions": []
    },
    "preview|both names, one with the old text": {
      "conflicts": [
        "SOUL.md",
        "soul.md"
      ],
      "actions": []
    },
    "preview|edit of the old name, renamed here": {
      "conflicts": [
        "SOUL.md"
      ],
      "actions": []
    },
    "preview|folder renamed by case": {
      "conflicts": [
        "Skills/a/SKILL.md",
        "skills/a/SKILL.md"
      ],
      "actions": []
    },
    "preview|removal, renamed here": {
      "conflicts": [
        "SOUL.md"
      ],
      "actions": []
    },
    "preview|rename by case, new text": {
      "conflicts": [
        "SOUL.md",
        "soul.md"
      ],
      "actions": []
    },
    "preview|rename by case, renamed here too": {
      "conflicts": [],
      "actions": []
    },
    "preview|rename by case, same text": {
      "conflicts": [
        "SOUL.md",
        "soul.md"
      ],
      "actions": []
    }
  };
  const expected = (name: string) => (DISK_TELLS_CASE_APART ? EXPECTED_APART : EXPECTED_IGNORES)[name];

  for (const c of CASES) {
    it(`apply, ${c.name}`, async () => {
      const { f, before, remote } = await start(c);
      const r = await applyRemoteSnapshotSafely({ agent: f.agent, remoteBundle: remote, localStore: f.store, allowRemoteEdits: true, approveScripts: true });
      const got = { applied: [...r.applied].sort(), conflicts: [...r.conflicts].sort(), disk: filesOf(f.ws) };
      if (!DISK_TELLS_CASE_APART) {
        // Nothing is written or deleted, and every text stays.
        expect(got.disk).toEqual(before);
        expect(got.applied).toEqual([]);
        expect(readdirSync(f.ws).filter((n) => n.startsWith(".arbory-probe-"))).toEqual([]);
      }
      expect(got).toEqual(expected(`apply|${c.name}`));
    });

    it(`preview, ${c.name}`, async () => {
      const { f, before, remote } = await start(c);
      const p = previewRemoteSnapshot({ agent: f.agent, remoteBundle: remote, localStore: f.store });
      const got = {
        conflicts: [...p.conflicts].sort(),
        actions: [...p.auto_sync_files, ...p.pending_local_approval].map((i) => `${i.action} ${i.runtime_path}`).sort(),
      };
      expect(filesOf(f.ws)).toEqual(before);
      if (!DISK_TELLS_CASE_APART) expect(got.actions).toEqual([]);
      expect(got).toEqual(expected(`preview|${c.name}`));
    });
  }
});
