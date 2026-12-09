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
    strictPort: true,
    // Everything the server answers goes through here, so in development the whole app has one
    // address (PUBLIC_URL=http://localhost:5173): cookies stay simple, and an assistant's OAuth
    // sign-in reaches the web app's /login and /oauth/consent pages.
    proxy: Object.fromEntries(["/api", "/mcp", "/.well-known", "/plugins", "/healthz"].map((path) => [path, "http://localhost:3000"])),
    // pnpm dev:tunnel serves the app on a temporary public address; Vite answers only that host besides localhost.
    allowedHosts: process.env.SUPABODY_DEV_TUNNEL_HOST ? [process.env.SUPABODY_DEV_TUNNEL_HOST] : [],
    // Through the tunnel the page is on HTTPS port 443, so live reload connects there too.
    ...(process.env.SUPABODY_DEV_TUNNEL_HOST ? { hmr: { clientPort: 443 } } : {}),
  },
});
