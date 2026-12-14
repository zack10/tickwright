process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const { llm, modelSetting, saveModel } = require("../dist/services/modelSetup");
const { decrypt } = require("../dist/utils/crypto");

let project;
const sent = [];
prisma.project.findFirst = async () => project;
prisma.project.count = async () => 0;
prisma.project.create = async ({ data }) => (project = { id: "p", ...data, agents: [] });
prisma.agent.create = async ({ data }) => project.agents.push({ id: "a", ...data });
prisma.agent.update = async ({ data }) => Object.assign(project.agents[0], data);
llm.listModels = async (provider, key) => {
  sent.push([provider, key]);
  return [{ name: `${provider}-model` }];
};

test("saving a model stores its key encrypted, keeps it for the same provider only, and never returns it", async () => {
  const saved = await saveModel({ provider: "openai", model: "openai-model", apiKey: "first-key" });
  const { providers, ...stored } = saved;
  assert.ok(providers.some((item) => item.key === "openai"));
  assert.deepStrictEqual(stored, { provider: "openai", model: "openai-model", hasKey: true, otherProjects: 0 });
  assert.equal(project.name, "default");
  assert.equal(decrypt(project.agents[0].config.apiKey), "first-key");

  await saveModel({ provider: "openai", model: "openai-model" });
  assert.equal(decrypt(project.agents[0].config.apiKey), "first-key");

  await saveModel({ provider: "anthropic", model: "anthropic-model" });
  assert.equal((await modelSetting()).hasKey, false);
  assert.deepStrictEqual(sent.at(-1), ["anthropic", undefined]);
  assert.equal(project.agents.length, 1);
});

test("a model the provider does not offer, or a provider the server lacks, is refused", async () => {
  await assert.rejects(saveModel({ provider: "openai", model: "made-up" }), /does not offer/);
  await assert.rejects(saveModel({ provider: "nowhere", model: "x" }), /not configured/);
});
