# Arbory Bundle Format v0.1 (`arbory-bundle`)

`arbory-bundle` v0.1 is an open, human-readable, content-addressed directory and archive format for preserving, verifying, restoring, and migrating persistent AI agents independently of Arbory Cloud or any single runtime.

## Layout

```text
<bundle-root>/
  arbory.yaml          # Root manifest (schema version 0.1)
  files/                 # Captured durable files at their preserved bundle-relative paths
    workspace/...        # Workspace Markdown, memory logs, skills, avatars
    learned-skills/...   # Agent-learned skills (e.g., OpenClaw workshop-skills)
    openclaw/            # Optional OpenClaw artifacts
      automations.json   # OpenClaw scheduled jobs (format: arbory-openclaw-jobs, v1)
    buzz/...             # Optional Buzz persona/engram artifacts
    openbot/...          # Optional OpenBot artifacts
```

## Design Invariants

1. **Human-readable & Cloud-independent:** Plain YAML manifest + UTF-8 Markdown/skill files. Recoverable even without the Arbory CLI.
2. **Integrity verified:** Every entry in `files[]` carries a lowercase hex SHA-256 digest and byte size verified before extraction or restore.
3. **Stable identity (`agent_uid`):** A UUIDv7/ULID-style durable identifier independent of runtime-local IDs (such as OpenClaw's default `main`), surviving move/rename/restore/migration. Explicit `clone` mints a new `agent_uid`.
4. **Logical slots + lossless same-runtime paths:** Each file carries both a runtime-neutral `slot` (`identity`, `instructions`, `persona`, `user_model`, `memory_curated`, `memory_daily`, `memory_engram`, `skill`, `skill_learned`, `avatar`, `runtime_asset`) and its preserved relative `path` so same-runtime restore is lossless while cross-runtime migration can map semantically.
5. **Secret-free by contract:** Credentials, API keys, OAuth tokens, SQLite auth databases, raw `openclaw.json`, and Nostr `nsec` private keys MUST NEVER appear in a bundle.
6. **Honest omission ledger:** `skipped[]` and `unrestorable[]` declare every intentionally excluded, secret-blocked, or runtime-specific item so nothing disappears silently.
7. **Trust provenance tracking:** Files with known runtime quarantine/trust warnings (e.g., OpenClaw untrusted `MEMORY.md` / `USER.md`) carry `trust_state: "quarantined"` so restore and web editing warn against trust laundering.
8. **Export time (optional):** `source.exported_at` is the time the export behind the copy was written, when that export says so. It describes the source, not the content: a later export with the same content makes no new snapshot, and readers that do not know the field can ignore it.
9. **Scheduled jobs stay switched off:** When OpenClaw's job table can be read, `openclaw/automations.json` is written (also with `jobs: []`, using 2-space JSON and a final newline) as `format: "arbory-openclaw-jobs"`, `version: 1`, `jobs[]`. Prompt jobs keep `name`, `kind` (`"prompt"`), `instruction`, `enabled`, `schedule`, `delivery`, `own_model`, `tool_limits`, `private_notes`, `condition`, and `active_hours`; all other jobs (`"command"`, `"script"`, `"event"`, `"watch"`, `"no_agent"`, `"unknown"`) keep only `name`, `kind`, and `enabled`. No ids, commands, scripts, env values, targets, models, tool names, descriptions, private notes, or run/update times are included. No file means the jobs were ignored (`.arboryignore`) or could not be read (`skipped[]` carries `excluded_by_adapter` with `"Arbory could not read the scheduled jobs: <why>"`). A restore or pull to OpenClaw never writes it, and a converter never makes an active job from it.
