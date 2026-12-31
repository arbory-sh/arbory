# Security Policy

## Reporting a Vulnerability

Do not open a public GitHub issue, discussion, or pull request for a security vulnerability.

Report it privately on GitHub:

1. Open the repository on GitHub.
2. Go to the **Security** tab.
3. Click **Report a vulnerability**.

Private vulnerability reporting will be enabled when the repository opens.

Include in your report:

1. The affected package (for example `@arbory/core`, `@arbory/scanner`, `@arbory/cli`, or a runtime adapter).
2. Clear reproduction steps or a minimal proof of concept.
3. The potential impact (for example secret exposure, path traversal, or quarantine bypass).

---

## Supported Versions

Arbory Core is pre-1.0. Only the latest released version receives security fixes.

---

## Scope

This policy covers Arbory Core (the packages in this repository). Arbory Cloud is a separate, closed-source hosted service and is not in this repository.

---

## Core Security Boundaries

Arbory Core preserves agent instructions, personas, memory, and skills. It excludes credentials, auth databases, and arbitrary host execution.

### 1. Secret Scanning and Hard-Blocked Paths

- **Hard-blocked paths (`isHardBlockedFilePath` in `packages/scanner/src/index.ts`):** Core refuses to include `.secrets/`, `.env` and `.env.*` (except `.example` and `.sample`), private key files (`.pem`, `.key`, `.p12`, `.pfx`, `id_rsa`, `id_ed25519`, `id_ecdsa`), SQLite files (`.sqlite`, `.sqlite3`, and their `-wal`, `-shm`, `-journal` files), `credentials/`, `auth-profiles.json`, `openclaw.json`, `sessions/`, and `codex-home/`.
- **Secret scanning (`scanCollection` in `packages/scanner/src/index.ts`):**
  - **Strict mode** (`arbory snapshot`, `arbory export`, `arbory migrate`): blocks the entire operation with a non-zero exit code if any secret rule (`high` or `medium` severity) matches or any manifest field contains a secret.
  - **Daemon and sync mode** (`arbory daemon`, `arbory sync`): withholds or redacts matching files and fields, records each exclusion in `skipped[]` with `reason: "secret_blocked"`, and sets manifest `status: "incomplete_secret_blocked"`.
- **Limit for long memory files in the Buzz converter (`packages/adapter-buzz`):** a memory file that is too large for one Buzz record is split into parts. The converter scans each part, and also a window of text around each part border (about 16 KiB on each side). A split file of up to 262,144 characters is also scanned as one text, so this limit does not affect it. A longer file gets only the parts and border windows. So the converter can miss a secret in it when the secret and the text that marks it as a secret are not together in one part or one window. This affects mainly Kubernetes Secret manifests, Docker registry auth and Twilio credentials, because their context can be far from the value. Other kinds are affected only in unusual layouts, for example `curl` basic auth, SDK key literals, wallet seed phrases and Bitcoin WIF keys on very long lines, or Solana key arrays with very long blank padding. `scanCollection` is not affected: it scans each file as one text.
- **Error and log hygiene:**
  - `redactCredentials` (`packages/cli/src/outbound.ts`) and `redactCliSecrets` (`packages/cli/src/bin.ts`) redact known token and key patterns, `Bearer` tokens, URL credentials, `--token` values, `--owner-key-env` / `--agent-key-env` secret values, and any line that still matches `scanTextForSecrets`.
  - `parseManifest` (`packages/core/src/bundle.ts`) replaces YAML syntax errors with a fixed message (`Invalid arbory.yaml: malformed YAML syntax.`) so raw input snippets are not printed.
  - `formatSecretFindings` (`packages/scanner/src/index.ts`) prints only the file path, line number, severity, rule ID, and description. It never prints the matched secret value. (`SecretFinding.match_hash` stores a SHA-256 hash internally for allowlisting, not in CLI output.)

### 2. Archive Safety and Integrity Verification

- Every entry in `files[]` records a lowercase hex `sha256` digest and exact byte length (`bytes`). `verifyBundlePayload` checks both digests and sizes during `arbory verify`, `arbory restore`, `arbory import`, and before pushing to Cloud.
- `isUnsafeRelativePath` (`packages/core/src/path-safety.ts`) rejects empty paths, absolute paths, Windows drive prefixes, backslashes, NUL bytes, `.`, `..`, and empty segments.
- `assertPathInsideRoot` (`packages/core/src/path-safety.ts`) walks every existing path component from the canonical root and rejects any symlink whose real path escapes the root.
- `decodeBundleZip` (`packages/core/src/bundle.ts`) enforces `MAX_BUNDLE_ZIP_ENTRIES = 20_000` (20,000 entries) and `MAX_BUNDLE_ZIP_BYTES = 50 * 1024 * 1024` (50 MiB expanded).

### 3. Quarantine Guard on Restore and Import

- Files with untrusted runtime provenance (for example OpenClaw `MEMORY.md` or `USER.md` marked `trust_state: "quarantined"`) keep that flag in the bundle manifest.
- Restoring or importing into OpenClaw cannot keep OpenClaw's hash-bound quarantine record. Both `arbory restore` and `arbory import --to openclaw` refuse quarantined files unless you pass `--allow-quarantined`.
- The OpenBot and Buzz converters always leave quarantined files out, also when you pass `--allow-quarantined`, and list each file they left out in the report. Files with `trust_state: "unknown"` still come along and are named in the report.
- When `arbory restore --force` overwrites files in an existing OpenClaw directory, it saves the replaced files to a pre-restore backup directory first.

### 4. Remote Edits, Accepted Notes and Executable Scripts

- **Host default is off:** `arbory login` disables remote edits by default. To turn the host switch on for OpenClaw agents, pass `--allow-remote-edits` to `arbory login`, `arbory sync`, or `arbory daemon`. Pairing again with a different server or machine token clears all `allowed: true` entries in `$ARBORY_HOME/edit-permissions.json` (while keeping `allowed: false` entries) so permissions from one workspace never carry over to another.
- **Which rule decides:** For OpenClaw agents, `$ARBORY_HOME/edit-permissions.json` (written by `arbory allow-edits <agent>` / `arbory allow-edits <agent> --off`, mode `0600`) takes precedence over the host switch, `links.json`, and `--allow-remote-edits` on a run. Updates serialize with `$ARBORY_HOME/edit-permissions.lock` (mode `0600`); if a crash leaves that lock file behind and no `arbory` command is running, delete it. An `allowed: true` entry counts only for the pairing for which it was given (bound by a SHA-256 hash, never the raw token), while an `off` entry closes the agent for every pairing. An `off` entry also blocks `arbory apply <agent> --yes`. If `edit-permissions.json` is damaged or unreadable, remote edits and `arbory apply --yes` are blocked for every agent until it is fixed or removed (backups continue). With no entry in `edit-permissions.json`, the host setting applies (with `$ARBORY_HOME/links.json` overriding it when an entry exists), and `arbory apply --yes` stays allowed.
- **Accepted notes:** A note (`memory/YYYY-MM-DD-note-<8 lowercase hex>.md`, real calendar date, 1 byte to 5 KiB, valid UTF-8, not executable, no secret findings, not matched by `.arboryignore`, `memory` absent or a real folder) is never safe by name alone. Background sync writes a new note only after a person accepts it and the API confirms its exact agent, path, SHA-256 digest, and a fresh random `request` value (`GET /api/v1/sync/agents/<uid>/notes?request=<32 hex>`, `Cache-Control: no-store`). Note paths are reserved as empty marker files in `$ARBORY_HOME/known-notes/<agent_uid>/` (folders `0700`, files `0600`, created exclusively) before writing, and mirrored into `sync-state.json` after the pass, so a deleted or rolled-back note never returns automatically even if `sync-state.json` is lost or two sync passes run at once; if `known-notes/` is unreadable, automatic note actions stop (backups continue). New notes are created without replacing any existing file or link. An undone note is removed only when the API confirms the undo and its moved content still matches the agreed digest; if it changed at the same moment, the modified text is kept (at its original name, or as `<stem>-kept-<8 hex><ext>` if that name was taken again), and after a crash in the middle of an undo, the text stays in a `-kept-` file.
- **OpenBot is read-only:** Remote edits, `arbory allow-edits`, and `arbory apply` are rejected for OpenBot agents.
- **Executable scripts and non-safe files:** Background sync never writes executable scripts or non-allowlisted files. It stages them until you run `arbory apply <agent>` to inspect them and `arbory apply <agent> --yes` to apply them (unless the agent is explicitly turned off or `edit-permissions.json` is unreadable). `arbory apply --yes` saves a pre-write local backup snapshot before modifying workspace files.

### 5. Purging Data and Rotating Credentials

- Run `arbory purge <agent-uid>` (or add `--snapshot <snapshot-id>`) to delete local snapshot manifests and garbage-collect unreferenced local blobs.
- If a snapshot was uploaded to Arbory Cloud, a workspace owner must purge the snapshot or agent in Cloud.
- Delete any exported `.zip` archives or off-site copies that hold the affected snapshot.
- Purging removes stored copies from Arbory. It does not revoke an exposed secret. Rotate any exposed API key, OAuth session, channel token, or Nostr keypair immediately.
