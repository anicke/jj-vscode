# Changelog

## Unreleased

- **Conflicts**: resolving several selected conflicted files at once no longer fails with
  "filter is not a function". *Open File*, *Discard Changes*, *Move to Parent* and *Move to Working Copy* also
  act on every selected file again instead of failing or misreading the selection.
- The message for a conflict involving a symlink or directory now says to delete jj's
  placeholder file and then create the path; jj ignores edits made to the placeholder in place.

## 0.4.1

(0.4.0 was tagged but not published; its changes are all here.)

- **Graph hover**: hovering a change in the jj Changes graph shows a card like VS Code's hovers
  instead of a plain tooltip: change and commit ids, working copy / immutable / empty /
  conflict / divergent / merge tags, the whole description, bookmarks, and the author with
  email and time. Move into it to select and copy text.
- **Conflicts**: the Conflicts group now also lists conflicts the working copy inherits without
  changing the file: a conflicted merge, or a new change on top of a conflicted one (which is
  what *Resolve Conflicts…* creates). Before, these never appeared, so there was nothing to
  click to open the merge editor.
- Clicking a conflicted file resolves it the way its conflict allows: the merge editor for two
  text versions; picking a side for a binary file or a delete-vs-modify conflict (named after
  the changes they come from); editing the conflict markers for three or more sides, which
  the merge editor can't show; and on disk when a symlink or directory is involved. Before,
  all of these went to the merge editor, which failed or showed garbage. Selecting several
  files no longer fails them all when one can't use the merge editor.
- **Resolve by Keeping One Side…** in a conflicted file's menu (`jj resolve --tool :ours` /
  `:theirs`).
- **Line blame** is now off by default; **Alt+J A** / `jj.blame.currentLine` turn it on.
- The offer to disable VS Code's Git extension in colocated repos is now off by default
  (`jj.promptToDisableGitInColocatedRepos`), so it no longer asks in every repo. When it is on,
  *Don't Ask Again* turns it off for all repos, not just the current workspace.

## 0.3.0

- **Bookmarks**: **Alt+J M** advances the bookmark behind your work to it (`jj commit` leaves it
  behind); **Alt+J K** lists every bookmark with its state against the remote, untracked remote
  bookmarks too, with actions (new change on it, edit, changes since trunk, move, push, rename,
  delete, track / untrack, resolve a conflict). Rename is in the graph's menu; conflicted
  bookmarks show as `main??`.
- **Push** of a change without a bookmark asks whether to move the bookmark behind it, name
  one, or generate `push-<id>`; a push with nothing to push offers to advance a bookmark left
  behind. After a push, **Create Pull Request** opens the link the git host sent (GitHub,
  GitLab, Bitbucket).
- **Line blame**: the cursor's line ends with who last changed it, when, and in which change
  (`jj file annotate`). Hover it for the full description and links: open this file's diff in
  that change at that line (blame works there too, to walk back through history), all files
  of the change, copy its ID, edit it. **Alt+J A** / `jj.blame.currentLine` turn it off.
- **Show Changes Since…** (**Alt+J B**): everything your branch changed since `trunk()`, a
  bookmark or a revset, in one tab, like a pull request's diff (from the fork point to your
  files on disk).
- **Workspaces**: with several jj workspaces the status bar shows this window's; click it or
  **Alt+J W** to open another in a new window. Add and forget workspaces from the Source Control
  **…** menu; *jj: Update Stale Working Copy* is in the Command Palette.
- The Source Control row no longer shows the last operation; the jj Operations view has it.
- The Source Control title bar no longer has undo/redo buttons; use the jj Operations view's
  buttons, Ctrl+Z / Ctrl+Shift+Z in Source Control and the jj views, or Alt+J U / Alt+J R.
- Discarding or moving (↓ / ↑) a renamed file now acts on the whole rename; before, the
  deleted source was left behind. Splitting out a copied file no longer takes edits to the
  original along.
- A stale working copy (another workspace rewrote its change) no longer freezes the views
  silently: you're offered **Update Working Copy** (`jj workspace update-stale`).
- **Nested repositories**: jj repositories in subfolders of a workspace folder (e.g. colocated
  submodules) open too, each with its own Source Control entry (`jj.repositoryScanMaxDepth`,
  default 1; `jj.repositoryScanIgnoredFolders`), and a deeper one opens when you open one of
  its files.
- A description that starts with a blank line shows its first real line instead of
  "(no description set)".

## 0.2.1

- **Faster refreshes**: file events that don't change anything (e.g. build output in ignored
  folders) now cost one `jj` call instead of about ten; the graph's elided-revision edges take
  one query instead of one per change, and none when the log shows the same changes as
  before; diff contents are cached per commit, so a diff no longer runs `jj file show` twice
  and open diffs of fixed commits aren't re-read after every operation. A full refresh needs
  about half the `jj` calls it did (@ with its parents, and the changed files of several
  commits, in one query each; the trunk sync counts in one). Changed files are
  cached per commit, so expanding changes in the graph or list after an operation only queries
  new commits; the graph keeps expanded file lists across updates and no longer redraws every
  row on a click. Undo no longer snapshots twice.
- **Fixed**: changing `jj.log.revset` / `jj.log.limit` now updates the graph (and the list no
  longer shows the old log); jj config edited outside VS Code (e.g. `gerrit.*`) is picked up.

## 0.2.0

- **Split a change** (`jj split`): whole files (Alt+J T for @, or *Split…* on any change in the
  graph), or selected lines (Alt+J Shift+T) in a file of @ or in any change's diff.
- **Source Control**: shorter group headers ("Working Copy · w", "Parent · km · description"),
  with jj's shortest unique change id prefix; the Working Copy group stays visible when @ is
  empty.
- **jj Changes graph**: changes connect to their nearest shown ancestor through elided
  revisions (dashed), like `jj log`, instead of looking like children of unrelated changes;
  lanes stay aligned under an expanded change's file list; change ids highlight jj's shortest
  unique prefix; with several repositories, pick the one shown from the title bar. Undo/Redo
  moved off its title bar (jj Operations has them).
- **Bookmarks**: moving one backwards or sideways asks first again with jj 0.48 and later.

## 0.1.0

First public release.

- **Working copy in Source Control**: @, @- and conflict groups; describe, new, commit and
  discard; squash whole files or selected lines between @ and @-; gutter diffs, including for
  merge changes (against the auto-merged parents); Explorer decorations.
- **Undo that keeps your edits**: undo and redo built from the operation log, and an operations
  view to undo a single operation or restore to any point.
- **jj Changes graph**: the `jj log` graph, drawn; drag-and-drop rebase with a preview;
  multi-select; reorder with Alt+↑/↓; context actions; a list variant.
- **Squash workflow**: whole-change diffs (Alt+J V / Alt+J Shift+V, or double-click in the graph).
- **Remotes**: fetch, and push with a preview; bookmarks; credential prompts; a status bar item
  showing how far you are behind (↓) or ahead (↑) of trunk; optional silent auto-fetch. Undo
  skips fetches.
- **Conflicts** open in VS Code's merge editor.
- **Gerrit**: upload with options, *Open in Gerrit*, and clean-up of submitted changes after a
  fetch.
- **Keyboard**: Alt+J chords for the core workflow, and Alt+J G / Alt+J O to go to the jj
  Changes and jj Operations views.
- **Colocated repositories**: an offer to turn off VS Code's Git extension for the workspace,
  and Command Palette commands to turn it off or back on.
