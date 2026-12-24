process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const { repositoryPeople, repositoryViews, saveReviewers } = require("../dist/services/repositoryView");
const { registerSourceControlAdapter } = require("../dist/integrations/sourceControl");
const { sealIntegrationConfig } = require("../dist/services/integrationConfigService");

const repository = (id, projectId, project, environmentProposal = null) => ({ id, owner: "acme", name: id, projectId, project: { name: project }, environmentProposal, reviewers: [], reviewBots: [] });
prisma.repository.findMany = async () => [
  repository("shop", "o", "other", { hash: "h", executionId: "e", rationale: "r", toolchain: { image: "img", checks: { test: ["t"] } } }),
  repository("web", "d", "default"),
];
prisma.integrationConnection.findMany = async () => [
  { id: "1", type: "GITHUB_ISSUES", lastError: null, lastSyncedAt: null, encryptedConfig: sealIntegrationConfig({ repositoryId: "shop", owner: "acme", repo: "shop", eligibleLabel: "agent", installationId: "secret-7" }) },
  { id: "2", type: "GITHUB_ISSUES", lastError: null, lastSyncedAt: null, encryptedConfig: { ciphertext: "broken" } },
];

test("every project's repositories are listed with their sources and waiting environment, without secrets", async () => {
  const views = await repositoryViews();
  assert.deepStrictEqual(views.map((view) => [view.name, view.project, view.sources.length]), [["acme/shop", "other", 1], ["acme/web", "default", 0]]);
  assert.equal(views[0].environment.hash, "h");
  assert.deepEqual(views[0].environment.dependencyFiles, [], "a proposal from before the list existed");
  assert.equal(views[1].environment, null);
  assert.ok(!JSON.stringify(views).includes("secret-7"));
});

test("reviewers are offered from the code host's collaborators, typed when it will not list them, and saved as plain logins", async () => {
  let collaborators = async () => ["sam", "kim"];
  registerSourceControlAdapter({ type: "FAKE_HOST", collaborators: async () => collaborators() });
  const stored = { id: "shop", owner: "acme", name: "shop", provider: "FAKE_HOST", connectionId: null, active: true };
  prisma.repository.findFirst = async ({ where }) => (where.id === "shop" ? stored : null);
  assert.deepStrictEqual((await repositoryPeople({ repositoryId: "shop" })).people, [{ value: "sam", label: "sam" }, { value: "kim", label: "kim" }]);
  collaborators = async () => {
    throw new Error("Resource not accessible by integration");
  };
  assert.equal((await repositoryPeople({ repositoryId: "shop" })).people, undefined);
  await assert.rejects(repositoryPeople({ repositoryId: "gone" }), /No such repository/);

  let saved;
  prisma.repository.update = async ({ data }) => (saved = data);
  await saveReviewers({ repositoryId: "shop", reviewers: ["@Sam", " kim ", "sam", "@Sam"], reviewBots: ["devin-ai-integration[bot]", ""] });
  assert.deepStrictEqual(saved, { reviewers: ["Sam", "kim"], reviewBots: ["devin-ai-integration[bot]"] });
});
