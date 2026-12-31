process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const { config } = require("../dist/config");
const { runLimitsSchema } = require("../dist/routes/executionRoutes");
const { repositoryPeople, repositoryViews, saveReviewers, saveRunLimits } = require("../dist/services/repositoryView");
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

test("a repository's run limits show its own values, else the server's defaults, and a stored 20 changed files is the default", async (t) => {
  const real = prisma.repository.findMany;
  t.after(() => (prisma.repository.findMany = real));
  prisma.repository.findMany = async () => [
    { ...repository("shop", "o", "other"), executionPolicy: { maxChangedFiles: 20, maxRunSeconds: 5400, protectedPaths: ["x"] } },
    { ...repository("web", "d", "default"), executionPolicy: null },
  ];
  const [shop, web] = await repositoryViews();
  assert.deepStrictEqual(shop.limits.maxRunSeconds, { min: 300, max: 14400, standard: config.executionMaxDurationSeconds, own: 5400 });
  assert.equal(shop.limits.maxChangedFiles.own, null);
  assert.deepStrictEqual(Object.values(web.limits).map((limit) => limit.own), [null, null, null, null, null]);
  assert.deepStrictEqual(
    Object.values(web.limits).map((limit) => limit.standard),
    [config.executionMaxDurationSeconds, config.agentMaxSteps, config.executionMaxTokens, 20, 20000],
  );
});

test("saving run limits changes only those five, and one left out goes back to the default", async () => {
  const executionPolicy = { maxChangedFiles: 12, maxAgentSteps: 80, protectedPaths: ["infra/"], botRoundsStart: true };
  prisma.repository.findFirst = async ({ where }) => (where.id === "shop" ? { id: "shop", executionPolicy } : null);
  let saved;
  prisma.repository.update = async ({ data }) => (saved = data);
  await saveRunLimits({ repositoryId: "shop", maxRunTokens: 2500000, maxAgentSteps: 90 });
  assert.deepStrictEqual(saved, { executionPolicy: { protectedPaths: ["infra/"], botRoundsStart: true, maxRunTokens: 2500000, maxAgentSteps: 90 } });
  await assert.rejects(saveRunLimits({ repositoryId: "gone" }), /No such repository/);
});

test("the run limits route takes only the five limits, each within the range the page shows", () => {
  const repositoryId = "11111111-1111-4111-8111-111111111111";
  const ok = (limits) => runLimitsSchema.safeParse({ repositoryId, ...limits }).success;
  assert.ok(ok({}));
  assert.ok(ok({ maxRunSeconds: 300, maxAgentSteps: 200, maxRunTokens: 200000, maxChangedFiles: 1, maxInstructionChars: 200000 }));
  for (const bad of [{ maxRunSeconds: 299 }, { maxAgentSteps: 201 }, { maxRunTokens: 200000.5 }, { maxChangedFiles: 0 }, { maxInstructionChars: "5000" }, { protectedPaths: [] }]) assert.ok(!ok(bad), JSON.stringify(bad));
});
