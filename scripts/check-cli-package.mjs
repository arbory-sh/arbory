import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLockedVersions } from "./locked-versions.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");

const ALLOWED_ENTRIES = new Set([
  "package/package.json",
  "package/bin.js",
  "package/cli.js",
  "package/README.md",
  "package/LICENSE",
  "package/THIRD_PARTY_NOTICES.md",
]);

const FORBIDDEN_PATH_PATTERNS = [
  { label: "*.test.*", re: /\.test\.[^/]+$/i },
  { label: "src/", re: /(?:^|\/)src(?:\/|$)/i },
  { label: ".map", re: /\.map$/i },
  { label: ".env", re: /(?:^|\/)\.env(?:\.|$)/i },
  { label: "tsconfig", re: /tsconfig/i },
  { label: "docs/", re: /(?:^|\/)docs(?:\/|$)/i },
];

const FORBIDDEN_CONTENT_STRINGS = [
  "/home/",
  "/Users/",
  "arbory-cloud",
  "cloud-api",
  "cloud-web",
];

const FORBIDDEN_WORKSPACE_PROTOCOL_RE = /["'`]workspace:|workspace:\*/i;

function main() {
  const cliPkg = JSON.parse(readFileSync(join(ROOT_DIR, "packages", "cli", "package.json"), "utf8"));
  const lockedVersions = loadLockedVersions(ROOT_DIR);
  const tarballPath = resolve(process.argv[2] ?? join(ROOT_DIR, "packages", "cli", "release", `arbory-cli-${cliPkg.version}.tgz`));
  if (!existsSync(tarballPath)) {
    throw new Error(`Tarball not found: ${tarballPath}`);
  }

  const rawList = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" });
  const entries = rawList
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const errors = [];
  const fileSizes = [];

  for (const entry of entries) {
    if (entry.endsWith("/")) continue;

    for (const rule of FORBIDDEN_PATH_PATTERNS) {
      if (rule.re.test(entry)) {
        errors.push(`Forbidden path (${rule.label}): ${entry}`);
      }
    }

    if (!ALLOWED_ENTRIES.has(entry)) {
      errors.push(`File not on allowlist: ${entry}`);
    }

    const contentBuf = execFileSync("tar", ["-xOzf", tarballPath, entry], {
      maxBuffer: 50 * 1024 * 1024,
    });
    fileSizes.push({ entry, bytes: contentBuf.byteLength });
    const text = contentBuf.toString("utf8");

    for (const forbidden of FORBIDDEN_CONTENT_STRINGS) {
      if (text.includes(forbidden)) {
        errors.push(`Forbidden string "${forbidden}" found in ${entry}`);
      }
    }

    const isJsEntry = entry.endsWith(".js") || entry.endsWith(".mjs");
    if (isJsEntry ? FORBIDDEN_WORKSPACE_PROTOCOL_RE.test(text) : text.includes("workspace:")) {
      errors.push(`Forbidden "workspace:" protocol reference found in ${entry}`);
    }

    if (entry === "package/package.json") {
      const pkg = JSON.parse(text);
      if (pkg.name !== "@arbory/cli") {
        errors.push(`Expected package.json name "@arbory/cli", got "${pkg.name}"`);
      }
      if (pkg.version !== cliPkg.version) {
        errors.push(`Expected package.json version "${cliPkg.version}", got "${pkg.version}"`);
      }
      if (pkg.devDependencies !== undefined) {
        errors.push("package.json must not contain devDependencies");
      }
      if (pkg.scripts !== undefined) {
        errors.push("package.json must not contain scripts");
      }
      if (pkg.repository !== undefined || pkg.homepage !== undefined) {
        errors.push("package.json must not contain repository or homepage");
      }
      if (pkg.bin?.arbory !== "./bin.js") {
        errors.push(`Expected package.json bin.arbory === "./bin.js", got ${JSON.stringify(pkg.bin)}`);
      }
      if (pkg.type !== "module") {
        errors.push(`Expected package.json type === "module", got ${pkg.type}`);
      }
      if (pkg.license !== "Apache-2.0") {
        errors.push(`Expected package.json license === "Apache-2.0", got ${pkg.license}`);
      }
      if (!pkg.engines?.node) {
        errors.push("package.json must declare engines.node");
      }
      for (const [depName, depVersion] of Object.entries(pkg.dependencies ?? {})) {
        if (depName.startsWith("@arbory/") || String(depVersion).includes("workspace:")) {
          errors.push(`Invalid workspace dependency in package.json: ${depName}: ${depVersion}`);
        } else if (!lockedVersions.has(depName)) {
          errors.push(`Dependency "${depName}" is not locked in pnpm-lock.yaml`);
        } else if (depVersion !== lockedVersions.get(depName)) {
          errors.push(
            `Dependency "${depName}" version ${JSON.stringify(depVersion)} does not match pnpm-lock.yaml (${JSON.stringify(lockedVersions.get(depName))})`,
          );
        }
      }
    }

    if (entry === "package/bin.js") {
      if (!text.startsWith("#!/usr/bin/env node")) {
        errors.push("package/bin.js must start with #!/usr/bin/env node");
      }
      if (/import\s+[^;]*node:sqlite/.test(text) || /import\s+[^;]*['"]\.\/cli\.js['"]/.test(text)) {
        errors.push("package/bin.js must not statically import node:sqlite or ./cli.js");
      }
    }
  }

  for (const required of ALLOWED_ENTRIES) {
    if (!entries.includes(required)) {
      errors.push(`Missing required allowlist entry: ${required}`);
    }
  }

  const tarballBytes = statSync(tarballPath).size;
  console.log(`\nTarball verified: ${tarballPath} (${tarballBytes} bytes)`);
  console.log("Files:");
  for (const item of fileSizes.sort((a, b) => a.entry.localeCompare(b.entry))) {
    console.log(`  ${String(item.bytes).padStart(9, " ")} B  ${item.entry}`);
  }

  if (errors.length > 0) {
    console.error("\nCLI package check FAILED:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
}

main();
