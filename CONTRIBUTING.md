# Contributing

## Build and run

```sh
npm install
npm run compile     # typecheck (extension + webview) and bundle to dist/
npm run watch       # rebuild on change
npm run package     # build a .vsix (CI uploads one on every run)
```

Press **F5** in VS Code (*Run Extension*) to start an Extension Development Host, then open a
jj repository in it.

## Tests

```sh
npm run test:backend      # Node only: the jj backend, undo, graph layout, manifest checks
npm run test:integration  # drives the extension in real VS Code
```

- **Backend tests** run the real `jj` binary against throwaway repositories. Remote features use
  local bare git repos (Gerrit uploads too, with `receive.advertisePushOptions` enabled). The
  graph's rebase preview is checked against what `jj rebase` actually does.
- **Integration tests** open a VS Code window for a short while. They use `/usr/share/code/code`
  or `$VSCODE_EXECUTABLE` if present; `JJ_VSCODE_TEST_DOWNLOAD=1` forces a downloaded VS Code
  (what CI uses). On a headless machine run them under `xvfb-run`.
- `JJ_PATH` selects a different jj binary for both.

CI runs typecheck and backend tests on Linux and Windows against jj 0.44.0 (the oldest
supported) and the latest release, and the integration tests on Linux. macOS isn't in CI: one
macOS job per run never got a runner and was cancelled after 15 minutes.

## Releasing

1. Set `version` in `package.json` and rename CHANGELOG.md's `## Unreleased` heading to
   `## X.Y.Z`.
2. Push that to main, then tag it: `git tag vX.Y.Z && git push origin vX.Y.Z`.

The Release workflow refuses a tag that doesn't match the version or the changelog, runs the
full CI, then publishes the tested `.vsix` to the VS Code Marketplace and creates a GitHub
release with the changelog section as its notes. The publish job runs in the `release`
environment, so required reviewers can be added there.

Publishing uses Marketplace Trusted Publishing (OIDC), with no token: the `anicke` publisher has
a policy for this repository, workflow `release.yml` and environment `release`. Renaming the
workflow or the environment needs a matching change to that policy.

The `release` environment only accepts `v*` tags and waits for an approval from the repository
owner; `v*` tags can't be moved or deleted, and `main` can't be force-pushed or deleted. Actions
are pinned to commit SHAs (the repository requires it); Dependabot updates the pins.

The icon is drawn by `images/icon.py`.

## Principles

- **Stable VS Code APIs only**, so the extension works from the Marketplace. (VS Code's own Git
  extension uses proposed APIs such as `scmHistoryProvider`; we draw the graph in a webview.)
- **Structured output only**: data comes from jj templates emitting JSON, never from parsing
  human-readable output.
- **One jj command at a time per repository**: concurrent commands create divergent operations.
  Queries run with `--ignore-working-copy`, so a refresh takes at most one snapshot.
- **Never block on an editor**: jj runs with a failing `ui.editor`. Anything that would need an
  editor (descriptions, interactive squash, merge tools) is done with `-m` or with small tools
  defined on the command line via `--config merge-tools.…`.
- **Everything is undoable**: mutating commands go through `mutate()` in `commands.ts`, which
  refreshes and can offer Undo.

## Code layout

| File | Role | Origin (microsoft/vscode `extensions/git`) |
|---|---|---|
| `src/jj.ts` | jj CLI runner, JSON templates, command queue | role of `git.ts`, new code |
| `src/repository.ts` | SourceControl, resource groups, quick diff, watchers | role of `repository.ts`, new code |
| `src/model.ts`, `src/discovery.ts` | repository discovery and lifecycle | shape of `model.ts`, new code |
| `src/commands.ts` | all commands | `@command` pattern from `commands.ts` |
| `src/undoStack.ts` | undo/redo rebuilt from the operation log | new |
| `src/graph/layout.ts` | graph lanes and rebase preview (pure; shared with the webview) | new |
| `src/graph/protocol.ts` | extension ↔ webview messages | new |
| `src/graphView.ts`, `src/webview/*` | the graph webview | new |
| `src/changesView.ts` | list variant of jj Changes | new |
| `src/operationsView.ts` | jj Operations view | new |
| `src/descriptionEditor.ts` | multi-line descriptions in an editor tab | new |
| `src/lineDiff.ts` | line diff in VS Code's `LineChange` shape (jsdiff) | new |
| `src/staging.ts` | apply/intersect line changes | vendored subset of `staging.ts` |
| `src/fileSystemProvider.ts`, `src/uri.ts` | read-only `jj:` file system for diffs | adapted from `fileSystemProvider.ts`, `uri.ts` |
| `src/decorationProvider.ts` | Explorer decorations | approach of `decorationProvider.ts` |
| `src/bookmarks.ts` | bookmark workflow: advance, push targets, the bookmarks list | new |
| `src/blame.ts` | current-line blame (`jj file annotate`) and its hover | new |
| `src/askpass.ts`, `src/askpass-main.ts`, `src/ipc/*` | git/ssh credential prompts | adapted from `askpass*.ts`, `ipc/*` |
| `src/decorators.ts`, `src/util.ts` | helpers | vendored (`util.ts` is a subset) |

Files derived from VS Code keep Microsoft's MIT header and say what they were adapted from; see
`THIRD_PARTY_LICENSE-vscode.txt`. Vendored from upstream commit
`4bff655fd34eef3155dacc0a0a91a07d77b3b738`.

## Design notes

- **Undo** (`src/undoStack.ts`): `jj undo` would undo the latest working-copy snapshot, and
  `jj op revert` of an older action can leave divergent changes, so undo restores the operation
  before the action and carries the current working-copy files over. Undo/redo operations are
  tagged with a harmless `--config jj-vscode.undo=…` so the stacks can be rebuilt from the
  operation log.
- **Merge editor**: `jj resolve` runs a merge tool defined on the command line that calls
  `code --wait --merge`, pointed at this VS Code instance with `--user-data-dir`.
- **Moving lines**: `jj squash -i` with a diff-editor tool (a tiny Node script run on VS Code's
  Electron via `ELECTRON_RUN_AS_NODE`) that writes the desired parent content.
- **Merge bases**: for merge changes, the diff base is extracted from `jj diff --tool`'s `$left`
  (the auto-merged parents).
