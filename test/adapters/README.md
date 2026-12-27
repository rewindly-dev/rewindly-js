# Runner and ORM acceptance tests

The [build workflow](../../.github/workflows/build.yml) runs these tests in
CI, manual builds and tag releases. It exercises the packed client and its
bundled daemon with Prisma, Sequelize and Drizzle under Jest, `node:test` and
Vitest. Each combination reuses the same primary keys across two tests,
including setup and teardown writes.

To reproduce locally, use Node.js 20.13+, 22 or 24, pnpm and two fresh disposable
databases. Both names must start with `rewindly_js_test_`. Use plain URLs
without query parameters. The fixture uses ports 33995 and 33996 and creates
and drops its own table. Run from the JS repository root.

```sh
npm pack
export REWINDLY_TEST_MYSQL_DSN=mysql://test_user:test_password@127.0.0.1:3306/rewindly_js_test_main
export REWINDLY_TEST_POSTGRES_DSN=postgres://test_user:test_password@127.0.0.1:5432/rewindly_js_test_main
bash scripts/test-adapters.sh rewindly-0.1.0.tgz
```

Use the filename produced by `npm pack`. The script installs the locked
fixture dependencies in a temporary directory, generates a Prisma client
for each engine and runs the three runners sequentially. It clears
`REWINDLYD_PATH` for these tests so they exercise the bundled executable.
