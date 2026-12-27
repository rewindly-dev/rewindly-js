import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["cjs", "esm"],
  // tsup 8 sets baseUrl internally when bundling declarations.
  dts: { compilerOptions: { ignoreDeprecations: "6.0" } },
  clean: true,
  shims: true,
  sourcemap: true,
});
