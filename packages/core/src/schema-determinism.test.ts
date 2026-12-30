import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import {
  buildBundle,
  createMigrationReport,
  decodeBundleZip,
  encodeBundleZip,
  formatMigrationReportMarkdown,
  serializeManifest,
  sha256Hex,
  verifyBundlePayload,
  type CollectionResult,
  type CollectedCandidateFile,
  type SkippedEntry,
  type UnrestorableEntry,
} from "./index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC_DIR = join(HERE, "..", "spec");
const FIXTURES_DIR = join(SPEC_DIR, "fixtures");

function loadJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function createValidator() {
  const ajv = new Ajv2020({ allErrors: true });
  addFormats(ajv);
  const bundleSchema = loadJson(join(SPEC_DIR, "arbory-bundle-v0.1.schema.json")) as object;
  const migrationSchema = loadJson(join(SPEC_DIR, "migration-report-v0.1.schema.json")) as object;
  return {
    validateBundle: ajv.compile(bundleSchema),
    validateMigrationReport: ajv.compile(migrationSchema),
  };
}

describe("Draft 2020-12 Schemas, Golden Fixtures & Repeat-Build Determinism", () => {
  const { validateBundle, validateMigrationReport } = createValidator();

  it("validates golden valid bundle manifests against arbory-bundle-v0.1.schema.json", () => {
    for (const filename of ["bundle-v0.1.valid.minimal.json", "bundle-v0.1.valid.full.json"]) {
      const fixture = loadJson(join(FIXTURES_DIR, filename));
      const ok = validateBundle(fixture);
      expect(ok, `${filename} failed validation: ${JSON.stringify(validateBundle.errors)}`).toBe(true);
      expect(validateBundle.errors).toBeNull();
    }
  });

  it("rejects invalid golden bundle manifests with expected schema errors", () => {
    const badSha = loadJson(join(FIXTURES_DIR, "bundle-v0.1.invalid.bad-sha.json"));
    expect(validateBundle(badSha)).toBe(false);
    expect(
      validateBundle.errors?.some(
        (e) => e.instancePath === "/files/0/sha256" && e.keyword === "pattern",
      ),
    ).toBe(true);

    const missingReq = loadJson(join(FIXTURES_DIR, "bundle-v0.1.invalid.missing-required.json"));
    expect(validateBundle(missingReq)).toBe(false);
    const missingProps = new Set(
      (validateBundle.errors ?? [])
        .filter((e) => e.keyword === "required")
        .map((e) => String((e.params as { missingProperty?: string }).missingProperty)),
    );
    expect(missingProps.has("files")).toBe(true);
    expect(missingProps.has("actor")).toBe(true);
  });

  it("rejects invalid date-time and unknown properties in bundle manifests", () => {
    const minimal = loadJson(join(FIXTURES_DIR, "bundle-v0.1.valid.minimal.json")) as Record<string, unknown>;

    expect(validateBundle({ ...minimal, created_at: "not-a-timestamp" })).toBe(false);
    expect(
      validateBundle.errors?.some((e) => e.instancePath === "/created_at" && e.keyword === "format"),
    ).toBe(true);

    expect(validateBundle({ ...minimal, extra_unexpected_key: 123 })).toBe(false);
    expect(
      validateBundle.errors?.some((e) => e.keyword === "additionalProperties"),
    ).toBe(true);
  });

  it("accepts the export time of a source, and only as a date-time", () => {
    const minimal = loadJson(join(FIXTURES_DIR, "bundle-v0.1.valid.minimal.json")) as { source: object };
    const withTime = (exported_at: unknown) => ({ ...minimal, source: { ...minimal.source, exported_at } });

    expect(validateBundle(withTime("2026-12-01T10:00:00.000Z"))).toBe(true);
    expect(validateBundle(withTime("last Tuesday"))).toBe(false);
  });

  it("accepts the machine id of a source, and a source without one", () => {
    const minimal = loadJson(join(FIXTURES_DIR, "bundle-v0.1.valid.minimal.json")) as { source: object };

    expect(validateBundle(minimal)).toBe(true);
    expect(validateBundle({ ...minimal, source: { ...minimal.source, machine_id: "0b7c4a52-6d1e-4f0a-9c3b-2a5e8d917f40" } })).toBe(true);
    expect(validateBundle({ ...minimal, source: { ...minimal.source, machine_id: 7 } })).toBe(false);
  });

  it("validates golden migration compatibility reports against migration-report-v0.1.schema.json", () => {
    for (const filename of [
      "migration-report-v0.1.valid.openclaw-to-openbot.json",
      "migration-report-v0.1.valid.openclaw-to-buzz.json",
    ]) {
      const fixture = loadJson(join(FIXTURES_DIR, filename));
      const ok = validateMigrationReport(fixture);
      expect(ok, `${filename} failed validation: ${JSON.stringify(validateMigrationReport.errors)}`).toBe(true);
      expect(validateMigrationReport.errors).toBeNull();
    }
  });

  it("rejects invalid golden migration report and invalid date-time / extra keys", () => {
    const badFidelity = loadJson(join(FIXTURES_DIR, "migration-report-v0.1.invalid.bad-fidelity.json"));
    expect(validateMigrationReport(badFidelity)).toBe(false);
    expect(
      validateMigrationReport.errors?.some(
        (e) => e.instancePath === "/mappings/0/fidelity" && e.keyword === "enum",
      ),
    ).toBe(true);

    const validReport = loadJson(
      join(FIXTURES_DIR, "migration-report-v0.1.valid.openclaw-to-openbot.json"),
    ) as Record<string, unknown>;

    expect(validateMigrationReport({ ...validReport, generated_at: "2026-13-45" })).toBe(false);
    expect(
      validateMigrationReport.errors?.some((e) => e.instancePath === "/generated_at" && e.keyword === "format"),
    ).toBe(true);

    expect(validateMigrationReport({ ...validReport, extra_field: true })).toBe(false);
    expect(
      validateMigrationReport.errors?.some((e) => e.keyword === "additionalProperties"),
    ).toBe(true);
  });

  it("validates dynamically constructed buildBundle and createMigrationReport outputs against Draft 2020-12 schemas", () => {
    const enc = new TextEncoder();
    const bundle = buildBundle({
      agent_uid: "019b1234-5678-7000-8000-0000000000fe",
      snapshot_id: "019b1234-5678-7000-8000-0000000000ff",
      created_at: "2026-12-16T10:00:00.000Z",
      status: "incomplete_secret_blocked",
      message: "Dynamic schema check",
      actor: { kind: "cli", host_id: "ci-runner-1", user_id: "ci" },
      collection: {
        source: { runtime: "openclaw", runtime_agent_id: "main", host_name: "ci-runner-1" },
        agent: {
          name: "ci-agent",
          display_name: "CI Agent",
          routines_metadata: [
            {
              name: "nightly",
              instruction: "Check status.",
              active: true,
              timezone: "UTC",
              schedule: "0 0 * * *",
            },
          ],
        },
        candidates: [
          {
            bundle_path: "workspace/SOUL.md",
            runtime_path: "SOUL.md",
            slot: "persona",
            bytes: enc.encode("Be precise."),
            executable: false,
            mime_type: "text/markdown",
            trust_state: "trusted",
          },
          {
            bundle_path: "workspace/MEMORY.md",
            runtime_path: "MEMORY.md",
            slot: "memory_curated",
            bytes: enc.encode("- Remembered note"),
            executable: false,
            mime_type: "text/markdown",
            trust_state: "quarantined",
          },
        ],
        skipped: [{ path: "workspace/.env", reason: "secret_blocked", detail: "API token redacted" }],
        unrestorable: [{ category: "oauth_session", summary: "OAuth tokens are never exported." }],
      },
    });

    expect(
      validateBundle(bundle.manifest),
      `Dynamic bundle failed schema: ${JSON.stringify(validateBundle.errors)}`,
    ).toBe(true);

    const report = createMigrationReport({
      source_runtime: "openclaw",
      target_runtime: "openbot",
      agent_uid: bundle.manifest.agent_uid,
      agent_name: bundle.manifest.agent.display_name,
      generated_at: "2026-12-16T10:05:00.000Z",
      mappings: [
        {
          slot: "persona",
          source_path: "SOUL.md",
          target_path: "agents/ci-agent/SOUL.md",
          fidelity: "exact",
          note: "Preserved persona markdown",
        },
      ],
      warnings: ["Quarantined memory file present."],
      unrestorable: [{ category: "oauth_session", summary: "Re-authenticate on target." }],
      next_steps: ["Import the archive into OpenBot."],
    });

    expect(
      validateMigrationReport(report),
      `Dynamic report failed schema: ${JSON.stringify(validateMigrationReport.errors)}`,
    ).toBe(true);
  });

  it("produces 100% byte-identical manifests, ZIP archives, and SHA-256 digests across repeated and reversed-order builds", async () => {
    const enc = new TextEncoder();

    const candidatesForward: CollectedCandidateFile[] = [
      {
        bundle_path: "workspace/AGENTS.md",
        runtime_path: "AGENTS.md",
        slot: "instructions",
        bytes: enc.encode("# Instructions\nFollow safety rules.\n"),
        executable: false,
        mime_type: "text/markdown",
        trust_state: "trusted",
      },
      {
        bundle_path: "workspace/skills/helper/run.sh",
        runtime_path: "skills/helper/run.sh",
        slot: "skill",
        bytes: enc.encode("#!/usr/bin/env sh\necho ok\n"),
        executable: true,
        mime_type: "text/x-shellscript",
        trust_state: "trusted",
        skill_name: "helper",
      },
      {
        bundle_path: "workspace/MEMORY.md",
        runtime_path: "MEMORY.md",
        slot: "memory_curated",
        bytes: enc.encode("- Fact 1\n- Fact 2\n"),
        executable: false,
        mime_type: "text/markdown",
        trust_state: "quarantined",
      },
    ];

    const skippedForward: SkippedEntry[] = [
      { path: "workspace/.env", reason: "secret_blocked", detail: "Blocked key" },
      { path: "workspace/.env", reason: "excluded_by_ignore", detail: "Ignored pattern" },
      { path: "workspace/cache.db", reason: "excluded_by_adapter", detail: "Derived index" },
    ];

    const unrestorableForward: UnrestorableEntry[] = [
      { category: "channels", summary: "Slack token must be re-linked." },
      { category: "channels", summary: "Discord token must be re-linked." },
      { category: "auth", summary: "Model API keys are excluded." },
    ];

    const makeCollection = (reverse: boolean): CollectionResult => ({
      source: { runtime: "openclaw", runtime_agent_id: "main", host_name: "host-1" },
      agent: { name: "det-agent", display_name: "Deterministic Agent" },
      candidates: reverse ? [...candidatesForward].reverse() : [...candidatesForward],
      skipped: reverse ? [...skippedForward].reverse() : [...skippedForward],
      unrestorable: reverse ? [...unrestorableForward].reverse() : [...unrestorableForward],
    });

    const fixedParams = {
      agent_uid: "019b1234-5678-7000-8000-000000000111",
      snapshot_id: "019b1234-5678-7000-8000-000000000222",
      parent_snapshot_id: null,
      created_at: "2026-12-16T11:00:00.000Z",
      status: "incomplete_secret_blocked" as const,
      message: "Repeat build determinism check",
      actor: { kind: "cli" as const, host_id: "host-1" },
    };

    const bundleA = buildBundle({ ...fixedParams, collection: makeCollection(false) });
    const zipA = encodeBundleZip(bundleA);
    const yamlA = serializeManifest(bundleA.manifest);
    const shaA = sha256Hex(zipA);

    // Wait >1.1s? Not required for wall-clock difference if mtime is fixed,
    // wait a short tick anyway to ensure clock advances across invocations.
    await new Promise((r) => setTimeout(r, 25));

    const bundleB = buildBundle({ ...fixedParams, collection: makeCollection(false) });
    const zipB = encodeBundleZip(bundleB);
    const yamlB = serializeManifest(bundleB.manifest);
    const shaB = sha256Hex(zipB);

    const bundleReversed = buildBundle({ ...fixedParams, collection: makeCollection(true) });
    const zipReversed = encodeBundleZip(bundleReversed);
    const yamlReversed = serializeManifest(bundleReversed.manifest);
    const shaReversed = sha256Hex(zipReversed);

    expect(yamlB).toBe(yamlA);
    expect(yamlReversed).toBe(yamlA);
    expect(Buffer.compare(Buffer.from(zipA), Buffer.from(zipB))).toBe(0);
    expect(Buffer.compare(Buffer.from(zipA), Buffer.from(zipReversed))).toBe(0);
    expect(shaB).toBe(shaA);
    expect(shaReversed).toBe(shaA);

    // Schema & payload verification pass on deterministic output
    expect(validateBundle(bundleReversed.manifest)).toBe(true);
    const roundTripped = decodeBundleZip(zipReversed);
    expect(verifyBundlePayload(roundTripped).valid).toBe(true);
  });

  it("produces byte-identical migration reports and markdown with fixed generated_at", () => {
    const params = {
      source_runtime: "openclaw" as const,
      target_runtime: "buzz" as const,
      agent_uid: "019b1234-5678-7000-8000-000000000333",
      agent_name: "Scout",
      generated_at: "2026-12-16T11:30:00.000Z",
      mappings: [
        {
          slot: "persona",
          source_path: "SOUL.md",
          target_path: "personas/scout.persona.md",
          fidelity: "adapted" as const,
          note: "Mapped to Buzz persona",
        },
        {
          slot: "memory_curated",
          source_path: "MEMORY.md",
          target_path: "buzz-nip-ae-engrams.jsonl#curated",
          fidelity: "adapted" as const,
          note: "Converted to NIP-AE engram",
        },
      ],
      warnings: ["Check persona frontmatter before publishing."],
      unrestorable: [{ category: "nostr_keypair_binding", summary: "Sign locally with nsec." }],
      next_steps: ["Install persona pack."],
    };

    const report1 = createMigrationReport(params);
    const report2 = createMigrationReport(params);
    expect(report2).toEqual(report1);
    expect(validateMigrationReport(report1)).toBe(true);

    const md1 = formatMigrationReportMarkdown(report1);
    const md2 = formatMigrationReportMarkdown(report2);
    expect(md2).toBe(md1);
  });

  it("produces byte-identical ZIP SHA-256 digests across UTC, America/Los_Angeles, and Asia/Tokyo timezones", () => {
    const tsxLoader = createRequire(import.meta.url).resolve("tsx");
    const coreEntryUrl = pathToFileURL(join(HERE, "index.ts")).href;
    const script = `
      import { buildBundle, encodeBundleZip, sha256Hex } from ${JSON.stringify(coreEntryUrl)};
      const bundle = buildBundle({
        agent_uid: "019b1234-5678-7000-8000-000000000444",
        snapshot_id: "019b1234-5678-7000-8000-000000000555",
        parent_snapshot_id: null,
        created_at: "2026-12-16T12:00:00.000Z",
        status: "complete",
        message: "Timezone determinism check",
        actor: { kind: "cli", host_id: "host-tz" },
        collection: {
          source: { runtime: "openclaw", runtime_agent_id: "main", host_name: "host-tz" },
          agent: { name: "tz-agent", display_name: "TZ Agent" },
          candidates: [
            {
              bundle_path: "workspace/SOUL.md",
              runtime_path: "SOUL.md",
              slot: "persona",
              bytes: new TextEncoder().encode("Timezone invariant payload\\n"),
              executable: false,
              mime_type: "text/markdown",
              trust_state: "trusted",
            },
          ],
          skipped: [],
          unrestorable: [],
        },
      });
      process.stdout.write(sha256Hex(encodeBundleZip(bundle)));
    `;

    const digests = ["UTC", "America/Los_Angeles", "Asia/Tokyo"].map((tz) =>
      execFileSync(
        process.execPath,
        ["--import", pathToFileURL(tsxLoader).href, "--input-type=module", "-e", script],
        {
          env: { ...process.env, TZ: tz },
          encoding: "utf8",
        },
      ).trim(),
    );

    expect(digests[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(digests[1]).toBe(digests[0]);
    expect(digests[2]).toBe(digests[0]);
  });

  it("sorts and serializes skipped entries deterministically across undefined, null, and empty string details", () => {
    const skippedForward: SkippedEntry[] = [
      { path: "workspace/.env", reason: "secret_blocked", detail: "beta" },
      { path: "workspace/.env", reason: "secret_blocked", detail: "" },
      { path: "workspace/.env", reason: "secret_blocked" },
      { path: "workspace/.env", reason: "secret_blocked", detail: null },
      { path: "workspace/.env", reason: "secret_blocked", detail: "alpha" },
    ];
    const skippedReversed = [...skippedForward].reverse();

    const makeParams = (skipped: SkippedEntry[]) => ({
      agent_uid: "019b1234-5678-7000-8000-000000000666",
      snapshot_id: "019b1234-5678-7000-8000-000000000777",
      parent_snapshot_id: null,
      created_at: "2026-12-16T12:05:00.000Z",
      status: "incomplete_secret_blocked" as const,
      message: "Skipped tiebreaker check",
      actor: { kind: "cli" as const, host_id: "host-1" },
      collection: {
        source: { runtime: "openclaw" as const, runtime_agent_id: "main", host_name: "host-1" },
        agent: { name: "skip-agent", display_name: "Skip Agent" },
        candidates: [],
        skipped,
        unrestorable: [],
      },
    });

    const bundleForward = buildBundle(makeParams(skippedForward));
    const bundleReversed = buildBundle(makeParams(skippedReversed));

    expect(bundleForward.manifest.skipped.map((entry) => entry.detail)).toEqual([
      undefined,
      null,
      "",
      "alpha",
      "beta",
    ]);
    expect(serializeManifest(bundleReversed.manifest)).toBe(serializeManifest(bundleForward.manifest));
    expect(sha256Hex(encodeBundleZip(bundleReversed))).toBe(sha256Hex(encodeBundleZip(bundleForward)));
  });
});
