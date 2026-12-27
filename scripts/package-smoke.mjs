import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assets, readManifest, verify } from "./core.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const consumer = mkdtempSync(join(tmpdir(), "rewindly-package-smoke-"));

function run(command, args, cwd = consumer) {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: "pipe" });
}

function checkBinaries(directory) {
  const manifest = readManifest();
  assert.deepEqual(JSON.parse(readFileSync(join(directory, "rewindly-core.json"))), manifest);
  for (const asset of assets) {
    const file = join(directory, "dist/bin", asset);
    verify(file, manifest.sha512[asset]);
    accessSync(file, constants.X_OK);
  }
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  const name = `rewindlyd-${process.platform}-${arch}`;
  const expected = assets.includes(name)
    ? realpathSync(join(directory, "dist/bin", name))
    : "rewindlyd";
  for (const load of ['require("rewindly")', 'await import("rewindly")']) {
    const args = load.startsWith("await") ? ["--input-type=module"] : [];
    const code = `delete process.env.REWINDLYD_PATH; const client = ${load}; console.log(client.binaryPath())`;
    assert.equal(run(process.execPath, [...args, "-e", code]).trim(), expected);
  }
}

try {
  // Exercise the files that would be shipped, rather than the source checkout.
  const [packed] = JSON.parse(
    run(
      "npm",
      [
        "pack",
        "--ignore-scripts",
        "--json",
        "--cache",
        join(consumer, "npm-cache"),
        "--pack-destination",
        consumer,
      ],
      root,
    ),
  );
  assert.ok(packed?.filename, "npm pack must return a tarball filename");
  const modules = join(consumer, "node_modules");
  assert.equal(packed.name, "rewindly");
  assert.equal(packed.filename, `rewindly-${packed.version}.tgz`);
  mkdirSync(modules);
  run("tar", ["-xzf", join(consumer, packed.filename), "-C", modules]);
  renameSync(join(modules, "package"), join(modules, packed.name));
  const release = process.argv.includes("--release");
  if (release) {
    checkBinaries(join(modules, packed.name));
  }
  // Drivers remain external dependencies. Link their installed development
  // copies only so the type fixtures can compile real driver constructor calls.
  for (const driver of ["mysql2", "pg"]) {
    symlinkSync(join(root, "node_modules", driver), join(modules, driver), "dir");
  }
  symlinkSync(join(root, "node_modules", "@types"), join(modules, "@types"), "dir");
  writeFileSync(join(consumer, "package.json"), '{"private":true}\n');

  const fixtures = join(root, "test", "consumers");
  for (const file of ["client.cjs", "client.mjs"]) {
    cpSync(join(fixtures, file), join(consumer, file));
    run(process.execPath, [file]);
  }
  cpSync(join(fixtures, "node-test.mjs"), join(consumer, "node-test.mjs"));
  run(process.execPath, ["--test", "node-test.mjs"]);

  // The same public API must typecheck in both Node module contexts. Keeping
  // their declarations separate catches ESM/CJS export-condition regressions.
  const source = readFileSync(join(fixtures, "types.ts"), "utf8");
  for (const extension of ["cts", "mts"]) {
    writeFileSync(join(consumer, `types.${extension}`), source);
  }
  for (const target of ["ES2020", "ES2022"]) {
    run(process.execPath, [
      join(root, "node_modules", "typescript", "bin", "tsc"),
      "--noEmit",
      "--strict",
      "--target",
      target,
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--types",
      "node",
      "--typeRoots",
      join(modules, "@types"),
      "types.cts",
      "types.mts",
    ]);
  }
  if (release) {
    cpSync(join(consumer, packed.filename), join(root, packed.filename));
  }
  console.log("Packed package: CommonJS, ES modules, node:test, and NodeNext types passed.");
} catch (error) {
  if (error.stdout) {
    process.stderr.write(error.stdout);
  }
  if (error.stderr) {
    process.stderr.write(error.stderr);
  }
  throw error;
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
