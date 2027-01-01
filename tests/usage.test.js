const assert = require("node:assert/strict");
const test = require("node:test");
const prisma = require("../dist/db").default;
const { costOf, priceLookup, promptName, purposeGroup, summarize, usageSummary } = require("../dist/services/usageSummary");
const { ProviderRegistry, parseProviderProfiles } = require("../dist/services/llm/registry");
const { createModelPriceSchema, modelPriceIdSchema, usageSummarySchema } = require("../dist/schemas");

const at = (n) => new Date(Date.UTC(2026, 11, 11, 10, 0, n));
const row = (over) => ({ provider: "openai", model: "luna", purpose: "agent.v7", executionId: "root", inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, createdAt: at(0), ...over });
const run = (over) => ({ id: "root", parentExecutionId: null, repositoryId: "repo-1", repository: "zack10/csv", source: "Trello", title: "Add a transformation", status: "COMPLETED", createdAt: at(0), outcome: null, ...over });
const none = () => undefined;

test("cached input is part of the input and reasoning part of the output, so tokens are input plus output only", () => {
  const { totals } = summarize({ rows: [row({ inputTokens: 1000, cachedInputTokens: 600, outputTokens: 200, reasoningTokens: 150 })], runs: [run()], events: [], priceOf: none });
  assert.equal(totals.tokens, 1200);
  assert.equal(totals.cachedInputTokens, 600);
  assert.equal(totals.reasoningTokens, 150);
});

test("a price is dollars per million tokens: uncached input, cached input and output each at their own rate", () => {
  const price = { inputPer1M: 2, cachedPer1M: 0.5, outputPer1M: 8 };
  // 400 uncached x 2 + 600 cached x 0.5 + 200 output x 8, per million
  assert.equal(costOf(row({ inputTokens: 1000, cachedInputTokens: 600, outputTokens: 200 }), price), (400 * 2 + 600 * 0.5 + 200 * 8) / 1_000_000);
});

test("cached input without a cached price is billed as input, an upper bound", () => {
  assert.equal(costOf(row({ inputTokens: 1000, cachedInputTokens: 600, outputTokens: 0 }), { inputPer1M: 2, outputPer1M: 8 }), (1000 * 2) / 1_000_000);
});

test("a model with no price has no cost, never a guess, and its tokens are counted as unpriced", () => {
  assert.equal(costOf(row({ inputTokens: 10 }), undefined), null);
  const priceOf = (_provider, model) => (model === "sol" ? { inputPer1M: 1_000_000, outputPer1M: 1_000_000 } : undefined);
  const { totals, perModel } = summarize({ rows: [row({ model: "luna", inputTokens: 300 }), row({ model: "sol", inputTokens: 5, outputTokens: 5 })], runs: [run()], events: [], priceOf });
  assert.equal(totals.cost, 10);
  assert.equal(totals.unpricedTokens, 300);
  assert.equal(perModel.find((m) => m.model === "luna").cost, null);
  assert.equal(perModel.find((m) => m.model === "sol").cost, 10);
  assert.equal(summarize({ rows: [row({ inputTokens: 1 })], runs: [run()], events: [], priceOf: none }).totals.cost, null);
});

test("a purpose is grouped by its prompt's name, not by the model, and an unknown name is other", () => {
  assert.equal(promptName("agent.v7"), "agent");
  assert.equal(promptName("task"), "task");
  for (const [purpose, group] of [["planner.v4", "plan"], ["triage.v1", "plan"], ["requirements.v1", "plan"], ["plan.v5", "plan"], ["agent.v7", "change"], ["reviewer.v12", "change"], ["analyze.v2", "change"], ["discover.v4", "setup"], ["follow-up.v6", "other"], ["task", "other"], ["unheard-of.v1", "other"]])
    assert.equal(purposeGroup(purpose), group, purpose);
});

// A run with two plan versions and two attempts, the first rejected by review, plus a follow-up round.
const story = () => {
  const rows = [
    row({ purpose: "triage.v1", inputTokens: 10, createdAt: at(1) }),
    row({ purpose: "planner.v4", inputTokens: 80, outputTokens: 10, createdAt: at(2) }),
    row({ purpose: "planner.v4", inputTokens: 50, outputTokens: 10, createdAt: at(12) }),
    row({ purpose: "agent.v7", inputTokens: 350, outputTokens: 50, createdAt: at(22) }),
    row({ purpose: "reviewer.v12", inputTokens: 45, outputTokens: 5, createdAt: at(24) }),
    row({ purpose: "agent.v7", inputTokens: 280, outputTokens: 20, createdAt: at(32) }),
    row({ purpose: "reviewer.v12", inputTokens: 35, outputTokens: 5, createdAt: at(34) }),
    row({ purpose: "follow-up.v6", executionId: "round", inputTokens: 60, outputTokens: 10, createdAt: at(50) }),
  ];
  const runs = [run({ outcome: { state: "MERGED", mergedAsWritten: null } }), run({ id: "round", parentExecutionId: "root", outcome: { state: "MERGED", mergedAsWritten: null } })];
  const events = [
    { executionId: "root", type: "PLAN_SUBMITTED", payload: {}, createdAt: at(3) },
    { executionId: "root", type: "PLAN_SUBMITTED", payload: {}, createdAt: at(13) },
    { executionId: "root", type: "GRAPH_ATTEMPT_STARTED", payload: { attemptId: "a1" }, createdAt: at(20) },
    { executionId: "root", type: "GRAPH_DIFF_REVIEW_FAILED", payload: { attemptId: "a1", issues: ["no test reaches the schema"] }, createdAt: at(25) },
    { executionId: "root", type: "GRAPH_ATTEMPT_STARTED", payload: { attemptId: "a2" }, createdAt: at(30) },
  ];
  return { rows, runs, events, priceOf: none };
};

test("a run's tokens split into plans, change and follow-up rounds, and a round counts toward its root", () => {
  const { perRun } = summarize(story());
  assert.equal(perRun.length, 1);
  const [r] = perRun;
  assert.equal(r.planTokens, 10 + 90 + 60);
  assert.equal(r.changeTokens, 400 + 50 + 300 + 40);
  assert.equal(r.roundTokens, 70);
  assert.equal(r.tokens, 160 + 790 + 70);
  assert.equal(r.title, "Add a transformation");
});

test("the runs table is sorted over the whole period and then cut to the page asked for", () => {
  const rows = [row({ executionId: "a", inputTokens: 20 }), row({ executionId: "b", inputTokens: 30 }), row({ executionId: "c", inputTokens: 10 })];
  const runs = [run({ id: "a", title: "Beta", createdAt: at(2) }), run({ id: "b", title: "Alpha", createdAt: at(3) }), run({ id: "c", title: "Gamma", createdAt: at(1) })];
  const listed = (runsPage) => summarize({ rows, runs, events: [], priceOf: none, runsPage }).perRun.map((r) => r.id);
  assert.deepStrictEqual(listed(), ["b", "a", "c"]);
  assert.deepStrictEqual(listed({ sort: "tokens", descending: false }), ["c", "a", "b"]);
  assert.deepStrictEqual(listed({ sort: "title", descending: false }), ["b", "a", "c"]);
  assert.deepStrictEqual(listed({ sort: "tokens", page: 2, size: 2 }), ["c"]);
  const summary = summarize({ rows, runs, events: [], priceOf: none, runsPage: { page: 2, size: 2 } });
  assert.deepStrictEqual(summary.runsPage, { page: 2, pages: 2, from: 3, to: 3, total: 3 });
  assert.equal(summary.totals.tokens, 60);
});

test("a call belongs to the plan version submitted after it and to the attempt started before it, and a rejected attempt says why", () => {
  const [r] = summarize(story()).perRun;
  assert.deepEqual(r.planVersions, [{ version: 1, tokens: 10 + 90 }, { version: 2, tokens: 60 }]);
  assert.deepEqual(r.attempts.map((a) => [a.number, a.tokens, a.rejected]), [[1, 400 + 50, true], [2, 300 + 40, false]]);
  assert.deepEqual(r.attempts[0].issues, ["no test reaches the schema"]);
  assert.deepEqual(r.attempts[1].issues, []);
});

test("how a run ended: merged as written, merged after changes, a pull request still open, in progress, or no merged change", () => {
  const ends = [
    ["a", { state: "MERGED", mergedAsWritten: true }, "COMPLETED", "merged_as_written"],
    ["b", { state: "MERGED", mergedAsWritten: null }, "COMPLETED", "merged_changed"],
    ["c", { state: "MERGED", mergedAsWritten: false }, "COMPLETED", "merged_changed"],
    ["d", { state: "OPEN", mergedAsWritten: null }, "COMPLETED", "pr_open"],
    ["e", null, "RUNNING", "in_progress"],
    ["f", null, "CANCELED", "no_merged_change"],
    ["g", { state: "CLOSED", mergedAsWritten: false }, "COMPLETED", "no_merged_change"],
  ];
  const rows = ends.map(([id]) => row({ executionId: id, inputTokens: 100 }));
  const runs = ends.map(([id, outcome, status]) => run({ id, outcome, status }));
  const { perRun } = summarize({ rows, runs, events: [], priceOf: none });
  for (const [id, , , expected] of ends) assert.equal(perRun.find((r) => r.id === id).outcome, expected, id);
});

test("tokens per merged change, and the share spent on runs that ended with none, leave out runs still going", () => {
  const rows = [row({ executionId: "a", inputTokens: 900 }), row({ executionId: "b", inputTokens: 3000 }), row({ executionId: "c", inputTokens: 1000 }), row({ executionId: "d", inputTokens: 5000 })];
  const runs = [
    run({ id: "a", outcome: { state: "MERGED", mergedAsWritten: true } }),
    run({ id: "b", outcome: { state: "MERGED", mergedAsWritten: null } }),
    run({ id: "c", status: "CANCELED" }),
    run({ id: "d", status: "RUNNING" }),
  ];
  const { efficiency } = summarize({ rows, runs, events: [], priceOf: none });
  assert.equal(efficiency.tokensPerMergedAsWritten, 900);
  assert.equal(efficiency.tokensPerMerged, 1950);
  assert.equal(efficiency.noMergedChangeShare, 1000 / 4900);
});

test("rounds are compared with the first change of the runs that had rounds", () => {
  const { efficiency } = summarize(story());
  assert.equal(efficiency.roundsVsFirstChange, 70 / 950);
  assert.equal(efficiency.attemptsPerRun, 2);
  assert.equal(efficiency.planningShare, 160 / 1020);
});

test("the run list is the newest 200 runs, while every figure counts all of them", () => {
  const many = Array.from({ length: 250 }, (_, i) => run({ id: `r${i}`, createdAt: at(i), outcome: { state: "MERGED", mergedAsWritten: true } }));
  const s = summarize({ rows: many.map((r) => row({ executionId: r.id, inputTokens: 10 })), runs: many, events: [], priceOf: none });
  assert.equal(s.perRun.length, 200);
  assert.equal(s.runsTotal, 250);
  assert.equal(s.perRun[0].id, "r249");
  assert.equal(s.totals.tokens, 2500);
  assert.equal(s.efficiency.runs, 250);
  assert.equal(s.perRepository[0].runs, 250);
});

test("cache hit rate is cached input over input, and reasoning share is reasoning over output", () => {
  const { efficiency } = summarize({ rows: [row({ inputTokens: 1000, cachedInputTokens: 620, outputTokens: 200, reasoningTokens: 36 })], runs: [run()], events: [], priceOf: none });
  assert.equal(efficiency.cacheHitRate, 0.62);
  assert.equal(efficiency.reasoningShare, 0.18);
  assert.equal(summarize({ rows: [], runs: [], events: [], priceOf: none }).efficiency.cacheHitRate, null);
});

test("days are UTC days, and a call with no execution counts in the totals but in no run or repository", () => {
  const rows = [
    row({ inputTokens: 100, createdAt: new Date("2026-12-10T23:59:59Z") }),
    row({ inputTokens: 200, createdAt: new Date("2026-12-11T00:00:00Z") }),
    row({ executionId: null, purpose: "task", inputTokens: 50, createdAt: new Date("2026-12-11T05:00:00Z") }),
  ];
  const s = summarize({ rows, runs: [run()], events: [], priceOf: none });
  assert.deepEqual(s.perDay.map((d) => [d.day, d.tokens]), [["2026-12-10", 100], ["2026-12-11", 250]]);
  assert.equal(s.totals.tokens, 350);
  assert.equal(s.totals.unattributedTokens, 50);
  assert.equal(s.perRun[0].tokens, 300);
  assert.equal(s.perRepository[0].tokens, 300);
});

test("by model, shares add to the whole and the average is tokens per call", () => {
  const { perModel } = summarize({ rows: [row({ model: "luna", inputTokens: 300 }), row({ model: "luna", inputTokens: 100 }), row({ model: "sol", inputTokens: 100 })], runs: [run()], events: [], priceOf: none });
  assert.deepEqual(perModel.map((m) => [m.model, m.calls, m.tokens, m.avgTokensPerCall, m.share]), [["luna", 2, 400, 200, 0.8], ["sol", 1, 100, 100, 0.2]]);
});

test("by repository, runs are counted by how they ended and tokens per merged change average the merged runs", () => {
  const rows = [row({ executionId: "a", inputTokens: 800 }), row({ executionId: "b", inputTokens: 1200 }), row({ executionId: "c", inputTokens: 500 })];
  const runs = [
    run({ id: "a", outcome: { state: "MERGED", mergedAsWritten: true } }),
    run({ id: "b", outcome: { state: "MERGED", mergedAsWritten: null } }),
    run({ id: "c", repositoryId: "repo-2", repository: "zack10/other", status: "FAILED" }),
  ];
  const { perRepository } = summarize({ rows, runs, events: [], priceOf: none });
  const one = perRepository.find((r) => r.repositoryId === "repo-1");
  assert.deepEqual([one.runs, one.mergedAsWritten, one.mergedChanged, one.noMergedChange, one.tokens, one.tokensPerMergedChange], [2, 1, 1, 0, 2000, 1000]);
  const two = perRepository.find((r) => r.repositoryId === "repo-2");
  assert.deepEqual([two.noMergedChange, two.tokensPerMergedChange], [1, null]);
});

test("by ticket source, each tracker's runs in a repository are counted by how they ended, a round with its root", () => {
  const ids = ["a", "b", "c", "d", "round", "e", "f"];
  const rows = ids.map((id) => row({ executionId: id, inputTokens: 1_000_000 }));
  const runs = [
    run({ id: "a", outcome: { state: "MERGED", mergedAsWritten: true } }),
    run({ id: "b", outcome: { state: "MERGED", mergedAsWritten: false } }),
    run({ id: "c", outcome: { state: "OPEN", mergedAsWritten: null } }),
    run({ id: "d", status: "RUNNING" }),
    run({ id: "round", parentExecutionId: "a" }),
    run({ id: "e", source: "GitHub Issues", status: "FAILED" }),
    run({ id: "f", repositoryId: "repo-2", repository: "zack10/other", status: "BLOCKED" }),
  ];
  const { perSource } = summarize({ rows, runs, events: [], priceOf: () => ({ inputPer1M: 1, outputPer1M: 1 }) });
  assert.deepEqual(
    perSource.map((s) => [s.source, s.repository, s.runs, s.mergedAsWritten, s.mergedChanged, s.open, s.inProgress, s.noMergedChange, s.cost]),
    [["Trello", "zack10/csv", 4, 1, 1, 1, 1, 0, 5], ["GitHub Issues", "zack10/csv", 1, 0, 0, 0, 0, 1, 1], ["Trello", "zack10/other", 1, 0, 0, 0, 0, 1, 1]],
  );
  assert.equal(summarize({ rows, runs, events: [], priceOf: none }).perSource[0].cost, null, "no price is not free");
});

test("a filter on how a run ended keeps only those runs' calls, and drops calls with no execution", () => {
  const rows = [row({ executionId: "a", inputTokens: 100 }), row({ executionId: "b", inputTokens: 200 }), row({ executionId: null, inputTokens: 40 })];
  const runs = [run({ id: "a", outcome: { state: "MERGED", mergedAsWritten: true } }), run({ id: "b", status: "FAILED" })];
  const s = summarize({ rows, runs, events: [], priceOf: none, outcome: "no_merged_change" });
  assert.equal(s.totals.tokens, 200);
  assert.deepEqual(s.perRun.map((r) => r.id), ["b"]);
});

test("the summary is read for the period, with a repository's runs and a model asked for, and a round's root is fetched when it has no calls in the period", async (t) => {
  const stub = (model, method, replacement) => {
    const original = prisma[model][method];
    prisma[model][method] = replacement;
    t.after(() => (prisma[model][method] = original));
  };
  const asked = {};
  stub("execution", "findMany", async (args) => {
    if (args.where.repositoryId) return [{ id: "round" }];
    if (args.where.id.in.includes("round"))
      return [{ id: "round", parentExecutionId: "root", repositoryId: "r1", status: "COMPLETED", createdAt: at(0), ticketTitle: null, workItem: { title: "From the work item", externalSystem: "TRELLO" }, repository: { owner: "zack10", name: "csv" }, artifacts: [] }];
    asked.roots = args.where.id.in;
    return [{ id: "root", parentExecutionId: null, repositoryId: "r1", status: "COMPLETED", createdAt: at(0), ticketTitle: "Strip prefix", workItem: { title: "x", externalSystem: "TRELLO" }, repository: { owner: "zack10", name: "csv" }, artifacts: [{ id: "pr" }] }];
  });
  stub("modelPrice", "findMany", async () => []);
  stub("llmUsage", "findMany", async (args) => {
    asked.usage = args.where;
    return [row({ executionId: "round", purpose: "follow-up.v6", inputTokens: 70 })];
  });
  stub("executionEvent", "findMany", async (args) => {
    if (args.where.type === "PULL_REQUEST_OUTCOME") return [{ executionId: "root", payload: { state: "MERGED", mergedAsWritten: true } }];
    asked.events = args.where;
    return [];
  });
  const s = await usageSummary({ from: at(0), to: at(100), repositoryId: "r1", model: "luna" });
  assert.deepEqual(asked.usage.createdAt, { gte: at(0), lt: at(100) });
  assert.equal(asked.usage.model, "luna");
  assert.deepEqual(asked.usage.executionId, { in: ["round"] });
  assert.deepEqual(asked.roots, ["root"]);
  assert.deepEqual(asked.events.executionId, { in: ["root"] });
  assert.equal(s.perRun.length, 1);
  assert.equal(s.perRun[0].title, "Strip prefix");
  assert.equal(s.perRun[0].roundTokens, 70);
  assert.equal(s.perRun[0].outcome, "merged_as_written");
  assert.equal(s.perRun[0].repository, "zack10/csv");
});

test("a run that opened a pull request with no outcome recorded yet counts as open, under its tracker's name", async (t) => {
  const prisma = require("../dist/db").default;
  const stub = (model, method, replacement) => {
    const original = prisma[model][method];
    prisma[model][method] = replacement;
    t.after(() => (prisma[model][method] = original));
  };
  const stored = (id, artifacts) => ({ id, parentExecutionId: null, repositoryId: "r1", status: "COMPLETED", createdAt: at(0), ticketTitle: id, workItem: { title: id, externalSystem: "GITHUB_ISSUES" }, repository: { owner: "zack10", name: "csv" }, artifacts });
  stub("execution", "findMany", async () => [stored("waiting", [{ id: "pr" }]), stored("answered", [])]);
  stub("modelPrice", "findMany", async () => []);
  stub("llmUsage", "findMany", async () => [row({ executionId: "waiting", inputTokens: 5 }), row({ executionId: "answered", inputTokens: 5 })]);
  stub("executionEvent", "findMany", async () => []);
  const { perSource } = await usageSummary({ from: at(0), to: at(100) }, "open pull requests");
  assert.deepEqual(perSource.map((s) => [s.source, s.runs, s.open, s.noMergedChange]), [["GitHub Issues", 2, 1, 1]]);
});

test("the summary's query takes only a period, a repository, a model and an outcome", () => {
  const ok = (query) => usageSummarySchema.safeParse({ query }).success;
  assert.equal(ok({}), true);
  assert.equal(ok({ from: "2026-12-01", to: "2026-12-11T00:00:00Z", repositoryId: "00000000-0000-4000-8000-000000000000", model: "gpt-5.6-luna", outcome: "merged_as_written" }), true);
  assert.equal(ok({ extra: "1" }), false);
  assert.equal(ok({ from: "yesterday" }), false);
  assert.equal(ok({ repositoryId: "not-a-uuid" }), false);
  assert.equal(ok({ model: "a b" }), false);
  assert.equal(ok({ outcome: "won" }), false);
});

test("a provider profile can set a price for each of its models, and an unlisted model has none", () => {
  const profiles = parseProviderProfiles(
    JSON.stringify([
      { key: "openai", baseUrl: "https://api.openai.com/v1", prices: { "gpt-6.2-sol": { inputPer1M: 2, cachedPer1M: 0.5, outputPer1M: 8 } } },
      { key: "claude", type: "anthropic", prices: { "claude-sonnet-5-5": { inputPer1M: 3, outputPer1M: 15 } } },
    ]),
    {},
    "development",
  );
  const registry = new ProviderRegistry(profiles, "openai", "gpt-6.2-sol");
  assert.deepEqual(registry.priceOf("openai", "gpt-6.2-sol"), { inputPer1M: 2, cachedPer1M: 0.5, outputPer1M: 8 });
  assert.deepEqual(registry.priceOf("claude", "claude-sonnet-5-5"), { inputPer1M: 3, outputPer1M: 15 });
  assert.equal(registry.priceOf("openai", "gpt-5.6-luna"), undefined);
  assert.equal(registry.priceOf("nobody", "gpt-6.2-sol"), undefined);
  assert.equal(JSON.stringify(registry.list()).includes("inputPer1M"), false);
});

test("a price must be a number of dollars per million tokens, not negative, with nothing else in it", () => {
  const bad = (prices) => () => parseProviderProfiles(JSON.stringify([{ key: "openai", baseUrl: "https://api.openai.com/v1", prices }]), {}, "development");
  assert.throws(bad({ m: { inputPer1M: -1, outputPer1M: 1 } }), /prices/);
  assert.throws(bad({ m: { inputPer1M: "1", outputPer1M: 1 } }), /prices/);
  assert.throws(bad({ m: { inputPer1M: 1 } }), /prices/);
  assert.throws(bad({ m: { inputPer1M: 1, outputPer1M: 1, currency: "EUR" } }), /prices/);
});

const stored = (over) => ({ provider: "openai", model: "luna", inputPer1M: 1, cachedPer1M: null, outputPer1M: 4, validFrom: new Date("2026-01-01T00:00:00Z"), ...over });

test("a call is priced with the newest stored price that started on or before it, so a price change does not rewrite past runs", () => {
  const priceOf = priceLookup([stored({ inputPer1M: 1 }), stored({ inputPer1M: 3, validFrom: new Date("2026-12-01T00:00:00Z") })], none);
  assert.equal(priceOf("openai", "luna", new Date("2026-11-30T23:59:59Z")).inputPer1M, 1);
  assert.equal(priceOf("openai", "luna", new Date("2026-12-01T00:00:00Z")).inputPer1M, 3);
  assert.equal(priceOf("openai", "luna", new Date("2027-06-01T00:00:00Z")).inputPer1M, 3);
});

test("a model with no stored price, or only one that starts later, falls back to the profile's price", () => {
  const fallback = (provider, model) => (model === "luna" ? { inputPer1M: 9, outputPer1M: 9 } : undefined);
  const priceOf = priceLookup([stored({ validFrom: new Date("2026-12-01T00:00:00Z") })], fallback);
  assert.equal(priceOf("openai", "luna", new Date("2026-06-01T00:00:00Z")).inputPer1M, 9);
  assert.equal(priceOf("openai", "other", new Date("2026-12-05T00:00:00Z")), undefined);
  assert.equal(priceOf("deepseek", "luna", new Date("2026-12-05T00:00:00Z")).inputPer1M, 9);
});

test("a stored price without a cached price has none, and one with it keeps it", () => {
  const priceOf = priceLookup([stored({}), stored({ model: "sol", cachedPer1M: 0.1 })], none);
  assert.equal("cachedPer1M" in priceOf("openai", "luna", new Date("2026-12-05T00:00:00Z")), false);
  assert.equal(priceOf("openai", "sol", new Date("2026-12-05T00:00:00Z")).cachedPer1M, 0.1);
});

test("the summary prices each row at its own date: the same tokens cost differently before and after a price change", () => {
  const priceOf = priceLookup([stored({ inputPer1M: 1_000_000, outputPer1M: 0 }), stored({ inputPer1M: 2_000_000, outputPer1M: 0, validFrom: at(30) })], none);
  const rows = [row({ inputTokens: 1, createdAt: at(10) }), row({ inputTokens: 1, createdAt: at(40) })];
  assert.equal(summarize({ rows, runs: [run()], events: [], priceOf }).totals.cost, 3);
});

test("a price is entered with a model, three amounts at most, and an optional start and source; anything else is refused", () => {
  const ok = (body) => createModelPriceSchema.safeParse({ body }).success;
  const base = { provider: "openai", model: "gpt-5.6-luna", inputPer1M: 0.2, outputPer1M: 1.2 };
  assert.equal(ok(base), true);
  assert.equal(ok({ ...base, cachedPer1M: 0.02, validFrom: "2026-12-11", source: "OpenAI pricing page, read 2026-12-11" }), true);
  assert.equal(ok({ ...base, inputPer1M: -1 }), false);
  assert.equal(ok({ ...base, outputPer1M: "1" }), false);
  assert.equal(ok({ ...base, validFrom: "yesterday" }), false);
  assert.equal(ok({ ...base, model: "a b" }), false);
  assert.equal(ok({ ...base, extra: 1 }), false);
  assert.equal(ok({ provider: "openai", model: "x", inputPer1M: 1 }), false);
  assert.equal(modelPriceIdSchema.safeParse({ params: { id: "nope" } }).success, false);
});

test("a run shows which model did each step at its own price, and the one a step to come would use", () => {
  const { modelsOfRun } = require("../dist/services/usageSummary");
  const sol = { provider: "x", model: "sol" }, luna = { provider: "x", model: "luna" };
  const row = (purpose, model, inputTokens) => ({ purpose, ...model, inputTokens, cachedInputTokens: 0, outputTokens: 0 });
  const priceOf = (_provider, model) => ({ luna: { inputPer1M: 1, outputPer1M: 1 }, sol: { inputPer1M: 10, outputPer1M: 10 } })[model];
  const rows = [row("planner.v1", luna, 1_000_000), row("triage.v1", luna, 1_000_000), row("planner.v1", sol, 1_000_000), row("discover.v1", { provider: "x", model: "unpriced" }, 5)];
  const agent = { ...luna, config: null };
  assert.deepStrictEqual(modelsOfRun({ models: { code: sol } }, agent, rows, priceOf), [
    { step: "plan", now: luna, chosen: null, used: [{ ...luna, tokens: 2_000_000, cost: 2 }, { ...sol, tokens: 1_000_000, cost: 10 }] },
    { step: "code", now: sol, chosen: sol, used: [] },
    { step: "review", now: luna, chosen: null, used: [] },
    { step: "setup", now: null, chosen: null, used: [{ provider: "x", model: "unpriced", tokens: 5, cost: null }] },
  ]);
});
