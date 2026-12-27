import { assets, prepare } from "./core.mjs";

if (process.argv[2] === "--ci-linux-x64") {
  await prepare(".ci-core", ["rewindlyd-linux-x86_64"]);
} else if (process.argv.length === 2) {
  await prepare("dist/bin", assets);
} else {
  throw new Error("Expected no arguments or --ci-linux-x64");
}
