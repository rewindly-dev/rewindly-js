import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import mysql from "mysql2/promise";
import { mysqlOptions } from "../test/mysql-options.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const engines = ["POSTGRES", "MYSQL"];
const dbNames = ["rewindly_js_test_worker_0", "rewindly_js_test_worker_1"];

function required(env, name) {
  assert.ok(env[name], `${name} is required; CI must run every engine and worker`);
  return env[name];
}

function parseDsn(value, engine) {
  const url = new URL(value);
  assert.ok(
    (engine === "POSTGRES" ? ["postgres:", "postgresql:"] : ["mysql:"]).includes(url.protocol),
    `${engine} DSN protocol is invalid`,
  );
  assert.equal(url.search, "", "CI DSNs must not contain driver query parameters");
  assert.equal(url.hash, "", "CI DSNs must not contain a fragment");
  const options = {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || (engine === "POSTGRES" ? 5432 : 3306)),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
  assert.ok(
    options.host && options.database && options.user && options.password,
    `${engine} DSNs must contain a host, database, user and password`,
  );
  return options;
}

export function workerConfig(env) {
  return Object.fromEntries(
    engines.map((engine) => {
      const workers = [
        parseDsn(required(env, `REWINDLY_TEST_${engine}_DSN`), engine),
        parseDsn(required(env, `REWINDLY_TEST_${engine}_WORKER_DSN`), engine),
      ];
      workers.forEach((worker, index) => {
        assert.equal(
          worker.database,
          dbNames[index],
          `${engine} worker ${index} must use ${dbNames[index]}`,
        );
        assert.match(
          worker.user,
          /^rewindly_js_test[a-z0-9_]*$/,
          "CI requires a dedicated rewindly_js_test user",
        );
      });
      for (const key of ["host", "port", "user", "password"]) {
        assert.equal(
          workers[0][key],
          workers[1][key],
          `${engine} workers must share service ${key}`,
        );
      }
      return [engine, workers];
    }),
  );
}

export function validateTap(output) {
  const summary = (name) => {
    const matches = [...output.matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, "gm"))];
    assert.equal(matches.length, 1, `Integration TAP must include one ${name} summary`);
    return Number(matches[0][1]);
  };
  assert.equal(summary("skipped"), 0, "CI integration must not skip any tests");
  assert.equal(summary("todo"), 0, "CI integration must not leave tests unexecuted");
  assert.equal(summary("fail"), 0, "CI integration reported a failing test");
  const count = summary("tests");
  assert.ok(count >= 12, "Both engines and their two-worker scenarios must execute");
  assert.equal(summary("pass"), count, "Every configured integration test must pass");
  assert.doesNotMatch(
    output,
    /^\s*(?:ok|not ok)\b.*#\s*(?:SKIP|TODO)\b/im,
    "CI integration must not skip or defer a configured test",
  );
  for (const engine of ["postgres", "mysql"]) {
    assert.ok(
      output.includes(`# Subtest: ${engine}: ordinary driver pool and client lifecycle`),
      `${engine} integration suite did not execute`,
    );
  }
  const workerCases =
    output.match(/# Subtest: worker databases and session lifecycles are independent/g) || [];
  assert.equal(workerCases.length, 2, "Both engine worker-isolation cases must execute");
  return count;
}

function adminConfig(env, engine) {
  return parseDsn(required(env, `REWINDLY_CI_${engine}_ADMIN_DSN`), engine);
}

function adminIdentity(options) {
  const { host, port, database, user } = options;
  return { host, port, database, user };
}

async function connectAdmin(engine, options) {
  if (engine === "POSTGRES") {
    const client = new pg.Client({ ...options, ssl: false, connectionTimeoutMillis: 5000 });
    await client.connect();
    return { query: (sql, values) => client.query(sql, values), end: () => client.end() };
  }
  const client = await mysql.createConnection({ ...mysqlOptions(options), connectTimeout: 5000 });
  return { query: (sql, values) => client.query(sql, values), end: () => client.end() };
}

function saveState(path, state) {
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2));
  renameSync(temp, path);
}

function readState(path) {
  const state = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(state.version, 1, "Unknown CI resource ownership state");
  assert.ok(Array.isArray(state.created), "Invalid CI resource ownership state");
  for (const resource of state.created) {
    assert.ok(engines.includes(resource.engine), "Invalid resource engine");
    assert.ok(["database", "user"].includes(resource.kind), "Invalid resource kind");
    assert.ok(
      resource.kind === "database"
        ? dbNames.includes(resource.name)
        : /^rewindly_js_test[a-z0-9_]*$/.test(resource.name),
      "Refusing cleanup of a resource outside the dedicated CI namespace",
    );
  }
  return state;
}

async function provision(env, statePath, log) {
  assert.ok(
    !existsSync(statePath),
    "CI ownership state already exists; cleanup the previous helper run first",
  );
  const workers = workerConfig(env);
  const admins = Object.fromEntries(engines.map((engine) => [engine, adminConfig(env, engine)]));
  for (const engine of engines) {
    const target = workers[engine][0];
    assert.equal(
      target.host,
      admins[engine].host,
      `${engine} admin and workers must use the same host`,
    );
    assert.equal(
      target.port,
      admins[engine].port,
      `${engine} admin and workers must use the same port`,
    );
    assert.notEqual(
      target.user,
      admins[engine].user,
      `${engine} integration must use a dedicated user, not the admin`,
    );
  }
  const clients = {};
  const state = {
    version: 1,
    admins: Object.fromEntries(engines.map((engine) => [engine, adminIdentity(admins[engine])])),
    created: [],
  };
  const created = (resource) => {
    state.created.push(resource);
    saveState(statePath, state);
    log(`Created ${resource.engine} ${resource.kind} ${resource.name}`);
  };
  try {
    // Check both services before any mutation. Existing roles or databases are
    // never repurposed, and no existing password is changed.
    for (const engine of engines) {
      clients[engine] = await connectAdmin(engine, admins[engine]);
      const client = clients[engine];
      const target = workers[engine][0];
      if (engine === "POSTGRES") {
        const roles = await client.query("SELECT rolname FROM pg_roles WHERE rolname = $1", [
          target.user,
        ]);
        const databases = await client.query(
          "SELECT datname FROM pg_database WHERE datname = ANY($1::text[])",
          [dbNames],
        );
        assert.equal(roles.rows.length, 0, "PostgreSQL CI test role unexpectedly exists");
        assert.equal(databases.rows.length, 0, "PostgreSQL CI test database unexpectedly exists");
      } else {
        const [users] = await client.query("SELECT User FROM mysql.user WHERE User = ?", [
          target.user,
        ]);
        const [databases] = await client.query(
          "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME IN (?, ?)",
          dbNames,
        );
        assert.equal(users.length, 0, "MySQL CI test user unexpectedly exists");
        assert.equal(databases.length, 0, "MySQL CI test database unexpectedly exists");
      }
    }
    // An empty ownership record also makes cleanup safe after the first SQL
    // failure. Update it after each acknowledged resource creation.
    writeFileSync(statePath, JSON.stringify(state, null, 2), { flag: "wx" });
    for (const engine of engines) {
      const client = clients[engine];
      const target = workers[engine][0];
      if (engine === "POSTGRES") {
        const statement = await client.query(
          "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS sql",
          [target.user, target.password],
        );
        await client.query(statement.rows[0].sql);
        created({ engine, kind: "user", name: target.user });
        for (const database of dbNames) {
          await client.query(`CREATE DATABASE "${database}" OWNER "${target.user}"`);
          created({ engine, kind: "database", name: database });
        }
      } else {
        await client.query("CREATE USER ?@'%' IDENTIFIED BY ?", [target.user, target.password]);
        created({ engine, kind: "user", name: target.user });
        for (const database of dbNames) {
          await client.query(`CREATE DATABASE \`${database}\``);
          created({ engine, kind: "database", name: database });
          await client.query(`GRANT ALL PRIVILEGES ON \`${database}\`.* TO ?@'%'`, [target.user]);
        }
      }
    }
  } finally {
    const results = await Promise.allSettled(Object.values(clients).map((client) => client.end()));
    for (const result of results) {
      if (result.status === "rejected") {
        log(`Admin disconnect failed: ${result.reason.message}`);
      }
    }
  }
}

async function cleanup(env, statePath, log) {
  if (!existsSync(statePath)) {
    log("No helper-owned CI resources to remove");
    return;
  }
  const state = readState(statePath);
  const clients = {};
  const errors = [];
  try {
    for (const resource of [...state.created].reverse()) {
      try {
        if (!clients[resource.engine]) {
          const admin = adminConfig(env, resource.engine);
          assert.deepEqual(
            adminIdentity(admin),
            state.admins[resource.engine],
            "Cleanup admin service differs from the provisioned service",
          );
          clients[resource.engine] = await connectAdmin(resource.engine, admin);
        }
        const client = clients[resource.engine];
        if (resource.engine === "POSTGRES") {
          await client.query(
            resource.kind === "database"
              ? `DROP DATABASE IF EXISTS "${resource.name}" WITH (FORCE)`
              : `DROP ROLE IF EXISTS "${resource.name}"`,
          );
        } else {
          await client.query(
            resource.kind === "database"
              ? `DROP DATABASE IF EXISTS \`${resource.name}\``
              : "DROP USER IF EXISTS ?@'%'",
            resource.kind === "user" ? [resource.name] : undefined,
          );
        }
        state.created = state.created.filter((item) => item !== resource);
        saveState(statePath, state);
        log(`Removed ${resource.engine} ${resource.kind} ${resource.name}`);
      } catch (error) {
        errors.push(error);
        log(
          `Failed removing ${resource.engine} ${resource.kind} ${resource.name}: ${error.message}`,
        );
      }
    }
    if (state.created.length === 0) {
      unlinkSync(statePath);
    }
    if (errors.length) {
      throw new AggregateError(errors, "CI resource cleanup failed");
    }
  } finally {
    await Promise.allSettled(Object.values(clients).map((client) => client.end()));
  }
}

function resolveBinary(value, env) {
  const candidates = value.includes("/")
    ? [resolve(value)]
    : (env.PATH || "").split(":").map((dir) => join(dir, value));
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      /* Continue PATH search. */
    }
  }
  throw new Error("REWINDLYD_PATH must identify an executable daemon binary");
}

async function runIntegration(env, logDir, log) {
  workerConfig(env);
  const binary = resolveBinary(required(env, "REWINDLYD_PATH"), env);
  const wrapper = join(root, "scripts", "ci-daemon.sh");
  accessSync(wrapper, constants.X_OK);
  log("Running both database engines and both worker databases without skips");
  const child = spawn(
    process.execPath,
    ["--test", "--test-reporter=tap", join(root, "test", "integration.test.mjs")],
    {
      cwd: root,
      env: {
        ...env,
        REWINDLYD_PATH: wrapper,
        REWINDLY_CI_REAL_BINARY: binary,
        REWINDLY_CI_LOG_DIR: logDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
      // CI runs on Linux. A private process group also permits cancellation to
      // stop the runner's test worker and every daemon that worker owns.
      detached: process.platform !== "win32",
    },
  );
  let output = "";
  const tapPath = join(logDir, "integration.tap");
  const stderrPath = join(logDir, "integration.stderr.log");
  writeFileSync(tapPath, "");
  writeFileSync(stderrPath, "");
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
    appendFileSync(tapPath, chunk);
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    appendFileSync(stderrPath, chunk);
    process.stderr.write(chunk);
  });
  const terminate = (signal) => {
    try {
      if (process.platform !== "win32" && child.pid) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    } catch (error) {
      if (error.code !== "ESRCH") {
        throw error;
      }
    }
  };
  const onTerm = () => terminate("SIGTERM");
  const onInt = () => terminate("SIGINT");
  process.once("SIGTERM", onTerm);
  process.once("SIGINT", onInt);
  try {
    const exit = await new Promise((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolveExit({ code, signal }));
    });
    assert.equal(
      exit.code,
      0,
      `Integration runner failed (exit ${exit.code}, signal ${exit.signal})`,
    );
    log(`Executed ${validateTap(output)} passing integration tests with no skips`);
  } finally {
    process.removeListener("SIGTERM", onTerm);
    process.removeListener("SIGINT", onInt);
  }
}

async function main() {
  const env = process.env;
  const logDir = resolve(env.REWINDLY_CI_LOG_DIR || join(root, "ci-artifacts"));
  mkdirSync(logDir, { recursive: true });
  const passwords = Object.entries(env)
    .filter(([name]) => name.includes("DSN"))
    .flatMap(([, value]) => {
      try {
        return [new URL(value).password, decodeURIComponent(new URL(value).password)];
      } catch {
        return [];
      }
    })
    .filter(Boolean);
  const log = (message) => {
    let safe = String(message);
    for (const password of passwords) {
      safe = safe.replaceAll(password, "<redacted>");
    }
    appendFileSync(join(logDir, "helper.log"), `${safe}\n`);
    console.log(safe);
  };
  const statePath = join(logDir, "provision-state.json");
  try {
    const mode = process.argv[2];
    assert.ok(
      process.argv.length <= 3 && [undefined, "--provision", "--cleanup"].includes(mode),
      "Usage: node scripts/ci-integration.mjs [--provision|--cleanup]",
    );
    if (mode === "--provision") {
      await provision(env, statePath, log);
    } else if (mode === "--cleanup") {
      await cleanup(env, statePath, log);
    } else {
      await runIntegration(env, logDir, log);
    }
  } catch (error) {
    log(`CI integration helper failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
