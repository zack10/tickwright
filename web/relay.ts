// The only way the page reaches the API. The token stays in this Node process. The page reads, and
// it makes three kinds of change: deciding an approval, retrying a failed run, and the setup screens' model, GitHub, tickets and environment approval. Nothing
// else is passed on, even if its code tries.
import type { IncomingMessage, ServerResponse } from "node:http";

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// One page of a table: only the values the page's own controls send.
const PAGE = "page=[0-9]{1,6}|size=(10|20|50|100)";
// One filter of the Cost tab's summary: a plain value, no escapes, so nothing but a date, an id or a model name gets through.
const FILTER = `((from|to|repositoryId|model|outcome)=[A-Za-z0-9._:/-]{1,200}|sort=(createdAt|title|planTokens|changeTokens|roundTokens|tokens)|descending=(true|false)|${PAGE})`;
const TICKETS = `(repositoryId=${ID}|group=(running|waiting|blocked|done|canceled)|${PAGE})`;
const READS = [
  // The stored model prices (read only: adding or deleting one needs the API token and stays on the API).
  new RegExp("^/api/llm/prices$"),
  new RegExp(`^/api/llm/usage/summary(\\?${FILTER}(&${FILTER}){0,8})?$`),
  // The app's version and build, open without a token; it also lists whether the database and queue answer.
  new RegExp("^/health$"),
  new RegExp("^/api/repositories$"),
  // Which setup steps are done, as yes or no only.
  new RegExp("^/api/setup(/model|/github|/tickets|/repositories)?$"),
  new RegExp(`^/api/executions\\?workItemId=${ID}$`),
  new RegExp(`^/api/executions/tickets(\\?${TICKETS}(&${TICKETS}){0,3})?$`),
  new RegExp(`^/api/executions/${ID}(/tool-calls|/diff)?$`),
];
const DECISION = new RegExp(`^/api/executions/${ID}/approvals/(plan|publish)$`);
// What the setup screens change, each with its own fields. A key goes in and is never read back.
const SETUP: Array<[RegExp, string[]]> = [
  [/^\/api\/setup\/(model|models)$/, ["provider", "model", "apiKey", "projectId", "steps", "keys"]],
  [/^\/api\/setup\/project$/, ["projectId", "name", "monthlyTokens"]],
  [/^\/api\/setup\/project\/add$/, ["name"]],
  [/^\/api\/setup\/project\/remove$/, ["projectId"]],
  [/^\/api\/setup\/github\/app$/, ["code", "appId", "privateKey"]],
  [/^\/api\/setup\/github\/repository$/, ["installationId", "owner", "name", "projectId"]],
  [/^\/api\/setup\/tickets\/fields$/, ["source", "repositoryId", "values", "replaces"]],
  [/^\/api\/setup\/tickets\/check$/, ["source", "repositoryId", "values", "approvers", "taskTypes", "replaces"]],
  [/^\/api\/setup\/tickets$/, ["source", "repositoryId", "values", "approvers", "taskTypes", "confirmed", "replaces"]],
  [/^\/api\/setup\/tickets\/remove$/, ["id"]],
  [/^\/api\/setup\/tickets\/edit$/, ["id"]],
  [/^\/api\/setup\/repositories\/people$/, ["repositoryId"]],
  [/^\/api\/setup\/repositories\/move$/, ["repositoryId", "projectId"]],
  [/^\/api\/setup\/repositories\/reviewers$/, ["repositoryId", "reviewers", "reviewBots"]],
  [/^\/api\/setup\/repositories\/limits$/, ["repositoryId", "maxRunSeconds", "maxAgentSteps", "maxRunTokens", "maxChangedFiles", "maxInstructionChars"]],
  // Retrying a failed or blocked run, with the models chosen for it.
  [new RegExp(`^/api/executions/${ID}/retry$`), ["models"]],
  // Approving the environment a run proposed: only the hash of what the page showed.
  [/^\/api\/repositories\/[0-9a-f-]{36}\/environment\/approve$/, ["proposalHash"]],
];
const setupFields = (url: string) => SETUP.find(([path]) => path.test(url))?.[1];
// A site that points its own domain at this machine sends its own name here.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const MAX_BODY = 8_000;

/** Why a request is refused, or null when it may be passed on. */
export const refusal = (method: string | undefined, url: string, host: string | undefined, origin?: string, contentType?: string) => {
  if (!LOCAL_HOST.test(host ?? "")) return { status: 403, message: "This page only answers on this machine" };
  if (method === "POST" && (DECISION.test(url) || setupFields(url))) {
    // Any site you visit can make your browser POST to this machine; only the page itself sends its own origin.
    if (origin !== `http://${host}`) return { status: 403, message: "A change must come from this page" };
    if (!contentType?.startsWith("application/json")) return { status: 415, message: "A change is sent as JSON" };
    return null;
  }
  if (method !== "GET") return { status: 405, message: "This page cannot make that change" };
  if (!READS.some((pattern) => pattern.test(url))) return { status: 404, message: "Not something this page reads" };
  return null;
};

/** The fields of a decision the API accepts, or null when the body is anything else. */
export const decisionOf = (raw: string) => {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { approved, snapshotHash, comment, revise, answers, models, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length || typeof approved !== "boolean" || typeof snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(snapshotHash)) return null;
  if (comment !== undefined && (typeof comment !== "string" || comment.length > 2000)) return null;
  if (revise !== undefined && typeof revise !== "boolean") return null;
  if (answers !== undefined && !(Array.isArray(answers) && answers.length <= 10 && answers.every((answer) => typeof answer === "number" || (typeof answer === "string" && answer.length <= 1000)))) return null;
  if (models !== undefined && !isSteps(models)) return null;
  return { approved, snapshotHash, comment, revise, answers, models };
};

// A tracker's answers: one level of names, each a text or a list of texts.
const isText = (value: unknown) => typeof value === "string" || (Array.isArray(value) && value.every((item) => typeof item === "string"));
const isAnswers = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(isText);

// Fields that are lists of names.
const LISTS = ["reviewers", "reviewBots"];
// Fields that are numbers: a repository's run limits.
const NUMBERS = ["maxRunSeconds", "maxAgentSteps", "maxRunTokens", "maxChangedFiles", "maxInstructionChars"];

const isTexts = (value: unknown) => isAnswers(value) && Object.values(value as object).every((text) => typeof text === "string");
/** A model per step, null for the project's main one. */
const isSteps = (value: unknown) =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((chosen) => chosen === null || (isTexts(chosen) && Object.keys(chosen as object).every((name) => name === "provider" || name === "model")));

/** The fields of a setup request, each a string (`values`: a tracker's answers; `taskTypes` and `keys`: a text per type or provider; `steps` and `models`: a model per step; `monthlyTokens`: a number, or null for none; LISTS: texts; NUMBERS), or null when the body is anything else. */
export const setupOf = (raw: string, fields: string[]) => {
  try {
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const fits = (name: string, value: unknown) =>
      name === "values" ? isAnswers(value) : name === "taskTypes" || name === "keys" ? isTexts(value) : name === "steps" || name === "models" ? isSteps(value) : name === "monthlyTokens" ? value === null || typeof value === "number" : LISTS.includes(name) ? Array.isArray(value) && isText(value) : NUMBERS.includes(name) ? typeof value === "number" : typeof value === "string";
    return Object.entries(body).every(([name, value]) => fields.includes(name) && fits(name, value)) ? body : null;
  } catch {
    return null;
  }
};

const readBody = async (req: IncomingMessage) => {
  let text = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    text += chunk;
    if (text.length > MAX_BODY) return null;
  }
  return text;
};

export const relay = (api: string, token: string) => async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
  const url = req.url ?? "";
  if (!url.startsWith("/api") && !url.startsWith("/health")) return next();
  const reply = (status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(body);
  };
  const error = (status: number, message: string) => reply(status, JSON.stringify({ error: { message } }));
  const refused = refusal(req.method, url, req.headers.host, req.headers.origin, req.headers["content-type"]);
  if (refused) return error(refused.status, refused.message);
  if (!token) return error(500, "Set TICKWRIGHT_API_TOKEN in web/.env.local");
  const changing = req.method === "POST";
  let body: string | undefined;
  if (changing) {
    const sent = (await readBody(req)) ?? "";
    const fields = setupFields(url);
    const change = fields ? setupOf(sent, fields) : decisionOf(sent);
    if (!change) return error(400, "That is not a change this page can send");
    body = JSON.stringify(change);
  }
  try {
    const upstream = await fetch(`${api}${url}`, {
      method: changing ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(changing ? { "content-type": "application/json" } : {}) },
      body,
      redirect: "error",
    });
    // The page shares the API's per-minute limit with everything else on this machine, so it must see what is left.
    const remaining = upstream.headers.get("ratelimit-remaining");
    reply(upstream.status, await upstream.text(), remaining ? { "ratelimit-remaining": remaining } : {});
  } catch {
    error(502, `The API at ${api} is not answering`);
  }
};
