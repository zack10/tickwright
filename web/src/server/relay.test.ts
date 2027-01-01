import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { relay } from "../../relay";

// The relay itself, between a made-up API and a made-up page: what reaches the API, and with what.
describe("deciding an approval through the relay", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const hash = "b".repeat(64);
  const seen: Array<{ method?: string; url?: string; authorization?: string; body: string }> = [];
  let api: Server;
  let page: Server;
  let host = "";

  beforeAll(async () => {
    api = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const forward = relay(`http://127.0.0.1:${(api.address() as AddressInfo).port}`, "secret-token");
    page = createServer((req, res) => forward(req, res, () => res.writeHead(404).end()));
    await new Promise<void>((resolve) => page.listen(0, "127.0.0.1", resolve));
    host = `127.0.0.1:${(page.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    api.close();
    page.close();
  });

  const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`http://${host}${path}`, { method: "POST", body, headers: { origin: `http://${host}`, "content-type": "application/json", ...headers } });

  it("reads which setup steps are done", async () => {
    expect((await fetch(`http://${host}/api/setup`)).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/setup" });
  });

  it("sends a setup change only from the page, and only its own fields", async () => {
    const change = { projectId: "p", provider: "openai", model: "m", apiKey: "k" };
    expect((await post("/api/setup/model", JSON.stringify(change))).status).toBe(200);
    expect(JSON.parse(seen.at(-1)!.body)).toEqual(change);
    const before = seen.length;
    expect((await post("/api/setup/model", JSON.stringify(change), { origin: "http://evil.example" })).status).toBe(403);
    expect((await post("/api/setup/model", JSON.stringify({ ...change, config: {} }))).status).toBe(400);
    expect((await post("/api/agents", JSON.stringify(change))).status).toBe(405);
    expect((await post("/api/setup/model", JSON.stringify({ ...change, keys: { openai: 1 } }))).status).toBe(400);
    expect((await post("/api/setup/model", JSON.stringify({ ...change, steps: { plan: { provider: "openai", model: "m", apiKey: "k" } } }))).status).toBe(400);
    expect((await post("/api/setup/model", JSON.stringify({ ...change, steps: "m" }))).status).toBe(400);
    expect(seen.length).toBe(before);
    const steps = { ...change, steps: { plan: null, code: { provider: "openai", model: "m" } }, keys: { openai: "k" } };
    expect((await post("/api/setup/model", JSON.stringify(steps))).status).toBe(200);
    expect(JSON.parse(seen.at(-1)!.body)).toEqual(steps);
  });

  it("passes on a project's name and monthly allowance, a number or none, and nothing else of it", async () => {
    for (const change of [{ projectId: "p", name: "Website" }, { projectId: "p", monthlyTokens: 50_000_000 }, { projectId: "p", monthlyTokens: null }]) {
      expect((await post("/api/setup/project", JSON.stringify(change))).status).toBe(200);
      expect(JSON.parse(seen.at(-1)!.body)).toEqual(change);
    }
    const before = seen.length;
    expect((await post("/api/setup/project", JSON.stringify({ projectId: "p", monthlyTokens: "50" }))).status).toBe(400);
    expect((await post("/api/setup/project", JSON.stringify({ projectId: "p", isSetup: true }))).status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it("makes a project from a name only, and deletes one by its id only", async () => {
    expect((await post("/api/setup/project/add", JSON.stringify({ name: "Website" }))).status).toBe(200);
    expect((await post("/api/setup/project/remove", JSON.stringify({ projectId: "p" }))).status).toBe(200);
    const before = seen.length;
    expect((await post("/api/setup/project/add", JSON.stringify({ name: "Website", isSetup: true }))).status).toBe(400);
    expect((await post("/api/setup/project/remove", JSON.stringify({ projectId: ["p"] }))).status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it("moves a repository by the two ids only", async () => {
    expect((await post("/api/setup/repositories/move", JSON.stringify({ repositoryId: "r", projectId: "p" }))).status).toBe(200);
    const before = seen.length;
    expect((await post("/api/setup/repositories/move", JSON.stringify({ repositoryId: "r", projectId: "p", connectionId: "c" }))).status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it("gives each GitHub change only its own fields", async () => {
    expect((await post("/api/setup/github/app", JSON.stringify({ code: "c" }))).status).toBe(200);
    expect((await post("/api/setup/github/repository", JSON.stringify({ installationId: "1", owner: "o", name: "n", projectId: "p" }))).status).toBe(200);
    const before = seen.length;
    expect((await post("/api/setup/model", JSON.stringify({ code: "c" }))).status).toBe(400);
    expect((await post("/api/setup/github/app", JSON.stringify({ provider: "openai" }))).status).toBe(400);
    expect((await post("/api/repositories", JSON.stringify({ owner: "o" }))).status).toBe(405);
    expect(seen.length).toBe(before);
  });

  it("passes a tracker's answers as texts and lists of texts, nothing deeper", async () => {
    const change = (values: unknown) => JSON.stringify({ source: "TRELLO", repositoryId: "r", values });
    expect((await post("/api/setup/tickets/fields", change({ apiKey: "k", eligibleLists: ["Ready"] }))).status).toBe(200);
    expect((await post("/api/setup/tickets/remove", JSON.stringify({ id: "c" }))).status).toBe(200);
    const before = seen.length;
    expect((await post("/api/setup/tickets/remove", change({}))).status).toBe(400);
    expect((await post("/api/setup/tickets", change({ config: { boardId: "b" } }))).status).toBe(400);
    expect((await post("/api/integrations", JSON.stringify({ name: "x" }))).status).toBe(405);
    expect(seen.length).toBe(before);
  });

  it("passes a change to a saved ticket source: which one it replaces, as a text only", async () => {
    expect((await post("/api/setup/tickets/edit", JSON.stringify({ id: "c" }))).status).toBe(200);
    expect((await post("/api/setup/tickets/check", JSON.stringify({ source: "TRELLO", repositoryId: "r", values: {}, approvers: "", replaces: "c" }))).status).toBe(200);
    const before = seen.length;
    expect((await post("/api/setup/tickets/check", JSON.stringify({ source: "TRELLO", repositoryId: "r", values: {}, approvers: "", replaces: ["c"] }))).status).toBe(400);
    expect((await post("/api/setup/tickets/edit", JSON.stringify({ id: "c", values: {} }))).status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it("passes a ticket source's task types only as one text of labels per type", async () => {
    const check = (taskTypes: unknown) => post("/api/setup/tickets/check", JSON.stringify({ source: "TRELLO", repositoryId: "r", values: {}, approvers: "", taskTypes }));
    expect((await check({ feature: "enhancement,feature", refactor: "" })).status).toBe(200);
    const before = seen.length;
    expect((await check({ feature: ["enhancement"] })).status).toBe(400);
    expect((await check("feature")).status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it("passes a repository's reviewers and bots only as lists of names", async () => {
    const reviewers = (body: unknown) => post("/api/setup/repositories/reviewers", JSON.stringify(body));
    expect((await reviewers({ repositoryId: "r", reviewers: ["sam"], reviewBots: ["devin[bot]"] })).status).toBe(200);
    const before = seen.length;
    expect((await reviewers({ repositoryId: "r", reviewers: "sam", reviewBots: [] })).status).toBe(400);
    expect((await reviewers({ repositoryId: "r", reviewers: [{ login: "sam" }], reviewBots: [] })).status).toBe(400);
    expect((await reviewers({ repositoryId: "r", reviewers: [], reviewBots: [], executionPolicy: {} })).status).toBe(400);
    expect((await post("/api/setup/tickets/remove", JSON.stringify({ id: ["c"] }))).status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it("passes a repository's run limits only as numbers, and nothing else of its settings", async () => {
    const limits = (body: unknown, headers = {}) => post("/api/setup/repositories/limits", JSON.stringify(body), headers);
    const all = { repositoryId: "r", maxRunSeconds: 5400, maxAgentSteps: 80, maxRunTokens: 2_500_000, maxChangedFiles: 12, maxInstructionChars: 60_000 };
    expect((await limits(all)).status).toBe(200);
    expect(JSON.parse(seen.at(-1)!.body)).toEqual(all);
    expect((await limits({ repositoryId: "r" })).status).toBe(200);
    const before = seen.length;
    expect((await limits({ repositoryId: "r", maxRunSeconds: "5400" })).status).toBe(400);
    expect((await limits({ repositoryId: "r", protectedPaths: [] })).status).toBe(400);
    expect((await limits({ repositoryId: 5 })).status).toBe(400);
    expect((await limits(all, { origin: "http://evil.example" })).status).toBe(403);
    expect(seen.length).toBe(before);
  });

  it("passes an environment approval with its hash and nothing else", async () => {
    const url = "/api/repositories/11111111-1111-4111-8111-111111111111/environment/approve";
    expect((await post(url, JSON.stringify({ proposalHash: "h" }))).status).toBe(200);
    const before = seen.length;
    expect((await post(url, JSON.stringify({ proposalHash: "h", image: "x" }))).status).toBe(400);
    expect((await post("/api/repositories/11111111-1111-4111-8111-111111111111", JSON.stringify({ proposalHash: "h" }))).status).toBe(405);
    expect(seen.length).toBe(before);
  });

  it("passes a retry of a run, with only the models chosen for it", async () => {
    const url = `/api/executions/${id}/retry`;
    expect((await post(url, "{}")).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ method: "POST", url });
    const before = seen.length;
    expect((await post(url, JSON.stringify({ model: "x" }))).status).toBe(400);
    expect((await post(url, JSON.stringify({ models: { code: { provider: "openai", model: "m", apiKey: "k" } } }))).status).toBe(400);
    expect((await post(url, "{}", { origin: "http://evil.example" })).status).toBe(403);
    expect(seen.length).toBe(before);
    const models = { plan: null, code: { provider: "openai", model: "m" } };
    expect((await post(url, JSON.stringify({ models }))).status).toBe(200);
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ models });
    const decision = { approved: true, snapshotHash: hash, models };
    expect((await post(`/api/executions/${id}/approvals/plan`, JSON.stringify(decision))).status).toBe(200);
    expect(JSON.parse(seen.at(-1)!.body)).toEqual(decision);
    expect((await post(`/api/executions/${id}/approvals/plan`, JSON.stringify({ ...decision, models: "m" }))).status).toBe(400);
  });

  it("sends on only the decision, with the token the page never sees", async () => {
    const response = await post(`/api/executions/${id}/approvals/publish`, JSON.stringify({ approved: false, snapshotHash: hash, comment: "no", revise: true }));
    expect(response.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: `/api/executions/${id}/approvals/publish`, authorization: "Bearer secret-token" });
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ approved: false, snapshotHash: hash, comment: "no", revise: true });
  });

  it("passes the answers to a plan's questions, and only numbers and texts", async () => {
    const url = `/api/executions/${id}/approvals/plan`;
    expect((await post(url, JSON.stringify({ approved: true, snapshotHash: hash, answers: [1, "stop there"] }))).status).toBe(200);
    expect(JSON.parse(seen.at(-1)!.body).answers).toEqual([1, "stop there"]);
    const before = seen.length;
    for (const answers of ["1", [{ pick: 1 }], ["x".repeat(1001)], [null]]) expect((await post(url, JSON.stringify({ approved: true, snapshotHash: hash, answers }))).status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it("sends nothing on when the request is not a decision from this page", async () => {
    const before = seen.length;
    const url = `/api/executions/${id}/approvals/plan`;
    expect((await post(url, JSON.stringify({ approved: true, snapshotHash: hash }), { origin: "http://evil.example" })).status).toBe(403);
    expect((await post(url, JSON.stringify({ approved: true, snapshotHash: hash }), { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(url, JSON.stringify({ approved: true, snapshotHash: hash, cancel: true }))).status).toBe(400);
    expect((await post(url, "x".repeat(9_000))).status).toBe(400);
    expect((await post(`/api/executions/${id}/cancel`, "{}")).status).toBe(405);
    expect(seen.length).toBe(before);
  });
});
