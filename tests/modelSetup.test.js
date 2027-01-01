process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const { checkRunModels, llm, modelSetting, modelsFor, saveModel } = require("../dist/services/modelSetup");
const { decrypt, encrypt } = require("../dist/utils/crypto");
const { agentForRun } = require("../dist/utils/agentConfig");
const { resolveAgentCalls } = require("../dist/services/agentGraph/agentCalls");

let project;
const sent = [];
const other = { id: "q", name: "other", repositories: [{ id: "r", owner: "acme", name: "shop", _count: { executions: 1 } }], monthlyTokens: 50_000_000, _count: { repositories: 1, executions: 2 }, agents: [{ id: "b", provider: "openai", model: "old", config: { apiKey: encrypt("other-key") } }] };
prisma.project.findFirst = async ({ where }) => (where.id ? [other].find((item) => item.id === where.id) : project) ?? null;
prisma.project.findMany = async () => [project, other].filter(Boolean);
prisma.project.create = async ({ data }) => (project = { id: "p", ...data, repositories: [], agents: [], _count: { repositories: 0, executions: 0 } });
prisma.agent.create = async ({ data }) => project.agents.push({ id: "a", ...data });
prisma.agent.update = async ({ where, data }) => Object.assign([project, other].flatMap((item) => item.agents).find((agent) => agent.id === where.id), data);
llm.usageToday = async () => ({ used: 60, limit: 100, resetsAt: new Date(0) });
// "other" used 2M tokens this month in two runs, one of them on another model, and 8M last month.
const day = (offset) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + offset, 1));
const row = (model, at, tokens) => ({ projectId: "q", repositoryId: "r", purpose: "agent.v1", provider: "openai", model, at, inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0 });
prisma.$queryRaw = async (sql) => (sql.join("").includes("DISTINCT") ? [{ projectId: "q", repositoryId: "r", runs: 2 }] : [row("old", day(0), 1_000_000), row("big", day(0), 1_000_000), row("old", day(-1), 8_000_000)]);
prisma.modelPrice.findMany = async () => [["old", 1], ["big", 10]].map(([model, inputPer1M]) => ({ provider: "openai", model, inputPer1M, cachedPer1M: null, outputPer1M: 0, validFrom: new Date(0) }));
llm.listModels = async (provider, key) => {
  sent.push([provider, key]);
  return [{ name: `${provider}-model` }];
};

test("saving a model stores its key encrypted, keeps it for the same provider only, and never returns it", async () => {
  const saved = await saveModel({ provider: "openai", model: "openai-model", apiKey: "first-key" });
  const { providers, projects, limits } = saved;
  assert.ok(providers.some((item) => item.key === "openai"));
  assert.deepStrictEqual(projects, [
    { id: "p", name: "default", empty: true, repositories: [], provider: "openai", model: "openai-model", steps: { plan: null, code: null, review: null }, keys: ["openai"], monthlyTokens: undefined, month: { tokens: 0, cost: 0, lastTokens: 0, costPerMillion: null } },
    { id: "q", name: "other", empty: false, repositories: [{ id: "r", busy: true, name: "acme/shop", tokens: 2_000_000, runs: 2 }], provider: "openai", model: "old", steps: { plan: null, code: null, review: null }, keys: ["openai"], monthlyTokens: 50_000_000, month: { tokens: 2_000_000, cost: 11, lastTokens: 8_000_000, costPerMillion: 1 } },
  ]);
  assert.deepStrictEqual([limits.day, limits.usedToday, limits.run > 0], [100, 60, true]);
  assert.equal(project.name, "default");
  assert.equal(decrypt(project.agents[0].config.apiKey), "first-key");

  await saveModel({ provider: "openai", model: "openai-model" });
  assert.equal(decrypt(project.agents[0].config.apiKey), "first-key");

  await saveModel({ provider: "anthropic", model: "anthropic-model" });
  assert.deepStrictEqual((await modelSetting()).projects[0].keys, ["openai"], "the old provider's key stays, for going back or for one step");
  assert.equal("apiKey" in project.agents[0].config, false);
  assert.deepStrictEqual(sent.at(-1), ["anthropic", undefined]);
  assert.equal(project.agents.length, 1);
});

test("a chosen project's model is changed with its own key, and no other project's", async () => {
  const before = structuredClone(project);
  await saveModel({ provider: "openai", model: "openai-model", projectId: "q" });
  assert.deepStrictEqual(sent.at(-1), ["openai", "other-key"]);
  assert.equal(other.agents[0].model, "openai-model");
  assert.equal(decrypt(other.agents[0].config.apiKey), "other-key");
  assert.deepStrictEqual(project, before);
  await assert.rejects(saveModel({ provider: "openai", model: "openai-model", projectId: "gone" }), /Project not found/);
});

test("a model the provider does not offer, or a provider the server lacks, is refused", async () => {
  await assert.rejects(saveModel({ provider: "openai", model: "made-up" }), /does not offer/);
  await assert.rejects(saveModel({ provider: "nowhere", model: "x" }), /not configured/);
});

test("each step runs on its own model with that provider's key, and a step without one on the main model", async () => {
  const agent = project.agents[0];
  agent.config = { reasoningEffort: { triage: "low" } };
  const reviewer = { provider: "anthropic", model: "anthropic-model" };
  const saved = await saveModel({ provider: "openai", model: "openai-model", keys: { openai: "main-key", anthropic: "second-key" }, steps: { review: reviewer } });
  assert.deepStrictEqual([saved.projects[0].steps, saved.projects[0].keys], [{ plan: null, code: null, review: reviewer }, ["anthropic", "openai"]]);
  assert.equal(JSON.stringify(agent.config).includes("second-key"), false, "stored encrypted");
  const calls = resolveAgentCalls(agent);
  assert.deepStrictEqual([calls.agentModel, calls.agentApiKey], ["openai-model", "main-key"]);
  assert.deepStrictEqual(calls.callModels, { reviewer: { ...reviewer, apiKey: "second-key" }, review: { ...reviewer, apiKey: "second-key" } });

  // The main model moves to the reviewer's provider: coding stays on the old one, each with its own key.
  await saveModel({ ...reviewer, steps: { code: { provider: "openai", model: "openai-model" }, review: null } });
  const moved = resolveAgentCalls(agent);
  assert.deepStrictEqual([moved.agentApiKey, Object.keys(moved.callModels)], ["second-key", ["agent", "implement", "analyze"]]);
  assert.equal(moved.callModels.agent.apiKey, "main-key");
  assert.deepStrictEqual(agent.config.reasoningEffort, { triage: "low" });
});

test("a step keeps what the API set for its calls until it is changed, and a new key replaces the one stored with a call", async () => {
  const agent = project.agents[0];
  const call = { provider: "anthropic", model: "anthropic-model" };
  const models = { triage: { provider: "openai", model: "tiny" }, planner: { ...call, apiKey: encrypt("call-key") } };
  Object.assign(agent, { provider: "openai", model: "openai-model", config: { apiKey: encrypt("main-key"), models, reviewer: call } });
  await saveModel({ provider: "openai", model: "openai-model", steps: { plan: call, code: null, review: call } });
  assert.deepStrictEqual([agent.config.models, agent.config.reviewer], [models, call]);
  await saveModel({ provider: "openai", model: "openai-model", keys: { anthropic: "new-key" } });
  const calls = resolveAgentCalls(agent).callModels;
  assert.deepStrictEqual([calls.planner.apiKey, calls.reviewer.apiKey, calls.triage.model], ["new-key", "new-key", "tiny"]);
  await saveModel({ provider: "openai", model: "openai-model", steps: { plan: null, review: null } });
  assert.deepStrictEqual([agent.config.models, "reviewer" in agent.config], [{}, false]);
});

test("a step's model is checked with its provider, and one that was not changed is not asked for again", async () => {
  const agent = project.agents[0];
  const before = structuredClone(agent);
  await assert.rejects(saveModel({ provider: "openai", model: "openai-model", steps: { code: { provider: "anthropic", model: "made-up" } } }), /does not offer made-up/);
  await assert.rejects(saveModel({ provider: "openai", model: "openai-model", steps: { code: { provider: "nowhere", model: "x" } } }), /not configured/);
  assert.deepStrictEqual(agent, before);
  const asked = sent.length;
  await saveModel({ provider: "openai", model: "openai-model", steps: { code: { provider: "anthropic", model: "anthropic-model" } } });
  assert.deepStrictEqual(sent.slice(asked), [["anthropic", "new-key"]]);
});

test("the models come with what each step of a usual run would cost, and nothing is made up for a step or price that is missing", async () => {
  const usage = (id, purpose, inputTokens) => ({ id, purpose, inputTokens, cachedInputTokens: 0, outputTokens: 0 });
  const raw = prisma.$queryRaw;
  // Two runs; only one of them got to coding.
  prisma.$queryRaw = async () => [usage("1", "planner.v1", 1_000_000), usage("1", "triage.v1", 1_000_000), usage("2", "planner.v1", 2_000_000), usage("1", "agent.v2", 4_000_000)];
  llm.listModels = async () => [{ name: "old" }, { name: "no-price" }];
  assert.deepStrictEqual(await modelsFor("openai"), { models: ["no-price", "old"], costs: { old: { plan: 2, code: 4, review: null } } });
  prisma.$queryRaw = raw;
});

test("a run uses its own models for the steps chosen and the project's for the rest, and the project is not changed", () => {
  const big = { provider: "anthropic", model: "big" };
  const config = { apiKey: encrypt("main-key"), models: { planner: { ...big, apiKey: encrypt("call-key") }, reviewer: big } };
  const agent = { provider: "openai", model: "small", config };
  const before = structuredClone(agent);
  assert.equal(agentForRun(agent, null), agent);
  const calls = resolveAgentCalls(agentForRun(agent, { plan: { provider: "openai", model: "tiny" }, code: { provider: "anthropic", model: "huge" } }));
  const used = (name) => [calls.callModels[name].model, calls.callModels[name].apiKey];
  assert.deepStrictEqual([used("planner"), used("triage"), used("agent")], [["tiny", "main-key"], ["tiny", "main-key"], ["huge", "call-key"]], "also when the only key was stored with a call the run replaces");
  assert.equal(calls.callModels.reviewer.model, "big");
  assert.deepStrictEqual(agent, before);
});

test("a model chosen for a run must be one its project can use, and one it already had is not asked for again", async () => {
  const agent = project.agents[0];
  Object.assign(agent, { provider: "openai", model: "small", config: { apiKey: encrypt("main-key") } });
  const choice = (model) => ({ provider: "openai", model });
  // No project id: the setup's own project, as elsewhere in this file.
  let run = { models: { code: choice("kept") }, repository: {} };
  prisma.execution = { findUnique: async () => run };
  llm.listModels = async (provider, key) => (sent.push([provider, key]), [{ name: "small" }, { name: "big" }]);
  const asked = sent.length;
  await checkRunModels("e", { code: choice("kept"), review: null });
  assert.equal(sent.length, asked);
  await checkRunModels("e", { code: choice("big") });
  assert.deepStrictEqual(sent.at(-1), ["openai", "main-key"]);
  await assert.rejects(checkRunModels("e", { code: choice("made-up") }), /does not offer made-up/);
  await assert.rejects(checkRunModels("e", { code: { provider: "nowhere", model: "x" } }), /not configured/);
  // Its repository is in another project now: what was chosen before is checked with that project's key.
  run = { ...run, repository: { projectId: "q" } };
  await assert.rejects(checkRunModels("e", { code: choice("kept") }), /does not offer kept/);
  assert.deepStrictEqual(sent.at(-1), ["openai", "other-key"]);
});
