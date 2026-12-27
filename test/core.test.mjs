import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assets, prepare, readManifest } from "../scripts/core.mjs";

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "rewindly-core-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("downloads the pinned public asset without credentials and rejects corrupt bytes", async (t) => {
  const directory = temporaryDirectory(t);
  const { version } = readManifest();
  await assert.rejects(
    prepare(directory, assets, (url, options) => {
      assert.equal(
        url,
        `https://github.com/rewindly-dev/rewindly-core/releases/download/v${version}/${assets[0]}`,
      );
      assert.equal(options.headers, undefined);
      return new Response("invalid");
    }),
    /SHA-512 mismatch/,
  );
  assert.deepEqual(readdirSync(directory), []);
});

test("reports unavailable assets and cleans up staging", async (t) => {
  const directory = temporaryDirectory(t);
  await assert.rejects(
    prepare(directory, assets, () => new Response(null, { status: 404 })),
    /HTTP 404/,
  );
  assert.deepEqual(readdirSync(directory), []);
});
