const test = require("node:test");
const assert = require("node:assert");
const prisma = require("../dist/db").default;
const rabbitMQService = require("../dist/services/rabbitMQService").default;
const { addProject, removeProject, HELD_FOR_ALLOWANCE, heldForAllowance, monthOf, saveProject, startOfUtcMonth, withHeld } = require("../dist/services/projectAllowance");
const { flushOutbox } = require("../dist/services/outboxService");

// Run "a" is in a project that used 50M of 50M, "b" in one that used 49M of 50M, "c" in one with no allowance.
const projects = { a: ["full", 50_000_000], b: ["room", 50_000_000], c: ["free", null] };
prisma.execution.findMany = async ({ where }) =>
  where.id.in.filter((id) => projects[id][1] !== null).map((id) => ({ id, projectId: projects[id][0], project: { monthlyTokens: projects[id][1] } }));
prisma.$queryRaw = async () => [{ projectId: "full", tokens: 50_000_000 }, { projectId: "room", tokens: 49_000_000 }];
const message = (id, topic, aggregateId, payload = {}) => ({ id, topic, aggregateId, payload: { executionId: aggregateId, ...payload } });

test("a used up allowance holds new plans and runs of that project, and nothing that is already going", async () => {
  const held = await heldForAllowance([
    message("1", "execution.plan", "a"),
    message("2", "execution.run", "a"),
    message("3", "execution.run", "a", { resumed: true }),
    message("4", "execution.publish", "a"),
    message("5", "execution.run", "b"),
    message("6", "execution.run", "c"),
  ]);
  assert.deepStrictEqual([...held], ["1", "2"]);
});

test("a held message is not sent and stays pending, to be asked again later", async () => {
  const sent = [];
  const updates = {};
  prisma.outboxEvent.findMany = async () => [message("1", "execution.run", "a"), message("2", "execution.run", "b")];
  prisma.outboxEvent.update = async ({ where, data }) => (updates[where.id] = data);
  rabbitMQService.publish = async (topic, body) => sent.push(body.messageId);
  await flushOutbox();
  assert.deepStrictEqual(sent, ["2"]);
  assert.equal(updates["1"].status, undefined);
  assert.equal(updates["1"].lastError, HELD_FOR_ALLOWANCE);
  assert.ok(updates["1"].availableAt > new Date());
  assert.equal(updates["2"].status, "PUBLISHED");

  prisma.outboxEvent.findMany = async () => [{ aggregateId: "a" }];
  assert.deepStrictEqual(await withHeld([{ id: "a" }, { id: "b" }]), [{ id: "a", waitsForAllowance: true }, { id: "b", waitsForAllowance: false }]);
});

test("a month starts on its first day in UTC, also over a new year", () => {
  const now = new Date("2026-12-31T23:30:00Z");
  assert.equal(startOfUtcMonth(0, now).toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(startOfUtcMonth(1, now).toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(startOfUtcMonth(-1, new Date("2027-01-31T00:00:00Z")).toISOString(), "2026-12-01T00:00:00.000Z");
});

test("a month's cost adds each model at its own price, and is unknown when one has none", () => {
  const month = new Date("2027-01-01T00:00:00Z");
  const row = (model, at, inputTokens, cachedInputTokens = 0) => ({ projectId: "p", repositoryId: "r", provider: "x", model, at: new Date(at), inputTokens, cachedInputTokens, outputTokens: 0 });
  const prices = { small: { inputPer1M: 1, cachedPer1M: 0, outputPer1M: 1 }, big: { inputPer1M: 10, outputPer1M: 10 } };
  const priceOf = (_provider, model) => prices[model];
  const small = { provider: "x", model: "small" };
  const rows = [row("small", "2027-01-02", 2_000_000, 1_000_000), row("big", "2027-01-03", 1_000_000), row("small", "2026-12-31T23:59:59Z", 1_000_000)];
  // 4M tokens, 1M of them cached (free on "small"): 3 dollars for 4M on that model.
  assert.deepStrictEqual(monthOf(rows, month, () => small, priceOf), { tokens: 3_000_000, cost: 11, lastTokens: 1_000_000, costPerMillion: 0.75 });
  assert.equal(monthOf([...rows, row("unknown", "2027-01-04", 5)], month, () => small, priceOf).cost, null);
  assert.equal(monthOf([], month, () => small, priceOf).costPerMillion, null);
  // The planning on "big" and the rest on "small": each step's tokens at the price of the model it runs on now.
  const steps = [{ ...row("small", "2027-01-02", 1_000_000), purpose: "planner.v1" }, { ...row("small", "2027-01-02", 3_000_000), purpose: "agent.v1" }];
  const modelOf = (purpose) => (purpose === "planner.v1" ? { provider: "x", model: "big" } : small);
  assert.equal(monthOf(steps, month, modelOf, priceOf).costPerMillion, (prices.big.inputPer1M + 3 * prices.small.inputPer1M) / 4);
  assert.equal(monthOf(steps, month, (purpose) => (purpose === "agent.v1" ? undefined : small), priceOf).costPerMillion, null);
});

test("a project keeps what a change leaves out, and two projects cannot have one name", async () => {
  const saved = [];
  prisma.project.findUnique = async ({ where }) => (where.id === "p" ? { id: "p" } : null);
  prisma.project.findFirst = async ({ where }) => (where.name.equals === "Taken" ? { id: "q" } : null);
  prisma.project.update = async ({ data }) => saved.push(data);
  await saveProject({ projectId: "p", monthlyTokens: null });
  await saveProject({ projectId: "p", name: "Website" });
  assert.deepStrictEqual(saved, [{ name: undefined, monthlyTokens: null }, { name: "Website", monthlyTokens: undefined }]);
  await assert.rejects(saveProject({ projectId: "p", name: "Taken" }), /Another project has this name/);
  await assert.rejects(saveProject({ projectId: "gone", name: "x" }), /Project not found/);
});

test("a new project needs a name no other project has", async () => {
  const made = [];
  prisma.project.findFirst = async ({ where }) => (where.name.equals === "Taken" ? { id: "q" } : null);
  prisma.project.create = async ({ data }) => made.push(data);
  await addProject("Website");
  await assert.rejects(addProject("Taken"), /Another project has this name/);
  assert.deepStrictEqual(made, [{ name: "Website" }]);
});

test("only a project that holds nothing but its model is deleted, past runs included", async () => {
  const done = [];
  let holds = {};
  const tx = {
    $queryRaw: async () => done.push("lock"),
    project: { findUnique: async ({ where }) => (where.id === "p" ? { id: "p", _count: { repositories: 0, integrations: 0, workItems: 0, executions: 0, tasks: 0, ...holds } } : null), delete: async () => done.push("project") },
    agent: { deleteMany: async () => done.push("agents") },
  };
  prisma.$transaction = async (work) => work(tx);
  for (const what of ["repositories", "integrations", "workItems", "executions", "tasks"]) {
    holds = { [what]: 1 };
    await assert.rejects(removeProject("p"), /Only a project with no repositories/);
  }
  await assert.rejects(removeProject("gone"), /Project not found/);
  assert.ok(!done.includes("project") && !done.includes("agents"));
  holds = {};
  done.length = 0;
  await removeProject("p");
  assert.deepStrictEqual(done, ["lock", "agents", "project"]);
});
