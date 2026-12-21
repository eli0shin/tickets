---
status: accepted
---

# Sync a Git-backed Workspace on every invocation

Tickets keeps a Workspace in sync through Git when the user has put the Workspace in a Git repository with a remote. Creating that repository, adding a remote or choosing one is the user's job. The CLI never does it. A Workspace that isn't in a Git repository behaves exactly as it did before. A Project's `Git-Repo` metadata only associates a project directory with its Workspace Project ([ADR-0005](./0005-git-project-discovery.md)) and has nothing to do with sync.

## When the CLI syncs

The CLI syncs the Workspace directory an invocation operates on, which is either the default Workspace or the path given with `--workspace`. It syncs only when both of these hold:

1. the directory is inside a Git work tree; and
2. the current branch has an upstream, i.e. `branch.<name>.remote` and `branch.<name>.merge` are set. During a stopped rebase, "the current branch" means the branch being rebased.

Otherwise sync is off, and no message is printed.

Every invocation that reads or writes the Workspace syncs. That includes `project list`, `project create`, project-selected reads and mutations, qualified references such as `platform/001-x` used from an Embedded Project, `lint` and `ui`. The following invocations don't sync:

- invocations that touch only an Embedded Project, including Embedded commands that validate qualified references against the Workspace;
- invocations that touch no tracker: `init`, `update`, `skill install`, `--help` and `--version`.

Sync starts the first time an invocation opens the Workspace, not when Commander parses the command. Embedded selection is therefore decided exactly as it is today.

## Shape of an invocation

1. **Begin.** Commit any uncommitted changes under the Workspace directory with the message `tickets: commit Workspace edits`. Then fetch, and if the upstream has commits the branch lacks, rebase onto `@{upstream}` with `rebase.autoStash` disabled.
2. **Run the command.**
3. **Finish.** Commit any changes under the Workspace directory with a message naming the command and its operands, such as `tickets move 001-first done`. If the branch is ahead of its upstream, push `HEAD` to the upstream's remote and ref.

Only paths inside the Workspace directory are staged and committed (`git add --all -- .` and `git commit -- .`, run from the Workspace directory). Index entries and files elsewhere in the repository are left alone, even when the Workspace is a subdirectory of a larger repository.

Git doesn't track empty directories, but an empty status directory is part of the Workspace contract ([ADR-0001](./0001-filesystem-data-contract.md)). For example, `project create` makes an empty default status, and moving a status's last ticket away leaves it empty. So before staging, sync writes an empty `.gitkeep` into every empty status directory of every Workspace Project. The tracker and lint already ignore hidden entries. The file stays after tickets are added, and a Workspace that doesn't sync never gets one. Hand edits, such as ticket bodies an agent changed directly, are committed by the next invocation that syncs.

`ui` runs Begin before it starts its server and Finish once the server is listening. It doesn't pull again while it runs.

## Failures never fail the command

No failed sync step changes the command's output or exit status. The CLI prints one line on stderr, `Warning: <what failed> the Workspace at <path>: <first line of Git's error>`, and the next invocation tries again. Conflicts are never resolved automatically.

| Failure                                                                                           | Effect                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fetch fails or times out (offline, unreachable remote)                                            | The command runs and its changes are committed locally. The push is skipped.                                                                                                                                                       |
| Rebase conflicts                                                                                  | The rebase is aborted, so local commits are kept and the tree is clean. The command runs and its changes are committed locally. The push is skipped. Each invocation warns until someone integrates the upstream by hand. |
| Rebase refused (e.g. uncommitted changes elsewhere in the repository)                             | Same as a failed fetch.                                                                                                                                                                                                            |
| Commit fails (missing identity, a concurrent `index.lock`, an unwritable `.gitkeep`)                                        | All later steps of this invocation are skipped.                                                                                                                                                                                    |
| Push rejected or times out                                                                        | Local commits stay; the next invocation rebases and pushes them.                                                                                                                                                                   |
| A rebase, merge, cherry-pick or revert is already in progress in the repository | Nothing is touched and the warning names the operation.                                                                                                                                                        |

Fetch and push time out after 30 seconds. Git runs with `GIT_TERMINAL_PROMPT=0` so that a credential prompt never blocks a command. Variables that redirect Git to another repository (`GIT_DIR`, `GIT_INDEX_FILE` and similar) are ignored, as they are for project discovery.

## Consequences

- One private repository can carry a person's Workspace across machines. When two machines both changed the same ticket, someone must merge by hand; Tickets reports the conflict on every invocation until it is resolved.
- Concurrent invocations on one machine may race for Git's locks. The loser warns and leaves its changes for the next invocation to commit.
- Tests that exercise sync use temporary repositories and bare remotes only, and isolate `HOME` and global Git configuration.
