// Which file of the built page a URL names. Nothing outside the build folder may ever be answered.
import { stat } from "node:fs/promises";
import path from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".png": "image/png",
};

/** The file to send for a URL path, or null for a 404. A path is never a directory or a way out of `root`. */
export const staticFile = async (root: string, url: string) => {
  let name: string;
  try {
    name = decodeURIComponent(new URL(url, "http://local").pathname);
  } catch {
    return null;
  }
  if (name.includes("\0")) return null;
  const file = path.resolve(root, `.${name === "/" ? "/index.html" : name}`);
  if (!file.startsWith(path.resolve(root) + path.sep)) return null;
  const found = await stat(file).catch(() => null);
  if (!found?.isFile()) return null;
  // Built assets carry a hash of their content in their name; the page itself must be fetched again.
  const hashed = file.includes(`${path.sep}assets${path.sep}`);
  return { file, type: TYPES[path.extname(file)] ?? "application/octet-stream", cache: hashed ? "public, max-age=31536000, immutable" : "no-cache" };
};
