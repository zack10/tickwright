process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const { repositoryViews } = require("../dist/services/repositoryView");
const { sealIntegrationConfig } = require("../dist/services/integrationConfigService");

const repository = (id, projectId, project, environmentProposal = null) => ({ id, owner: "acme", name: id, projectId, project: { name: project }, environmentProposal });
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
  assert.equal(views[1].environment, null);
  assert.ok(!JSON.stringify(views).includes("secret-7"));
});
