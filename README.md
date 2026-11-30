# jj-vscode

[![CI](https://github.com/anicke/jj-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/anicke/jj-vscode/actions/workflows/ci.yml)

Source control for [Jujutsu (jj)](https://jj-vcs.dev) in VS Code, using only stable VS Code APIs.

Status: **Phases 1 and 2 done.** Requires jj ≥ 0.44 on `PATH` (or set `jj.path`). CI tests jj 0.44.0 and the latest release
on Linux, macOS and Windows (integration tests on Linux).

## What works

- **Source Control view**: groups for *Conflicts*, *Working Copy (@)* and *Parent (@-)*.
  The input box edits @'s description (Ctrl+Enter = `jj describe`); title bar has
  Commit (`jj commit`), New (`jj new`), Undo, Redo, Refresh.
- Per-file: open diff, discard (`jj restore --changes-in`), move to parent / back
  (`jj squash --from/--into`, always non-interactive: `--keep-emptied --use-destination-message`).
- Quick diff gutters and diff editors via a read-only `jj:` file system (`jj file show`).
  For merge changes the base is the auto-merged parents tree (what `jj diff` compares against).
- **Move selected lines to the parent** (jj's answer to "stage selected ranges"): editor
  context menu, or the ↓ button on a hunk in the quick diff peek. Runs `jj squash -i` with a
  tiny on-the-fly diff-editor tool, so only those lines move into @-; the file on disk is not
  touched. **Discard Selected Line Changes** reverts lines in the editor to the parent's
  version (a normal editor edit, so Ctrl+Z works).
- Explorer decorations (M/A/D/R/C/!).
- **jj Changes view**: `jj log` (your `revsets.log`, or `jj.log.revset`) as a list; each
  change expands to its files with diffs. Icons mark @, immutable, merges and conflicts.
  - **Drag and drop changes onto another change to rebase.** The drop opens a picker of
    rebase modes (move with descendants / only this change / whole branch / insert
    after / insert before), each showing the exact `jj rebase` command.
  - Alt+↑ / Alt+↓ reorders a change within a linear stack.
  - Describe… opens the full multi-line description in an editor tab (save to apply; `JJ:`
    lines are ignored, as in jj's own template).
  - Context menu: New on top (multi-select = merge), Edit, Describe, Rebase onto… (with
    revset input), Squash into parent, Abandon, Copy change ID.
  - After a rebase, a notification reports new conflicts and offers Undo.
  - Bookmarks: Set Bookmark… (create or move; confirms before moving backwards/sideways),
    Delete Bookmark…; out-of-sync bookmarks show as `main*`, remote ones as `main@origin`.
  - Push a change: pushes its bookmarks, or creates `push-<change id>` for it.
- **Fetch / Push** (SCM and Changes view title bars): `jj git fetch`; push always runs
  `jj git push --dry-run` first and shows exactly what will move (and whether it is a force
  push) before asking.
- **Credentials**: when git needs a username/password, or ssh needs a key passphrase or host
  confirmation, VS Code asks in an input box (`GIT_ASKPASS` / `SSH_ASKPASS`, adapted from the
  git extension's askpass). Disable with `jj.useIntegratedAskPass`. Credential helpers and
  ssh-agent keep working as usual.
- **Conflicts**: conflicted files in @ open in VS Code's 3-way merge editor
  (`jj resolve` with an on-the-fly merge tool that runs `code --wait --merge`). Closing the
  editor without completing the merge keeps the conflict; the progress notification can cancel a
  resolve whose editor never appeared. VS Code installed from a tarball (no setuid
  `chrome-sandbox`) needs `"jj.mergeEditor.cliArgs": ["--no-sandbox"]`. For a conflicted change elsewhere,
  "Resolve Conflicts…" runs `jj new <change>` so you resolve on top of it (the jj way).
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
npm run test:integration  # drives the extension in real VS Code (opens a window; uses
                          # /usr/share/code/code or $VSCODE_EXECUTABLE, else downloads one)
```

`npm run package` builds a `.vsix` (CI uploads one as an artifact on every run).

Press F5 in VS Code ("Run Extension") to launch an Extension Development Host.

## Layout

| File | Role | Upstream origin (microsoft/vscode `extensions/git`) |
|---|---|---|
| `src/jj.ts` | jj CLI runner, JSON templates, serialized command queue | role of `git.ts`, new code |
| `src/changesView.ts` | jj Changes tree + drag-and-drop rebase | new |
| `src/lineDiff.ts` | line diff in VS Code's LineChange shape (jsdiff) | new |
| `src/staging.ts` | apply/intersect line changes | vendored subset of `staging.ts` |
| `src/undoStack.ts` | undo/redo rebuilt from the op log | new |
| `src/repository.ts` | SourceControl, resource groups, quick diff, watchers | role of `repository.ts`, new code |
| `src/model.ts` | repo discovery and lifecycle | shape of `model.ts`, new code |
| `src/commands.ts` | commands | `@command` pattern from `commands.ts` |
| `src/fileSystemProvider.ts` | `jj:` read-only FS | adapted from `fileSystemProvider.ts` |
| `src/uri.ts` | `jj:` URIs | adapted from `uri.ts` |
| `src/decorationProvider.ts` | file decorations | approach of `decorationProvider.ts` |
| `src/askpass.ts`, `src/askpass-main.ts`, `src/ipc/*` | credential prompts for git/ssh | adapted from `askpass*.ts`, `ipc/*` |
| `src/decorators.ts`, `src/util.ts` | helpers | vendored (util is a subset) |

Files derived from VS Code keep Microsoft's MIT header; see `THIRD_PARTY_LICENSE-vscode.txt`.
Vendored from upstream commit `4bff655fd34eef3155dacc0a0a91a07d77b3b738`.

## Known gaps / next

- Undoing an action that changed @'s tree, *after* further edits, asks to drop those edits
  instead of 3-way merging them.
- Changes view is a flat list with a "↳ parent" hint, not a drawn graph; drops are on rows
  only (no between-row drop zones). A webview graph can replace it.
- SSH askpass is wired the same way as HTTPS but only the HTTPS path has an automated test.
