# @arbory/cli

CLI and local sync daemon for discovering, inspecting, snapshotting, verifying, restoring, and syncing persistent AI agents.

All discovery, backup, verification, and restoration workflows run **100% offline** with no account or server required.

## Requirements

- **Node.js `^22.13.0 || >=23.4.0`** (Node 22.13+ LTS or Node 24 LTS from <https://nodejs.org>)

## Install

```bash
npm install -g @arbory/cli
arbory --version
arbory --help
```

If you cannot write to the global npm folder, install into your home folder instead:

```bash
npm install -g --prefix "$HOME/.arbory-cli" @arbory/cli
"$HOME/.arbory-cli/bin/arbory" --version
```

Local state, identity mappings, and snapshots are stored in `~/.arbory` (or `$ARBORY_HOME`).

## Runtime Support

- **Live sync (`discover`, `inspect`, `snapshot`, `scan`, `sync`, `link`, `daemon`):** supports **OpenClaw** and **OpenBot** (Stage A, read-only one-way backup).
  - **OpenClaw scheduled jobs:** job names, times, and prompt texts are included in each OpenClaw backup as `openclaw/automations.json` (read from a private temporary copy of OpenClaw's SQLite database; OpenClaw's database is never modified).
    - **What is taken:** for prompt jobs (`cron`, `every`, or `at`), only `name`, `kind` (`prompt`), `instruction`, `enabled`, `schedule` (cron expression and time zone, interval and anchor time, or UTC `at` time), `delivery` kind only (for example `telegram`, `webhook`, `chat`, or `null`), and yes/no flags for `own_model`, `tool_limits`, `private_notes`, `condition`, and `active_hours`. For every other job (`command`, `script`, `event`, `watch`, `no_agent`, `unknown`), only `name`, `kind`, and `enabled`.
    - **What is never taken:** commands, scripts, env values, working directories, inputs, web addresses, chat/account/thread/destination targets and ids, model and fallback names, tool lists, descriptions, private note text, trigger scripts, match patterns, event sources and options, job ids, owner or session keys, run times, counters, created/updated times, and state. Jobs belonging to another known agent are not copied or mentioned.
    - **Preview and exclude:** `arbory sync <agent> --dry-run` lists the scheduled jobs before anything is uploaded. To leave them out, add `openclaw/automations.json` on its own line in `.arboryignore` in the agent's workspace.
    - **Restore:** `arbory restore` does not make or change scheduled jobs; `openclaw/automations.json` is never written to a workspace.
    - **Could not read:** if Arbory says it could not read the scheduled jobs, they are missing from that copy (for example, the database was not found or could not be read, its layout is unknown, there is more than one job store, or OpenClaw was changing it). This does not mean that there are none.
    - **Secret scan:** Arbory scans the file and each decoded job name and prompt text. Any finding holds back the whole `openclaw/automations.json` file without printing the secret. The secret scan cannot find every secret.
  - **OpenBot Stage A:** discovers `~/OpenBot/Agents/agent-<uuid>/` and legacy `~/OpenBot/Bots/<id>/` (override with `--openbot-root <dir>` or `OPENBOT_AGENTS_ROOT`). Collects only `AGENTS.md`, `CLAUDE.md`, `MEMORY.md`, `memory/**/*.md`, `.agents/skills/**`, and `.claude/skills/**` (text files <= 512 KiB, never following symlinks). Pass `--openbot-export <zip>` to merge real names, memories, and routines from an OpenBot Transfer export without reading OpenBot's database. `apply` and `--allow-remote-edits` are not supported for OpenBot yet (Stage B).
  - **Optional connection for new memories:** in OpenBot, **Server settings > MCP access > New connection**, name it exactly `arbory`, open **More options**, clear the two task permissions, tick **Memory** only, **Create**. `scan`, `sync` and `daemon` then read the active memories again without a new export. The key of such a connection can read, add, edit and delete memories; Arbory only reads (`list_memories`), and never stores or sends the key. Revoke it in **MCP access > Revoke**, or skip it with `--no-openbot-connection`. Of OpenBot's app data, Arbory reads only the connection's `port` and `clients/arbory` files. Before it sends the key, it checks that the program at the other end of OpenBot's port runs as your user: it opens the connection, finds the owner of that same connection and only then sends the request on it. If the owner is another user, or Arbory cannot find out who it is, it sends nothing and says `disconnected`. The check was run on Linux only; the macOS check is tested with made-up outputs and was not run on a real macOS system. **On Windows this version has no connection:** nothing is opened or sent, and the line `OpenBot connection: not available on Windows yet` points to the OpenBot Transfer export instead. Arbory is documented for Linux and macOS only.
  - Folders and export ZIP entries follow one exclusion list, matched without regard to case and applied before a file is read or decompressed: `.secrets`, `.env*`, private key files, nested Git repositories (the whole subtree), `.git`, `node_modules`, `tmp`, `browser-screenshots`, caches, every `*.bak*` name, `*~`, and archives. `scripts/` helpers inside a skill are kept; other `scripts/` directories are excluded. A skill whose own folder is named `tmp` or `cache` is kept.
- **Remote edits (`apply`, `--allow-remote-edits`):** supported for **OpenClaw** agents only.
- **Offline export and import (`export`, `import`):** supports **OpenClaw**, **OpenBot**, and **Buzz**.

## Main Commands

### Discover, Inspect & Preview

```bash
# Read-only discovery of local OpenClaw and OpenBot agents
# (pass --state-dir for OpenClaw, --openbot-root for OpenBot, or --openbot-export <zip>)
arbory discover
arbory discover --openbot-export ./openbot-export.zip

# Inspect captured files, trust flags, and skipped items (accepts id, uid, openclaw:<id>, or openbot:<id>; add --json for JSON output)
arbory inspect <agent-id-or-uid>

# Preview exactly what sync would upload and what the secret scanner holds back (no login or network required)
arbory sync <agent-id-or-uid> --dry-run
```

### Offline Snapshots, Export, Verify & Restore

```bash
# Create an immutable, secret-scanned local snapshot (fails closed on secrets)
arbory snapshot <agent-id-or-uid> -m "Checkpoint"

# List snapshot history and diff between snapshots
arbory history <agent-uid>
arbory diff <agent-uid> <from-snapshot-id> <to-snapshot-id>

# Export to a portable .zip bundle and verify SHA-256 digests
arbory export <agent-id-or-uid> --out ./agent-backup.zip
arbory verify ./agent-backup.zip

# Restore into a fresh workspace
arbory restore ./agent-backup.zip --target /path/to/workspace
```

**Names that the disk treats as one file.** `MEMORY.md` and `memory.md` are one file on a disk that ignores case (the default on macOS and Windows), and so are two Unicode forms of one name and a file and a folder of the same name. Arbory asks the disk itself before it writes, only when two names look alike, and never guesses from the operating system. `restore` into OpenClaw keeps the name that OpenClaw prefers and writes the other file under a free name (`memory-2.md`); the warning names both and tells you to merge them by hand. A folder export and a Buzz Persona Pack keep every name as it is, so they refuse before the first write and leave nothing behind: save a `.zip` file instead. An OpenBot archive warns about such names. Names that meet in a link in the target are handled the same way. Remote edits (`apply`, `sync`, `daemon`) make them a conflict: nothing is written or removed, and the note says what to do on this computer (the web app cannot rename a file): `sync <agent> --replace-copy` when the copy in Arbory holds two such names, otherwise rename or delete the file here. A disk that tells the names apart is not changed in any way.

### Export & Import for OpenBot and Buzz

```bash
# Export from OpenBot or Buzz into an Arbory bundle
arbory export --from openbot --source /path/to/openbot-workspace-or-zip --out ./openbot.zip
arbory export --from buzz --source /path/to/buzz-pack --out ./buzz.zip

# Restore an OpenBot bundle as an OpenBot Transfer archive
# Quarantined files are always left out of OpenBot and Buzz copies and named in the report.
# --allow-quarantined works only for OpenClaw targets.
arbory import --to openbot --bundle ./openbot.zip --out ./restored-openbot.zip
```

If sync finds the same identity on another platform (for example from a copy made with an earlier version), it stops with a conflict and uploads nothing. Use `--replace-copy` only if this agent must go on with that history.

`arbory import --to openbot` restores a bundle that holds `openbot/agent.json` (one made with an OpenBot export) as an OpenBot Transfer archive, with memory inclusion, archived memories, one-time and webhook routines, routine keys and policies. A bundle of an OpenBot agent folder alone becomes a Transfer archive too, with its workspace files under `imported/` and its instruction text in `workspace/AGENTS.md` (up to 32,000 characters, where most emoji count as two; whole files that do not fit stay in `imported/` and are named in `AGENTS.md`). Long memories are split at sentence ends into parts of at most 500 characters; memories that do not fit in the memory limit go whole to `workspace/imported/memory/memories-over-the-limit.md`. Any limit warning is shown before the archive is written. Import the file in OpenBot with Server settings > Transfer > "Import into this server".

Edits to the files Arbory generates from that record are not lost without notice. Restore compares `openbot/IDENTITY.md`, `openbot/INSTRUCTIONS.md` and `openbot/MEMORY.md` with what the record would generate:

- Edited instructions (up to 2000 characters), name and theme replace the recorded ones.
- A memory edit is applied only when exactly one line changed and it is the line of one memory. Added, removed or several changed lines keep the original memories.
- Every change that is not applied is listed under `Warnings` in the report, and the original is kept.

The archive also follows what the OpenBot 0.94.0 import accepts. Skills from the agent folder become skills of the agent, because OpenBot skips `.agents/skills` and `.claude/skills` inside a workspace. A `SKILL.md` without valid frontmatter is repaired, and a second skill with the same name is renamed. When a skill description is longer than 1,024 characters, the full original description is kept as the first paragraph of the skill body. The first 32 skills go in `skills` and up to 224 more go in `moreSkills` (256 in total). An older OpenBot reads only the first 32. A folder without `SKILL.md`, a skill over OpenBot's size limit, and skills after the 256th are kept in the workspace under `arbory-skills/`. A file that would land on another one there gets a number in its name, so both are kept. If a packed skill has an executable script, the report warns that OpenBot can remove the executable mark at import. Each of these adds a warning. A record that came from `openbot-import.json` names no model: choose it in OpenBot after the import.

A restore never gives an agent more access than the copy says. From the export's `preferences`, a copy keeps only the settings that limit an agent: access, Computer Use, hidden, automatic approval, Local scripts and new chats. A setting that the copy does not give, or gives with a value Arbory does not know, is restored with the strictest value, and the report says which and where to change it. That is so for a copy made by an earlier version and for a copy of the folder alone. OpenBot enforces "Workspace only" on every system for Codex and Claude; for other providers only on macOS, and the report says so. A copy says outright what an export says by leaving a field out; a field that a stored copy lacks counts as unknown. A routine whose on or off state is unknown is restored off, and the report names it.

OpenBot's own skills are not copied, counted or restored. A folder is one of them only when a regular file `.openbot-managed.json` is directly inside it (`.agents/skills/<name>/` or `.claude/skills/<name>/`). `scan` and `sync` name them, and also the skills that are switched off in OpenBot, which are not copied either.

### Pairing, Scanning & Syncing with Arbory Cloud

Arbory Cloud is a separate, closed-source, optional hosted service. It requires an Arbory account. The hosted API is **`https://api.arbory.sh`**. There is no public self-hosted server. (`--server` accepts any valid `http:` or `https:` API base URL.)

```bash
# Pair this host interactively via device code flow
arbory login --server https://api.arbory.sh --device

# Send metadata-only agent inventory (no file contents or paths), then accept/decline in the web app
# Nothing is uploaded until you accept an agent in the web app
arbory scan
arbory scan --openbot-export ./openbot-export.zip   # include OpenBot names, memories & routines
arbory scan --no-wait        # send inventory and exit immediately
arbory scan --allow-folder-only   # upload from folders although the last copy had memories and routines
arbory scan --openbot-export ./older.zip --replace-copy   # upload over the last copy, this run only
arbory sync <agent-id-or-uid> --replace-copy   # resolve a conflict with this machine's version
arbory scan --wait 15        # wait up to 15 minutes (default: 30)

# Preview first, then sync an accepted OpenClaw or OpenBot agent
arbory sync <agent-id-or-uid> --dry-run
arbory sync <agent-id-or-uid>

# Run the foreground sync daemon (scans on start + every 10 minutes, syncs accepted agents only)
arbory daemon
arbory daemon-config --platform linux --scope user
```

**OpenBot Transfer Export (recommended for OpenBot names, memories & routines):**
1. In OpenBot, go to **OpenBot > Server settings > Transfer > Export from this server**.
2. Select the agents you want to include.
3. Leave **Workspace files** and **Chat history** off (Arbory already reads allowlisted workspace instructions and skills directly from the agent folder, and excludes `.secrets/`, `.env*`, and other workspace files by design).
4. Run `arbory scan --openbot-export /path/to/openbot-transfer.zip`. After a successful scan, Arbory remembers the latest export path in `$ARBORY_HOME/config.json` for later `scan`, `sync`, and `daemon` runs (pass a newer `--openbot-export <zip>` to replace it).

### What `scan` and `sync` report

- `scan` lists each agent with `Will include:` (categories, file count, size, and memory and routine counts when an export gives them). For an agent that was added before, the line says `Includes:`. For a declined agent it says only `Declined. Nothing is uploaded.` For an OpenClaw agent it counts skills and files, for example `instructions, skills (2), memory files (3)`. An empty category is not listed, for either platform. An incomplete copy starts with `Partial copy:` and the reason, for example `memories and routines missing (no OpenBot export given)`. A held-back name or other single setting is named, for example `Partial copy: agent name held back as a possible secret.` A file over the size limit or a binary file makes its category partial or missing; a too large file is named with its size and the limit. For a skill with such a file, the line says that the rest of the skill is included (when nothing else of it is left out) and that you can make the file smaller. So does a git checkout or a symlink that is not followed, for example `Partial copy: 1 skill left out (it is a git checkout): notes`. A git checkout in the agent folder is also left out of the OpenBot export; a symlink that only points to content Arbory copies anyway, such as `CLAUDE.md` to `AGENTS.md`, does not. Files you exclude with `.arboryignore` make their category partial, for example `skills partial: 1 file excluded by you (.arboryignore)`. Other policy exclusions do not change coverage.
- It asks you to accept or decline only when an agent waits for a decision. An agent you added before ends with `Unchanged` or `Updated`.
- Files and export items with possible secrets are not uploaded; the rest is. In an export, only the one field, memory or routine that holds it is held back: a name, title, description or other setting is replaced with a neutral value (a held-back name becomes a label such as `OpenBot agent 1a2b3c4d`), and all other memories and routines are uploaded. Only the category of the held-back content is partial, and restoring the copy into OpenBot warns about each held-back field. Each one is named as you find it: a path, `memory 1 of 4`, `memory 4 of 4 (archived)`, `routine "Daily Digest"`, `agent name` or `agent setting "notes"` (a number replaces a name that is itself the secret). The last lines for that agent are `Added, N items held back: <name>` (or `files`, and `Updated,` / `Unchanged,`) with the names. To add an item of an export, change it in OpenBot and export again. To leave a folder file out on purpose, put its path on its own line in `<agent workspace>/.arboryignore`, for example `MEMORY.md`. The same rule also covers that agent's skills and workspace files in an OpenBot export, so name them by their workspace path, for example `.agents/skills/notes/private.md`. A name with a backslash can be written as it is. Memories, routines and settings in an export are not files and cannot be excluded this way. An agent that is only in an export has no folder and so no `.arboryignore`.
- After an upload, the last line says what the copy holds, for example `Included: instructions, 2 skills, 3 of 4 memories, 3 routines`.
- A copy made with an export is never replaced by a folder-only one. If an agent was last uploaded with an OpenBot export, and there is now no export (the file is gone) or the export does not hold the agent, `scan`, `sync` and `daemon` upload nothing for it and print:

  ```text
  Kept: <name> — the last copy is kept, and nothing was uploaded.
    A new OpenBot export is needed:
      arbory scan --openbot-export <file>
  ```

  Other agents continue; `sync` of that agent exits with code 1. An agent that exists only in its last copy is counted and named: `scan` starts with `Found 2 agents, and 1 that exists only in the last copy.`, and `discover` adds `1 agent exists only in the last copy: <name>.` To upload the folder alone, without the memories and routines, pass `--allow-folder-only` to `scan`, `sync` or `daemon` once.
- Nor is the last copy replaced by a smaller or older OpenBot export. An export carries the time it was made (`source.exportedAt`); Arbory stores it with the uploaded copy and compares, on `scan`, `sync` and `daemon`:
  - An **older** export than the one of the last copy uploads nothing for that agent. The same time again is normal.

    ```text
    Kept: <name> — the last copy is kept, and nothing was uploaded.
      Reason: this export is older than the one of the last copy
      (this export made: 2026-12-01 10:00 UTC, last copy's export made: 2026-12-10 10:00 UTC).
      Export again from OpenBot.
      To upload this export anyway, run:
        arbory sync openbot:agent-1a2b… --openbot-export /path/to/export.zip --replace-copy
    ```

    The command names the export that was used. A held-back item of that export is named on a line of its own. A path that looks like a secret is printed as `<file>`.
  - If **either time is unknown**, an export that would remove any memory, archived memory, routine or skill of the last copy is not uploaded, and the line says why.
  - A **newer** export with fewer items is uploaded, because people delete things on purpose, and says what is gone: `Removed since the last copy: 1 memory, routine "Daily Digest". The earlier version is still in Arbory.` New items are listed after `Added since then:`. An edited memory or routine can show as one removed and one added. Every removed routine and skill is named; memories are only counted, never printed.
  - A newer export in which **all memories or all routines** are gone, while the last copy had some, is not uploaded. Check the export first.
- To upload such an export anyway, or to resolve a sync conflict (below), pass `--replace-copy` to `scan` or to `sync <agent>`. It prints the same report, applies to that run only and is never stored; `daemon` does not accept it, and `scan --no-wait` rejects it.
- For an agent whose last copy is kept, the inventory that `scan` and `daemon` send describes that copy (name, sources, coverage and counts), so the web app does not show it as smaller or missing. `scan` lists it as `The last copy is kept: ...`. This is done only for agents that are accepted. When this machine has no record of an earlier scan or upload (lost, or written by an earlier version), it first sends what it reads now, and sends a corrected inventory if the answer shows an accepted agent with a kept copy. The daemon prints a `Kept:` line when it changes, not on every pass.
- For an OpenBot agent, the inventory has two more fields, and nothing else is added to it. `openbot_export_date` is the day (`YYYY-MM-DD`, UTC) of the OpenBot export that gave the data for this agent. It is the time written in the export. If the export has none, it is the day its file was last changed. When the export file is gone, it is the day that the last copy has, and when Arbory does not know it, the field is left out: Arbory does not guess. `openbot_connection` is `connected` (memories were read, or can be read), `disconnected` (there is or was a connection and it does not work now, for example OpenBot is closed, the key was revoked, there is no Memory permission or another program uses the port) or `not_set_up` (there never was a connection). It is the state after the memory reads of the run; a failure that comes later in the same run shows in the next report. It is left out on Windows and with `--no-openbot-connection`. An OpenClaw agent has neither field. The reason of a failure, a path, a file name, the port and the key are never sent.
- Each upload names the machine it came from with a random id, kept in `machine-id` in the Arbory home (owner-readable only, separate from the sync state). It is created for the first upload of an accepted agent. If the local sync state is lost, only a snapshot with this id counts as this machine's own last upload. Host names are not unique, so a copy with another id, or none, is a conflict (below).
- A **sync conflict** means that the newest copy in Arbory is not the one this machine has: it was edited in the web app and the agent has changed here too, or it was uploaded from another machine or an earlier installation. `scan`, `sync` and `daemon` upload nothing and keep the version in Arbory:

  ```text
  Not uploaded: Atlas (openbot:agent-1a2b…) — it conflicts with the copy in Arbory.
  The copy in Arbory was edited in the web app.
  Files that differ: AGENTS.md.
  The version in Arbory is kept. Choose one:
  1. Keep the web version.
     First make the same edit in OpenBot or in the agent's folder.
     Arbory does not copy web edits back to OpenBot yet.
     Then use choice 2, so that both sides are the same again.
  2. Use this machine's version. The web version stays in the history in Arbory.
     Run: arbory sync openbot:agent-1a2b… --replace-copy
  ```

  For an agent with an OpenBot export, the message also says that an edit of a file in the agent's folder, such as `AGENTS.md`, needs no new export, and that what only the export holds, such as memories and routines, needs a new one. When the web version removed a file, it says that removing it here needs a new export too, because an older export can bring the file back. The daemon log also has a line that starts with `CONFLICT:` and names the snapshot; `scan` and `sync` do not print it.

  `--replace-copy` uploads what is on this machine as a new snapshot on top of the copy in Arbory. Nothing is deleted, so the other version stays in the history. Resolving a conflict writes nothing to the agent's workspace and applies no web edit, so copy the edits that you want to keep first. If the copy in Arbory changes again before the upload, nothing is uploaded and the conflict is reported again. The daemon prints this message when it changes, not on every pass. When an accepted agent was not uploaded because of a conflict, `scan` still handles every other agent and then exits with code 1, and `sync` of that agent exits with code 1. A `Kept:` agent does not change the exit code of `scan`.
- For OpenBot, a web edit is no conflict while the agent has not changed on this machine: the edited version stays in Arbory, nothing is uploaded, and one line says that the version in Arbory is newer. In that run it is the result line of the agent, in place of `Unchanged`. The next change on this machine makes it a conflict.
- If an agent name or the machine name looks like it contains a secret, Arbory sends a neutral label (`OpenBot agent 1a2b3c4d`, `OpenClaw agent <short id>`, `This machine`) and tells you without printing the value.
- After an upload, Arbory reports the agent as added with the id of the last uploaded snapshot. If the server does not confirm it, the line for that agent is `Not confirmed: the web app could not confirm the backup of <name> (HTTP <status> <error code>).` and `scan`, `sync` and `daemon --once` exit with code 1. A network error is retried twice first. The report is kept on disk and sent again by later daemon passes, and by `scan` and `sync` when they sync the agent, until the server confirms it; `daemon --once` exits with code 1 while one is unconfirmed.
- State updates and host status carry fixed messages only. Error details stay in the local output, with credentials redacted.
- `discover` starts with the number of agents per platform. Every command that Arbory suggests is written the way you started the CLI when `arbory` is not on your `PATH`, and names an agent as the lists do, for example `openbot:agent-1a2b…`. `sync` of a declined agent prints the web app address when the server has given one, and otherwise says `in the Arbory web app`. `scan` does the same; the API server address is never shown as the web app address.

**No agent content leaves the machine without acceptance.** Before acceptance, `arbory scan` sends Arbory Cloud a list of the agents it found. The list holds:

- For the scan: `scan_id` (a new random ID for each scan) and `host_name` (the name of this machine).
- For each agent: `agent_uid` (its ID), `platform`, `display_name` (sanitized), `sources` (where Arbory found it: `folder`, `openbot_export` or `openbot_mcp`), `coverage` (whether its instructions, skills, memories, routines and files are `included`, `partial`, `missing` or `not_applicable`) and `stats` (number of files and bytes for `instructions`, `memory`, `skills` and `other`, and the counts `memory_items` and `routine_items`).
- For an OpenBot agent, when known: `openbot_export_date` and `openbot_connection` (see above).
- `unsupported`: only when this machine has a Buzz folder. It says that Buzz is here (`platform: "buzz"`), and nothing more about it.

It sends no file contents, no file names and no memory or routine text. Each later scan, and the daemon, sends the list again with the numbers of that moment. Agents that you declined are in it too, as long as Arbory finds them on this machine; their files are not uploaded.

Arbory checks `GET /api/v1/machine/decisions` before the blob check, before each blob upload and before the snapshot commit. If the agent is no longer accepted, the upload stops at once.

**Remote edits are off by default.** `arbory login` leaves remote edits off on this host. To turn them on for one OpenClaw agent, run `arbory allow-edits <agent>` (or `arbory allow-edits <agent> --off` to stop them). That entry in `$ARBORY_HOME/edit-permissions.json` (mode `0600`) wins over the host switch, `$ARBORY_HOME/links.json`, and `--allow-remote-edits` on a run. An `allowed: true` entry counts only for the pairing for which it was given, while an `off` entry closes the agent for every pairing. An explicit `off` entry or an unreadable `edit-permissions.json` also blocks `arbory apply <agent> --yes` (preview still works; backups continue). With no entry, the host setting (`--allow-remote-edits` on `login`, `sync`, or `daemon`) and any `links.json` entry (`remote_edits_allowed`) decide. Pairing again with a different server or machine token clears all `allowed: true` entries and keeps `allowed: false` entries. Accepted notes (`memory/YYYY-MM-DD-note-<8 lowercase hex>.md`, up to 5 KiB, new file only) are created without replacing any existing file or link only when the API confirms the accept for that agent, path, digest, and fresh random `request` value. Known notes are stored as empty marker files in `$ARBORY_HOME/known-notes/<agent_uid>/` (folders `0700`, files `0600`) and mirrored into `sync-state.json` so deleted notes never return automatically even if `sync-state.json` is lost or two sync passes run at once; if `known-notes/` is unreadable, automatic note actions stop. Undone notes are removed only if their moved content still matches the agreed digest (a concurrent edit is kept at its name or as `<stem>-kept-<8 hex><ext>`). Executable scripts and non-safe files always require explicit terminal approval with `arbory apply <agent> --yes`. Remote edits, `allow-edits`, and `apply` are not supported for OpenBot yet (Stage B).

## License

Apache-2.0
