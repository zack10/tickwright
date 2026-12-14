import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { defineConfig, loadEnv } from "vite";
import { relay } from "./relay.ts";

export default defineConfig(({ mode }) => {
  // Read here only. No VITE_ prefix, so nothing of this reaches the browser or the built files.
  const env = loadEnv(mode, process.cwd(), "TICKWRIGHT_");
  return {
    // The page's own build, set by the image build; shown beside the app's (src/shared/Build.tsx).
    // The changelog is the What's new page's text (src/whatsnew/WhatsNewScreen.tsx); it sits one folder up, in the image too.
    define: {
      __PAGE_BUILD__: JSON.stringify(process.env.GIT_BUILD || "unknown"),
      __CHANGELOG__: JSON.stringify(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8")),
    },
    // No server.host: the page listens on this machine only.
    // cors off: by default Vite lets a page on any localhost port read the relay's answers, and so every run.
    server: { port: 5180, strictPort: true, cors: false },
    plugins: [
      react(),
      {
        name: "tickwright-relay",
        configureServer(server) {
          server.middlewares.use(relay(env.TICKWRIGHT_API_URL || "http://localhost:3001", env.TICKWRIGHT_API_TOKEN || ""));
        },
      },
    ],
  };
});
