import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // "@/…" is src/, the import style shadcn/ui components use.
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    port: 5173,
    // The API runs on the server process; keeping one origin keeps cookies simple.
    proxy: { "/api": "http://localhost:3000", "/healthz": "http://localhost:3000" },
  },
});
