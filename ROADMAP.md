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
- **Remotes**: fetch, push with a preview, bookmarks, credential prompts (askpass); a status
  bar sync item (↓ behind / ↑ ahead of trunk) and optional silent auto-fetch; Undo skips fetches.
- **Conflicts** in VS Code's merge editor.
- **Gerrit**: upload with options, open in Gerrit, clean-up of submitted changes after fetch.
- **Keyboard**: Alt+J chords for the core workflow.
- **CI**: Linux and Windows × jj 0.44 and latest; integration tests in real VS Code.
- **Release**: tagged versions are published to the VS Code Marketplace (Trusted Publishing)
  with a GitHub release.

## Next

- **Open VSX**: also publish there (for VSCodium, Cursor and other non-Microsoft builds).

## Out of scope

- **Gerrit review status and votes.** Reviews live in Gerrit's own UI; the extension covers the
  jj side (upload, *Open in Gerrit*, clean-up after submit). Showing votes would need a Gerrit
  REST client and credentials.

## Known limitations

- Undoing an action that changed @'s files, after you made further edits, can't merge the two
  yet: you're asked before those later edits are dropped (they stay recoverable in the
  operations view).
- The SSH passphrase prompt uses the same path as HTTPS credentials, but only HTTPS has an
  automated test.
- The graph is drawn from the changes in the shown revset; parents outside it appear as short
  dashed stubs.
- Integration tests run on Linux only; Windows runs the backend tests. macOS is not tested in CI
  (its runners kept failing to start); it shares the POSIX code paths with Linux.
