# Development

Use Node.js 24 or 26 and pnpm. A normal build and package smoke test work
offline after dependency installation. They produce a client without binaries.

## Scope and verification

With a compatible REWINDLYD_PATH, run `pnpm test:sqlite` on Node 24 or 26
for real SQLite snapshots and Vitest dependent fixtures. Run `pnpm test:workers`
with REWINDLY_TEST_MYSQL_ADMIN_DSN and/or REWINDLY_TEST_POSTGRES_ADMIN_DSN
for two-process SQL restoration tests. These opt-in tests require disposable
servers, plain URLs with explicit ports, and CREATE/DROP DATABASE privileges.
They use ports 33993–33997. Unconfigured SQL engines are skipped.

For local development:

```bash
pnpm install --frozen-lockfile
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:package
```

Run `pnpm format` to apply oxfmt locally. CI checks formatting with
`pnpm format:check` in the package build.

The package smoke test consumes a packed artifact as CommonJS and ES modules and
checks TypeScript declarations with NodeNext in `.cts` and `.mts` consumers at
ES2020 and ES2022 targets.
The opt-in integration test uses ordinary `mysql2` or `pg` pools and an owned
daemon. Provide an existing, initially empty dedicated database whose name
starts with `rewindly_js_test_`; `test/integration.test.mjs` does not create or
drop databases. It creates and removes only its own test schema and tables:

```bash
REWINDLY_TEST_POSTGRES_DSN='postgres://test_user:test_password@127.0.0.1:5432/rewindly_js_test_main' pnpm test:integration
REWINDLY_TEST_MYSQL_DSN='mysql://test_user:test_password@127.0.0.1:3306/rewindly_js_test_main' pnpm test:integration
```

For MySQL full authentication, set `REWINDLY_TEST_MYSQL_PUBLIC_KEY` to the
path of the server's trusted PEM public key. CI reads it directly from the
MySQL service container. The driver and worker tests use the same key.

Set `REWINDLYD_PATH` if the binary is not on PATH. To also exercise two independent
worker sessions, set `REWINDLY_TEST_POSTGRES_WORKER_DSN` or
`REWINDLY_TEST_MYSQL_WORKER_DSN` to a second database for that engine. Unconfigured
database engines are skipped; a skip is not an integration pass.

## Building a distribution

The build downloads binaries from [public core releases](https://github.com/rewindly-dev/rewindly-core/releases)
using Node.js. No GitHub CLI or access token is required.
Run `npm pack` to build the client and bundle all three daemons via prepack.
To create and check the same tarball as the release workflow, run

```bash
pnpm build
node scripts/prepare-core.mjs
node --test test/sqlite-integration.mjs
pnpm exec vitest run --config test/vitest.sqlite.config.mjs
node scripts/package-smoke.mjs --release
```

The smoke test checks each packed executable and its SHA-512, verifies host
selection in both module formats and copies the tested tarball to the project
root. A subsequent `pnpm build` cleans `dist`, including its binaries.
To run source tests with a verified daemon, copy it outside `dist` first and
set `REWINDLYD_PATH` to that copy.

Update [the manifest](../rewindly-core.json) using the core release version
(without the v prefix) and independently verified SHA-512 values for every
target. Re-run the distribution checks and both SQL integration suites.
No download or authentication runs on consumer installation.

For a tag-free build, choose **Actions → Build npm package → Run workflow**
and select a branch. The [build workflow](../.github/workflows/build.yml) also
runs in CI on pushes to main and pull requests targeting main. Download
**client** from the run’s artifacts within seven days and extract
`rewindly-*.tgz`. Install the tarball with `npm install -D ./rewindly-0.1.0.tgz`
using the generated version. Manual builds never publish.

Artifacts are available independently of npm publishing.
The [release workflow](../.github/workflows/release.yml) requires a tag matching
the client version. Publishing requires the public upstream JS repository,
the `release` environment and npm trusted publishing.

## Continuous integration

The [CI workflow](../.github/workflows/ci.yml) runs type checks, unit tests,
builds and package-consumer checks on Node.js 20.13.0 and the latest
20.x, 22.x, 24.x and 26.x releases. The packed client runs a real `node:test`
suite to check that nested teardown finishes before session cleanup.

CI and tag releases both call the [build workflow](../.github/workflows/build.yml).
Publishing waits for both jobs to pass.

- Node.js 24 verifies all three daemon binaries against the SHA-512 digests
  in [the manifest](../rewindly-core.json), runs SQLite snapshot and Vitest
  fixture tests, then checks and uploads the packed client.
- Node.js 22 verifies the Linux x86-64 daemon and runs driver tests against
  MySQL 8.4 and PostgreSQL 18. The worker suite creates separate databases
  using the service admin accounts and exercises baseline restoration with
  two child processes per engine. The [adapter suite](../test/adapters/README.md)
  uses the uploaded package and the dedicated test accounts to exercise
  Drizzle, Prisma and Sequelize with Jest, `node:test` and Vitest on both engines.

The [CI integration helper](../scripts/ci-integration.mjs) has three modes:

```bash
node scripts/ci-integration.mjs --provision
node scripts/ci-integration.mjs
node scripts/ci-integration.mjs --cleanup
```

Provisioning records ownership of its dedicated users and databases; cleanup
removes the recorded resources, including after a partial provisioning failure.
This helper requires all four test DSNs, whereas the local opt-in runner above
allows unconfigured engines to skip:

| Environment variable                                              | Purpose                                                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `REWINDLY_TEST_MYSQL_DSN`, `REWINDLY_TEST_MYSQL_WORKER_DSN`       | MySQL worker 0 and worker 1.                                              |
| `REWINDLY_TEST_POSTGRES_DSN`, `REWINDLY_TEST_POSTGRES_WORKER_DSN` | PostgreSQL worker 0 and worker 1.                                         |
| `REWINDLY_CI_MYSQL_ADMIN_DSN`, `REWINDLY_CI_POSTGRES_ADMIN_DSN`   | Container admin connections used to provision and remove owned resources. |
| `REWINDLYD_PATH`                                                  | Verified release executable.                                              |
| `REWINDLY_CI_LOG_DIR`                                             | Diagnostic directory; the workflow uses `ci-artifacts`.                   |

The CI worker database names are `rewindly_js_test_worker_0` and
`rewindly_js_test_worker_1` in each separate engine. Keep service passwords,
admin DSNs, and worker DSNs consistent when changing the environment. Both
workers in an engine must use the same service and dedicated user, with different
database names. The helper rejects missing configuration, skipped or deferred
TAP tests, missing engine suites, and missing worker scenarios.

An isolated daemon wrapper saves child output while preserving daemon exit and
signal behavior. The integration runner forwards cancellation to its process
group. On failure, the workflow uploads `js-driver-integration-logs` for seven
days, including available TAP output, stderr, daemon logs, helper logs,
verified core version and database service logs.

See the core [architecture](https://github.com/rewindly-dev/rewindly-core/blob/main/docs/architecture.md)
and [testing strategy](https://github.com/rewindly-dev/rewindly-core/blob/main/docs/testing.md).
