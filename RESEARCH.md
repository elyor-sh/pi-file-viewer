# How Codex CLI implements its file viewer

Research notes taken before implementing `pi-file-viewer`, based on
`openai/codex` at `main` and on `codex-cli 0.172.0` (installed locally).

## Where the feature lives

The viewer is the **sidebar document reader**. Two file tabs open in a right-hand pane
next to the conversation, and the same reader is reused for the `/diff` view.

| Codex path | Role |
| --- | --- |
| `codex-rs/tui/src/app/sidebar_document.rs` | `Document` model, loading, watch, state machine, title, tabs |
| `codex-rs/tui/src/app/sidebar_document/footer.rs` | footer shortcut hints and their layout |
| `codex-rs/tui/src/app/sidebar_document/diff.rs`, `watch.rs`, `path_actions.rs` | diff source, file watching, per-path actions |
| `codex-rs/tui/src/transcript_view.rs` + `transcript_view/*` | shared viewport: scrolling, search, selection, links, copy mode, footer |
| `codex-rs/tui/src/sidebar_tab_strip.rs` | tab strip geometry, close cells, overflow arrows |
| `codex-rs/tui/src/render/highlight.rs` | syntax highlighting (syntect) into ratatui lines |
| `codex-rs/tui/src/terminal_hyperlinks.rs` | OSC 8 links and visible-line extraction |
| `codex-rs/tui/src/markdown_render.rs` | markdown documents and `FileLink` / `SourceLocation` |
| `codex-rs/tui/src/pager_overlay.rs` | generic static pager (`/diff`, transcript previews) |

`pager_overlay.rs` is the older, simpler pager: title header, scrollable renderables,
`~` filling, a separator plus scroll percentage, and a dim key-hint row. The document
reader is a richer consumer of the same primitives.

## Document model

`Document` holds the path, backend, an optional link/location, and a `State`:

- `AwaitingOpen` — a tab created from an event, resolved lazily;
- `Loading` — async read in flight;
- `Failed { error, position }` — error plus the reading position to restore;
- `Image` — decoded image content (`SidebarImage`);
- `Ready { view, cells, line_starts, target }` — a `TranscriptView` over one or more
  `HistoryCell`s, line offsets, and an optional jump target.

File tabs subscribe to a change stream (`watch`), model-opened tabs keep their read
permissions and are cancelled when the tab is dropped or the backend changes. A refresh
keeps the reading position (`restore_document_position`).

`FileCell` renders code with `highlight_code_to_lines(source, language)` and everything
else with the markdown renderer; it exposes `display_hyperlink_lines` and `copy_source`.
The language is derived from the file extension. Limits:

- `MAX_SOURCE_BYTES = 1 MiB` — larger sources fail with `Source preview limit is 1 MiB`;
- `MAX_SOURCE_LINES = 10_000` — more lines fail with `Source preview limit is N lines`;
- `line_starts` are computed per logical line (LF count, CRLF aware) for line addressing.

Source locations (`SourceLocation { line, column }`) become a `DocumentTarget` and are
used to jump/highlight a range; `highlight_dismissed` hides the marker after the user
interacts. Paths are `PathUri`, so links from markdown and from the model are unified.

## Rendering and coordinates

- Syntax highlighting produces styled ratatui `Line`s. Wrapped rows are tracked by the
transcript layout, which is the single source of truth for "which screen row shows which
logical line/column" — used by mouse, selection, links and search.
- `line_starts` give O(log n) conversion from line/column to a document offset.
- The reader wraps long lines by default; the snapshot test
  `file_ranges_highlight_wrapped_rows_and_blank_lines` confirms that wrapped continuation
  rows get no line number (the gutter prints `1`, `2`, `4`, `5` for lines with different
  wrapped heights).
- The footer reserves only the rows it uses and shows: `↑/↓ read · f3 find · Tab link ·
  ^x [ select` (from `sidebar_document/footer.rs`). Keys come from the runtime keymap;
  `key_available()` keeps page/top/bottom/find/select chords from being claimed as link
  keys.
- The tab strip paints one unpainted, non-interactive column between adjacent tabs, adds a
  close cell only when there is room, and shows `‹`/`›` overflow arrows.

## Interaction

- **Scrolling**: `pager` actions — scroll by line, page, half page, jump top/bottom.
- **Find**: the transcript search keeps the last query, highlights all matches with the
  theme's search background, marks the current match, reports `n/m`, and supports
  next/previous while the prompt is open. `f3` is the pager binding; a global
  `find_transcript` binding is a fallback.
- **Selection**: a mark/copy mode with a cursor and ranges spanning wrapped rows and blank
  lines, `copy_on_select`, and right-click copy; a footer reports selection size. `^x [`
  enters select mode globally.
- **Links**: OSC 8 hyperlinks plus reader links derived from markdown; `Tab` opens the
  link under the cursor. Path actions (open, copy, reveal) sit behind a menu.
- **Mouse**: normalized cell events drive hover, click, drag selection, wheel scrolling.

## What was ported to Pi

Pi's TUI is a TypeScript descendant of the same design (it even ships
`tui-alt-screen` search/highlight helpers), but an extension cannot reuse Codex's Rust
internals. The port keeps the interaction contract and reimplements the mechanics with
Pi's public APIs:

| Codex | `pi-file-viewer` |
| --- | --- |
| sidebar split pane | full-screen `ctx.ui.custom` overlay, `width: "100%"`, `maxHeight: "100%"` |
| `syntect` + theme | Pi's exported `highlightCode(code, language)` / `getLanguageFromPath` |
| ratatui line/column layout | `src/layout.ts`: tab expansion, word wrap segments, display-column prefix index |
| `line_starts` + offsets | display-column segments and `rowToLine` / `positionToRow` |
| document state machine | `DocumentData` + per-tab state in `src/viewer.ts` |
| `watch.rs` | `fs.watch` per tab with a 120 ms debounce |
| transcript search | `src/search.ts` (case-insensitive, display columns, next/previous wrap) |
| find (`f3`), select (`^x [`), link (`Tab`) | `/`, `f3`, `ctrl+f`; `v`; `Tab` |
| markdown/OSC 8 links | path-token scanner with `./`, `../`, `~`, absolute, `@/`, extension probing, `index.*`, `:line:col`, `#Lline` |
| tab strip with close cells/overflow | tab strip with active tab, `×` close glyph, `‹`/`›` overflow, click targets |
| footer percentages | separator row with `ln, col` and scroll percentage |
| copy mode | mark + cursor selection, `sliceRawByColumns` to preserve tabs, `copyToClipboard` |
| 1 MiB / 10k line guards | 2 MiB / 20k line guards (configurable), plus a 100k-column wrap guard |

Deliberately not ported: image decoding/previews, side-by-side diffs, OSC 8 hover
routing, and the path-action menu. Markdown is shown as line-numbered source because the
viewer's coordinate system is built for code.

## Key Pi API findings used by the extension

- `ctx.ui.custom(factory, { overlay: true, overlayOptions })` hosts the component. Pi's
own full-screen easter egg uses `{ anchor: "top-left", width: "100%", maxHeight: "100%" }`
  and renders `tui.terminal.rows` lines — the same approach.
- Components return one line per terminal row; `truncateToWidth`, `sliceByColumn`,
  `visibleWidth` and `wrapTextWithAnsi` handle ANSI, wide characters and resets.
- `matchesKey(data, ...)` and `isKeyRelease(data)` parse input; `KeybindingsManager.matches`
  keeps the cancel key configurable. `renderFakeCursor` draws the search caret.
- Theme colors come from `ctx.ui.theme` (`getBgAnsi` for background tokens), and
  `invalidate()` is called on theme changes, so highlighting and layouts are re-derived.
- `copyToClipboard()` and `highlightCode()` are exported by `@earendil-works/pi-coding-agent`,
  so the extension needs no npm dependencies.

## Sidebar layout: what Codex does vs what an extension can do

Codex owns its whole TUI layout: the conversation and the document reader are siblings in
a ratatui split, so opening a document shrinks the chat and reflows every message into the
remaining columns (`app/side_pane.rs`, `sidebar.rs`, `SidebarLayout`).

Pi does not expose a split-pane API to extensions. `ctx.ui.custom()` can only replace the
editor area inline or show an overlay; `setWidget`/`setHeader`/`setFooter` place full-width
components above or below the editor. The chat viewport always renders at terminal width.

Therefore the port uses the closest faithful mechanism:

- a right-anchored overlay panel (`anchor: "top-right"`, full terminal height, margin 0);
- a drawn divider column so the panel reads as a pane;
- a layout policy (55% width, minimum 40 columns, automatic fullscreen below 80 columns);
- `z` closes the overlay and immediately reopens it with the other layout, passing a
  snapshot of tabs, cursor lines and scroll fractions through `done()` — overlay options
  are resolved once per `ctx.ui.custom()` call, so this is the only supported way to change
  geometry;
- a modal panel: it owns the keyboard while open, because a non-capturing overlay would
  let the user type into a chat whose right-hand half is hidden.

The consequence is visible: the chat is covered, not reflowed, while the reader is open.
A true Codex-style split needs a Pi core API for a side pane; when that exists, the
component and its layout math can be dropped into the pane unchanged.
