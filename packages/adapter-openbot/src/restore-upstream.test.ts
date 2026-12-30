// What the OpenBot 0.94.0 Transfer import refuses or drops, and how restore avoids it.
import { buildBundle, type CollectedCandidateFile, type FileSlot } from "@arbory/core";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { exportFromOpenBotZip, importBundleToOpenBotZip, OPENBOT_TRANSFER_MANIFEST, OpenBotAdapter } from "./index.js";

const FIXTURE = join(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures"),
  "openbot-0.94-transfer-files-on.zip",
);
const dec = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

type Agent = Record<string, unknown> & {
  key: string;
  skills: string[];
  files: string | null;
  memories: unknown[];
  routines: unknown[];
};

function restored(result: ReturnType<typeof importBundleToOpenBotZip>) {
  const entries = unzipSync(result.zipBytes);
  const agent = (JSON.parse(dec.decode(entries[OPENBOT_TRANSFER_MANIFEST]!)) as { agents: Agent[] }).agents[0]!;
  // What a restore says about limits is covered in limits.test.ts.
  const warnings = result.report.warnings.filter((w) => !w.startsWith("This copy does not record every limit"));
  return { agent, entries, warnings };
}

/** Upstream reads a skill's SKILL.md from byte 0 and parses its frontmatter as YAML. */
function skillMeta(bytes: Uint8Array): { name: string; description: string } {
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(dec.decode(bytes));
  expect(match, dec.decode(bytes)).not.toBeNull();
  return parseYaml(match![1]!) as { name: string; description: string };
}

/** Every rule upstream applies to the skills and workspace of an agent. */
function expectImportable(res: ReturnType<typeof restored>): void {
  const { agent, entries } = res;
  const names = new Set<string>();
  const moreSkills = Array.isArray(agent.moreSkills) ? agent.moreSkills : [];
  expect(agent.skills.length).toBeLessThanOrEqual(32);
  expect(moreSkills.length).toBeLessThanOrEqual(224);
  const allSkills = [...agent.skills, ...moreSkills];
  for (const skill of allSkills) {
    const bytes = entries[`${skill}/SKILL.md`];
    expect(bytes, `${skill}/SKILL.md`).toBeDefined();
    const meta = skillMeta(bytes!);
    expect(meta.name.length).toBeGreaterThan(0);
    expect(meta.description.length).toBeGreaterThan(0);
    // Upstream files a skill under its name: a second one with that name replaces the first.
    expect(names.has(meta.name.toLowerCase()), meta.name).toBe(false);
    names.add(meta.name.toLowerCase());
  }
  // Upstream skips these folders when it writes the workspace, and imports only listed skills.
  for (const path of Object.keys(entries)) {
    if (path === OPENBOT_TRANSFER_MANIFEST) continue;
    expect(path).not.toMatch(/\/workspace\/(?:\.openbot|\.agents\/skills|\.claude\/skills)\//i);
    if (path.startsWith(`agents/${agent.key}/skills/`)) {
      expect(
        allSkills.some((skill) => path.startsWith(`${skill}/`)),
        `${path} belongs to no listed skill`,
      ).toBe(true);
    }
  }
}

async function liveBundle(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "arbory-upstream-"));
  tmpDirs.push(root);
  const key = exportFromOpenBotZip(new Uint8Array(readFileSync(FIXTURE)))[0]!.source.runtime_agent_id!;
  const ws = join(root, "OpenBot", "Agents", key);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), content);
  }
  const adapter = new OpenBotAdapter({ homeDir: root, env: {}, openbotExport: FIXTURE });
  const agent = (await adapter.discover()).find((a) => a.runtime_agent_id === key)!;
  const bundle = buildBundle({
    agent_uid: agent.agent_uid,
    actor: { kind: "cli" },
    collection: await adapter.collect(agent),
  });
  return { bundle, key };
}

function syntheticBundle(candidates: Array<{ path: string; runtime?: string; text: string; slot?: FileSlot }>) {
  const collection = exportFromOpenBotZip(new Uint8Array(readFileSync(FIXTURE)))[0]!;
  const extra: CollectedCandidateFile[] = candidates.map((c) => ({
    bundle_path: c.path,
    runtime_path: c.runtime ?? c.path.replace(/^openbot\//, ""),
    slot: c.slot ?? "skill",
    bytes: enc.encode(c.text),
    executable: false,
    trust_state: "trusted",
  }));
  collection.candidates.push(...extra);
  return buildBundle({ agent_uid: "01940000-0000-7000-8000-000000000302", actor: { kind: "cli" }, collection });
}

const skillMd = (name: string) => `---\nname: ${name}\ndescription: ${name} skill.\n---\nbody\n`;

describe("restore archive against the OpenBot 0.94.0 import rules", () => {
  it("restores the skills of the agent folder as OpenBot skills, not as workspace files", async () => {
    const { bundle, key } = await liveBundle({
      ".agents/skills/local/SKILL.md": skillMd("local"),
      ".agents/skills/local/scripts/run.sh": "#!/bin/sh\n",
      ".claude/skills/other/SKILL.md": skillMd("other"),
    });
    const res = restored(importBundleToOpenBotZip(bundle));
    expectImportable(res);
    expect(res.agent.skills).toEqual(
      expect.arrayContaining([`agents/${key}/skills/local`, `agents/${key}/skills/other`]),
    );
    expect(res.entries[`agents/${key}/skills/local/scripts/run.sh`]).toBeDefined();
    expect(res.warnings).toEqual([]);
  });

  it("leaves out the skills that OpenBot installs itself, which its import refuses", async () => {
    const marker = '{"managedBy":"openbot","slug":"openbot-charts","version":1}\n';
    const folder = {
      ".agents/skills/openbot-charts/SKILL.md": skillMd("openbot-charts"),
      ".agents/skills/openbot-charts/.openbot-managed.json": marker,
      ".claude/skills/openbot-charts/SKILL.md": skillMd("openbot-charts"),
      ".claude/skills/openbot-charts/.openbot-managed.json": marker,
      ".agents/skills/mine/SKILL.md": skillMd("mine"),
    };
    // Copies stored by an earlier version hold these folders, with and without an agent record.
    const stored = syntheticBundle(Object.entries(folder).map(([path, text]) => ({ path: `openbot/${path}`, runtime: path, text })));
    const fromFolder = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000305",
      actor: { kind: "cli" },
      collection: {
        source: { runtime: "openbot", runtime_agent_id: "folder-only" },
        agent: { name: "folder-only", display_name: "Folder only" },
        candidates: Object.entries(folder).map(([path, text]) => ({
          bundle_path: `openbot/skills/${path.split("/skills/")[1]}${path.startsWith(".claude") ? ".claude" : ""}`,
          runtime_path: path,
          slot: "skill" as const,
          bytes: enc.encode(text),
          executable: false,
          trust_state: "trusted" as const,
        })),
        skipped: [],
        unrestorable: [],
      },
    });

    for (const input of [stored, fromFolder]) {
      const result = importBundleToOpenBotZip(input);
      const paths = Object.keys(unzipSync(result.zipBytes));
      expect(paths.filter((path) => path.includes("openbot-charts"))).toEqual([]);
      expect(paths.some((path) => path.endsWith("/skills/mine/SKILL.md"))).toBe(true);
      expect(JSON.stringify(result.manifest)).not.toContain("openbot-charts");
      expect(result.report.warnings.join("\n")).not.toContain("openbot-charts");
      expect(result.report.mappings.filter((m) => m.source_path.includes("openbot-charts"))).toEqual(
        Array.from({ length: 4 }, () => expect.objectContaining({ target_path: null, fidelity: "omitted" })),
      );
    }
  });

  it("repairs SKILL.md frontmatter that OpenBot would refuse, and says so", async () => {
    const { bundle, key } = await liveBundle({
      ".agents/skills/bare/SKILL.md": "No frontmatter here.\n",
      ".agents/skills/colon/SKILL.md": "---\nname: colon\ndescription: Use when: testing\n---\nbody\n",
      ".agents/skills/late/SKILL.md": `\n\n${skillMd("late")}`,
    });
    const res = restored(importBundleToOpenBotZip(bundle));
    expectImportable(res);
    for (const slug of ["bare", "colon", "late"]) {
      expect(res.agent.skills).toContain(`agents/${key}/skills/${slug}`);
      expect(res.warnings.some((w) => w.includes(slug))).toBe(true);
    }
    expect(skillMeta(res.entries[`agents/${key}/skills/colon/SKILL.md`]!).description).toBe("Use when: testing");
  });

  it("renames a skill whose name another skill already has", async () => {
    const { bundle } = await liveBundle({
      ".agents/skills/first/SKILL.md": skillMd("shared"),
      ".agents/skills/second/SKILL.md": skillMd("shared"),
    });
    const res = restored(importBundleToOpenBotZip(bundle));
    expectImportable(res);
    expect(res.warnings.filter((w) => w.includes("shared"))).toHaveLength(1);
  });

  it("keeps what cannot be an OpenBot skill as workspace files, with a warning", () => {
    const bundle = syntheticBundle([
      { path: "openbot/.agents/skills/README.md", text: "about\n" },
      { path: "openbot/.agents/skills/nomd/notes.md", text: "notes\n" },
      ...Array.from({ length: 255 }, (_, i) => ({
        path: `openbot/.agents/skills/s${String(i).padStart(3, "0")}/SKILL.md`,
        text: skillMd(`s${i}`),
      })),
    ]);
    const res = restored(importBundleToOpenBotZip(bundle));
    expectImportable(res);
    // Two skills come from the record, so 254 of the 255 folder skills fit (32 in skills + 224 in moreSkills).
    expect(res.agent.skills).toHaveLength(32);
    expect(res.agent.moreSkills).toHaveLength(224);
    const kept = `${String(res.agent.files)}/arbory-skills`;
    expect(dec.decode(res.entries[`${kept}/README.md`]!)).toBe("about\n");
    expect(dec.decode(res.entries[`${kept}/nomd/notes.md`]!)).toBe("notes\n");
    expect(res.entries[`${kept}/s254/SKILL.md`]).toBeDefined();
    expect(res.warnings.join("\n")).toContain("nomd");
    expect(res.warnings.join("\n")).toContain("256");
  });

  it("warns when a listed skill is not in the bundle", () => {
    const collection = exportFromOpenBotZip(new Uint8Array(readFileSync(FIXTURE)))[0]!;
    collection.candidates = collection.candidates.filter((c) => !c.bundle_path.includes("atlas-search"));
    const res = restored(
      importBundleToOpenBotZip(
        buildBundle({ agent_uid: "01940000-0000-7000-8000-000000000303", actor: { kind: "cli" }, collection }),
      ),
    );
    expectImportable(res);
    expect(res.warnings).toEqual([expect.stringContaining("atlas-search")]);
  });

  it("fills the fields a record from an openbot-import.json archive does not have", () => {
    const zip = zipSync({
      "openbot-import.json": enc.encode(
        JSON.stringify({
          format: "openbot-agent-import",
          version: 1,
          source: { app: "x", exportedAt: "2026-12-01T00:00:00.000Z" },
          agents: [
            {
              key: "plain",
              name: "Plain",
              title: "",
              description: "Do it.",
              avatar: null,
              skills: [],
              files: null,
              routines: [{ name: "r", instruction: "go", active: true, timezone: null, schedule: { kind: "daily", time: "09:00" } }],
              memories: ["a fact"],
            },
          ],
          channels: [],
        }),
      ),
    });
    const bundle = buildBundle({
      agent_uid: "01940000-0000-7000-8000-000000000304",
      actor: { kind: "migration" },
      collection: exportFromOpenBotZip(zip)[0]!,
    });
    const res = restored(importBundleToOpenBotZip(bundle));
    // The fields upstream's agent schema requires.
    expect(res.agent).toMatchObject({
      avatarSeed: "plain",
      avatarHue: null,
      avatar: null,
      provider: "codex",
      model: "default",
      reasoningEffort: "medium",
      notifications: true,
      skills: [],
      files: null,
      memories: [{ text: "a fact" }],
      routines: [{ key: expect.any(String), name: "r", timezone: "", active: true }],
    });
    expect(res.warnings).toEqual([expect.stringMatching(/model/)]);
  });
});
