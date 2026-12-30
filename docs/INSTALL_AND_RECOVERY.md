# Install & Recovery Runbook

This guide covers installing `arbory`, making and restoring offline backups, setting up the optional sync daemon, resolving sync conflicts, and purging snapshots.

Supported systems: Linux and macOS. Windows is not supported or tested.

---

## 1. Installation

### Prerequisites

- **Node.js `^22.13.0 || >=23.4.0`** (tested with Node.js 22.23.5; `node:sqlite` needs no startup flag)
- **pnpm** (tested with 12.26.0)

### Install from npm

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

By default, Arbory stores local state, identity mappings, and snapshots in `~/.arbory` (or `$ARBORY_HOME`).

### Install from Source

Clone the repository, pack the CLI tarball, and install the tarball globally.

```bash
git clone https://github.com/arbory-sh/arbory.git
cd arbory
pnpm install --frozen-lockfile
pnpm pack:cli
npm install -g ./packages/cli/release/arbory-cli-0.1.2.tgz
arbory --version
arbory --help
```

`pnpm pack:cli` bundles directly from source, so you do not need to run `pnpm build` first. Replace `0.1.2` with the version in `packages/cli/package.json` if it changes.

### Run from Source Without Installing

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm cli -- --help
```

---

## 2. Offline Backup, Verify & Restore Runbook

Discovery, snapshot, export, verify, restore, and migration work offline. They need no Arbory account and no network connection.

**Which file to keep:** Keep the **exported `.zip` bundle** on another disk, drive, or machine. A snapshot inside `~/.arbory` stays on this computer and is lost if the computer fails.

### Quick Offline Backup & Restore (OpenClaw)

On the original computer:

```bash
# 1. List local agents and note the agent ID or UID
arbory discover

# 2. Save a local snapshot (fails closed if a secret is found)
arbory snapshot <agent-id-or-uid> -m "Pre-upgrade checkpoint"

# 3. Export a standalone .zip bundle
arbory export <agent-id-or-uid> --out ./backup/agent.zip

# 4. Verify SHA-256 digests, byte sizes, and path safety
arbory verify ./backup/agent.zip
```

Copy `./backup/agent.zip` off the computer.

On a new computer (with no Arbory account and no `~/.arbory`):

```bash
# 1. Install arbory from the packed tarball (see Section 1)
# 2. Verify the .zip bundle before restoring
arbory verify ./agent.zip

# 3. Restore into a fresh workspace folder
arbory restore ./agent.zip --target /path/to/new-workspace

# 4. Register the restored folder in OpenClaw (printed by `arbory restore`)
openclaw agents add <agent-id> --workspace /path/to/new-workspace
openclaw agents list && openclaw doctor
```

Check the restored files inside `/path/to/new-workspace`. You can also pass `--existing-agent <id>` to `arbory restore` to print the command for an existing OpenClaw agent ID.

#### OpenClaw Scheduled Jobs

An OpenClaw backup now includes the agent's scheduled jobs in `openclaw/automations.json`, read from a private temporary copy of OpenClaw's SQLite database (the original database is never changed).

- **What is taken:** for prompt jobs (`cron`, `every`, or `at` schedules), only `name`, `kind` (`prompt`), prompt text (`instruction`), `enabled`, `schedule` (cron expression and time zone, interval and anchor time, or UTC `at` time), `delivery` kind only (such as `telegram`, `webhook`, `chat`, or `null`), and yes/no flags for `own_model`, `tool_limits`, `private_notes`, `condition`, and `active_hours`. For every other job (`command`, `script`, `event`, `watch`, `no_agent`, `unknown`), only `name`, `kind`, and `enabled`.
- **What is never taken:** commands, scripts, env values, working directories, inputs, web addresses, chat/account/thread/destination targets and ids, model and fallback names, tool lists, descriptions, private note text, trigger scripts, match patterns, event sources and options, job ids, owner or session keys, run times, counters, created/updated times, and state. Jobs belonging to another known agent are not copied or mentioned. OpenClaw's own memory job ("Memory Dreaming Promotion") is not part of an agent, so it is not in the copy.
- **Preview and exclude:** `arbory sync <agent> --dry-run` lists the scheduled jobs before anything is uploaded. To leave them out, add `openclaw/automations.json` on its own line in `.arboryignore` in the agent's workspace.
- **Restore:** `arbory restore` does not make or change OpenClaw scheduled jobs; `openclaw/automations.json` is never written to a restored workspace.
- **Could not read:** if Arbory says `Scheduled jobs are not in this copy. Arbory could not read them: ...`, they are missing from that copy (for example, the database was not found or could not be read, this OpenClaw version keeps jobs in a way Arbory does not know, there is more than one job store, or OpenClaw was changing the database). This does not mean that there are none.
- **Secret scan:** Arbory scans the file and each decoded job name and prompt text, and holds back the whole `openclaw/automations.json` file if it finds a possible secret (without printing the value). The secret scan cannot find every secret.

### Inspect, History & Diff

```bash
# Discover OpenBot agents with a Transfer export
arbory discover --openbot-export /path/to/openbot-transfer.zip

# Inspect captured files, trust_state tags, and skipped items (id, uid, openclaw:<id>, or openbot:<id>; add --json for JSON output)
arbory inspect <agent-id-or-uid>

# List snapshot history for an agent UID
arbory history <agent-uid>

# View unified diffs between two local snapshots
arbory diff <agent-uid> <from-snapshot-id> <to-snapshot-id>
```

Use `--state-dir <dir>` to override the OpenClaw state directory, or `--openbot-root <dir>` to override the OpenBot agents root.

### Export & Verify a Portable Bundle

```bash
# Export an OpenClaw agent to a standalone .zip archive or folder
arbory export <agent-id-or-uid> --out ./backup/agent.zip

# Export an OpenBot agent (pass --from openbot and the folder or Transfer export .zip)
arbory export --from openbot --source /path/to/openbot-transfer.zip --agent <agent-key> --out ./backup/openbot-agent.zip

# Export a Buzz persona pack
arbory export --from buzz --source /path/to/buzz-pack --out ./backup/buzz-agent.zip

# Verify SHA-256 digests, byte sizes, path safety, and trust flags
arbory verify ./backup/agent.zip
```

Passing a positional `<agent>` to `arbory export` without `--from` defaults to OpenClaw. For OpenBot or Buzz, always pass `--from`.

### Offline Restore

```bash
# Restore into a fresh OpenClaw workspace directory
arbory restore ./backup/agent.zip --target /path/to/new-workspace

# Restore over an existing non-empty OpenClaw workspace (creates a pre-restore backup first)
arbory restore ./backup/agent.zip --target /path/to/existing-workspace --force

# Print config update guidance for an existing OpenClaw agent ID
arbory restore ./backup/agent.zip --target /path/to/workspace --existing-agent main
```

To restore an OpenBot bundle back into an OpenBot Transfer archive, use `arbory import --to openbot --bundle ./backup/openbot-agent.zip --out ./restored-openbot.zip`. Then import that `.zip` in OpenBot with **Server settings > Transfer > Import into this server**.

**Quarantine guard:** If a bundle contains files with `trust_state: "quarantined"` (such as untrusted `MEMORY.md` or `USER.md`), `arbory restore` and `arbory import --to openclaw` refuse to write them unless you explicitly pass `--allow-quarantined` after reviewing their contents. `arbory import --to openbot` and `arbory import --to buzz` always leave quarantined files out and list each one in the report, even if you pass `--allow-quarantined`. Files with `trust_state: "unknown"` still come along and are named in the report.

**Names that the disk treats as one file.** `MEMORY.md` and `memory.md` are one file on a disk that ignores case (the default on macOS and Windows, and a choice on Linux), and so are one character written in two Unicode forms (`é`) and a file and a folder of the same name. Two names are also one file when a link (or a hard link) in the target leads from one to the other; this counts for the writers (restore, folder export, Buzz pack), which follow a link to its target file, and not for remote edits, which replace a file by name and treat a link between two workspace names as before. Arbory finds these names before it writes anything, on the disk that the files go to. It asks the disk itself, with a short-lived probe folder inside the target that is always removed, and only when two names look alike; it does not guess from the operating system. The probe folder is made only inside the target: a `files` folder or another link that leads out of it is not used. A disk that tells the names apart is not changed in any way.

- `arbory restore` and `arbory import --to openclaw` keep the name that OpenClaw prefers (`MEMORY.md` before `memory.md`) and write the other file under a free name (`memory-2.md`). The warning names both files and tells you to open the second one and merge it into the first by hand: OpenClaw does not read `memory-2.md` by itself. `restored_files`, the report and the next steps show the names that are on the disk. A free name never takes the name of a folder in the restore, or of a file or folder that is in the target already, also with `--force`. With `--force`, a file that is replaced under another case is backed up under its own name and named in a warning. Two names that meet in a link in the target are handled the same way, so that one file is never written twice. The `IDENTITY.md` that restore generates has its place checked before the first write, and is not generated when the restore brings an `identity.md` that this disk treats as the same file.
- `arbory export` to a folder and the Buzz Persona Pack writer do not rename anything, because the names are part of the format. They refuse before the first write, name the files, and leave nothing behind. Save the bundle as a `.zip` file (a `.zip` holds all names), or write the folder on a disk that tells upper and lower case apart; for names that meet in a link, write to a new, empty folder.
- `arbory import --to openbot` writes a `.zip`, which holds every name as it is. The report warns when two names in it could be one file when OpenBot imports it on a computer that ignores case, and when a file has the same name as a folder, also with another case.
- Remote edits (`arbory apply`, and the pull in `sync` and `daemon`) make such names a conflict: nothing is written and nothing is removed for them. The web app cannot rename a file, so each note names one thing to do on this computer, and the next pull finds no conflict once it is done:
  - The copy in Arbory holds two names that are one file here: run `arbory sync <agent> --replace-copy`. This computer's files become the newest copy; the copy that is in Arbory now stays in its history.
  - The copy in Arbory renamed a file only by case: rename the file here to the new name.
  - The copy in Arbory removed a file that is here under another case: delete the file here to accept the removal, or run `arbory sync <agent> --replace-copy` to keep it.
  - The copy in Arbory has a new file, and another file here is one with its name: rename the file here to a name that differs by more than case. Both files are then kept.
  - A file of the agreed copy was renamed here only by case: rename it back.
  - If the two copies of a file differ after that, the usual conflict message of `sync` tells how to choose.
- If the disk is full, or read-only, in the middle of a restore or a folder export, the write stops with the error of the disk (`ENOSPC`, `EROFS` or `EACCES`) and the files that were already written stay in the folder: a restore is not undone, and no probe folder is left. When the disk cannot even be asked about names that look alike (for example because the target is read-only), Arbory treats those names as one file, says that the disk could not be asked, and gives the error code.

**Hard links.** Restores, folder exports and Buzz packs replace each file by name (a temporary file in the same folder, then a rename), so a hard link to a file outside the folder is not written through: the other name keeps the old content. A symlink that stays inside the folder is still followed, and the file behind it is replaced. When `arbory restore` replaces a file that has more than one name on the disk, it prints a warning. On systems without `/proc/self/fd` (such as macOS and Windows), the folder is re-checked right before creating the temporary file and before renaming it; that leaves a very small window, and a temporary file readable only by you can stay behind if another process moves the folder during the write.

### Cross-Runtime Migration

```bash
# Import a verified bundle into another supported runtime (openclaw | openbot | buzz)
arbory import --to openbot --bundle ./backup/agent.zip --out ./migrated-openbot.zip

# One-step secret-scanned migration
arbory migrate --from openclaw --source /path/to/workspace --to buzz --out ./buzz-pack
```

A copy of an agent for another platform gets its own identity in Arbory. The original agent keeps its identity, and its history and backup do not change. If you write a copy over the folder of another agent, that folder gets the identity of the copy: accept the copy in the web app to back it up. The history of the agent that was there stays in Arbory. `arbory migrate` keeps the bundle in memory and writes no temporary copy. Earlier versions left `migrate-*.zip` files (full copies of agents) in `~/.arbory/tmp`; you can delete those files. When the target already has files (a non-empty folder, a link, or the exact `.zip` file for OpenBot), `migrate` asks in your terminal before it writes anything, and stops with exit code 1 when no terminal is available.

`arbory import --to openbot` restores a bundle that holds `openbot/agent.json` (one made with an OpenBot export) as an OpenBot Transfer archive, with memory inclusion, archived memories, one-time and webhook routines, routine keys and policies. Every other bundle becomes a Transfer archive too, with its workspace files under `imported/` and its instruction text in `workspace/AGENTS.md` (up to 32,000 characters, where most emoji count as two; whole files that do not fit stay in `imported/` and are named in `AGENTS.md`). Long memories are split at sentence ends into parts of at most 500 characters; memories that do not fit in the memory limit go whole to `workspace/imported/memory/memories-over-the-limit.md`. Any limit warning is shown before the archive is written. Import the file in OpenBot with Server settings > Transfer > "Import into this server".

Edits to the files Arbory generates from that record are not lost without notice. Restore compares `openbot/IDENTITY.md`, `openbot/INSTRUCTIONS.md` and `openbot/MEMORY.md` with what the record would generate:

- Edited instructions (up to 2000 characters), name and theme replace the recorded ones.
- A memory edit is applied only when exactly one line changed and it is the line of one memory. Added, removed or several changed lines keep the original memories.
- Every change that is not applied is listed under `Warnings` in the report, and the original is kept.

The archive also follows what the OpenBot 0.94.0 import accepts. Skills from the agent folder become skills of the agent, because OpenBot skips `.agents/skills` and `.claude/skills` inside a workspace. A `SKILL.md` without valid frontmatter is repaired, and a second skill with the same name is renamed. When a skill description is longer than 1,024 characters, the full original description is kept as the first paragraph of the skill body. The first 32 skills go in `skills` and up to 224 more go in `moreSkills` (256 in total). An older OpenBot reads only the first 32. A folder without `SKILL.md`, a skill over OpenBot's size limit, and skills after the 256th are kept in the workspace under `arbory-skills/`. A file that would land on another one there gets a number in its name, so both are kept. If a packed skill has an executable script, the report warns that OpenBot can remove the executable mark at import. Each of these adds a warning. A record that came from `openbot-import.json` names no model: choose it in OpenBot after the import.

A restore never gives an agent more access than the copy says. From the export's `preferences`, a copy keeps only the settings that limit an agent: access, Computer Use, hidden, automatic approval, Local scripts and new chats. A setting that the copy does not give, or gives with a value Arbory does not know, is restored with the strictest value, and the report says which and where to change it. That is so for a copy made by an earlier version and for a copy of the folder alone. An agent from OpenClaw or Buzz gets the same limits and stays visible. OpenBot enforces "Workspace only" on every system for Codex and Claude; for other providers only on macOS, and the report says so. A copy says outright what an export says by leaving a field out; a field that a stored copy lacks counts as unknown. A routine whose on or off state is unknown is restored off, and the report names it.

OpenBot's own skills are not copied, counted or restored. A folder is one of them only when a regular file `.openbot-managed.json` is directly inside it (`.agents/skills/<name>/` or `.claude/skills/<name>/`). `scan` and `sync` name them, and also the skills that are switched off in OpenBot, which are not copied either.

### Move an OpenClaw Agent to OpenBot in the Web App

On the page of the OpenClaw agent, find "Move to OpenBot" and choose "See what moves". If you do not see it, it is not available for you yet, there is no complete copy of the agent, or you can only view the agent.

A move makes a new agent in OpenBot from the last copy that Arbory has. Your old agent stays in OpenClaw. Arbory does not stop it, change it or delete it. You can stop after each step and continue later, on a phone or on a computer.

**Before you start.** Run `arbory sync <agent>` on the computer with OpenClaw, so that the copy is new. You need OpenBot on a computer where you can import a file.

1. **Look.** The page shows what comes along, what changes and what stays behind. Read the last group: these things you must do again by hand, or do without.
2. **Import.** Download the file. In OpenBot, open **Server settings > Transfer > Import into this server** and choose the file. Then delete the file, because it holds your agent's texts.
3. **Check.** Do this before you write to the new agent. Choose its model, and look that **Access** is **Workspace only**. Then choose the new agent in the list in Arbory, and compare the numbers. If it is not in the list, choose "I do not see it" and check by hand.
4. **Switch.** First stop the old agent with the commands on the page. Send it a message and look that it does not answer. Wait until running work is finished, or cancel it. Then tick all three boxes. Now run `arbory sync <agent>` one last time. Arbory checks if all jobs are off, and what changed after the first copy. If Arbory cannot check it, look in OpenClaw yourself. Make those changes in the new agent too. Only then switch on the jobs that you want in OpenBot.

**Good to know**

- **Scheduled jobs arrive switched off.** Two agents must not do the same job. Switch a job on in OpenBot only when it is off in OpenClaw.
- **Not every job can move.** OpenBot cannot take jobs that run a command or a script, that wait for an event, that run only under a condition, or that run every few seconds. The page names each one. After the move they run nowhere.
- **Another agent can answer.** If OpenClaw has more than one agent, a message to the old agent can go to another agent after you disconnect it.
- **Switch a channel off, do not delete it.** If you use `openclaw channels remove`, run it in a terminal and answer the question. Do not add `--delete`: that also deletes the settings of the channel.
- **Connections do not move.** Connect Telegram, mail and other services again in OpenBot.
- **Passwords, keys and chats do not move.** But a password that somebody wrote in a normal sentence can come along. Read the texts if you are not sure.
- **Files that OpenClaw calls untrusted stay behind.** These are, for example, notes that the agent wrote after it read a web page. OpenClaw does not mark every such file, and a changed copy of the text is not recognized. The page names the files that you must read yourself.
- **The new agent goes its own way.** What it learns does not go back to OpenClaw.

**Go back.** Open the page of the old agent and choose "Go back". First stop the new agent in OpenBot: its jobs, its connections and work that still runs. Tick the boxes. Then the page shows how to start the old agent again. If you switched a channel off in OpenClaw, switch it on with `openclaw config set channels.<channel>.enabled true`. Then run `openclaw channels list`. If an account is still disabled, run `openclaw config set channels.<channel>.accounts.<account>.enabled true` for that account. "Go back" deletes no agent and no copy.

**If something is missing after the import,** do not switch on jobs. Choose "Something is missing" on the page. It tells you how to import the file again.

---

## 3. Sync Daemon Setup (Linux & macOS)

### Pair Host, Scan & Accept Agents

Arbory Cloud is a separate, closed-source, optional hosted service. It requires an Arbory account. The hosted API is **`https://api.arbory.sh`**. There is no public self-hosted server. (`--server` accepts any valid `http:` or `https:` API base URL.)

```bash
# Interactive device-code login against hosted Arbory Cloud (remote edits disabled by default)
arbory login --server https://api.arbory.sh --device

# Or pair with a scoped machine token
arbory login --server https://api.arbory.sh --token "$MACHINE_TOKEN"

# Discover OpenClaw & OpenBot agents and report metadata-only inventory to the web app
# Nothing is uploaded until you accept each agent in the web app
arbory scan
arbory scan --openbot-export /path/to/openbot-transfer.zip
arbory scan --no-wait
arbory scan --wait 15

# Record an explicit agent link in $ARBORY_HOME/links.json
arbory link <agent-id-or-uid>
```

#### What `scan` and `sync` report

- `scan` lists each agent with `Will include:` (categories, file count, size, and memory and routine counts when an export gives them). For an agent that was added before, the line says `Includes:`. For a declined agent it says only `Declined. Nothing is uploaded.` For an OpenClaw agent it counts skills and files, for example `instructions, skills (2), memory files (3)`. An empty category is not listed, for either platform. An incomplete copy starts with `Partial copy:` and the reason, for example `memories and routines missing (no OpenBot export given)`. A held-back name or other single setting is named, for example `Partial copy: agent name held back as a possible secret.` A file over the size limit or a binary file makes its category partial or missing; a too large file is named with its size and the limit. For a skill with such a file, the line says that the rest of the skill is included (when nothing else of it is left out) and that you can make the file smaller. So does a git checkout or a symlink that is not followed, for example `Partial copy: 1 skill left out (it is a git checkout): notes`. A git checkout in the agent folder is also left out of the OpenBot export; a symlink that only points to content Arbory copies anyway, such as `CLAUDE.md` to `AGENTS.md`, does not. Files you exclude with `.arboryignore` make their category partial, for example `skills partial: 1 file excluded by you (.arboryignore)`. Other policy exclusions do not change coverage.
- It asks you to accept or decline only when an agent waits for a decision. An agent you added before ends with `Unchanged` or `Updated`.
- Files and export items with possible secrets are not uploaded; the rest is. In an export, only the one field, memory or routine that holds it is held back: a name, title, description or other setting is replaced with a neutral value (a held-back name becomes a label such as `OpenBot agent 1a2b3c4d`), and all other memories and routines are uploaded. Only the category of the held-back content is partial, and restoring the copy into OpenBot warns about each held-back field. Each one is named as you find it: a path, `memory 1 of 4`, `memory 4 of 4 (archived)`, `routine "Daily Digest"`, `agent name` or `agent setting "notes"` (a number replaces a name that is itself the secret). The last lines for that agent are `Added, N items held back: <name>` (or `files`, and `Updated,` / `Unchanged,`) with the names. To add an item of an export, change it in OpenBot and export again. To leave a folder file out on purpose, put its path on its own line in `<agent workspace>/.arboryignore`, for example `MEMORY.md`. The same rule also covers that agent's skills and workspace files in an OpenBot export, so name them by their workspace path, for example `.agents/skills/notes/private.md`. A name with a backslash can be written as it is. Memories, routines and settings in an export are not files and cannot be excluded this way. An agent that is only in an export has no folder and so no `.arboryignore`.
- After an upload, the last line says what the copy holds, for example `Included: instructions, 2 skills, 3 of 4 memories, 3 routines`.
- When the remembered export file is deleted, each run says `The OpenBot export file is gone. Arbory uses the last copy.` once. That second sentence is printed only when this computer has a last copy that was made with an export; otherwise the line says `Export again from OpenBot to get its names, memories and routines.`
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

#### Exporting OpenBot Names, Memories & Routines

Arbory never reads OpenBot's database, and of its app data only the two files of the optional connection below. To include real agent names, memories, archived memories, and routines (recurring, one-time, and webhook):

1. Open **OpenBot > Server settings > Transfer > Export from this server**.
2. Select the agents you want to include.
3. Leave **Workspace files** and **Chat history** off (Arbory reads allowlisted instructions and skills from the local OpenBot folder and excludes `.secrets/` and other workspace files by design).
   Folders and export ZIP entries follow one exclusion list, matched without regard to case and applied before a file is read or decompressed: `.secrets`, `.env*`, private key files, nested Git repositories (the whole subtree), `.git`, `node_modules`, `tmp`, `browser-screenshots`, caches, every `*.bak*` name, `*~`, and archives. `scripts/` helpers inside a skill are kept; other `scripts/` directories are excluded. A skill whose own folder is named `tmp` or `cache` is kept.
4. Run `arbory scan --openbot-export /path/to/openbot-transfer.zip`. After a successful scan, Arbory stores the path in `$ARBORY_HOME/config.json` and reuses it on subsequent `scan`, `sync`, `discover`, and `daemon` runs until replaced with a newer `--openbot-export <zip>`.
5. Legacy keys (such as `agent-1`) or export entries without a matching `~/OpenBot/Agents/agent-<uuid>/` folder are listed separately (`sources: ["openbot_export"]`) and never merged by display name.

#### Optional: new memories without a new export

**Not on Windows yet.** This version has no connection to OpenBot on Windows. On Windows, Arbory opens no socket and sends nothing. Every run says `OpenBot connection: not available on Windows yet. To get the memories of OpenBot there, use the OpenBot Transfer export (Server settings > Transfer > Export from this server).` once. This is not an error, and the last memories are kept and nothing counts as deleted. If a key file is there, the secret filter still learns its key. The rest of this section is for Linux and macOS. Arbory itself is documented here for Linux and macOS only (see the daemon setup in section 3); nothing here claims that Arbory is supported or tested on Windows.

The export holds the memories of the day you made it. A connection to OpenBot lets Arbory read the **active memories** again at each `scan` and `sync`, and every 10 minutes in the daemon. Names, routines, archived memories and settings still come from the export, and instructions and skills from the agent folders.

Set it up once, in OpenBot:

1. Open **Server settings > MCP access > New connection**.
2. Enter the name `arbory`, exactly.
3. Open **More options**. Clear **Send tasks and read replies** and **Stop, close and reopen tasks**, and tick **Memory** only.
4. Click **Create**. You do not copy anything.

The connection covers the agents that are selected in that window. An agent that you add later needs access of its own.

**What the key can do.** A connection with the Memory permission can read, add, edit and delete memories of the agents it covers. Arbory only reads: the only requests it can make are the MCP greeting, the list of tools and `list_memories`. It reads the key from OpenBot's folder each time and does not store it, print it or send it anywhere else; the secret filter holds back any file that contains it. Every program that runs as your user can read that key file.

**To revoke it:** in OpenBot, **Server settings > MCP access**, then **Revoke** beside `arbory`. To skip it without revoking, add `--no-openbot-connection` to `discover`, `scan`, `sync`, `daemon` or `daemon-config`.

`discover` and `scan` print one line that says whether the connection works: connected, not set up, OpenBot not running, the key revoked, or disconnected with a reason. When it does not work, the last memories are kept.

What the live list changes:

- A new memory is added. It has no essential or searchable state until a new export; OpenBot chooses one when it imports a copy, and a restore makes such memories searchable when the essential ones fill OpenBot's limit.
- OpenBot hides email addresses and secrets in the list (`[redacted]`, `[redacted-email]`, `[redacted-unscanned]`). The exact text that Arbory already has is kept. A new memory with such a mark is kept as it is shown and counted as *hidden by OpenBot*; export again to get its full text. A change of the hidden part alone cannot be seen, and neither can the removal of one of several memories that look the same when their hidden parts are masked.
- A memory that is no longer listed was edited, archived or deleted; the list does not say which. Its text is kept as an **archived** memory. To remove it from the copy, export again.
- A newer export replaces the memories as a whole, and then the live list is applied again.
- An agent that the connection does not cover, or that is hidden or deleted, keeps its last memories.
- After the first upload you can delete the export file: the next passes keep what it gave. An agent without an export gets its live memories too, and its copy says that the name, routines and archived memories are missing.

Arbory looks for the connection in `$OPENBOT_MCP_DIR`, else in the `mcp` folder of OpenBot's profile (`~/Library/Application Support/OpenBot` on macOS, `$XDG_CONFIG_HOME/OpenBot` or `~/.config/OpenBot` on Linux). It reads `port` and `clients/arbory` there and no other file, and calls only `http://127.0.0.1:<port>/mcp`.

**The port is checked before the key is sent.** While OpenBot is closed, a program of another user on this computer can listen on OpenBot's port. For this reason Arbory opens the connection to `127.0.0.1:<port>` first and sends nothing on it. It then finds which user runs the program at the other end of that same connection. Only if this is the user that runs Arbory does it send the request, with the key, on that same connection. It does this again for each new connection, also when another program takes the port in the middle of a run. A connection that OpenBot has not accepted yet is looked at again a few times in about a second; it is never trusted. The check uses what the system offers, with no shell:

- Linux: `/proc/net/tcp` and `/proc/net/tcp6`.
- macOS: `/usr/sbin/lsof`, with fixed arguments, a time limit and an output limit. Without administrator rights, `lsof` can show only your own processes, so an empty answer counts as "not checked", never as "nobody else".
- Any other system has no lookup, so nothing is sent there. (On Windows the connection is not made at all.)

If the other program belongs to another user, or if Arbory cannot find out who it is, Arbory sends nothing. The line about the connection says `disconnected`, with the reason `another program uses OpenBot's port` or `Arbory could not check which program uses OpenBot's port`. The last memories are kept, and nothing counts as deleted. If root runs Arbory, only a program of root counts as the same user. There is no setting that turns the check off. A program that runs as your own user is not stopped by it: such a program can read the key file anyway.

Only the Linux check was run on a real system (with a listener of another user). The macOS check follows the output that `lsof` is documented to give and is tested with made-up outputs. It has not been run on a real macOS system. Where a check does not work, the connection stays off and Arbory falls back to the export.

**A key file that is refused.** Arbory refuses a key file that other users can read, that belongs to another user, that is a link, that is larger than 64 KiB, or that holds anything but one key. It does not connect then. Arbory reads at most the first 64 KiB of the file without following a link. Each string in that part that can be a real key (43 characters of base64url, at least 16 of them different, which a real key has with a chance above 99.9999999999%) is kept on the list of secrets that are held back from uploads, so a note that contains it is not uploaded. A string such as a line of hyphens is not kept, so it does not hold back normal notes. A key past the first 64 KiB is not known. The key of a key file that can be used is always kept.

**A connection that fails during a run.** `scan`, `sync` and `daemon` say so, once, when the connection worked at the start of the run and fails later (for example `OpenBot connection: failed during this run, because OpenBot answered with status 500. The last memories are kept.`, or the same for a revoked key, an OpenBot that stopped, or a time limit). They keep the last memories and delete nothing.

### Preview, One-Shot Sync or Foreground Daemon

```bash
# Preview what sync would upload and what the secret scanner holds back (offline, no login required)
arbory sync <agent-id-or-uid> --dry-run
arbory sync <agent-id-or-uid> --dry-run --json

# Single reconciliation pass via sync (OpenClaw and OpenBot agents; waits for approval if pending)
arbory sync <agent-id-or-uid>
arbory sync <agent-id-or-uid> --no-wait

# Foreground filesystem watcher + periodic sync (add --once for a single deterministic pass)
# Scans on startup and every 10 minutes; syncs accepted agents only; watches allowlisted OpenBot paths only
arbory daemon --interval-ms 30000 --debounce-ms 500
```

### Generate Service Definitions (`systemd` / `launchd`)

```bash
# Linux systemd user unit
mkdir -p ~/.config/systemd/user
arbory daemon-config --platform linux --scope user > ~/.config/systemd/user/arbory-daemon.service
systemctl --user daemon-reload
systemctl --user enable --now arbory-daemon.service

# Linux systemd system unit (specify service user)
arbory daemon-config --platform linux --scope system --user agentops \
  | sudo tee /etc/systemd/system/arbory-daemon.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now arbory-daemon.service

# macOS launchd plist
mkdir -p ~/Library/LaunchAgents
arbory daemon-config --platform macos > ~/Library/LaunchAgents/sh.arbory.daemon.plist
launchctl load -w ~/Library/LaunchAgents/sh.arbory.daemon.plist
```

*(Pass `--bin-path /abs/path/to/bin` and `--arbory-home /path/to/state` if your service manager does not inherit your interactive `PATH` or `HOME`.)*

---

## 4. Conflict Resolution & Remote Approval

- **Remote edits off by default:** `arbory login` leaves remote edits off on this host. Pairing again with a different server or machine token removes all `allowed: true` entries from `$ARBORY_HOME/edit-permissions.json` and keeps `allowed: false` entries.
- **Allow or stop edits for one agent:** Use `arbory allow-edits <agent>` to allow automatic safe Markdown edits and accepted notes for one OpenClaw agent, or `arbory allow-edits <agent> --off` to stop them (mode `0600` in `$ARBORY_HOME/edit-permissions.json`). The daemon re-reads this file on each pass, so no restart is needed.
- **Which rule decides:** For OpenClaw agents, an entry in `edit-permissions.json` always wins over the host switch, `$ARBORY_HOME/links.json`, and `--allow-remote-edits` on a run. An `allowed: true` entry counts only for the pairing for which it was given, while an `off` entry closes the agent for every pairing. An explicit `off` entry or an unreadable `edit-permissions.json` also blocks `arbory apply <agent> --yes` (preview stays available); backups continue. With no entry for an agent, the host setting (`--allow-remote-edits` on `login`, `sync`, or `daemon`) and any `links.json` entry (`remote_edits_allowed`) decide, and `arbory apply --yes` stays allowed.
- **Accepted notes:** A new note (`memory/YYYY-MM-DD-note-<8 lowercase hex>.md`, valid calendar date, 1 byte to 5 KiB, valid UTF-8, no secrets, not ignored by `.arboryignore`, `memory` absent or a real folder) is written without replacing any existing file or link only when a person accepted it and the API confirms its agent, path, SHA-256 digest, and the fresh random `request` value sent with the query (`?request=<32 hex>`). Known note paths are stored as empty marker files in `$ARBORY_HOME/known-notes/<agent_uid>/` (folders `0700`, files `0600`) and mirrored into `sync-state.json` so deleted notes never return automatically even if `sync-state.json` is lost or two sync passes run at once; if `known-notes/` is unreadable, automatic note actions stop while backups continue. An undone note is removed only when its moved content still matches the agreed digest; if changed at the same moment, your text is kept (at its original name, or as `<stem>-kept-<8 hex><ext>` if the original name was taken again).
- **OpenBot Stage A is read-only:** `arbory apply`, `arbory allow-edits`, and `--allow-remote-edits` are refused for OpenBot agents until Stage B (`"Applying web edits back to OpenBot is not supported yet (stage B). Your OpenBot files were not changed."`). Of OpenBot's app data, only the two files of the optional `arbory` connection are read.
- **Acceptance enforcement:** Pending agents cannot upload blobs or commit snapshots (`GET /api/v1/machine/decisions` is checked immediately before each blob upload and each snapshot commit, and the upload stops if the agent is no longer accepted); declined agents refuse to sync with exit code 1 until changed in the web app.
- **Refused downloaded bundles:** Before previewing or applying a remote snapshot, Arbory checks its manifest, blob digests, and `agent_uid`, and refuses any invalid or mismatched bundle with nothing applied. Retry; if it continues, check the server address and pairing, or report it. If Arbory has this identity for an agent on another platform (for example, a copy made with an earlier version that shared one identity), sync stops with a conflict and uploads nothing. If this agent is a copy, make the copy again with `arbory migrate` into an empty folder so it gets its own identity. Only if this agent is the one that must go on with this history, run `arbory sync <runtime>:<runtime_agent_id> --replace-copy`; it adds a version on top of the other agent's versions and deletes nothing.
- **Sync conflicts:** If a remote snapshot advances while the local workspace also has unpushed local modifications, `arbory sync <agent>` uploads nothing and says why, which files differ, and the two choices. Compare both versions first, and make each web edit that you want to keep on this machine too. Then run `arbory sync <agent> --replace-copy` to use this machine's version; resolving a conflict writes nothing to the workspace.
- **Preview & apply remote changes (including executable scripts):**

```bash
# Dry-run preview of pending auto-sync files, executable scripts, and conflicts
arbory apply <agent-id-or-uid>

# Explicitly approve and write pending files/scripts (saves a pre-write local backup snapshot)
arbory apply <agent-id-or-uid> --yes
```

---

## 5. Emergency Hard-Purge Runbook

If sensitive data or a credential was accidentally committed to a snapshot:

1. **Purge local snapshots & unreferenced blobs:**

   ```bash
   # Purge a specific snapshot
   arbory purge <agent-uid> --snapshot <snapshot-id>

   # Or purge all snapshots for an agent UID
   arbory purge <agent-uid>
   ```

2. **Purge Cloud snapshots:**
   - A workspace owner must purge the affected snapshot or agent in Arbory Cloud.
3. **Purge downstream copies:** Remove any exported `.zip` archives or off-site backups containing the affected snapshot.
4. **Rotate exposed credentials immediately:** Treat any secret that touched disk or a snapshot as compromised—rotate provider API keys, OAuth sessions, MCP server tokens, channel tokens, and Nostr keypairs immediately.
