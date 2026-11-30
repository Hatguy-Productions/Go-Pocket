import { defineConfig, type Plugin } from "vite";
import path from "node:path";
import { writePrecacheList } from "./tools/precache.mjs";

/** After building, give the service worker the full list of app files for offline use. */
function precache(): Plugin {
  let outDir = "dist";
  return {
    name: "go-pocket-precache",
    apply: "build",
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
    closeBundle() {
      const r = writePrecacheList(outDir);
      console.log(`Offline: ${r.files} files listed for the service worker (version ${r.version}).`);
    },
  };
}

// The app is served from https://<user>.github.io/<repo>/ on GitHub Pages, so the
// base path comes from the BASE_PATH variable the deploy workflow sets.
export default defineConfig({
  base: process.env.BASE_PATH || "./",
  publicDir: "public",
  plugins: [precache()],
  build: {
    outDir: "dist",
    target: "es2022",
    chunkSizeWarningLimit: 4000,
  },
  worker: { format: "es" },
  server: {
    // Lets threaded WebAssembly run during local testing.
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
});
