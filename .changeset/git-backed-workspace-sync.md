---
'tickets': minor
---

Sync a Git-backed Workspace on every invocation. When the Workspace directory is in a Git repository whose branch has an upstream, each command that reads or writes it begins by committing uncommitted Workspace changes and pulling with rebase. Each such command finishes by committing its changes and pushing anything unpushed. A sync failure prints one warning and never fails the command. A Workspace outside Git behaves as before.
