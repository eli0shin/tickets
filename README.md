# Tickets

Tickets is a personal, local filesystem tracker for organizing planned work across projects.

Assignees are human or agent names stored exactly as entered. Names such as `Pi` and `Eli Oshinsky` are valid and can be matched exactly with `tickets search --assigned-to`.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/eli0shin/tickets/main/install.sh | bash
```

The installer supports x64 and arm64 Linux and macOS systems. It installs only the
`tickets` binary to `~/.local/bin`; run `tickets skill install` separately to install
the bundled agent skill.

## Commands

Run `tickets --help` for the complete command grammar.

| Command                                                              | Description                                 |
| -------------------------------------------------------------------- | ------------------------------------------- |
| `tickets init`                                                       | Create an Embedded Project in `.tickets/`   |
| `tickets project ...`                                                | Create and list Workspace Projects          |
| `tickets status ...`                                                 | Create and list statuses                    |
| `tickets create`, `show`, `list`, `search`, `rename`, `move`, `done` | Manage tickets                              |
| `tickets ui`                                                         | Open the local browser board                |
| `tickets lint`                                                       | Validate the selected project               |
| `tickets skill install`                                              | Install the bundled agent skill             |
| `tickets update`                                                     | Update Tickets to the latest native release |

`tickets update` prints the current version, checks the latest GitHub release, and replaces the running executable when a newer release is available. It supports Linux and macOS on x64 and arm64.

Tickets also checks for updates in a detached background worker. By default it silently installs an available stable release. Under ordinary operation, each completed check starts a 24-hour cooldown before the next check. Configure this in `~/.config/tickets/config.json` (or `$XDG_CONFIG_HOME/tickets/config.json`):

```json
{
  "config": {
    "updateBehavior": "notify",
    "updateCheckIntervalHours": 12
  }
}
```

`updateBehavior` can be `auto` (silently install), `notify` (print an availability message after commands), or `off` (disable checks). The interval defaults to 24 hours. Update check state is stored in `$XDG_STATE_HOME/tickets-update-state` when set, otherwise `~/.tickets-update-state`.

## Browser board

Run `tickets ui` to start a loopback-only server and open your default browser.
Press Ctrl+C to stop it. Use `tickets ui --no-open` to open the printed URL yourself,
or `tickets ui --port 4178` to choose a port (the default picks a free port).

The dark Kanban board reads the same files as the CLI. It shows a column for every
status directory; click a card for its complete Markdown body and metadata. Titles
use the first Markdown H1, falling back to the ticket filename's description.
The board refreshes from disk every few seconds while the tab is visible.

**Unblocked** is enabled initially. Turn it off to show all tickets, or select a
**Blocked by** reference. These filters use `tickets search` semantics, including
literal IDs, cross-project blockers, and excluding `done` from dependency queries.
Tags and text search can narrow the results further. Assignees appear on cards,
not as filters.

The project picker always includes global Workspace Projects. When launched inside
an Embedded Project, it also includes the nearest ancestor `.tickets/` and selects
it initially. Otherwise a Git-origin match selects the initial global project, or
the first global project is used. `--workspace` and `--project` override automatic
selection as with other commands. Embedded projects elsewhere are not scanned.

The initial UI supports viewing only; use the CLI or an editor to change tickets.

## Ticket descriptions

Create and rename tickets with ordinary human-readable text:

```bash
tickets create "fix incorrect Assigned-To error"
tickets rename 001-old-name "Clarify café behavior"
```

Descriptions are normalized deterministically to lowercase kebab-case for the
filename, such as `fix-incorrect-assigned-to-error` and `clarify-cafe-behavior`.
Whitespace, punctuation, and repeated separators become a single hyphen; leading
and trailing separators are removed; and Unicode is compatibility-decomposed with
combining marks removed. Input is rejected when no ASCII letters or digits remain.
Existing lowercase kebab-case descriptions are preserved exactly.

`tickets show <selector>` prints the resolved ticket's absolute path on the first
line, followed by the complete ticket document. A selector can be a full ticket
reference or a literal ticket ID such as `064` or `proxmox-config/064`. Literal ID
selectors work anywhere the CLI accepts a ticket reference. They have no minimum
length, but they do not ignore padding: `64` does not match `064-description`.
`tickets list` lists the selected project's default status; pass a status to list
another lifecycle stage.

## Syncing the Workspace through Git

Tickets can keep the Workspace (`~/.local/state/tickets`, or the directory given
with `--workspace`) in sync across machines through Git. You set up the
repository and its remote; Tickets never creates or configures them.

```bash
cd ~/.local/state/tickets
git init -b main
git add --all
git commit -m "Start the Tickets Workspace"
git remote add origin git@example.com:you/tickets-workspace.git
git push --set-upstream origin main
```

On other machines, clone the repository to `~/.local/state/tickets`.

Once the Workspace's current branch has an upstream, every command that reads or
writes the Workspace begins by committing uncommitted changes under the Workspace
directory (hand edits included) and pulling with rebase. It finishes by committing
the command's changes and pushing whenever the branch is ahead of its upstream.
Only files inside the Workspace directory are committed. Git doesn't track empty
directories, so before committing Tickets adds a hidden `.gitkeep` to each empty status
directory. Tickets ignores these files. Commands that touch only
an Embedded Project don't sync, and neither do `init`, `update` and `skill install`.

A sync failure never fails the command. When the remote is unreachable, a push is
rejected or a pull conflicts, Tickets aborts the rebase and keeps your local
commits. It prints one `Warning:` line on stderr and retries on the next command.
Resolve conflicts by hand with Git. See
[ADR-0009](docs/adr/0009-git-backed-workspace-sync.md) for the full contract.

## Embedded Projects

Run `tickets init` in a directory to create a self-contained `.tickets/` Project
beside the work it tracks. Add `--default-status <status>` to replace the default
`todo` status. The directory is ordinary repository content; Tickets does not
modify Git configuration or ignore files.

From nested directories, Tickets uses the nearest ancestor `.tickets/`. Explicit
`--workspace` or `--project` options take precedence; otherwise Embedded Project
discovery happens before Git-origin discovery. The Embedded Project name is the
normalized name of its parent directory. Without an explicit workspace,
`tickets project list` shows the active Embedded Project first, followed by
Workspace Projects.

Embedded tickets always use unqualified references such as `001-review-notes`.
Qualified references such as `platform/042-design` target Workspace Projects,
but automatic rename and completion cleanup does not cross between the Embedded
Project and Workspace.

## Development

```bash
bun install
bun run dev -- --help
bun run build
bun run format
bun run lint
bun run typecheck
bun run test
```
