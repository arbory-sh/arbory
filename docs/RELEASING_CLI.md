# Releasing `@arbory/cli`

This runbook covers building, verifying, publishing, and rolling back the public `@arbory/cli` npm package from Arbory Core.

`@arbory/cli` is distributed as a **single bundled CLI package** (internal workspace packages are bundled with `esbuild`, while third-party runtime dependencies are declared in the generated `package.json`). Never run `npm publish` directly inside `packages/cli` — doing so would publish `workspace:*` dependencies and fail to install.

---

## 1. Pre-Publish Checks (npm Account, Org & 2FA)

1. Verify you are logged into npm and have publish access to the `@arbory` scope:

   ```bash
   npm whoami
   npm org ls arbory
   npm access list packages @arbory
   ```

2. Confirm two-factor authentication (2FA) is enforced for publishing:

   ```bash
   npm profile get
   ```

   - Ensure `tfa` is enabled (`auth-and-writes` or passkey/2FA OTP, or an automated publish token with 2FA/automation policy).
   - Ensure `@arbory` org settings require 2FA for publishing.

3. Ensure your Core git working tree is clean on `main` (or the release commit) and all checks pass:

   ```bash
   pnpm install --frozen-lockfile
   pnpm build
   pnpm typecheck
   pnpm test
   ```

---

## 2. Bump Version

Set the same semver `"version"` (for example `0.1.2` or `0.2.0`) in all of these files — they must match:

- `package.json`
- `packages/adapter-buzz/package.json`
- `packages/adapter-openbot/package.json`
- `packages/adapter-openclaw/package.json`
- `packages/cli/package.json`
- `packages/core/package.json`
- `packages/move/package.json`
- `packages/scanner/package.json`
- `packages/cli/src/bin.ts` (the fallback string in `readCliVersion()`)
- `README.md` and `docs/INSTALL_AND_RECOVERY.md` (the `arbory-cli-<version>.tgz` tarball name in the from-source install steps)

Commit the bump, and tag the release commit after verification.

---

## 3. Build & Verify the Release Tarball

Run the root pack script:

```bash
pnpm pack:cli
```

This runs `scripts/pack-cli.mjs` followed by `scripts/check-cli-package.mjs`, producing:

```text
packages/cli/release/arbory-cli-<version>.tgz
```

Manually inspect the tarball before publishing:

```bash
# List tarball entries and sizes
tar -tzvf packages/cli/release/arbory-cli-<version>.tgz

# Inspect the generated package.json (verify no workspace:*, no devDependencies, no private repo URLs)
tar -xOzf packages/cli/release/arbory-cli-<version>.tgz package/package.json

# Spot-check bin.js and README.md
tar -xOzf packages/cli/release/arbory-cli-<version>.tgz package/bin.js
tar -xOzf packages/cli/release/arbory-cli-<version>.tgz package/README.md
```

### Reproducibility

The build is meant to be reproducible. Gzip output can differ between Node/npm versions and CPU types, so compare two builds by the SHA-256 of the uncompressed tar:

```bash
# Linux
gunzip -c packages/cli/release/arbory-cli-<version>.tgz | sha256sum

# macOS
gunzip -c packages/cli/release/arbory-cli-<version>.tgz | shasum -a 256
```

---

## 4. Publish to npm

The install docs in `packages/cli/README.md`, `README.md`, and `docs/INSTALL_AND_RECOVERY.md` already name `@arbory/cli`. If any of them change, re-run `pnpm pack:cli` so the tarball contains the updated `README.md`.

Run a dry run first, then publish the **verified tarball** (not the workspace directory):

```bash
npm publish packages/cli/release/arbory-cli-<version>.tgz --access public --dry-run
npm publish packages/cli/release/arbory-cli-<version>.tgz --access public
```

---

## 5. Post-Publish Verification in a Clean `HOME`

Verify the published package installs and runs cleanly in an isolated directory with no repo access: The block runs in a subshell, so your own shell keeps its `HOME` and `PATH`.

```bash
(
  CLEAN=$(mktemp -d)
  export HOME="$CLEAN/home"
  export ARBORY_HOME="$CLEAN/arbory"
  export npm_config_cache="$CLEAN/npm-cache"
  export npm_config_prefix="$CLEAN/npm-prefix"
  export PATH="$CLEAN/npm-prefix/bin:$PATH"
  mkdir -p "$HOME/.openclaw/workspace" "$ARBORY_HOME"

  npm install -g @arbory/cli@<version>
  arbory --version
  arbory --help

  printf '# Test Agent\nHello.\n' > "$HOME/.openclaw/workspace/AGENTS.md"
  arbory discover
  arbory sync main --dry-run

  # Optional: verify OpenBot Transfer export flow
  # Export in OpenBot > Server settings > Transfer > Export from this server
  # (select agents; leave Workspace files and Chat history off)
  arbory discover --openbot-export /path/to/openbot-transfer.zip
  arbory sync <agent-id-or-uid> --openbot-export /path/to/openbot-transfer.zip --dry-run

  rm -rf "$CLEAN"
)
```

Confirm:
- `arbory --version` prints `<version>`.
- `arbory discover` and `arbory sync main --dry-run` run cleanly with zero `ExperimentalWarning` spam from `node:sqlite`.
- No writes occur outside `$CLEAN`.

---

## 6. Deprecation & Unpublish (Within 72 Hours)

- **Prefer deprecation** once any users or CI systems depend on a version:

  ```bash
  npm deprecate @arbory/cli@<version> "Broken release; upgrade to <fixed-version>."
  ```

- **Unpublish within 72 hours** (only for severe mistakes immediately after publishing; npm blocks unpublish after 72 hours or if other published packages depend on the version):

  ```bash
  npm unpublish @arbory/cli@<version>
  ```

  A published version number can never be used again, even after unpublish. Verify `npm view @arbory/cli versions` reflects the intended state and publish a patched version if needed.

---

## What Becomes Public

Publishing `packages/cli/release/arbory-cli-<version>.tgz` makes the contents of the tarball publicly downloadable on the npm registry. **Bundled JavaScript in `cli.js` is readable**, so treat every package compiled into it as public code.

### Exact Files in the Published Tarball

| File | Contents |
|---|---|
| `package/package.json` | Generated manifest (`@arbory/cli`, version, description, `Apache-2.0`, `bin`, `engines.node`, `files`, external `dependencies`). Has no `repository` or `homepage` field while the GitHub repo is private. |
| `package/bin.js` | Tiny Node.js version gate wrapper (`^22.13.0 \|\| >=23.4.0`), suppresses only the `node:sqlite` `ExperimentalWarning`, and dynamically imports `./cli.js`. |
| `package/cli.js` | Unminified ESM bundle of the CLI and internal workspace packages. |
| `package/README.md` | Public user-facing CLI documentation (from `packages/cli/README.md`). |
| `package/LICENSE` | Full Apache License 2.0 text (from repo root `LICENSE`). |
| `package/THIRD_PARTY_NOTICES.md` | Source and licence notes for third-party material that Apache-2.0 does not cover (from repo root `THIRD_PARTY_NOTICES.md`). |

### Source Packages Bundled Inside `package/cli.js`

- `@arbory/cli` (`packages/cli/src/`, including the live runtime registry and `scan` / `decisions` client)
- `@arbory/core` (`packages/core/src/`)
- `@arbory/scanner` (`packages/scanner/src/`)
- `@arbory/adapter-openclaw` (`packages/adapter-openclaw/src/`)
- `@arbory/adapter-openbot` (`packages/adapter-openbot/src/`, including the Stage A read-only OpenBot adapter and Transfer export reader; reads workspace allowlisted files and selected `openbot-transfer.json` agent records/skills/allowlisted workspace files only, never reads chat history; of OpenBot app data it reads only the `port` and `clients/arbory` files of the optional MCP connection, whose only tool call is `list_memories`)
- `@arbory/adapter-buzz` (`packages/adapter-buzz/src/`)
- `@arbory/move` (`packages/move/src/`)

External runtime dependencies installed by npm from `dependencies`: `commander`, `fflate`, `json5`, `nostr-tools`, `yaml`. The generated `package.json` pins exact versions taken from the workspace install (from `pnpm-lock.yaml`), so users get the versions that were tested.

Excluded from the tarball (enforced by `scripts/check-cli-package.mjs`): `*.test.*`, `src/` directories, `.map` source maps, `.env*` files, `tsconfig*`, `docs/`, test fixtures, and any private Cloud repository code or references.
