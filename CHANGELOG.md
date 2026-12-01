# Changelog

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
