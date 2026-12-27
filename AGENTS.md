# Agent Instructions for rewindly-js

Start with [README.md](README.md) for installation and a runnable example.
Use pnpm and Node.js 20.13+ on the 20.x line or Node.js 22+. Use Node.js 24
or 26 for local development and the built-in SQLite tests. Before changing
shared behavior, read the relevant sections of the core
[architecture](https://github.com/rewindly-dev/rewindly-core/blob/main/docs/architecture.md),
[HTTP API](https://github.com/rewindly-dev/rewindly-core/blob/main/docs/http-api.md)
and [testing strategy](https://github.com/rewindly-dev/rewindly-core/blob/main/docs/testing.md).

## Where to make changes

- Edit TypeScript in `src/`. The build generates `dist/`. Keep exports in
  `src/index.ts`, declarations, [API documentation](docs/api.md) and README
  examples consistent. Keep MySQL and PostgreSQL drivers optional for consumers.
- For adapters, check `src/adapters.ts` and `src/baseline.ts`. Keep full-row
  restoration in the adapter and finish it before calling custom restoration.
- For daemon ownership and worker provisioning, check `src/daemon.ts` and
  `src/workers.ts`. Test cleanup after partial startup and isolate worker
  databases, ports and sessions. Preserve explicit daemon paths.
- For distribution changes, keep `scripts/core.mjs` and `scripts/prepare-core.mjs`
  on the same version and SHA-512 pins in `rewindly-core.json`. Preserve
  offline builds and package smoke tests after dependency installation.
- For HTTP requests and driver options, check `src/session.ts` and `src/types.ts`.
  Preserve safe delete retries and forward atomic test-end metadata to the
  restoration callback only after cleanup succeeds.
- For SQLite, read [SQLite snapshots](https://github.com/rewindly-dev/rewindly-core/blob/main/docs/sqlite.md)
  and check `src/sqlite.ts`. Exercise disconnect, restore failure and
  reconnection retries without repeating a successful restore.
- For test lifecycle changes, check `src/hooks.ts` and `src/suite.ts`. Exercise
  cleanup when a test callback rejects and verify nested hook ordering.

## Regression tests

Follow [Ownership](https://github.com/rewindly-dev/rewindly-core/blob/main/docs/testing.md#ownership)
and the [promotion rule](https://github.com/rewindly-dev/rewindly-core/blob/main/docs/testing.md#promotion-rule).
Reduce application failures to the smallest reproduction in the owning layer.
Use synthetic identifiers unless the original name triggered the failure.

- Colocate client unit tests in `src/*.test.ts`. Use a local HTTP server for
  request and response handling. Use ordinary driver pools without an ORM
  in `test/integration.test.mjs`.
- Keep runner hooks, fixtures and ORM behavior in adapter tests. Use
  `test/worker-integration.mjs` for real SQL baseline and worker isolation
  regressions and [the adapter suite](test/adapters/README.md) for ORM cases.
- SQL tracking, cleanup SQL and SQLite snapshot semantics belong in core.
  Keep application business behavior in the application.

## Coding style

- Keep related lines together, including calls and immediate error handling.
  Group consecutive conditions that serve the same purpose. Use a single
  blank line between logical groups where it improves readability.
- Prefer the Composed Method pattern. Keep each function or method at one
  level of abstraction so the caller reads as a sequence of steps. Extract
  details into clearly named helpers when doing so makes the flow easier to follow.
- Use lexicographic order by default in code and documentation unless
  dependencies require a specific order.

## Verification

From the repository root, run `pnpm install --frozen-lockfile`, `pnpm format:check`,
`pnpm lint`, `pnpm typecheck` and `pnpm test`. Use `pnpm format` to apply
oxfmt. For public API or build changes, run
`pnpm test:package` to check the packed client with CommonJS, ESM,
`node:test` and TypeScript NodeNext consumers.

For integration tests, set `REWINDLYD_PATH` to a compatible daemon outside
`dist/` if needed. The scripts rebuild and clean `dist/`. Follow
[development](docs/development.md) for separate worker databases. Check that
each selected engine ran before reporting coverage. Unconfigured engines skip.

- `pnpm test:integration` uses `REWINDLY_TEST_MYSQL_DSN` or
  `REWINDLY_TEST_POSTGRES_DSN`. Supply an existing, empty test database
  with the `rewindly_js_test_` prefix for each configured engine.
- `pnpm test:sqlite` exercises file snapshots and Vitest fixtures.
- `pnpm test:workers` uses `REWINDLY_TEST_MYSQL_ADMIN_DSN` or
  `REWINDLY_TEST_POSTGRES_ADMIN_DSN` on disposable servers with permission
  to create and drop databases.

For distribution changes, follow [Building a distribution](docs/development.md#building-a-distribution)
to verify the bundled binaries and tarball. For runner or ORM changes, test
that tarball with the [adapter suite](test/adapters/README.md).
