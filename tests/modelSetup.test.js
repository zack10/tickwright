process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const { llm, modelSetting, saveModel } = require("../dist/services/modelSetup");
const { decrypt, encrypt } = require("../dist/utils/crypto");

let project;
const sent = [];
const other = { id: "q", name: "other", agents: [{ id: "b", provider: "openai", model: "old", config: { apiKey: encrypt("other-key") } }] };
prisma.project.findFirst = async ({ where }) => (where.id ? [other].find((item) => item.id === where.id) : project) ?? null;
prisma.project.findMany = async () => [project, other].filter(Boolean);
prisma.project.create = async ({ data }) => (project = { id: "p", ...data, agents: [] });
prisma.agent.create = async ({ data }) => project.agents.push({ id: "a", ...data });
prisma.agent.update = async ({ where, data }) => Object.assign([project, other].flatMap((item) => item.agents).find((agent) => agent.id === where.id), data);
llm.listModels = async (provider, key) => {
  sent.push([provider, key]);
  return [{ name: `${provider}-model` }];
};

test("saving a model stores its key encrypted, keeps it for the same provider only, and never returns it", async () => {
  const saved = await saveModel({ provider: "openai", model: "openai-model", apiKey: "first-key" });
  const { providers, projects } = saved;
  assert.ok(providers.some((item) => item.key === "openai"));
  assert.deepStrictEqual(projects, [
    { id: "p", name: "default", provider: "openai", model: "openai-model", hasKey: true },
    { id: "q", name: "other", provider: "openai", model: "old", hasKey: true },
  ]);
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
