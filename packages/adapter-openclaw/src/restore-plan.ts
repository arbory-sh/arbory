import {
  buildMoveList,
  BundleReader,
  isOpenClawJobsFile,
  normalizeBundleRelativePath,
  quarantinedFilesRefusalMessage,
  readOpenClawJobs,
  resolveJobsStatus,
  settingItems,
  verifyBundleManifest,
  withoutUntrustedFiles,
  type BundleFileEntry,
  type BundleManifest,
  type BundleReadOptions,
  type BundleSource,
  type FileSlot,
  type MoveCounts,
  type MoveFileFact,
  type MoveItem,
  type MoveList,
  type MoveReason,
  type RuntimeKind,
} from "@arbory/core";
import { basename, dirname, extname } from "node:path";

export function mapCrossRuntimeFileToOpenClaw(
  slot: FileSlot,
  bundlePath: string,
  skillName?: string | null,
  engramSlug?: string | null,
): string {
  switch (slot) {
    case "instructions":
      return "AGENTS.md";
    case "persona":
      return "SOUL.md";
    case "identity":
      return "IDENTITY.md";
    case "user_model":
      return "USER.md";
    case "memory_curated":
      return "MEMORY.md";
    case "memory_daily": {
      const file = basename(bundlePath);
      return normalizeBundleRelativePath(`memory/${file}`);
    }
    case "memory_engram": {
      const slug = (engramSlug ?? basename(bundlePath, ".md")).replace(/^mem\//, "").replace(/[^a-zA-Z0-9_-]+/g, "-");
      return slug === "core" ? "MEMORY.md" : normalizeBundleRelativePath(`memory/engram-${slug}.md`);
    }
    case "skill":
    case "skill_learned": {
      const idx = bundlePath.indexOf("skills/");
      if (idx >= 0) {
        return normalizeBundleRelativePath(bundlePath.slice(idx));
      }
      const sName = (skillName ?? "imported-skill").replace(/[^a-zA-Z0-9_-]+/g, "-");
      return normalizeBundleRelativePath(`skills/${sName}/${basename(bundlePath)}`);
    }
    case "avatar":
      return normalizeBundleRelativePath(`avatars/${basename(bundlePath)}`);
    default:
      return normalizeBundleRelativePath(`imported/${normalizeBundleRelativePath(bundlePath)}`);
  }
}

export function resolveOpenClawRestoreTarget(
  manifestOrBundle: { source: { runtime: RuntimeKind } } | { manifest: { source: { runtime: RuntimeKind } } },
  entry: BundleFileEntry,
): string {
  const sourceRuntime =
    "manifest" in manifestOrBundle
      ? manifestOrBundle.manifest.source.runtime
      : manifestOrBundle.source.runtime;
  if (entry.slot === "skill_learned") {
    const sub = entry.bundle_path.replace(/^learned-skills\//, "");
    const targetSub = sub.startsWith("learned-") ? sub : `learned-${sub}`;
    return normalizeBundleRelativePath(`skills/${targetSub}`);
  }
  if (sourceRuntime === "openclaw" && entry.bundle_path.startsWith("workspace/")) {
    return normalizeBundleRelativePath(entry.bundle_path.slice("workspace/".length));
  }
  return mapCrossRuntimeFileToOpenClaw(entry.slot, entry.bundle_path, entry.skill_name, entry.engram_slug);
}

export function disambiguateDestination(relDest: string, writtenDestinations: Set<string>): string {
  if (!writtenDestinations.has(relDest)) {
    writtenDestinations.add(relDest);
    return relDest;
  }
  const dir = dirname(relDest);
  const ext = extname(relDest);
  const stem = basename(relDest, ext);
  let counter = 2;
  let candidate: string;
  do {
    const numbered = `${stem}-${counter}${ext}`;
    candidate = normalizeBundleRelativePath(dir === "." ? numbered : `${dir}/${numbered}`);
    counter++;
  } while (writtenDestinations.has(candidate));
  writtenDestinations.add(candidate);
  return candidate;
}

export interface PlannedOpenClawFile {
  entry: BundleFileEntry;
  rawDest: string;
  relDest: string;
  collided: boolean;
}

export interface OpenClawRestorePlan {
  files: PlannedOpenClawFile[];
  jobsEntry: BundleFileEntry | undefined;
  /** True when the restore will generate an IDENTITY.md file because none is planned. */
  generatesIdentityMd: boolean;
}

/**
 * Pure plan of where every file in a bundle lands in an OpenClaw workspace, without touching disk.
 * Two names that one disk treats as the same file (case, Unicode form, file-vs-folder) can still
 * get another name at the write.
 */
export function planOpenClawRestore(manifest: BundleManifest): OpenClawRestorePlan {
  const writtenDestinations = new Set<string>();
  const files: PlannedOpenClawFile[] = [];
  let jobsEntry: BundleFileEntry | undefined;

  for (const entry of manifest.files) {
    if (isOpenClawJobsFile(entry)) {
      jobsEntry = entry;
      continue;
    }
    const rawDest = resolveOpenClawRestoreTarget(manifest, entry);
    const relDest = disambiguateDestination(rawDest, writtenDestinations);
    files.push({
      entry,
      rawDest,
      relDest,
      collided: relDest !== rawDest,
    });
  }

  const generatesIdentityMd = !files.some((f) => f.relDest === "IDENTITY.md");
  return { files, jobsEntry, generatesIdentityMd };
}

function skillFolderOfOpenClawTarget(relDest: string): string | undefined {
  if (!relDest.startsWith("skills/")) return undefined;
  const rest = relDest.slice("skills/".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return undefined;
  return `skills/${rest.slice(0, slash)}`;
}

/**
 * Lists what comes along, changes, and stays behind for a restore into OpenClaw without touching disk.
 * Two names that one disk treats as the same file can still get another name at the write.
 */
export async function listOpenClawMove(
  source: BundleSource,
  options?: BundleReadOptions,
): Promise<MoveList> {
  const manifest = source.manifest;
  const check = verifyBundleManifest(manifest);
  if (!check.valid) {
    throw new Error(`Bundle integrity verification failed: ${check.errors.join("; ")}`);
  }

  const safe = withoutUntrustedFiles(manifest);
  const refused =
    check.quarantined_files.length > 0
      ? quarantinedFilesRefusalMessage("restore", check.quarantined_files)
      : null;

  const plan = planOpenClawRestore(safe.manifest);

  const jobItems: MoveItem[] = [];
  let parsedJobsOk = false;
  const reader = new BundleReader(source, options);
  try {
    if (safe.manifest.source.runtime === "openclaw" && plan.jobsEntry) {
      const jobsBytes = await reader.read(plan.jobsEntry);
      const parsed = readOpenClawJobs(jobsBytes);
      if (parsed) {
        parsedJobsOk = true;
        for (const raw of parsed.jobs) {
          const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
          const name = typeof obj?.name === "string" && obj.name.trim() ? obj.name.trim() : "(no name)";
          const wasOn = typeof obj?.enabled === "boolean" ? obj.enabled : null;
          jobItems.push({
            kind: "job",
            name,
            group: "stays_behind",
            reasons: ["job_not_supported"],
            notes: ["Arbory does not make scheduled jobs in OpenClaw. After a restore to OpenClaw, make them again there."],
            bundle_paths: [],
            job: {
              was_on: wasOn,
              schedule: obj?.schedule ?? null,
              timezone: null,
              loses: [],
            },
          });
        }
      }
    } else if (safe.manifest.source.runtime !== "openclaw") {
      for (const r of safe.manifest.agent.routines_metadata ?? []) {
        const name = (r.name ?? "").trim() || "(no name)";
        jobItems.push({
          kind: "job",
          name,
          group: "stays_behind",
          reasons: ["job_not_supported"],
          notes: ["Arbory does not make scheduled jobs in OpenClaw. After a restore to OpenClaw, make them again there."],
          bundle_paths: [],
          job: {
            was_on: typeof r.active === "boolean" ? r.active : null,
            schedule: r.schedule ?? null,
            timezone: r.timezone ?? null,
            loses: [],
          },
        });
      }
    }
  } finally {
    await reader.close();
  }

  const jobsStatus = resolveJobsStatus({
    input: manifest,
    jobsEntry: manifest.files.find(isOpenClawJobsFile),
    parsedOk: parsedJobsOk,
    safeManifest: safe.manifest,
    droppedAgentDetails: safe.droppedAgentDetails,
  });

  const fileFacts: MoveFileFact[] = [];
  if (plan.jobsEntry && safe.manifest.source.runtime !== "openclaw") {
    fileFacts.push({
      bundle_path: plan.jobsEntry.bundle_path,
      mapping: {
        slot: plan.jobsEntry.slot,
        source_path: plan.jobsEntry.runtime_path,
        target_path: null,
        fidelity: "omitted",
        note: "Reserved OpenClaw scheduled jobs file; skipped by restore.",
      },
      kind: "file",
      reasons: ["no_place"],
    });
  }
  const skillFolders = new Set<string>();
  let memoryFilesCount = 0;

  for (const planned of plan.files) {
    const { entry, rawDest, relDest, collided } = planned;
    const reasons: MoveReason[] = [];
    const notes: string[] = [];

    if (collided) {
      reasons.push("renamed");
      notes.push(
        `Renamed from "${rawDest}" to "${relDest}" because another file uses that name. OpenClaw does not read "${relDest}" by itself.`,
      );
    }
    if (relDest.startsWith("imported/")) {
      reasons.push("as_files");
      notes.push("Kept under imported/. OpenClaw does not read this file by itself.");
    }
    if (entry.slot === "memory_curated" || entry.slot === "memory_engram") {
      memoryFilesCount++;
    }

    const skillFolder =
      entry.slot === "skill" || entry.slot === "skill_learned"
        ? skillFolderOfOpenClawTarget(relDest)
        : undefined;
    if (skillFolder) skillFolders.add(skillFolder);

    fileFacts.push({
      bundle_path: entry.bundle_path,
      mapping: {
        slot: entry.slot,
        source_path: entry.runtime_path,
        target_path: relDest,
        fidelity: manifest.source.runtime === "openclaw" && !collided ? "exact" : "adapted",
        note:
          notes[0] ??
          (manifest.source.runtime === "openclaw"
            ? "Lossless same-runtime restore"
            : `Mapped ${entry.slot} into OpenClaw workspace convention`),
      },
      reasons,
      ...(notes.length > 0 ? { notes } : {}),
      ...(skillFolder ? { skill_folder: skillFolder } : {}),
    });
  }

  const counts: MoveCounts = {
    files: plan.files.length + (plan.generatesIdentityMd ? 1 : 0),
    skills: skillFolders.size,
    more_skills: 0,
    memories: memoryFilesCount,
    memories_to_file: 0,
    archived_memories: 0,
    jobs: 0,
    jobs_on: 0,
    jobs_stay_behind: jobItems.length,
  };

  return buildMoveList(manifest, {
    target_runtime: "openclaw",
    safe_manifest: safe.manifest,
    left_out: safe.leftOutEntries,
    dropped_agent_details: safe.droppedAgentDetails,
    refused,
    jobs_status: jobsStatus,
    files: fileFacts,
    jobs: jobItems,
    settings: settingItems(safe.manifest.agent, {
      target: "openclaw",
      source_runtime: safe.manifest.source.runtime,
      dropped_agent_details: safe.droppedAgentDetails,
      openclaw_has_identity_md: !plan.generatesIdentityMd,
    }),
    counts,
  });
}
