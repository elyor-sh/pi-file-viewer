# Changelog

## [0.4.1]

- Replace the README screenshot with an animated walkthrough and downloadable MP4.
- Update the quick overview to highlight file browsing, Git review, worktrees, and chat references.
- No runtime changes.

## [0.4.0]

- Add a git worktree switcher for people who run several agents in separate worktrees:
  `ctrl+w` / `shift+tab` in the picker, `W` / `ctrl+w` in the reader, and
  `/view --wt <branch|name>` with autocompletion. It lists every worktree with its branch,
  a compact path and the number of uncommitted changes; open tabs from other worktrees stay
  open and are labelled by worktree.
- Add a git change gutter: green / yellow bars for added / modified lines, a red tick for
  deleted lines, `+added ~modified −deleted` counts, a tint on changed lines (`d` toggles it)
  and `c` / `C` to jump between changes.
- Add a real cursor: arrow keys and `hjkl` move it (also in files that fit on screen), `0` /
  `$` go to the line start / end. Select with `v`, `V` (whole lines), `shift`+arrows or by
  dragging the mouse in fullscreen; `y` copies the selection or, without one, the current line.
- Add `a` / `A` to put a `path#L42-L65` reference for the selection (or current line) into
  Pi's chat input; `A` also closes the viewer.
- Change `esc`: it now goes one level up (file → file list → close) instead of closing the
  whole viewer, and the file list preselects the file you came from. `q` / `ctrl+c` still
  close the viewer, and closing the last tab returns to the file list.
- Make everything responsive: the viewer, file list and worktree switcher open immediately
  and fill in while git runs in the background; stale results are dropped, per-worktree
  change counts load progressively with a throttle and cache, hidden tabs reload only when
  shown again, and every git call uses `--no-optional-locks` so agents working in the same
  worktree never hit `index.lock` errors.
- Fix the viewer stealing keystrokes typed right after opening the file list.
- Add the npm keywords `pi-git-status`, `pi-file-git-status` and `pi-file-manager`.

## [0.3.1]

- Document the folder-tree picker, git status badges, and `Changed` / `All` filter in
  `README.md`, and update the pinned release example.

## [0.3.0]

- Replace the flat file picker with a collapsible folder tree (`←` / `→` to fold/unfold,
  `Enter` or click to toggle folders and open files), switching to flat fuzzy search while
  typing a query.
- Mark modified, staged-new, untracked, renamed, and conflicted files (`M`, `A`, `?`, `R`,
  `U`) as well as parent folders containing changes (`●`) using current `git status`.
- Add a `Changed` / `All` filter toggle (`Tab` or `ctrl+g`), defaulting to `Changed` with
  changed branches auto-expanded when working-tree changes are present.

## [0.2.3]

- Add a preview image to the README. No runtime changes.

## [0.2.2]

- Add a GitHub Actions publish workflow that publishes with npm provenance.
- Document npm installation and the release process.
- Declare `publishConfig.access = "public"`.

## [0.2.1]

- Declare the Pi host packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`)
  as `peerDependencies`; Pi provides them at runtime and managed installs do not pull copies.
- Regenerate `package-lock.json` so its root package version matches `package.json`.

## [0.2.0]

- Default layout is now a right-hand sidebar panel, like the Codex reader. `z` toggles
  fullscreen, `/view --full` starts there, and `PI_FILE_VIEWER_LAYOUT` /
  `PI_FILE_VIEWER_WIDTH` configure the panel.
- Scroll position is preserved when switching layouts.
- Narrow terminals fall back to fullscreen automatically.

## [0.1.0]

- Initial terminal file viewer: full-screen overlay, syntax highlighting, line numbers,
  word wrap, search with match navigation, tabs, fuzzy picker, path/link opening,
  range selection with clipboard copy, live reload and mouse support.
