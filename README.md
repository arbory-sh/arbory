# Arbory Core

Arbory Core is open-source tooling to back up, verify, restore, and migrate AI agents. It includes the `arbory` CLI, a local sync daemon, a content-addressed snapshot store, the portable bundle format, a secret scanner, and runtime adapters.

Arbory Core is for people who already run OpenClaw or OpenBot agents. Buzz is supported for offline import and export.

Supported systems: Linux and macOS. Windows is not supported or tested.

## What works offline

Discovery, inspection, local snapshots, export, verification, restore, and migration work offline. They need no Arbory account and no network connection.

An OpenBot export adds agent names, memories, and routines. An optional OpenBot MCP connection named `arbory`, with the Memory permission only, lets Arbory read new active memories later. See [Install & Recovery](docs/INSTALL_AND_RECOVERY.md#optional-new-memories-without-a-new-export).

## Quick start

Prerequisites: Node.js `^22.13.0 || >=23.4.0` (tested with Node.js 22.23.5). The OpenClaw adapter uses `node:sqlite`, which needs no startup flag from Node.js 22.13.0 on the 22.x line and from 23.4.0 on later lines.

```bash
npm install -g @arbory/cli
arbory --version
arbory --help
```

### Install from source

Requires pnpm (tested with 12.26.0):

```bash
git clone https://github.com/arbory-sh/arbory.git
cd arbory
pnpm install --frozen-lockfile
pnpm pack:cli
npm install -g ./packages/cli/release/arbory-cli-0.1.2.tgz
```

`pnpm pack:cli` bundles directly from source, so you do not need to run `pnpm build` first.

Run an offline backup, check, and restore:

```bash
arbory discover
arbory snapshot <agent-id-or-uid> -m "Before upgrade"
arbory export <agent-id-or-uid> --out ./agent-backup.zip
arbory verify ./agent-backup.zip
arbory restore ./agent-backup.zip --target /path/to/new-workspace
```

Keep the exported `.zip` file off the machine. A snapshot in `~/.arbory` alone is lost if the computer fails.

For an OpenBot agent, export with `--from openbot --source /path/to/openbot-transfer.zip --agent <agent-key> --out ./openbot-backup.zip`. See [Install & Recovery](docs/INSTALL_AND_RECOVERY.md) for the full offline restore walkthrough and OpenBot steps.

## Optional hosted service

Arbory Cloud is a separate, closed-source, optional hosted service for synchronization and a web UI. Its API is at `https://api.arbory.sh`. It requires an Arbory account. There is no public self-hosted server.

Core never depends on Cloud.

## Development

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
pnpm cli -- --help
```

Packages live under `packages/`.

## Documentation

- [Install & Recovery](docs/INSTALL_AND_RECOVERY.md)
- [CLI Reference](packages/cli/README.md)
- [Contributing](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Releasing `@arbory/cli`](docs/RELEASING_CLI.md)
- [Bundle Specification](packages/core/spec/arbory-bundle-v0.1.md)

## Landing page

Open [site/index.html](site/index.html) in a browser. It needs no build step. Use `site/` as the web root to keep repository documents private.

## License

Apache-2.0. See [LICENSE](LICENSE). That licence does not cover some third-party material; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
