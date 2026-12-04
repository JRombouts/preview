# Working on preview

preview is a local code review tool: a Node server (`server/`, TypeScript run through tsx, SQLite via `node:sqlite`)
and a React UI (`web/src/`, built with Vite into `dist/`, which the server serves). `README.md` describes what it
does; `DESIGN.md` explains why it works the way it does. Read the parts that touch your change.

## Checks

```sh
npm ci              # installs, and builds the UI (prepare step)
npm run check       # everything below except the smoke test: what CI runs
npm test            # node:test, test/*.test.ts (a few seconds)
npm run typecheck   # tsc, strict, unused locals and parameters are errors
npm run lint        # oxlint: the React hooks rules (hooks called in the same order; effect dependencies)
npm run format      # Prettier writes the formatting (format:check only checks, as CI does)
npm run knip        # dead code: an export nobody imports is an error (drop the `export`, or the code)
npm run test:e2e    # a smoke test in a headless browser (test/e2e/): needs the built UI and Chromium
```

Run `npm run check` before you push, and `npm run test:e2e` after UI changes. CI runs `check` on Node 22 (the
oldest supported) and 24, and the smoke test. The smoke test needs `npx playwright-core install --only-shell
chromium` once (or `PREVIEW_E2E_BROWSER=<path to a Chromium executable>`). When you change a flow it drives, change
the test with it.

## Rules

- **Tests never reach GitHub.** Anything that calls `gh` goes through `PREVIEW_GH`: tests point it at a stand-in
  script (see `test/github.test.ts`, `test/ghreview.test.ts`). Never post, comment or push from a test.
- **Tests never touch the user's data.** Set `PREVIEW_DATA_DIR`, `PREVIEW_DB` and `PREVIEW_CLAUDE_PROJECTS` to
  temporary directories (the existing tests do this at the top), and create git repositories under the system temp
  directory, each with its own first commit message (repositories with the same root commit count as one project).
- **Pure modules are shared.** `server/handoff.ts`, `web/src/mdblocks.ts` and similar files have no Node or DOM
  dependencies, so the server, the UI and the tests use the same logic. Keep them that way.
- **This repository is public.** No real people, companies, repositories, paths or tokens in tests, fixtures,
  screenshots, docs or commit messages: use made-up names (`teammate`, `acme/shop`).
- **Comments say why**, in plain sentences; the code says what. Prettier formats the code (`npm run format`, lines
  up to 160); Markdown is wrapped by hand at about 120.
- **An effect that deliberately leaves out a dependency** says why, in a comment above
  `// eslint-disable-next-line react-hooks/exhaustive-deps` (oxlint reads these).

## Trying a UI change against a running server

`npm run build` writes `dist/`, which a running preview server serves immediately. To try unfinished UI work,
build somewhere else and start a second server on scratch data:

```sh
npx vite build --outDir /tmp/preview-ui --emptyOutDir
PREVIEW_PORT=4399 PREVIEW_WEB_DIR=/tmp/preview-ui PREVIEW_DATA_DIR=/tmp/preview-data \
PREVIEW_DB=/tmp/preview-data/review.db PREVIEW_GH=/bin/false \
PREVIEW_POLL_MS=2000000000 PREVIEW_GH_POLL_MS=2000000000 node bin/preview.js serve --no-open
```

Stop it by its process id (`ss -ltnp | grep 4399`), not with `pkill -f`, which can hit another preview server.
`test/e2e/smoke.test.ts` shows how to drive the UI with `playwright-core` against a stand-in GitHub.
