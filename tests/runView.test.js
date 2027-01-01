const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const prisma = require("../dist/db").default;
const { latestDiffOf, toolCallsOf } = require("../dist/services/runView");

const stub = (t, model, method, replacement) => {
  const original = prisma[model][method];
  prisma[model][method] = replacement;
  t.after(() => (prisma[model][method] = original));
};

test("a run's tool calls are those of its plan's attempts, with their output text and long inputs cut", async (t) => {
  let asked;
  stub(t, "toolCall", "findMany", async (args) => {
    asked = args;
    return [
      { id: "1", attemptId: "a", name: "edit_file", status: "COMPLETED", input: { path: "a.txt", newText: "x".repeat(20_000) }, output: { text: "Created a.txt.", truncated: false }, createdAt: "t", completedAt: "t", attempt: { number: 2 } },
      { id: "2", attemptId: "a", name: "run_command", status: "RUNNING", input: { command: "make" }, output: null, createdAt: "t", completedAt: null, attempt: { number: 2 } },
    ];
  });
  const [edit, running] = await toolCallsOf("execution-1");
  assert.deepEqual(asked.where, { attempt: { planTask: { plan: { executionId: "execution-1" } } } });
  assert.deepEqual(asked.orderBy, [{ createdAt: "asc" }, { id: "asc" }]);
  assert.equal(edit.attemptNumber, 2);
  assert.equal(edit.output, "Created a.txt.");
  assert.match(edit.input.newText, /^x{10000}\n\[cut: 20000 characters\]$/);
  assert.equal(edit.input.path, "a.txt");
  assert.equal(running.output, null);
  assert.equal(running.truncated, false);
  assert.equal("attempt" in edit, false);
});

test("one repository's list goes further back than the list of all, and a waiting run is listed once however old", async (t) => {
  const asked = [];
  stub(t, "execution", "findMany", async (args) => {
    asked.push(args);
    return args.where.status ? [{ id: "new" }, { id: "old-waiting" }] : [{ id: "new" }];
  });
  stub(t, "executionEvent", "findMany", async () => []);
  stub(t, "outboxEvent", "findMany", async () => [{ aggregateId: "old-waiting" }]);
  const { listExecutions } = require("../dist/controllers/executionController");
  const list = (query) => new Promise((resolve, reject) => listExecutions({ query }, { json: resolve }, reject));
  assert.deepEqual((await list({})).map((run) => [run.id, run.waitsForAllowance]), [["new", false], ["old-waiting", true]]);
  assert.equal(asked[0].take, 100);
  await list({ repositoryId: "r" });
  assert.equal(asked[2].take, 500);
  assert.deepEqual([asked[2].where.repositoryId, asked[3].where.repositoryId], ["r", "r"]);
  await list({ workItemId: "ticket" });
  assert.equal(asked[4].take, 500);
  assert.deepEqual([asked[4].where.workItemId, asked[5].where.workItemId], ["ticket", "ticket"]);
});

test("a follow-up round carries what became of the pull request its first run opened", async (t) => {
  let asked;
  stub(t, "executionEvent", "findMany", async (args) => {
    asked = args;
    return [{ executionId: "root", payload: { state: "MERGED", mergedAsWritten: true, pullRequest: 5 } }];
  });
  const { withOutcomes } = require("../dist/services/runView");
  const runs = await withOutcomes([
    { id: "root", parentExecutionId: null },
    { id: "round", parentExecutionId: "root" },
    { id: "other", parentExecutionId: null },
  ]);
  assert.deepEqual(asked.where, { type: "PULL_REQUEST_OUTCOME", executionId: { in: ["root", "other"] } });
  const merged = { state: "MERGED", mergedAsWritten: true };
  assert.deepEqual(runs.map((run) => run.outcome), [merged, merged, null]);
});

test("the diff a person reads is the latest stored one, and a missing file is no diff, not an error", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-view-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "changes.diff"), "diff --git a/a b/a\n");
  let artifact = { storagePath: path.join(dir, "changes.diff") };
  stub(t, "artifact", "findFirst", async () => artifact);
  assert.deepEqual(await latestDiffOf("e"), { diff: "diff --git a/a b/a\n", truncated: false });
  artifact = { storagePath: path.join(dir, "gone.diff") };
  assert.deepEqual(await latestDiffOf("e"), { diff: null, truncated: false });
  artifact = null;
  assert.deepEqual(await latestDiffOf("e"), { diff: null, truncated: false });
});
