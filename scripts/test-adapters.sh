#!/usr/bin/env bash
set -euo pipefail

: "${REWINDLY_TEST_MYSQL_DSN:?Set the disposable MySQL database URL}"
: "${REWINDLY_TEST_POSTGRES_DSN:?Set the disposable PostgreSQL database URL}"
tarball=${1:?Pass the packed client tarball}
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cp test/adapters/{orm.test.js,package.json,pnpm-lock.yaml,schema.prisma} "$fixture/"
pnpm --dir "$fixture" install --frozen-lockfile --ignore-scripts

client="$fixture/node_modules/rewindly"
mkdir -p "$client"
tar -xzf "$tarball" --strip-components=1 -C "$client"
cd "$fixture"
# Use the daemon bundled with the exact package under test.
unset REWINDLYD_PATH

run_adapters() {
  export DATABASE_URL="$1"
  pnpm exec prisma generate
  pnpm exec jest --runInBand
  node --test orm.test.js
  pnpm exec vitest run --globals
}

run_adapters "$REWINDLY_TEST_POSTGRES_DSN"
sed 's/provider = "postgresql"/provider = "mysql"/' schema.prisma > mysql.prisma
mv mysql.prisma schema.prisma
run_adapters "$REWINDLY_TEST_MYSQL_DSN"
