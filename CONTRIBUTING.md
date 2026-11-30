# Contributing

Thanks for taking a look at `pi-file-viewer`.

## Setup

```bash
git clone https://github.com/elyor-sh/pi-file-viewer.git
cd pi-file-viewer
npm install
```

The package has no runtime dependencies. Pi supplies `@earendil-works/pi-coding-agent`
and `@earendil-works/pi-tui` at runtime; they are dev dependencies here, only for types and
tests.

## Run it locally

```bash
pi -e ./index.ts          # load the extension for one Pi run
pi --no-session --tui-mode fullscreen -e ./index.ts
```

Inside Pi, run `/view src/viewer.ts` and press `?` for the key map. `/reload` picks up
code changes without restarting the session.

## Checks

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test test/*.test.ts
```

Node 24 or newer is required for the test runner (it executes TypeScript directly). The
extension itself runs inside Pi, which loads TypeScript through jiti.

## Pull requests

- Keep the viewer dependency-free unless a dependency clearly earns its weight.
- Add tests for pure logic in `src/` (layout math, search columns, link resolution, layout
  mode selection). UI changes should include a short description of what you verified in a
  real terminal.
- Match the existing style: tabs for indentation, explicit return types on public helpers,
  no global mutable state.
- Update `README.md` and `CHANGELOG.md` when behavior or keybindings change.

## Releasing

1. Bump `version` in `package.json` and add a `CHANGELOG.md` entry.
2. Run `npm run typecheck && npm test`.
3. `npm publish` (the `prepublishOnly` script runs both checks).
4. Tag the release: `git tag vX.Y.Z && git push origin main --tags`.

## License

By contributing, you agree that your contributions are licensed under the MIT License.
