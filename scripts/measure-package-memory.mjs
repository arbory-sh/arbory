#!/usr/bin/env node
/**
 * Measures peak extra RSS and elapsed time for OpenBot and Buzz packaging.
 *
 * Uses a synthetic agent generated from a fixed seed in a parent process and written to a
 * temporary folder so input generation never sets the child process peak RSS. Each case runs
 * sequentially in its own child process with --expose-gc.
 *
 * Usage:
 *   node scripts/measure-package-memory.mjs [--mb 32] [--baseline-dir /path/to/built/base]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { promises as fsp } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MiB = 1024 * 1024;

function parseArgs(argv) {
  let totalMiB = 32;
  let workerCase = null;
  let dir = null;
  let baselineDir = null;
  let pkgRoot = REPO_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mb" && argv[i + 1]) {
      totalMiB = Math.max(8, Number(argv[++i]));
    } else if (arg === "--worker" && argv[i + 1]) {
      workerCase = argv[++i];
    } else if (arg === "--dir" && argv[i + 1]) {
      dir = argv[++i];
    } else if (arg === "--baseline-dir" && argv[i + 1]) {
      baselineDir = resolve(argv[++i]);
    } else if (arg === "--pkg-root" && argv[i + 1]) {
      pkgRoot = resolve(argv[++i]);
    }
  }
  return { totalMiB, workerCase, dir, baselineDir, pkgRoot };
}

function noiseBytes(length, seed) {
  const buf = Buffer.allocUnsafe(length);
  let x = (seed >>> 0) || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    buf[i] = x & 0xff;
  }
  return buf;
}

function writeSyntheticAgent(dir, totalMiB) {
  const filesDir = join(dir, "files");
  mkdirSync(filesDir, { recursive: true });
  const files = [];

  const addFile = (bundlePath, runtimePath, slot, data, extra = {}) => {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const abs = join(filesDir, bundlePath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
    files.push({
      bundle_path: bundlePath,
      runtime_path: runtimePath,
      slot,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.byteLength,
      executable: Boolean(extra.executable),
      mime_type: extra.mime_type ?? null,
      trust_state: "trusted",
      skill_name: extra.skill_name ?? null,
      engram_slug: extra.engram_slug ?? null,
    });
    return bytes.byteLength;
  };

  let written = 0;
  written += addFile("workspace/SOUL.md", "SOUL.md", "persona", "Calm, methodical synthetic agent.\n");
  written += addFile("workspace/AGENTS.md", "AGENTS.md", "instructions", "Verify digests and keep memory bounded.\n");
  written += addFile("workspace/IDENTITY.md", "IDENTITY.md", "identity", "Name: Bench Agent\n");

  const smallBullet = "- Synthetic memory fact about made-up service health and latency.\n";
  for (let i = 0; i < 60; i++) {
    written += addFile(
      `workspace/memory/note-${String(i).padStart(3, "0")}.md`,
      `memory/note-${String(i).padStart(3, "0")}.md`,
      "memory_daily",
      smallBullet.repeat(8),
    );
  }

  for (let i = 0; i < 8; i++) {
    const name = `skill-${i}`;
    written += addFile(
      `skills/${name}/SKILL.md`,
      `skills/${name}/SKILL.md`,
      "skill",
      `---\nname: ${name}\ndescription: Synthetic skill ${name}\n---\nBody for ${name}.\n`,
      { skill_name: name },
    );
    written += addFile(
      `skills/${name}/run.sh`,
      `skills/${name}/run.sh`,
      "skill",
      "#!/bin/sh\necho ok\n",
      { skill_name: name, executable: true },
    );
  }

  // Large text memory files (one > 5 MiB)
  const targetBytes = Math.round(totalMiB * MiB);
  const largeMemText = (label, bytes) => {
    const line = `- ${label}: synthetic memory record for streaming benchmark.\n`;
    const reps = Math.max(1, Math.floor(bytes / Buffer.byteLength(line, "utf8")));
    return line.repeat(reps);
  };
  written += addFile("workspace/MEMORY.md", "MEMORY.md", "memory_curated", largeMemText("curated", Math.min(2 * MiB, Math.floor(targetBytes * 0.08))));
  written += addFile(
    "workspace/memory/large-engram.md",
    "memory/large-engram.md",
    "memory_engram",
    largeMemText("engram", Math.max(5 * MiB + 128 * 1024, Math.floor(targetBytes * 0.18))),
    { engram_slug: "mem/large-engram" },
  );

  // Incompressible runtime assets filling the rest of totalMiB, capped at 4 MiB per file so
  // larger --mb runs scale agent file count rather than single-file size.
  const MAX_ASSET_BYTES = 4 * MiB;
  let remaining = Math.max(MiB, targetBytes - written);
  let assetIndex = 0;
  while (remaining > 0) {
    const size = Math.min(MAX_ASSET_BYTES, remaining);
    written += addFile(
      `workspace/assets/blob-${String(assetIndex).padStart(3, "0")}.bin`,
      `assets/blob-${String(assetIndex).padStart(3, "0")}.bin`,
      "runtime_asset",
      noiseBytes(size, 100 + assetIndex),
      { mime_type: "application/octet-stream" },
    );
    remaining -= size;
    assetIndex++;
  }

  const manifest = {
    format: "arbory-bundle",
    version: "0.1",
    snapshot_id: "01940000-0000-7000-8000-000000000001",
    parent_snapshot_id: null,
    agent_uid: "01940000-0000-7000-8000-000000000002",
    created_at: "2026-01-01T00:00:00.000Z",
    status: "complete",
    message: null,
    actor: { kind: "migration" },
    source: { runtime: "openclaw", runtime_agent_id: "bench" },
    agent: { name: "bench", display_name: "Bench Agent" },
    files,
    skipped: [],
    unrestorable: [],
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  return { totalBytes: written, fileCount: files.length };
}

async function runWorker(workerCase, dir, pkgRoot) {
  const coreUrl = pathToFileURL(join(pkgRoot, "packages/core/dist/index.js")).href;
  const openbotUrl = pathToFileURL(join(pkgRoot, "packages/adapter-openbot/dist/index.js")).href;
  const buzzUrl = pathToFileURL(join(pkgRoot, "packages/adapter-buzz/dist/index.js")).href;

  const core = await import(coreUrl);
  const openbot = await import(openbotUrl);
  const buzz = await import(buzzUrl);

  const require = createRequire(join(pkgRoot, "packages/core/package.json"));
  const { zipSync } = require("fflate");

  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const filesDir = join(dir, "files");
  const totalBytes = manifest.files.reduce((sum, f) => sum + f.bytes, 0);

  const loadBundle = () => {
    const blobs = new Map();
    for (const entry of manifest.files) {
      blobs.set(entry.bundle_path, new Uint8Array(readFileSync(join(filesDir, entry.bundle_path))));
    }
    return { manifest, blobs };
  };

  const diskSource = () => ({
    manifest,
    read: async (entry, signal) => new Uint8Array(await fsp.readFile(join(filesDir, entry.bundle_path), { signal })),
  });

  const skip = (reason) => {
    console.log(JSON.stringify({ case: workerCase, skipped: true, reason }));
    process.exit(0);
  };

  let runner;
  if (workerCase === "openbot-baseline" || workerCase === "openbot-sync") {
    if (typeof openbot.importBundleToOpenBotZip !== "function") {
      skip("importBundleToOpenBotZip not available");
    }
    const bundle = loadBundle();
    runner = async () => {
      const res = openbot.importBundleToOpenBotZip(bundle);
      return res.zipBytes.byteLength;
    };
  } else if (workerCase === "openbot-stream-mem") {
    if (typeof openbot.streamOpenBotZip !== "function" || typeof core.bundleSourceOf !== "function") {
      skip("streamOpenBotZip not available");
    }
    const bundle = loadBundle();
    runner = async () => {
      const stream = await openbot.streamOpenBotZip(core.bundleSourceOf(bundle));
      let bytes = 0;
      for await (const chunk of stream.chunks) bytes += chunk.byteLength;
      return bytes;
    };
  } else if (workerCase === "openbot-stream-disk") {
    if (typeof openbot.streamOpenBotZip !== "function") {
      skip("streamOpenBotZip not available");
    }
    const src = diskSource();
    runner = async () => {
      const stream = await openbot.streamOpenBotZip(src);
      let bytes = 0;
      for await (const chunk of stream.chunks) bytes += chunk.byteLength;
      return bytes;
    };
  } else if (workerCase === "buzz-baseline" || workerCase === "buzz-sync") {
    if (typeof buzz.importBundleToBuzzPack !== "function") {
      skip("importBundleToBuzzPack not available");
    }
    const bundle = loadBundle();
    runner = async () => {
      const res = buzz.importBundleToBuzzPack(bundle);
      const entries = Object.fromEntries(res.files.entries());
      const zip = zipSync(entries, { level: 6 });
      return zip.byteLength;
    };
  } else if (workerCase === "buzz-stream-mem") {
    if (typeof buzz.streamBuzzPack !== "function" || typeof core.bundleSourceOf !== "function") {
      skip("streamBuzzPack not available");
    }
    const bundle = loadBundle();
    runner = async () => {
      const stream = await buzz.streamBuzzPack(core.bundleSourceOf(bundle));
      let bytes = 0;
      for await (const chunk of stream.zipChunks()) bytes += chunk.byteLength;
      return bytes;
    };
  } else if (workerCase === "buzz-stream-disk") {
    if (typeof buzz.streamBuzzPack !== "function") {
      skip("streamBuzzPack not available");
    }
    const src = diskSource();
    runner = async () => {
      const stream = await buzz.streamBuzzPack(src);
      let bytes = 0;
      for await (const chunk of stream.zipChunks()) bytes += chunk.byteLength;
      return bytes;
    };
  } else {
    throw new Error(`Unknown worker case: ${workerCase}`);
  }

  if (typeof global.gc === "function") {
    global.gc();
    global.gc();
  }
  const baseRssKiB = process.memoryUsage().rss / 1024;
  const baseMaxRssKiB = process.resourceUsage().maxRSS;
  const t0 = performance.now();
  const outBytes = await runner();
  const elapsedMs = performance.now() - t0;
  const endMaxRssKiB = process.resourceUsage().maxRSS;

  const extraRssMiB = Math.max(0, endMaxRssKiB - baseMaxRssKiB) / 1024;
  const factor = totalBytes > 0 ? (extraRssMiB * MiB) / totalBytes : 0;

  console.log(
    JSON.stringify({
      case: workerCase,
      skipped: false,
      agentMiB: totalBytes / MiB,
      outMiB: outBytes / MiB,
      baseRssMiB: baseRssKiB / 1024,
      extraRssMiB,
      factor,
      elapsedMs,
    }),
  );
}

const CURRENT_CASES = [
  "openbot-sync",
  "openbot-stream-mem",
  "openbot-stream-disk",
  "buzz-sync",
  "buzz-stream-mem",
  "buzz-stream-disk",
];

function buildCaseList(baselineDir) {
  if (!baselineDir) {
    return CURRENT_CASES.map((name) => ({ name, pkgRoot: REPO_ROOT }));
  }
  return [
    { name: "openbot-baseline", pkgRoot: baselineDir },
    { name: "openbot-sync", pkgRoot: REPO_ROOT },
    { name: "openbot-stream-mem", pkgRoot: REPO_ROOT },
    { name: "openbot-stream-disk", pkgRoot: REPO_ROOT },
    { name: "buzz-baseline", pkgRoot: baselineDir },
    { name: "buzz-sync", pkgRoot: REPO_ROOT },
    { name: "buzz-stream-mem", pkgRoot: REPO_ROOT },
    { name: "buzz-stream-disk", pkgRoot: REPO_ROOT },
  ];
}

async function main() {
  const { totalMiB, workerCase, dir, baselineDir, pkgRoot } = parseArgs(process.argv.slice(2));
  if (workerCase) {
    await runWorker(workerCase, dir, pkgRoot);
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "arbory-mem-bench-"));
  try {
    const { totalBytes, fileCount } = writeSyntheticAgent(tmp, totalMiB);
    console.log(`Synthetic agent: ${(totalBytes / MiB).toFixed(2)} MiB across ${fileCount} files (seed fixed)`);
    if (baselineDir) {
      console.log(`Baseline checkout: ${baselineDir}`);
      console.log(`Current checkout:  ${REPO_ROOT}`);
    }
    console.log("");
    const header = [
      "Case".padEnd(22),
      "Extra RSS".padStart(12),
      "x Agent".padStart(9),
      "Base RSS".padStart(11),
      "Out MiB".padStart(9),
      "Time (ms)".padStart(11),
    ].join("  ");
    console.log(header);
    console.log("-".repeat(header.length));

    const results = new Map();
    const selfPath = fileURLToPath(import.meta.url);
    for (const c of buildCaseList(baselineDir)) {
      const res = spawnSync(
        process.execPath,
        ["--expose-gc", selfPath, "--worker", c.name, "--dir", tmp, "--pkg-root", c.pkgRoot],
        { encoding: "utf8", maxBuffer: 10 * MiB },
      );
      if (res.status !== 0) {
        console.log(`${c.name.padEnd(22)}  ERROR (exit ${res.status}): ${(res.stderr || res.stdout).trim().split("\n")[0]}`);
        continue;
      }
      const line = res.stdout.trim().split("\n").pop();
      const data = JSON.parse(line);
      if (data.skipped) {
        console.log(`${c.name.padEnd(22)}  (skipped: ${data.reason})`);
        continue;
      }
      results.set(c.name, data);
      console.log(
        [
          c.name.padEnd(22),
          `${data.extraRssMiB.toFixed(2)} MiB`.padStart(12),
          `${data.factor.toFixed(2)}x`.padStart(9),
          `${data.baseRssMiB.toFixed(2)} MiB`.padStart(11),
          data.outMiB.toFixed(2).padStart(9),
          data.elapsedMs.toFixed(0).padStart(11),
        ].join("  "),
      );
    }

    if (baselineDir) {
      const pairs = [
        ["OpenBot", "openbot-baseline", "openbot-stream-disk"],
        ["Buzz", "buzz-baseline", "buzz-stream-disk"],
      ];
      const summaries = [];
      for (const [label, baseKey, curKey] of pairs) {
        const base = results.get(baseKey);
        const cur = results.get(curKey);
        if (!base || !cur) continue;
        const delta = base.extraRssMiB - cur.extraRssMiB;
        const ratio = base.extraRssMiB > 0 ? cur.extraRssMiB / base.extraRssMiB : 0;
        summaries.push(
          `${label}: ${baseKey} ${base.extraRssMiB.toFixed(2)} MiB -> ${curKey} ${cur.extraRssMiB.toFixed(2)} MiB (${delta >= 0 ? "-" : "+"}${Math.abs(delta).toFixed(2)} MiB, ${(ratio * 100).toFixed(1)}% of baseline)`,
        );
      }
      if (summaries.length > 0) {
        console.log("");
        console.log("Baseline vs current (disk streaming):");
        for (const s of summaries) console.log(`  ${s}`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

await main();
