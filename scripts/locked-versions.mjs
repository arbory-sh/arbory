import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");

const requireFromCore = createRequire(join(ROOT_DIR, "packages", "core", "package.json"));
const { parse: parseYaml } = requireFromCore("yaml");

export const SOURCE_IMPORTER_PATHS = [
  "packages/cli",
  "packages/core",
  "packages/scanner",
  "packages/adapter-openclaw",
  "packages/adapter-openbot",
  "packages/adapter-buzz",
  "packages/move",
];

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export function loadLockedVersions(rootDir = ROOT_DIR) {
  const lockfilePath = join(rootDir, "pnpm-lock.yaml");
  const lockfile = parseYaml(readFileSync(lockfilePath, "utf8"));
  const importers = lockfile?.importers;
  if (!importers || typeof importers !== "object") {
    throw new Error(`Invalid pnpm-lock.yaml: missing "importers" section at ${lockfilePath}`);
  }

  const versions = new Map();
  for (const importerPath of SOURCE_IMPORTER_PATHS) {
    const importer = importers[importerPath];
    if (!importer || typeof importer !== "object") {
      throw new Error(`Missing importer "${importerPath}" in ${lockfilePath}`);
    }
    const deps = importer.dependencies ?? {};
    for (const [dep, entry] of Object.entries(deps)) {
      const rawVersion = typeof entry === "string" ? entry : entry?.version;
      if (dep.startsWith("@arbory/") || String(rawVersion ?? "").startsWith("link:")) continue;
      if (typeof rawVersion !== "string") {
        throw new Error(
          `Missing locked version for "${dep}" in importer "${importerPath}" of ${lockfilePath}`,
        );
      }
      const parenIndex = rawVersion.indexOf("(");
      const version = parenIndex === -1 ? rawVersion : rawVersion.slice(0, parenIndex);
      if (!EXACT_SEMVER_RE.test(version)) {
        throw new Error(
          `Locked version of "${dep}" in importer "${importerPath}" is not an exact semver: ${JSON.stringify(rawVersion)}`,
        );
      }
      const existing = versions.get(dep);
      if (existing && existing !== version) {
        throw new Error(
          `Conflicting locked versions for external dependency "${dep}": "${existing}" vs "${version}"`,
        );
      }
      versions.set(dep, version);
    }
  }
  return versions;
}
