# jj-vscode

[![CI](https://github.com/anicke/jj-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/anicke/jj-vscode/actions/workflows/ci.yml)

Source control for [Jujutsu (jj)](https://jj-vcs.dev) in VS Code: the Source Control view,
a commit graph you can rebase by drag and drop, undo that keeps your edits, the merge editor
for conflicts, and Gerrit uploads.

**Requirements:** jj 0.44 or newer on `PATH` (or set `jj.path`). Works with colocated jj + git
repositories; VS Code's Git extension would show the same repository a second time, so the
extension offers to turn it off for that workspace (also **jj: Disable / Enable Git Extension for
This Workspace** in the Command Palette). Tested on Linux and Windows against jj 0.44 and the latest release.

**Several repositories:** each jj repository in the workspace gets its own Source Control entry:
the one holding a workspace folder, those in its subfolders (`jj.repositoryScanMaxDepth` levels
down, e.g. colocated submodules), and any deeper one as soon as you open a file in it.

## Working copy

The **Source Control** view shows the working-copy change (@) and its parent (@-):

- **Working Copy** (@) and **Parent** (@-) list changed files, each headed by its change id; **Conflicts** lists conflicted ones.
  *Working Copy* stays visible in an empty change, so you can always see which change @ is.
  Click a file for its diff; gutters show changes against @-.
- The input box is @'s description: **Ctrl+Enter** runs `jj describe`
  (or `jj commit`, see `jj.inputBox.acceptAction`). Title bar: **✓** commit, **+** new.
- Per file: **↓** moves it into the parent (`jj squash`), **↑** moves it back, **discard**
  restores it (`jj restore`). On the *Working Copy* header, **↓** squashes everything into @-.
- **Move selected lines to the parent**: select lines in the editor → right-click, or use the
  **↓** on a hunk in the gutter diff peek. Only those lines move into @- (like `jj squash -i`);
  the file on disk is untouched. *Discard Selected Line Changes* reverts lines instead.
- Files changed in @ are marked in the Explorer (M/A/D/R/C, ! for conflicts).

**The squash workflow** (edit in @, move what belongs into the change you're building, @-):

1. Edit. Gutters show every change against @-.
2. **Alt+J V** shows everything in @ in one tab (like `jj diff`); also the icon on the
   *Working Copy* header.
3. Take what belongs in @-: everything with **Alt+J S**; or select lines (right in that diff
   tab works too) and **Alt+J Shift+S**; or **↓** on a file. The open diff updates to show only
   what's left in @.
4. **Alt+J Shift+V** shows the change you've built, @- against its parent (`jj diff -r @-`).

**Alt+J B** shows everything your branch changed, like a pull request's diff: pick `trunk()`, a
bookmark or any revset, and you get one tab from where @ forked off it (`fork_point`) to your
files on disk.

**Splitting a change** (`jj split`): what you pick moves into a new change placed before the
rest, with the description you give it; the rest keeps the original description.

- **Whole files:** **Alt+J T** splits @, or right-click any change → *Split…*; tick the files.
- **Lines:** select them and **Alt+J Shift+T** (or right-click → *Split Selected Lines into a New
  Change*), in a file of @ or on the right side of any change's diff (double-click it in the
  graph). That diff then shows what's left.

As in jj, the new part keeps the change ID and the rest gets a new one.

## jj Changes: the graph

The **jj Changes** view draws `jj log` (your `revsets.log`, or `jj.log.revset`) as a graph:
lanes for branches and merges, ◆ immutable, ◉ @, ✕ conflict, plus bookmarks, remote bookmarks
and divergence. Expand a change to see its files; click a file for its diff.

**Drag and drop to rebase.** Drop a change *on* another to rebase onto it, *above* it to insert
after it, *below* it to insert before it.

| While dropping | Moves | jj |
|---|---|---|
| (no modifier) | the change and its descendants | `rebase -s` |
| **Alt** | only that change | `rebase -r` |
| **Shift** | its whole branch | `rebase -b` |

While dragging, the exact `jj rebase` command follows the cursor and a preview panel shows the
resulting graph. Afterwards the moved changes flash, and you're told about new conflicts, with
**Undo**.

**Double-click** a change for all of its changes in one tab (`jj diff -r X`). Select several
changes with Ctrl/Shift-click. **Alt+↑/↓** moves a change up or down in its
stack. Right-click for: new change on top (several selected = merge), edit, describe (full
multi-line description in an editor tab), rebase onto…, squash into parent, split, abandon, resolve
conflicts, bookmarks, push, copy change ID.

Prefer a plain list? Set `"jj.changesView": "list"`.

## Line blame

The cursor's line ends with who last changed it, when, and the change's description
(`jj file annotate`). Hover that text for the full description and links: **Open Changes**
(this file's diff in that change, at this line), all files of the change, copy its ID, or edit it.
It works in diff tabs too, so opening a line's change and moving to the left side walks back
through the line's history. Not shown while a file has unsaved edits. It's off by default:
**Alt+J A** (or `jj.blame.currentLine`) turns it on.

## Workspaces

With several jj workspaces (`jj workspace add`), the status bar shows which one this window is;
click it or press **Alt+J W** to open another in a new window. The Source Control **…** menu
adds and forgets workspaces. If another workspace rewrites this one's change, you're offered
**Update Working Copy** (`jj workspace update-stale`).

## Undo

Every action can be undone: **Undo** / **Redo** in the jj Operations title bar, **Ctrl+Z** / **Ctrl+Shift+Z**
in the jj views, or **Alt+J U** / **Alt+J R** anywhere. Undo reverts your last *action* and
keeps edits you made since (unlike `jj undo`, which would undo the latest working-copy
snapshot).

The **jj Operations** view shows the operation log: undo any single operation, restore the
repository to any point, or click an operation to see what it changed.

## Conflicts

Click a conflicted file under **Conflicts** to resolve it:

- **Two text versions**: VS Code's 3-way **merge editor** opens. Close it without completing the
  merge and the file stays conflicted.
- **A binary file, or one side deleted the file**: pick the side to keep.
- **Three or more sides** (e.g. a merge of three changes): the file opens with jj's conflict
  markers. Edit them into the result; jj marks the file resolved once they are gone.
- **A symlink, directory or submodule** is involved: jj writes a placeholder file describing
  the conflict and ignores edits to it. Delete it, which jj records as the resolution, then
  create the path as it should be.

*Resolve by Keeping One Side…* in a file's menu takes one side as it is, for any two-sided
conflict. Conflicts the working copy inherits (a conflicted merge, or a new change on a
conflicted one) are listed too. For a conflicted change further down the graph, *Resolve
Conflicts…* starts a new change on top of it so you can resolve there, the usual jj way.

## Remotes

- **Fetch** and **Push** are in the title bars. Push always shows what will move first, and
  warns before a force push.
- The status bar shows **`3↓ 1↑`**: new commits on trunk your work isn't based on yet, and your
  changes not on trunk. Click it to fetch. Turn on `jj.autofetch` to fetch in the background;
  it never prompts for credentials and pauses after a failure until a manual fetch works.
- Fetches aren't user actions as far as **Undo** is concerned: Undo skips them, and undoing an
  earlier action keeps what you fetched since.
- After a push, if the git host offers a link to open a pull or merge request (GitHub,
  GitLab, Bitbucket), **Create Pull Request** opens it.

## Bookmarks

- **Alt+J M** advances your bookmark: the nearest bookmarks behind your work move up to it
  (@, or @- right after `jj commit` while @ is still empty). Bookmarks on immutable changes,
  like `main` on trunk, never move this way.
- **Alt+J K** lists every bookmark with its state against the remote (*2 to push*, *1 new on
  origin*, *local only*, conflicted) and the remote bookmarks you don't track yet. Pick one to
  start a new change on it, edit it, see its changes since `trunk()`, move it to your work,
  push, rename, delete, or track / untrack it on a remote.
- In the graph: set (create or move), rename and delete. Bookmarks that differ from the remote
  show as `main*`, conflicted ones as `main??` (resolve them from Alt+J K).
- *Push* on a change without a bookmark asks: move the bookmark behind it up to it, name a new
  one, or let jj generate `push-<change id>`. A plain *Push* with nothing to push offers to
  advance a bookmark that was left behind, and push that.
- When git needs a password or ssh a key passphrase, VS Code asks for it. Credential helpers
  and ssh-agent work as usual.

## Gerrit

If your jj config has `gerrit.*` settings (or run **jj: Set Up Gerrit…**), **Upload to Gerrit**
(`jj gerrit upload`) replaces Push:

- Upload @ from the title bar or **Alt+J P**, or any changes from the graph. Their mutable
  ancestors go along, one review per change.
- Before uploading you see the list of changes, then choose **Upload**, **Upload as WIP**, or
  **Options…** (topic, reviewers, hashtags, WIP/ready/private; remembered per repository).
- **Open in Gerrit** on any change (needs `gerrit.review-url`).
- After a fetch, changes Gerrit has submitted are recognised on trunk, and you're offered to
  rebase onto trunk and drop the local copies.
- Tip: accept the offer to add Change-Id trailers to local commits (jj's recommended
  `templates.commit_trailers`). It avoids divergent changes after a submit.

## Keyboard

Chords under **Alt+J** (only in jj workspaces). With several repositories open they act on the
repository of the file you're editing. Remap them in *Keyboard Shortcuts*.

| Keys | Action |
|---|---|
| **Alt+J N** | new change (`jj new`) |
| **Alt+J C** | commit: describe @ and start a new change (`jj commit`) |
| **Alt+J S** | squash everything in @ into @- (`jj squash`) |
| **Alt+J Shift+S** | squash the selected lines, or the hunk at the cursor, into @- |
| **Alt+J V** | show everything in @ in one diff (`jj diff`) |
| **Alt+J Shift+V** | show the change being built, @- (`jj diff -r @-`) |
| **Alt+J B** | show everything changed since `trunk()`, a bookmark or a revset |
| **Alt+J T** | split files out of @ into a new change (`jj split`) |
| **Alt+J Shift+T** | split the selected lines into a new change |
| **Alt+J D** | describe @ in an editor tab |
| **Alt+J E** | edit another change (`jj edit`) |
| **Alt+J U** / **R** | undo / redo |
| **Alt+J F** / **P** | fetch / push (or upload to Gerrit) |
| **Alt+J G** / **O** | go to the jj Changes / jj Operations view |
| **Alt+J M** | advance bookmarks to your work |
| **Alt+J K** | bookmarks: list, state, and actions |
| **Alt+J W** | open another jj workspace of this repository |
| **Alt+J A** | turn line blame on or off |

## Settings

| Setting | Default | |
|---|---|---|
| `jj.path` | `jj` on PATH | Path to the jj executable. |
| `jj.changesView` | `graph` | `graph` or `list` for the jj Changes view. |
| `jj.log.revset` | your `revsets.log` | Revset shown in jj Changes. |
| `jj.log.limit` | `200` | Maximum changes shown. |
| `jj.showParentChanges` | `true` | Show the *Parent* (@-) group. |
| `jj.inputBox.acceptAction` | `describe` | What Ctrl+Enter in the input box does: `describe` or `commit`. |
| `jj.confirmUndo` | `true` | Confirm before undo/redo. |
| `jj.operations.showSnapshots` | `false` | Show working-copy snapshots in jj Operations. |
| `jj.operations.limit` | `100` | Operations loaded in jj Operations. |
| `jj.autofetch` | `false` | Fetch in the background while the window is focused. |
| `jj.autofetchPeriod` | `180` | Seconds between automatic fetches (minimum 30). |
| `jj.gerrit.enabled` | `auto` | Gerrit mode: `auto` (from jj config), `on`, `off`. |
| `jj.useIntegratedAskPass` | `true` | Ask for git/ssh credentials in VS Code. |
| `jj.mergeEditor.cliArgs` | `[]` | Extra `code` CLI arguments for the merge editor; use `["--no-sandbox"]` for VS Code installed from a tarball. |
| `jj.blame.currentLine` | `false` | Show who last changed the cursor's line, after it (hover for details). |
| `jj.repositoryScanMaxDepth` | `1` | Folder levels below each workspace folder searched for nested repositories (`0` = none). Deeper ones open when you open one of their files. |
| `jj.repositoryScanIgnoredFolders` | `["node_modules"]` | Folder names skipped by that search (hidden folders always are). |
| `jj.promptToDisableGitInColocatedRepos` | `false` | Offer to turn off VS Code's Git extension in colocated repos (it would show the same repo as a detached HEAD). The Command Palette has commands for this too. |

## More

- [ROADMAP.md](ROADMAP.md): what's planned and known limitations.
- [CONTRIBUTING.md](CONTRIBUTING.md): building, tests, and how the code is organised.
- Parts of this extension are adapted from VS Code's built-in Git extension (MIT); see
  [THIRD_PARTY_LICENSE-vscode.txt](THIRD_PARTY_LICENSE-vscode.txt).
