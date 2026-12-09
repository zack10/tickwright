// The page in production: the built files, and the same read-only relay as the dev server.
// Run by node itself (types stripped), so the image needs no build step for it.
import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { relay } from "./relay.ts";
import { staticFile } from "./static.ts";

const root = fileURLToPath(new URL("./dist", import.meta.url));
const api = process.env.TICKWRIGHT_API_URL || "http://localhost:3001";
const token = process.env.TICKWRIGHT_API_TOKEN || "";
const port = Number(process.env.PORT || 5180);
if (!token) {
  console.error("Set TICKWRIGHT_API_TOKEN");
  process.exit(1);
}

const forward = relay(api, token);
createServer((req, res) => {
  forward(req, res, async () => {
    // Everything here comes from the page's own files; the policy only lets those load, and never lets it be framed.
    const headers = {
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'",
    };
    const served = req.method === "GET" || req.method === "HEAD" ? await staticFile(root, req.url ?? "/") : null;
    if (!served) {
      res.writeHead(req.method === "GET" || req.method === "HEAD" ? 404 : 405, headers).end();
      return;
    }
    res.writeHead(200, { ...headers, "content-type": served.type, "cache-control": served.cache });
    if (req.method === "HEAD") res.end();
    else createReadStream(served.file).pipe(res);
  });
}).listen(port, () => console.log(`Tickwright page on port ${port}, reading ${api}`));
