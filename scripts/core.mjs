import { createHash } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

export const assets = [
  "rewindlyd-darwin-aarch64",
  "rewindlyd-linux-aarch64",
  "rewindlyd-linux-x86_64",
];

export function readManifest() {
  const manifest = JSON.parse(readFileSync(new URL("../rewindly-core.json", import.meta.url)));
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    throw new Error("Invalid core version");
  }
  for (const asset of assets) {
    if (!/^[a-f0-9]{128}$/.test(manifest.sha512?.[asset])) {
      throw new Error(`Invalid SHA-512 for ${asset}`);
    }
  }
  return manifest;
}

export function verify(file, expected) {
  const digest = createHash("sha512").update(readFileSync(file)).digest("hex");
  if (digest !== expected) {
    throw new Error(`SHA-512 mismatch for ${file}`);
  }
}

export async function prepare(directory, selected, request = fetch) {
  const { version, sha512 } = readManifest();
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(join(directory, ".download-"));
  try {
    for (const asset of selected) {
      const file = join(staging, asset);
      await downloadRelease(version, asset, file, request);
      verify(file, sha512[asset]);
    }
    for (const asset of selected) {
      const file = join(staging, asset);
      chmodSync(file, 0o755);
      renameSync(file, join(directory, asset));
      console.log(`Verified rewindly-core v${version} ${asset}`);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function downloadRelease(version, asset, file, request) {
  const url = `https://github.com/rewindly-dev/rewindly-core/releases/download/v${version}/${asset}`;
  const response = await request(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${asset} from core v${version} (HTTP ${response.status})`);
  }
  await pipeline(response.body, createWriteStream(file));
}
