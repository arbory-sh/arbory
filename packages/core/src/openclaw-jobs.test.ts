import { describe, expect, it } from "vitest";
import {
  isOpenClawJobsFile,
  OPENCLAW_JOBS_BUNDLE_PATH,
  OPENCLAW_JOBS_FORMAT,
  OPENCLAW_JOBS_NOT_READ,
  OPENCLAW_JOBS_VERSION,
  openClawJobsNotReadReason,
  readOpenClawJobs,
} from "./openclaw-jobs.js";

const enc = new TextEncoder();

describe("openclaw-jobs", () => {
  it("extracts the not-read reason only from the matching skipped entry", () => {
    expect(openClawJobsNotReadReason([])).toBeNull();
    expect(
      openClawJobsNotReadReason([
        {
          path: OPENCLAW_JOBS_BUNDLE_PATH,
          reason: "excluded_by_ignore",
          detail: "Matched .arboryignore",
        },
      ]),
    ).toBeNull();
    expect(
      openClawJobsNotReadReason([
        {
          path: "workspace/openclaw/automations.json",
          reason: "excluded_by_adapter",
          detail: `${OPENCLAW_JOBS_NOT_READ}: OpenClaw's database was not found`,
        },
      ]),
    ).toBeNull();
    expect(
      openClawJobsNotReadReason([
        {
          path: OPENCLAW_JOBS_BUNDLE_PATH,
          reason: "excluded_by_adapter",
          detail: `${OPENCLAW_JOBS_NOT_READ}:   `,
        },
      ]),
    ).toBeNull();
    expect(
      openClawJobsNotReadReason([
        {
          path: OPENCLAW_JOBS_BUNDLE_PATH,
          reason: "excluded_by_adapter",
          detail: "Some other detail",
        },
      ]),
    ).toBeNull();
    expect(
      openClawJobsNotReadReason([
        {
          path: OPENCLAW_JOBS_BUNDLE_PATH,
          reason: "excluded_by_adapter",
          detail: `${OPENCLAW_JOBS_NOT_READ}: OpenClaw's database was not found`,
        },
      ]),
    ).toBe("OpenClaw's database was not found");
  });

  it("matches only the reserved bundle path", () => {
    expect(isOpenClawJobsFile({ bundle_path: OPENCLAW_JOBS_BUNDLE_PATH })).toBe(true);
    expect(isOpenClawJobsFile({ bundle_path: "workspace/openclaw/automations.json" })).toBe(false);
  });

  it("reads the outer container and rejects bad JSON or wrong version/format", () => {
    const valid = enc.encode(
      JSON.stringify({ format: OPENCLAW_JOBS_FORMAT, version: OPENCLAW_JOBS_VERSION, jobs: [] }),
    );
    expect(readOpenClawJobs(valid)).toEqual({ jobs: [] });
    expect(readOpenClawJobs(enc.encode("{"))).toBeNull();
    expect(
      readOpenClawJobs(
        enc.encode(JSON.stringify({ format: "other", version: OPENCLAW_JOBS_VERSION, jobs: [] })),
      ),
    ).toBeNull();
    expect(
      readOpenClawJobs(
        enc.encode(JSON.stringify({ format: OPENCLAW_JOBS_FORMAT, version: 2, jobs: [] })),
      ),
    ).toBeNull();
  });
});
