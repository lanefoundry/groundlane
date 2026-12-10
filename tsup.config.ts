import { defineConfig } from "tsup";

export default defineConfig({
  // normalize-worker is loaded by path from server.js (new URL("./normalize-worker.js", import.meta.url)).
  entry: {
    server: "src/container/server.ts",
    "normalize-worker": "src/container/normalize-worker.ts",
  },
  format: ["esm"],
  platform: "node",
  target: "node22",
  outDir: "dist/container",
  clean: true,
  // tsup 8 removes `node:` by default. That turns the Node 22 built-in
  // `node:sqlite` into a nonexistent third-party `sqlite` package.
  removeNodeProtocol: false,
});
