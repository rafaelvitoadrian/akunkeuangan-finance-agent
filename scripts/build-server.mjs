// Bundles the self-hosted server into dist-server/server.mjs.
import { build } from "esbuild";

await build({
  entryPoints: ["src/node.ts"],
  outfile: "dist-server/server.mjs",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  // Native SQLite driver: resolved from node_modules at run time.
  external: ["libsql"],
  // Some dependencies are CommonJS and expect these.
  banner: {
    js: [
      'import { createRequire as __createRequire } from "node:module";',
      'import { fileURLToPath as __fileURLToPath } from "node:url";',
      'import { dirname as __pathDirname } from "node:path";',
      "const require = __createRequire(import.meta.url);",
      "const __filename = __fileURLToPath(import.meta.url);",
      "const __dirname = __pathDirname(__filename);",
    ].join("\n"),
  },
  logLevel: "warning",
});
