# notion-to-obsidian

日本語はこちら: [README_jp.md](README_jp.md)

A CLI that mirrors pages under specified Notion roots into a managed directory in your Obsidian Vault as Markdown. It reflects hierarchy, internal links, assets, Data Sources, renames, moves, and deletions.

## Features

- **Notion is the single source of truth.** Sync is one-way from Notion to Obsidian, and nothing is ever written to Notion.
- Only files under `obsidian.managed_path` that are confirmed as managed by both the management marker and the state DB are modified.
- Renames and moves become MOVE; deletions are moved to `.trash` and never permanently removed.
- Unsupported blocks are not dropped; they are preserved as placeholders and sidecar JSON.

Treat the Obsidian side as read-only. Edits to managed Markdown will be overwritten by the next sync.

## Requirements

- Node.js 22 or later, npm
- macOS or Linux (on Windows, asset download stops with a safety error)
- An existing Obsidian Vault
- A Notion Internal Integration with read-only capability
- On macOS, Xcode Command Line Tools if `better-sqlite3` needs to be built (`xcode-select --install`)

After changing the Node.js version, run `npm rebuild better-sqlite3`.

## Setup

```sh
git clone https://github.com/YoshitsuguFujii/notion-to-obsidian.git
cd notion-to-obsidian
npm install
npm run build
cp .env.example .env && chmod 600 .env
cp config.example.yaml config.yaml
```

### Prepare Notion

1. Create an Internal Integration with read-only capability.
2. Add the Integration to each root page via Connections.
3. Get the page ID from each root page URL.

### Configure

Set the token in `.env`. The token is read only from this environment variable, never from the config.

```dotenv
NOTION_TOKEN=<your-integration-token>
```

Set at least the following in `config.yaml`. See [config.example.yaml](config.example.yaml) for all options.

- `notion.roots[].page_id`: page ID of the root. Roots must not overlap
- `notion.roots[].local_name`: local name of the root
- `obsidian.vault_path`: path to the Vault
- `obsidian.managed_path`: dedicated directory inside the Vault (the Vault root is not allowed)

## Usage

On the first run, go through `doctor` → `plan` → `sync --dry-run` → `sync`.

```sh
node --env-file=.env dist/cli/index.js doctor --config config.yaml
node --env-file=.env dist/cli/index.js plan --config config.yaml
node --env-file=.env dist/cli/index.js sync --config config.yaml --dry-run
node --env-file=.env dist/cli/index.js sync --config config.yaml
```

| Command          | Description                                                  |
| ---------------- | ------------------------------------------------------------ |
| `doctor`         | Checks config, token, Vault, permissions, and Notion access  |
| `plan`           | Shows planned actions (CREATE / UPDATE / MOVE / TRASH, etc.) |
| `sync --dry-run` | Runs the sync flow without changing anything                 |
| `sync`           | Syncs                                                        |
| `status`         | Shows the latest sync result and counts                      |
| `verify`         | Checks the state DB, management markers, and files on disk   |

Sync time grows with the number of pages (tens of seconds per page). Progress is logged to stderr; do not interrupt while the log is advancing.

### Sync options

```text
--dry-run                 make no persistent changes
--full                    regenerate all pages
--page-id <id>            sync a single page
--root <id>               sync a single root
--verbose                 enable debug logging
--strict                  exit non-zero on warnings or partial failures
--allow-large-trash       disable the large-trash safety limits
-c, --config <path>       config path (default: config.yaml)
--json                    output JSON
```

## Sync behavior

- **Renames and moves**: pages are tracked by page ID and moved to the new path. Name collisions get a short page ID suffix.
- **Deletions**: pages missing for `deletion_grace_runs` consecutive complete censuses are moved to `<managed>/.trash/YYYY-MM-DD/`. API failures and `--page-id` runs never trigger this.
- **Assets**: images and files are saved to `<managed>/_assets/<page-id>/` and links are rewritten to local paths. External URLs are not downloaded by default.
- **Data Sources**: converted to `_index.md` plus row pages, with properties in frontmatter.
- **Unsupported blocks**: preserved with placeholders, sidecar JSON, and warnings.

`_assets/` and `_unsupported/` are reserved for this tool. Do not put files there manually.

For detailed behavior, known limitations, and migration from older versions, see [docs/operations.md](docs/operations.md) (Japanese).

### Restoring from `.trash`

1. Stop scheduled runs and back up the Vault and the state DB.
2. Restore the page in Notion and bring it back under a root readable by the Integration.
3. Confirm with `plan` and `sync --dry-run` that it returns from `.trash` to its original path.
4. Sync and check with `verify`.

Do not move files out of `.trash` directly; it breaks consistency with the state DB.

## Troubleshooting

- **`root_read_permission` fails in doctor**: the Integration has not been added to the root page's Connections. Notion returns 404 (`object_not_found`) for pages that are not shared.
- **Exits with code 5**: another sync is running. A lock left by a forced termination is removed automatically on the next sync.
- **Images are not updated**: local assets are not re-downloaded. Delete the file from `_assets/` and sync again.
- **Sync stops after a forced termination**: see the crash recovery section in [docs/operations.md](docs/operations.md#強制終了後の復旧).

## Backup

Before the first sync and before changing config, stop sync and back up the following at the same point in time:

- The Obsidian Vault (including the managed directory and `.trash`)
- The state DB (and its `-wal` / `-shm` files if present)
- `config.yaml`

Keeping the Vault in Git lets you review sync results with `git diff`. In that case, keep the state DB outside the Vault or ignore it.

## macOS launchd

Replace the placeholders in [examples/launchd/com.example.notion-to-obsidian.plist](examples/launchd/com.example.notion-to-obsidian.plist) with absolute paths (it syncs every 30 minutes). Do not put the token in the plist; load `.env` with `--env-file`.

```sh
cp examples/launchd/com.example.notion-to-obsidian.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.notion-to-obsidian.plist
```

To stop it, run `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.example.notion-to-obsidian.plist`.

## Exit codes

| Code | Meaning                                         |
| ---: | ----------------------------------------------- |
|    0 | Success                                         |
|    1 | Config, authentication, or other fatal error    |
|    2 | Partial failure including warnings (`--strict`) |
|    3 | Apply aborted by safety checks                  |
|    4 | `verify` found inconsistencies                  |
|    5 | Failed to acquire the concurrency lock          |

## Security

See [SECURITY.md](SECURITY.md) for handling of the token, managed path, and external assets.

## License

[Apache License 2.0](LICENSE)

Copyright 2026 Yoshitsugu Fujii
