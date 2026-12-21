import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
  shims: true,
  splitting: false,
  esbuildOptions(options, { format }) {
    // Lets the instrumentation know which build the app loaded (see instrumentation/base.ts).
    options.define = { ...options.define, __GT_FORMAT__: JSON.stringify(format) };
  },
});
