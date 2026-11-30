# jj-vscode

Source control for [Jujutsu (jj)](https://jj-vcs.dev) in VS Code, using only stable VS Code APIs.

Status: **Phase 1 scaffold.** Requires jj ≥ 0.44 on `PATH` (or set `jj.path`).

## What works

- **Source Control view**: groups for *Conflicts*, *Working Copy (@)* and *Parent (@-)*.
  The input box edits @'s description (Ctrl+Enter = `jj describe`); title bar has
  Commit (`jj commit`), New (`jj new`), Undo, Redo, Refresh.
- Per-file: open diff, discard (`jj restore --changes-in`), move to parent / back
  (`jj squash --from/--into`, always non-interactive: `--keep-emptied --use-destination-message`).
- Quick diff gutters and diff editors via a read-only `jj:` file system (`jj file show`).
- Explorer decorations (M/A/D/R/C/!).
- **jj Operations view**: the op log, with undo/redo state; per-op "Undo this operation"
  (`jj op revert`), "Restore to here" (`jj op restore`), and click to `jj op show`.
- **Undo / Redo** (Ctrl+Z / Ctrl+Shift+Z in the SCM and Operations views). These keep
  working-copy edits made since the action; see `src/undoStack.ts` for why this is not
  `jj undo`.
- Colocated jj+git repos: offers to disable the built-in Git extension for the workspace.

## Develop

```sh
npm install
npm run compile        # typecheck + bundle to dist/
npm run test:backend   # runs the jj backend against real temp repos (no VS Code needed)
```

Press F5 in VS Code ("Run Extension") to launch an Extension Development Host.

## Layout

| File | Role | Upstream origin (microsoft/vscode `extensions/git`) |
|---|---|---|
| `src/jj.ts` | jj CLI runner, JSON templates, serialized command queue | role of `git.ts`, new code |
| `src/undoStack.ts` | undo/redo rebuilt from the op log | new |
| `src/repository.ts` | SourceControl, resource groups, quick diff, watchers | role of `repository.ts`, new code |
| `src/model.ts` | repo discovery and lifecycle | shape of `model.ts`, new code |
| `src/commands.ts` | commands | `@command` pattern from `commands.ts` |
| `src/fileSystemProvider.ts` | `jj:` read-only FS | adapted from `fileSystemProvider.ts` |
| `src/uri.ts` | `jj:` URIs | adapted from `uri.ts` |
| `src/decorationProvider.ts` | file decorations | approach of `decorationProvider.ts` |
| `src/decorators.ts`, `src/util.ts` | helpers | vendored (util is a subset) |

Files derived from VS Code keep Microsoft's MIT header; see `THIRD_PARTY_LICENSE-vscode.txt`.
Vendored from upstream commit `4bff655fd34eef3155dacc0a0a91a07d77b3b738`.

## Known gaps / next

- Quick diff for merge commits (@ with several parents) is disabled.
- Undoing an action that changed @'s tree, *after* further edits, asks to drop those edits
  instead of 3-way merging them.
- `ui.editor="false"` guard is POSIX-only (Windows needs a different no-op editor).
- Phase 2: change graph with drag-and-drop rebase, bookmarks, git fetch/push, line-level
  squash, conflict resolution in the merge editor.
