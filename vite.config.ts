import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const API = `http://127.0.0.1:${process.env.PREVIEW_PORT || process.env.REVIEW_PORT || 4317}`;

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true, chunkSizeWarningLimit: 4000 },
  worker: { format: "es" },
  server: {
    port: 5173,
    proxy: { "/api": { target: API, changeOrigin: false } },
  },
});
