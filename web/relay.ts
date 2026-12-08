// The only way the page reaches the API. The token stays in this Node process, and only the reads
// the page makes are passed on, so the page cannot change anything even if its code tries to.
import type { IncomingMessage, ServerResponse } from "node:http";

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const READS = [
  new RegExp("^/api/repositories$"),
  new RegExp(`^/api/executions(\\?(repositoryId|workItemId)=${ID})?$`),
  new RegExp(`^/api/executions/${ID}(/tool-calls|/diff)?$`),
];
// A site that points its own domain at this machine sends its own name here.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/** Why a request is refused, or null when it may be passed on. */
export const refusal = (method: string | undefined, url: string, host: string | undefined) => {
  if (!LOCAL_HOST.test(host ?? "")) return { status: 403, message: "This page only answers on this machine" };
  if (method !== "GET") return { status: 405, message: "This page can only read" };
  if (!READS.some((pattern) => pattern.test(url))) return { status: 404, message: "Not something this page reads" };
  return null;
};

export const relay = (api: string, token: string) => async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
  const url = req.url ?? "";
  if (!url.startsWith("/api")) return next();
  const reply = (status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(body);
  };
  const error = (status: number, message: string) => reply(status, JSON.stringify({ error: { message } }));
  const refused = refusal(req.method, url, req.headers.host);
  if (refused) return error(refused.status, refused.message);
  if (!token) return error(500, "Set TICKWRIGHT_API_TOKEN in web/.env.local");
  try {
    const upstream = await fetch(`${api}${url}`, { headers: { authorization: `Bearer ${token}` }, redirect: "error" });
    // The page shares the API's per-minute limit with everything else on this machine, so it must see what is left.
    const remaining = upstream.headers.get("ratelimit-remaining");
    reply(upstream.status, await upstream.text(), remaining ? { "ratelimit-remaining": remaining } : {});
  } catch {
    error(502, `The API at ${api} is not answering`);
  }
};
