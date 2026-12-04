import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Dev: the API (and its WebSockets and SSE) is proxied to the dev server from
// config/server.dev.yaml, so cookies stay same-origin. The proxy keeps the browser's Host and
// Origin, which config/server.dev.yaml lists in http.public_origins.
const API_TARGET = process.env["DOGGODASH_API_URL"] ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: API_TARGET, ws: true, changeOrigin: false },
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    target: "es2022",
  },
});
