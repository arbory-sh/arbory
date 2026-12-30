# Contributing to Arbory Core

Thank you for helping build open, local-first tooling for AI agents.

---

## Scope: Core and Cloud

Arbory Core is the open-source repository you are reading. It contains:

- `packages/core` (`@arbory/core`) — Bundle v0.1 spec, Draft 2020-12 JSON Schemas, path-safety and integrity checks, `LocalSnapshotStore`, `AgentIdentityRegistry`, unified diff, and migration report engine.
- `packages/scanner` (`@arbory/scanner`) — Secret detection, redaction, and fail-closed scanning.
- `packages/adapter-openclaw` (`@arbory/adapter-openclaw`) — OpenClaw adapter.
- `packages/adapter-openbot` (`@arbory/adapter-openbot`) — OpenBot adapter (read-only Stage A).
- `packages/adapter-buzz` (`@arbory/adapter-buzz`) — Buzz offline import/export adapter.
- `packages/move` (`@arbory/move`) — Shared move-list preview and copy comparison across runtimes.
- `packages/cli` (`@arbory/cli`) — Offline CLI (`arbory`), migration commands, Cloud pairing, and sync daemon.

Arbory Cloud is a separate, closed-source, optional hosted service. It is not part of this repository. Core must work offline without an Arbory account or server, and Core must never depend on Cloud.

---

## Getting Started

Prerequisites:

- **Node.js `^22.13.0 || >=23.4.0`** (CI runs Node.js `22.23.5`).
- **pnpm** (CI runs `12.26.0`).

1. Fork this repository on GitHub and clone your fork:

   ```bash
   git clone https://github.com/<your-user>/arbory.git
   cd arbory
   ```

2. Install dependencies:

   ```bash
   pnpm install --frozen-lockfile
   ```

3. Run checks:

   ```bash
   # Build all packages
   pnpm build

   # Typecheck all packages
   pnpm typecheck

   # Run the full test suite
   pnpm test

   # Run tests for one package (example: core)
   pnpm vitest run packages/core

   # Build and typecheck one package (example: core)
   pnpm --filter @arbory/core build
   pnpm --filter @arbory/core typecheck

   # Build and verify the CLI release tarball
   pnpm pack:cli
   ```

4. Run the CLI from source without installing globally:

   ```bash
   pnpm cli -- --help
   ```

---

## Continuous Integration

Pull requests run `.github/workflows/ci.yml` on Linux (`ubuntu-24.04`). CI runs:

1. `pnpm install --frozen-lockfile`
2. `pnpm build`
3. `pnpm typecheck`
4. `pnpm test`
5. `pnpm pack:cli`

macOS runners are not enabled in CI while the repository is private.

---

## Adapter & Schema Contracts

When you change runtime adapters or bundle fields:

1. **Follow `RuntimeAdapter` (`packages/core/src/types.ts`):**
   - `discover()` must be read-only and resolve stable `agent_uid` values through `AgentIdentityRegistry`.
   - `collect()` must emit normalized relative paths, accurate `slot` and `trust_state` values, and an accurate omission ledger (`skipped[]`, `unrestorable[]`).
   - `restore()` must call `assertPathInsideRoot`, refuse `quarantined` files without `allow_quarantined`, create a pre-restore backup before overwriting existing OpenClaw targets, and report `not_restored` and `next_steps`.
2. **Keep schemas and golden fixtures in sync:**
   - Bundle manifests must match `packages/core/spec/arbory-bundle-v0.1.schema.json` (Draft 2020-12).
   - Migration reports must match `packages/core/spec/migration-report-v0.1.schema.json` (Draft 2020-12).
   - Update golden fixtures in `packages/core/spec/fixtures/` and run `pnpm vitest run packages/core/src/schema-determinism.test.ts`.
3. **Preserve determinism:**
   - `buildBundle`, `encodeBundleZip`, and `createMigrationReport` must produce identical output for fixed inputs (`snapshot_id`, `created_at`, `generated_at`), regardless of input order.

---

## Secret-Scanner Testing Rules

- Never commit real credentials (API keys, OAuth tokens, private keys, Nostr `nsec` keys, or `.env` files) in code, tests, fixtures, or commit messages.
- In scanner and redaction tests, build synthetic secret strings at runtime (for example, by joining short prefixes and dummy bodies).
- Add both a positive test (blocks in strict mode and redacts or withholds in daemon mode) and a negative test (benign Markdown passes) for every new pattern or exclusion rule.

---

## Pull Request Checklist

- [ ] `pnpm build` and `pnpm typecheck` pass with zero errors.
- [ ] `pnpm test` (or the relevant `pnpm vitest run packages/<pkg>` command) passes.
- [ ] `pnpm pack:cli` passes if you changed CLI code, workspace dependencies, or `packages/cli/README.md`.
- [ ] Changes to `BundleManifest` or `MigrationCompatibilityReport` update the Draft 2020-12 JSON Schemas, golden fixtures, and schema tests.
- [ ] No real secrets, tokens, or credentials appear in code, fixtures, or diffs.
- [ ] Security-sensitive changes (path traversal, quarantine, remote-edit opt-in, script approval) include regression tests.

---

## License for Contributions

Contributions are licensed under Apache-2.0. Under Section 5 of [LICENSE](LICENSE), any contribution you intentionally submit for inclusion is under Apache-2.0 without additional terms or conditions, unless you explicitly state otherwise.
