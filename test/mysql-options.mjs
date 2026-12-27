import { readFileSync } from "node:fs";

export function mysqlOptions(options) {
  const path = process.env.REWINDLY_TEST_MYSQL_PUBLIC_KEY;
  if (!path) {
    return options;
  }
  const connection = typeof options === "string" ? { uri: options } : options;
  return { ...connection, serverPublicKey: readFileSync(path, "utf8") };
}
