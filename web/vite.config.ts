import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { relay } from "./relay.ts";

export default defineConfig(({ mode }) => {
  // Read here only. No VITE_ prefix, so nothing of this reaches the browser or the built files.
  const env = loadEnv(mode, process.cwd(), "TICKWRIGHT_");
  return {
    // No server.host: the page listens on this machine only.
    // cors off: by default Vite lets a page on any localhost port read the relay's answers, and so every run.
    server: { port: 5180, strictPort: true, cors: false },
    plugins: [
      react(),
      {
        name: "tickwright-read-only-relay",
        configureServer(server) {
          server.middlewares.use(relay(env.TICKWRIGHT_API_URL || "http://localhost:3001", env.TICKWRIGHT_API_TOKEN || ""));
        },
      },
    ],
  };
});
