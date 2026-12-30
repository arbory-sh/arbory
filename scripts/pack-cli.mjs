import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { loadLockedVersions, SOURCE_IMPORTER_PATHS } from "./locked-versions.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const CLI_DIR = join(ROOT_DIR, "packages", "cli");
const RELEASE_DIR = join(CLI_DIR, "release");

const WORKSPACE_PACKAGE_ENTRIES = {
  "@arbory/core": join(ROOT_DIR, "packages", "core", "src", "index.ts"),
  "@arbory/scanner": join(ROOT_DIR, "packages", "scanner", "src", "index.ts"),
  "@arbory/adapter-openclaw": join(ROOT_DIR, "packages", "adapter-openclaw", "src", "index.ts"),
  "@arbory/adapter-openbot": join(ROOT_DIR, "packages", "adapter-openbot", "src", "index.ts"),
  "@arbory/adapter-buzz": join(ROOT_DIR, "packages", "adapter-buzz", "src", "index.ts"),
  "@arbory/move": join(ROOT_DIR, "packages", "move", "src", "index.ts"),
};

const SOURCE_PACKAGE_DIRS = SOURCE_IMPORTER_PATHS.map((p) => join(ROOT_DIR, p));

function extractPackageName(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0];
}

function validateSourceDependencies(lockedVersions) {
  const ranges = new Map();
  for (const pkgDir of SOURCE_PACKAGE_DIRS) {
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    for (const [dep, range] of Object.entries(pkgJson.dependencies ?? {})) {
      if (dep.startsWith("@arbory/") || String(range).startsWith("workspace:")) continue;
      const existingRange = ranges.get(dep);
      if (existingRange && existingRange !== range) {
        throw new Error(
          `Conflicting version ranges for external dependency "${dep}": "${existingRange}" vs "${range}"`,
        );
      }
      ranges.set(dep, range);

      const lockedVersion = lockedVersions.get(dep);
      if (!lockedVersion) {
        throw new Error(
          `External dependency "${dep}" is not locked in pnpm-lock.yaml. Run \`pnpm install --frozen-lockfile\`.`,
        );
      }

      const depPkgPath = join(pkgDir, "node_modules", dep, "package.json");
      if (!existsSync(depPkgPath)) {
        throw new Error(
          `External dependency "${dep}" is not installed at ${depPkgPath}. Run \`pnpm install --frozen-lockfile\`.`,
        );
      }
      const depPkg = JSON.parse(readFileSync(depPkgPath, "utf8"));
      const installedVersion = depPkg.version;
      if (installedVersion !== lockedVersion) {
        throw new Error(
          `Installed version of "${dep}" in ${depPkgPath} (${installedVersion}) does not match pnpm-lock.yaml (${lockedVersion}). Run \`pnpm install --frozen-lockfile\`.`,
        );
      }
    }
  }
  return ranges;
}

async function main() {
  const rootPkg = JSON.parse(readFileSync(join(ROOT_DIR, "package.json"), "utf8"));
  const cliPkg = JSON.parse(readFileSync(join(CLI_DIR, "package.json"), "utf8"));
  const lockedVersions = loadLockedVersions(ROOT_DIR);
  const sourceDeps = validateSourceDependencies(lockedVersions);

  const licensePath = join(ROOT_DIR, "LICENSE");
  if (!existsSync(licensePath)) {
    throw new Error(`Missing root LICENSE file at ${licensePath}`);
  }
  const noticesPath = join(ROOT_DIR, "THIRD_PARTY_NOTICES.md");
  if (!existsSync(noticesPath)) {
    throw new Error(`Missing root THIRD_PARTY_NOTICES.md file at ${noticesPath}`);
  }
  const readmePath = join(CLI_DIR, "README.md");
  if (!existsSync(readmePath)) {
    throw new Error(`Missing CLI README.md at ${readmePath}`);
  }

  const stageDir = mkdtempSync(join(tmpdir(), "arbory-cli-stage-"));
  const importedExternals = new Set();

  try {
    const bundlePlugin = {
      name: "arbory-workspace-bundle",
      setup(buildObj) {
        buildObj.onResolve({ filter: /^[^.\/]/ }, (args) => {
          if (args.path.startsWith("node:")) {
            return { path: args.path, external: true };
          }
          if (args.path in WORKSPACE_PACKAGE_ENTRIES) {
            return { path: WORKSPACE_PACKAGE_ENTRIES[args.path] };
          }
          if (args.path.startsWith("@arbory/")) {
            throw new Error(`Unmapped internal workspace import: ${args.path}`);
          }
          const pkgName = extractPackageName(args.path);
          if (!sourceDeps.has(pkgName)) {
            throw new Error(
              `Bundle imports "${args.path}" (package "${pkgName}") which is not listed in source package.json dependencies.`,
            );
          }
          importedExternals.add(pkgName);
          return { path: args.path, external: true };
        });
      },
    };

    // 1. Bundle CLI + all internal @arbory/* workspace packages into cli.js
    await build({
      entryPoints: [join(CLI_DIR, "src", "bin.ts")],
      outfile: join(stageDir, "cli.js"),
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      sourcemap: false,
      legalComments: "none",
      plugins: [bundlePlugin],
    });

    // 2. Bundle tiny Node-version gate wrapper into bin.js (no static imports of cli.js / node:sqlite)
    await build({
      entryPoints: [join(CLI_DIR, "src", "bin-wrapper.ts")],
      outfile: join(stageDir, "bin.js"),
      bundle: true,
      platform: "node",
      target: "node18",
      format: "esm",
      sourcemap: false,
      legalComments: "none",
      external: ["./cli.js"],
      banner: {
        js: "#!/usr/bin/env node",
      },
    });
    chmodSync(join(stageDir, "bin.js"), 0o755);

    // 3. Construct clean staged package.json with only actually-imported third-party dependencies
    const dependencies = {};
    for (const pkgName of [...importedExternals].sort()) {
      dependencies[pkgName] = lockedVersions.get(pkgName);
    }

    const stagedPkg = {
      name: cliPkg.name,
      version: cliPkg.version,
      description: cliPkg.description,
      license: cliPkg.license || "Apache-2.0",
      type: "module",
      bin: {
        arbory: "./bin.js",
      },
      engines: {
        node: rootPkg.engines?.node ?? "^22.13.0 || >=23.4.0",
      },
      files: ["bin.js", "cli.js", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"],
      dependencies,
    };

    writeFileSync(join(stageDir, "package.json"), JSON.stringify(stagedPkg, null, 2) + "\n");
    copyFileSync(readmePath, join(stageDir, "README.md"));
    copyFileSync(licensePath, join(stageDir, "LICENSE"));
    copyFileSync(noticesPath, join(stageDir, "THIRD_PARTY_NOTICES.md"));

    // 4. Pack into packages/cli/release/arbory-cli-<version>.tgz
    mkdirSync(RELEASE_DIR, { recursive: true });
    const expectedTarballName = `arbory-cli-${cliPkg.version}.tgz`;
    const expectedTarballPath = join(RELEASE_DIR, expectedTarballName);
    if (existsSync(expectedTarballPath)) {
      rmSync(expectedTarballPath, { force: true });
    }

    const packOutput = execFileSync(
      "npm",
      ["pack", "--ignore-scripts", "--pack-destination", RELEASE_DIR],
      {
        cwd: stageDir,
        encoding: "utf8",
      },
    ).trim();
    const packedName = packOutput.split(/\r?\n/).pop()?.trim();
    if (!packedName || !existsSync(expectedTarballPath)) {
      throw new Error(
        `Expected packed tarball at ${expectedTarballPath}, but npm pack reported: ${packOutput}`,
      );
    }

    console.log(`Packed ${expectedTarballPath}`);
    const depSummary = Object.entries(dependencies)
      .map(([name, version]) => `${name}@${version}`)
      .join(", ");
    console.log(`External dependencies (${Object.keys(dependencies).length}): ${depSummary}`);

    // 5. Verify tarball contents & disallow leaks
    execFileSync(process.execPath, [join(ROOT_DIR, "scripts", "check-cli-package.mjs"), expectedTarballPath], {
      stdio: "inherit",
    });
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
