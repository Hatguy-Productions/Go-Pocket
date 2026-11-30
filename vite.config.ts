import { defineConfig } from "vite";

// The app is served from https://<user>.github.io/<repo>/ on GitHub Pages, so the
// base path comes from the BASE_PATH variable the deploy workflow sets.
export default defineConfig({
  base: process.env.BASE_PATH || "./",
  publicDir: "public",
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
