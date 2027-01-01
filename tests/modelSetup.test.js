process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const { llm, modelSetting, saveModel } = require("../dist/services/modelSetup");
const { decrypt, encrypt } = require("../dist/utils/crypto");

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
const row = (model, at, tokens) => ({ projectId: "q", repositoryId: "r", provider: "openai", model, at, inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0 });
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
    { id: "p", name: "default", empty: true, repositories: [], provider: "openai", model: "openai-model", hasKey: true, monthlyTokens: undefined, month: { tokens: 0, cost: 0, lastTokens: 0, costPerMillion: null } },
    { id: "q", name: "other", empty: false, repositories: [{ id: "r", busy: true, name: "acme/shop", tokens: 2_000_000, runs: 2 }], provider: "openai", model: "old", hasKey: true, monthlyTokens: 50_000_000, month: { tokens: 2_000_000, cost: 11, lastTokens: 8_000_000, costPerMillion: 1 } },
  ]);
  assert.deepStrictEqual([limits.day, limits.usedToday, limits.run > 0], [100, 60, true]);
  assert.equal(project.name, "default");
  assert.equal(decrypt(project.agents[0].config.apiKey), "first-key");

  await saveModel({ provider: "openai", model: "openai-model" });
  assert.equal(decrypt(project.agents[0].config.apiKey), "first-key");

  await saveModel({ provider: "anthropic", model: "anthropic-model" });
  assert.equal((await modelSetting()).projects[0].hasKey, false);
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
