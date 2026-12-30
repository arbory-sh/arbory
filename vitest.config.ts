import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@arbory/core": resolve(__dirname, "packages/core/src/index.ts"),
      "@arbory/scanner": resolve(__dirname, "packages/scanner/src/index.ts"),
      "@arbory/adapter-openclaw": resolve(__dirname, "packages/adapter-openclaw/src/index.ts"),
      "@arbory/adapter-openbot": resolve(__dirname, "packages/adapter-openbot/src/index.ts"),
      "@arbory/adapter-buzz": resolve(__dirname, "packages/adapter-buzz/src/index.ts"),
      "@arbory/move": resolve(__dirname, "packages/move/src/index.ts"),
      "@arbory/cli": resolve(__dirname, "packages/cli/src/index.ts"),
    },
  },
  test: {
    globals: false,
    environment: "node",
    include: ["packages/**/*.test.ts"],
    testTimeout: 20000,
    // Every test file runs with a temporary HOME. It has to be a forked process: in a worker thread
    // `os.homedir()` does not follow `process.env.HOME`.
    pool: "forks",
    setupFiles: [resolve(__dirname, "test/isolate-home.ts")],
  },
});
