# Roadmap

## Done

- **Working copy in Source Control**: @ / @- / conflicts groups, describe, new, commit, discard,
  squash files and selected lines between @ and @-, gutter diffs (including merge changes, against
  the auto-merged parents), Explorer decorations.
- **Undo that keeps your edits**: undo/redo rebuilt from the operation log, plus an
  operations view (undo one operation, restore to any point).
- **jj Changes graph**: drawn `jj log`, drag-and-drop rebase with a preview (the prediction is
  tested against real jj), multi-select, reorder with Alt+↑/↓, context actions; a list
  variant.
- **Remotes**: fetch, push with a preview, bookmarks, credential prompts (askpass).
- **Conflicts** in VS Code's merge editor.
- **Gerrit**: upload with options, open in Gerrit, clean-up of submitted changes after fetch.
- **Keyboard**: Alt+J chords for the core workflow.
- **CI**: Linux, macOS, Windows × jj 0.44 and latest; integration tests in real VS Code.

## Next

- **Release**: publisher name, icon, CHANGELOG, a release workflow that publishes tagged
  versions to the VS Code Marketplace and Open VSX (needs tokens from the repository owner).
- **Fetch improvements**: a status bar item showing ahead/behind for the bookmarks near @, and
  optional auto-fetch. Fetches must not become the target of Undo (treat them like snapshots in
  the undo stack), and background fetches must never prompt for credentials.
- **Gerrit review status**: show review state and votes per change (needs Gerrit's REST API and
  credentials).

## Known limitations

- Undoing an action that changed @'s files, after you made further edits, can't merge the two
  yet: you're asked before those later edits are dropped (they stay recoverable in the
  operations view).
- The SSH passphrase prompt uses the same path as HTTPS credentials, but only HTTPS has an
  automated test.
- The graph is drawn from the changes in the shown revset; parents outside it appear as short
  dashed stubs.
- Integration tests run on Linux only; macOS and Windows run the backend tests.
