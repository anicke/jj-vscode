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
- **jj Changes view**: `jj log` (your `revsets.log`, or `jj.log.revset`) drawn as a graph
  (lanes, merges, forks; ◆ immutable, ◉ @, ✕ conflict), with bookmarks, remote bookmarks and
  conflict/divergent badges. Changes expand to their files; click a file for its diff.
  - **Drag and drop to rebase**: drop *on* a change to rebase onto it, *above* it to insert
    after it, *below* it to insert before it. No modifier moves the change with its
    descendants (`-s`), **Alt** moves only that change (`-r`), **Shift** the whole branch
    (`-b`). While dragging, the exact `jj rebase` command follows the cursor and a preview
    panel shows the predicted graph (the prediction is tested against real jj).
  - Multi-select with Ctrl/Shift-click; drag several at once.
  - Keyboard: ↑/↓, Enter/→/← to expand, **Alt+↑/↓** to reorder within a stack, Ctrl+Z / Ctrl+Shift+Z.
  - Right-click: New on top (multi-select = merge), Edit, Describe… (full multi-line
    description in an editor tab), Rebase onto…, Squash into parent, Move up/down, Abandon,
    Resolve Conflicts…, Set/Delete Bookmark, Push, Copy change ID.
  - After a rebase, moved changes flash, and a notification reports new conflicts with Undo.
  - `"jj.changesView": "list"` switches to a plain tree list instead.
- **Fetch / Push** (SCM and Changes view title bars): `jj git fetch`; push always runs
  `jj git push --dry-run` first and shows exactly what will move (and whether it is a force
  push) before asking.
- **Gerrit** (`jj gerrit upload`): on when the repository's jj config has `gerrit.*` settings
  (or `jj.gerrit.enabled`); set it up with **jj: Set Up Gerrit…**. *Upload to Gerrit* then
  replaces *Push*:
  - Upload @ (or @- if @ has no description) from the Source Control title bar, or any
    change(s) from the jj Changes context menu; mutable ancestors go along, as in jj.
  - Checks every uploaded change has a description, runs a dry run, then asks: **Upload**,
    **Upload as WIP**, or **Options…** (topic, reviewers, hashtags, WIP/ready/private;
    remembered per repository).
  - **Open in Gerrit** (needs `gerrit.review-url`) and the Change-Id in the graph tooltip.
    Understands both `Change-Id:` and the `Link: <review-url>/id/…` trailer jj writes when a
    review URL is set.
  - After a fetch, changes Gerrit has submitted are detected on trunk and you're offered jj's
    clean-up: `jj rebase -b … -o 'trunk()' --skip-emptied`, which drops the local copies.
  - Offers to set jj's recommended `templates.commit_trailers` so local commits carry
    Change-Ids, which avoids divergent changes after submission.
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

## Keyboard

Chords under **Alt+J** (only in jj workspaces; remap any of them in Keyboard Shortcuts). With
several repositories open they act on the repository of the active editor.

| Keys | Action |
|---|---|
| **Alt+J N** | `jj new` |
| **Alt+J C** | `jj commit`: describe @ with the input-box text (or ask) and start a new change |
| **Alt+J S** | `jj squash`: move everything in @ into @- |
| **Alt+J Shift+S** | move the selected lines (or the hunk at the cursor) into @- |
| **Alt+J D** | describe @ in an editor tab (multi-line) |
| **Alt+J E** | `jj edit`: pick a change to make the working copy |
| **Alt+J U** / **Alt+J R** | undo / redo |
| **Alt+J F** / **Alt+J P** | fetch / push (Upload to Gerrit in Gerrit mode) |

In the jj views: **Ctrl+Z** / **Ctrl+Shift+Z** undo/redo, **Alt+↑/↓** reorders a change in its
stack. In the Source Control input box, **Ctrl+Enter** describes @; set
`"jj.inputBox.acceptAction": "commit"` to make it `jj commit` instead.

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
| `src/graph/layout.ts` | graph lanes + rebase preview (pure, shared with the webview) | new |
| `src/graphView.ts`, `src/webview/*` | graph webview (SVG) with drag-and-drop rebase | new |
| `src/changesView.ts` | list variant of jj Changes (tree view) | new |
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
- SSH askpass is wired the same way as HTTPS but only the HTTPS path has an automated test.
