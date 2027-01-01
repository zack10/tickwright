const assert = require("node:assert/strict");
const test = require("node:test");
const { Prisma } = require("@prisma/client");
const sol = { provider: "openai", model: "sol" };
const luna = { provider: "openai", model: "luna" };

const prisma = require("../dist/db").default;
const { createExecution, createFollowUpExecution, submitPlan, ticketOf, ExecutionCanceledError } = require("../dist/services/executionService");
const { describeTicketEdit, formatPublishComment, formatTicketChange, formatTicketEditedDuringChange } = require("../dist/services/ticketConversation");
const { executionPolicySchema } = require("../dist/routes/executionRoutes");
const { config } = require("../dist/config");
const { retryExecution } = require("../dist/services/executionService");
const executionRoutes = require("../dist/routes/executionRoutes").default;
const express = require("express");
const http = require("node:http");
const errorHandler = require("../dist/middleware/errorHandler").errorHandler;
const { askAgent, llm } = require("../dist/services/agentGraph/agentCalls");
const { prismaUsageLedger } = require("../dist/services/llm/usageLedger");

const input = { projectId: "p", workItemId: "wi", repositoryId: "r", revisionHash: "rev", ticket: { title: "Fix the total", description: "Round to cents." } };
const duplicate = () => new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" });

test("an execution another sync created at the same moment is returned, not reported as a conflict", async () => {
  const lookups = [null, { id: "made-by-the-poller" }];
  prisma.execution = { findUnique: async () => lookups.shift() };
  prisma.$transaction = async () => {
    throw duplicate();
  };
  assert.deepEqual(await createExecution(input), { execution: { id: "made-by-the-poller" } });
});

test("a unique-constraint failure with no execution to return is still an error", async () => {
  prisma.execution = { findUnique: async () => null };
  prisma.$transaction = async () => {
    throw duplicate();
  };
  await assert.rejects(createExecution(input), (error) => error.code === "P2002");
});

// Row 97: polling overwrites the work item's text, so each execution keeps the text it started from.
test("an execution keeps the ticket text and task type it started from, and a follow-up round keeps its root's", async (t) => {
  const real = { execution: prisma.execution, plan: prisma.plan, $transaction: prisma.$transaction };
  t.after(() => Object.assign(prisma, real));
  const created = [];
  const tx = {
    repository: { findUnique: async () => ({ executionPolicy: null }) },
    execution: { create: async ({ data }) => (created.push(data), { id: `e${created.length}`, correlationId: "c" }) },
    executionEvent: { findFirst: async () => null, create: async () => ({}) },
    outboxEvent: { create: async () => ({}) },
    plan: { create: async () => ({ id: "plan" }) },
    planTask: { create: async () => ({}) },
    approval: { create: async () => ({}) },
    executionFeedback: { updateMany: async () => ({ count: 1 }) },
  };
  tx.$queryRaw = async () => [];
  tx.execution.findFirst = async () => null;
  prisma.$transaction = async (fn) => fn(tx);
  prisma.execution = { findUnique: async () => null, count: async () => 0 };
  prisma.plan = { findFirst: async () => ({ summary: "s", acceptanceCriteria: [], tasks: [{ key: "implement", title: "Fix the total", description: "d", type: "CODE", expectedOutput: {} }] }) };

  await createExecution({ ...input, taskType: "feature" });
  assert.equal(created[0].taskType, "feature");
  assert.equal(created[0].ticketTitle, "Fix the total");
  assert.equal(created[0].ticketDescription, "Round to cents.");

  const root = { id: "root", projectId: "p", workItemId: "wi", repositoryId: "r", branchName: "agent/root", correlationId: "c", ticketTitle: "Fix the total", ticketDescription: "Round to cents.", taskType: "feature" };
  await createFollowUpExecution(root, ["f1"], "head");
  assert.equal(created[1].taskType, "feature", "a round works on the type its root's plan was approved for");
  assert.deepEqual([created[1].ticketTitle, created[1].ticketDescription], ["Fix the total", "Round to cents."], "an edit after the PR opened is not read");

  const workItem = { title: "Fix the total, and taxes", description: "Edited later." };
  assert.deepEqual(ticketOf({ ticketTitle: "Fix the total", ticketDescription: null, workItem }), { title: "Fix the total", description: null }, "its own copy wins, even an empty description");
  assert.deepEqual(ticketOf({ ticketTitle: null, ticketDescription: null, workItem }), workItem, "an execution made before the copy existed reads the work item");
});

test("a retry and a feedback round of a repository that moved run in its project now, not in the one the first run was in", async (t) => {
  const real = { execution: prisma.execution, $transaction: prisma.$transaction, plan: prisma.plan };
  t.after(() => Object.assign(prisma, real));
  const created = [], order = [];
  const root = { id: "root", status: "FAILED", parentExecutionId: null, projectId: "old", workItemId: "wi", repositoryId: "r", idempotencyKey: "k", branchName: "agent/root", correlationId: "c", ticketTitle: "T", ticketDescription: null, taskType: null, models: { code: sol } };
  const tx = {
    $queryRaw: async (strings) => (order.push(strings.join("?")), []),
    repository: { findUnique: async () => (order.push("read"), { projectId: "new", executionPolicy: null, project: { monthlyTokens: 7_000_000 } }) },
    execution: { findUnique: async () => root, findFirst: async () => ({ id: "root" }), create: async ({ data }) => (created.push(data), { id: "next", correlationId: "c2" }) },
    executionEvent: { findFirst: async () => null, create: async () => ({}) },
    outboxEvent: { create: async () => ({}) },
    plan: { create: async () => ({ id: "plan" }) },
    planTask: { create: async () => ({}) },
    approval: { create: async () => ({}) },
    executionFeedback: { updateMany: async ({ where }) => ({ count: where.id.in.length }) },
  };
  prisma.$transaction = async (fn) => fn(tx);
  prisma.plan = { findFirst: async () => ({ acceptanceCriteria: [], tasks: [{ key: "k", title: "T", description: "", type: "FEATURE", expectedOutput: {} }] }) };
  prisma.execution = { count: async () => 0 };
  await retryExecution("root", "sam");
  assert.match(order.at(-2), /"Repository".*FOR SHARE/, "a move that is under way is waited for before its project is read");
  await createFollowUpExecution(root, ["f1"], "head");
  assert.deepEqual(created.map((data) => [data.projectId, data.budget.maxTokens]), [["new", 7_000_000], ["new", 7_000_000]]);
  assert.deepEqual(created.map((data) => data.models), [Prisma.DbNull, Prisma.DbNull], "the new project may have no key for the models chosen in the old one");
});

// Row 96: a ticket's live execution, `status`, planned from `ticketTitle`; every write in the transaction is recorded.
const stubLiveExecution = (t, status, ticketTitle = "Fix the total", told = null) => {
  const real = { execution: prisma.execution, $transaction: prisma.$transaction };
  t.after(() => Object.assign(prisma, real));
  const writes = [];
  const live = { id: "old", status, correlationId: "c", ticketTitle, ticketDescription: "Round to cents.", workItem: { title: "x", description: null } };
  const tx = {
    $queryRaw: async (strings, ...values) => (writes.push(["lock", strings.join("?"), values]), []),
    repository: { findUnique: async () => ({ executionPolicy: null }) },
    execution: {
      findFirst: async () => live,
      // A worker claimed a QUEUED execution meanwhile when `status` is not among the ones that can be replaced.
      updateMany: async (args) => (writes.push(["cancel", args.where]), { count: args.where.status.in.includes(status) ? 1 : 0 }),
      create: async ({ data }) => (writes.push(["create", data.ticketTitle]), { id: "new", correlationId: "c2" }),
      findUniqueOrThrow: async () => ({ status }),
    },
    approval: { updateMany: async (args) => (writes.push(["approvals", args.data.status]), { count: 1 }) },
    executionEvent: { findFirst: async (args) => (args?.where?.type === "TICKET_EDITED_DURING_CHANGE" ? (writes.push(["told?", args.where.payload]), told) : null), create: async ({ data }) => (writes.push(["event", data.type, data.payload]), {}) },
    outboxEvent: { create: async () => ({}) },
  };
  prisma.$transaction = async (fn) => fn(tx);
  prisma.execution = { findUnique: async () => null };
  return writes;
};

const edited = { ...input, revisionHash: "rev2", ticket: { title: "Fix the total and the tax", description: "Round to cents." } };

test("an edit of a ticket whose change is not being built yet replaces its execution, rejecting the pending plan", async (t) => {
  const writes = stubLiveExecution(t, "AWAITING_PLAN_APPROVAL");
  const result = await createExecution(edited);
  assert.deepEqual(result.replaced, { id: "old", ticket: { title: "Fix the total", description: "Round to cents." } });
  assert.equal(result.execution.id, "new");
  assert.equal(writes[0][0], "lock", "the work item's row is taken first, so two polls cannot both create one");
  assert.deepEqual(writes[1], ["cancel", { id: "old", status: { in: ["INGESTED", "PLANNING", "AWAITING_PLAN_APPROVAL", "QUEUED"] } }]);
  assert.deepEqual(writes.filter(([kind]) => kind === "approvals"), [["approvals", "REJECTED"]]);
  assert.ok(writes.some(([kind, type, payload]) => kind === "event" && type === "EXECUTION_CREATED" && payload.replaces === "old"));
});

test("an edit while the change is being built starts nothing: that change finishes", async (t) => {
  const writes = stubLiveExecution(t, "RUNNING");
  const result = await createExecution(edited);
  assert.equal(result.building, true);
  assert.equal(result.execution.id, "old");
  assert.ok(!writes.some(([kind]) => kind === "create" || kind === "approvals"));
  // The first poll of this version records it and tells the ticket, against the text the change follows.
  assert.deepEqual(result.edited, { planned: { title: "Fix the total", description: "Round to cents." }, publishing: false });
  assert.ok(writes.some(([kind, type, payload]) => kind === "event" && type === "TICKET_EDITED_DURING_CHANGE" && payload.revisionHash === "rev2"));
  assert.deepEqual(writes.find(([kind]) => kind === "told?")[1], { path: ["revisionHash"], equals: "rev2" });
});

test("later polls of the same edit while the change is built tell the ticket nothing more", async (t) => {
  const writes = stubLiveExecution(t, "RUNNING", "Fix the total", { id: "told" });
  const result = await createExecution(edited);
  assert.equal(result.building, true);
  assert.equal(result.edited, undefined);
  assert.ok(!writes.some(([kind]) => kind === "event"));
});

test("an edit after the change was approved says the pull request is opened without it", async (t) => {
  stubLiveExecution(t, "PUBLISHING");
  assert.equal((await createExecution(edited)).edited.publishing, true);
  const note = formatTicketEditedDuringChange({ title: "a", description: null }, { title: "b", description: null }, true);
  assert.match(note, /edited after its change was approved[\s\S]*> − a\n> \+ b$/);
  assert.doesNotMatch(note, /\/approve/, "nothing a reply could change");
});

test("the change comment of an edited ticket says it follows the earlier text and what each reply then does", () => {
  const edit = describeTicketEdit({ title: "t", description: "Old rule." }, { title: "t", description: "New rule." });
  const comment = formatPublishComment(["a.go"], "Checks passed.", false, "", edit);
  assert.match(comment, /follows the earlier text[\s\S]*> − Old rule\.\n> \+ New rule\.[\s\S]*\(the edit is then not made\)[\s\S]*plan again from the new text/);
  assert.doesNotMatch(comment, /alone to stop/, "the usual choices are replaced");
  assert.match(formatTicketEditedDuringChange({ title: "t", description: "Old rule." }, { title: "t", description: "New rule." }, false), /^\*\*The ticket was edited while I'm making its change[\s\S]*When the change is ready, reply `\/approve`/);
});

test("a new version with the same text (a label added) replaces nothing", async (t) => {
  const writes = stubLiveExecution(t, "QUEUED");
  const result = await createExecution({ ...input, revisionHash: "rev-labels" });
  assert.deepEqual(result, { execution: { id: "old", status: "QUEUED", correlationId: "c", ticketTitle: "Fix the total", ticketDescription: "Round to cents.", workItem: { title: "x", description: null } } });
  assert.ok(!writes.some(([kind]) => kind === "cancel" || kind === "create"));
});

test("a plan finished after its execution was canceled ends quietly instead of failing as a conflict", async (t) => {
  const real = prisma.execution;
  t.after(() => (prisma.execution = real));
  prisma.execution = { findUnique: async () => ({ id: "old", status: "CANCELED", plans: [] }) };
  await assert.rejects(submitPlan("old", { summary: "s", acceptanceCriteria: [], tasks: [] }), (error) => error instanceof ExecutionCanceledError);
});

test("the note on an edited ticket quotes the lines removed and added, so none can read as a command", () => {
  const note = formatTicketChange({ title: "Fix the total", description: "Round to cents.\nKeep it fast." }, { title: "Fix the total", description: "Round to cents.\n/approve\nAlso the tax." });
  assert.match(note, /^\*\*The ticket changed, so I've stopped the earlier plan/);
  assert.match(note, /\n> − Keep it fast\.\n> \+ \/approve\n> \+ Also the tax\.$/);
  assert.ok(!note.split("\n").some((line) => line.startsWith("/")), "a line like /approve is quoted, not a command");
  const many = formatTicketChange({ title: "t", description: "" }, { title: "t", description: Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") });
  assert.match(many, /> … and 10 more lines$/);
});

// A round waiting for publish approval, inside a stubbed transaction that records every write.
const stubRound = (t, execution, plans = 1) => {
  const writes = [];
  const record = (name) => async (args) => (writes.push([name, args]), { count: 1 });
  const tx = {
    execution: { findUnique: async () => execution, updateMany: record("execution.updateMany") },
    approval: { findFirst: async () => ({ id: "ap1", snapshotHash: "hash" }), updateMany: record("approval.updateMany") },
    executionFeedback: { updateMany: async (args) => (writes.push(["feedback.updateMany", args]), { count: 3 }), create: record("feedback.create") },
    executionEvent: { findFirst: async () => ({ sequence: 9 }), create: record("event.create") },
    workItem: { findUniqueOrThrow: async () => ({ title: "Fix the total", description: "Edited while the change was built." }) },
    plan: { count: async () => plans, updateMany: record("plan.updateMany") },
    outboxEvent: { create: record("outbox.create") },
  };
  const real = prisma.$transaction;
  prisma.$transaction = async (fn) => fn(tx);
  t.after(() => (prisma.$transaction = real));
  return writes;
};

test("a follow-up round's change rejected with feedback ends unpublished, and its feedback and findings wait again with the person's feedback", async (t) => {
  const { requestChangeRevision } = require("../dist/services/executionService");
  const writes = stubRound(t, { id: "round", parentExecutionId: "root", status: "AWAITING_PUBLISH_APPROVAL", correlationId: "c" });
  assert.deepEqual(await requestChangeRevision("round", "hash", "trello:zack", "The test must fail without the fix."), { revised: true, replanned: false });
  const write = (name) => writes.filter(([n]) => n === name).map(([, args]) => args);
  assert.equal(write("execution.updateMany")[0].data.status, "CANCELED");
  // Everything the round addressed waits again, its answers cleared so they are never posted.
  assert.deepEqual(write("feedback.updateMany"), [{
    where: { addressedByExecutionId: "round" },
    data: { addressedByExecutionId: null, verdict: null, verdictNote: null, testCommand: null, repliedAt: null },
  }]);
  const [{ data: stored }] = write("feedback.create");
  assert.deepEqual(
    { executionId: stored.executionId, externalId: stored.externalId, author: stored.author, body: stored.body, requestsChanges: stored.requestsChanges },
    { executionId: "root", externalId: "publish-rejection:ap1", author: "zack", body: "The test must fail without the fix.", requestsChanges: true },
  );
  assert.equal(write("event.create")[0].data.type, "CHANGE_REVISION_REQUESTED");
});

// Row 79: it used to be refused, so the person had to start again from the ticket.
test("a first change rejected with feedback goes back to planning with it, and stops once the plan versions are used up", async (t) => {
  const { requestChangeRevision } = require("../dist/services/executionService");
  const writes = stubRound(t, { id: "first", parentExecutionId: null, status: "AWAITING_PUBLISH_APPROVAL", correlationId: "c" });
  assert.deepEqual(await requestChangeRevision("first", "hash", "trello:zack", "Keep BoundedCsv; only add the test"), { revised: true, replanned: true });
  const write = (name) => writes.filter(([n]) => n === name).map(([, args]) => args);
  assert.equal(write("approval.updateMany")[0].data.comment, "Keep BoundedCsv; only add the test", "the planner reads it from the rejection");
  assert.equal(write("execution.updateMany")[0].data.status, "PLANNING");
  assert.deepEqual(
    { title: write("execution.updateMany")[0].data.ticketTitle, description: write("execution.updateMany")[0].data.ticketDescription },
    { title: "Fix the total", description: "Edited while the change was built." },
    "the new plan reads the ticket as it is now (row 96)",
  );
  assert.deepEqual(write("plan.updateMany"), [{ where: { executionId: "first", status: "APPROVED" }, data: { status: "SUPERSEDED" } }]);
  assert.equal(write("outbox.create")[0].data.topic, "execution.plan");
  assert.equal(write("feedback.create").length, 0, "no round: nothing is stored on a root");

  const spent = stubRound(t, { id: "first", parentExecutionId: null, status: "AWAITING_PUBLISH_APPROVAL", correlationId: "c" }, 100);
  assert.deepEqual(await requestChangeRevision("first", "hash", "api", "again"), { revised: false, replanned: true });
  assert.equal(spent.find(([n]) => n === "execution.updateMany")[1].data.status, "BLOCKED");
  assert.equal(spent.filter(([n]) => n === "outbox.create").length, 0);
});

// Row 100: a failed ticket's version was tried, so polls start nothing; /retry or the API plans it again.
test("a retry plans a failed or blocked ticket again from its text, and only from its newest run", async (t) => {
  const { retryExecution } = require("../dist/services/executionService");
  const real = { $transaction: prisma.$transaction };
  t.after(() => Object.assign(prisma, real));
  const failed = { id: "f", status: "FAILED", parentExecutionId: null, workItemId: "wi", projectId: "p", repositoryId: "r", idempotencyKey: "wi:rev", correlationId: "c", ticketTitle: "Fix the total", ticketDescription: "Round to cents.", taskType: "refactor", workItem: { title: "edited", description: "" } };
  const run = async (execution, newest = execution.id, models = undefined) => {
    const created = [];
    const events = [];
    const tx = {
      $queryRaw: async () => [],
      repository: { findUnique: async () => ({ executionPolicy: null }) },
      execution: {
        findUnique: async () => execution,
        findFirst: async () => ({ id: newest }),
        create: async ({ data }) => (created.push(data), { id: "new", correlationId: "c2" }),
      },
      executionEvent: { findFirst: async () => null, create: async ({ data }) => events.push(data) },
      outboxEvent: { create: async ({ data }) => events.push({ type: data.topic }) },
    };
    prisma.$transaction = async (fn) => fn(tx);
    return { result: await retryExecution(execution.id, "trello:zack", models), created, events };
  };

  const { result, created, events } = await run(failed);
  assert.equal(result.id, "new");
  assert.deepEqual([created[0].idempotencyKey, created[0].ticketTitle, created[0].ticketDescription, created[0].taskType], ["wi:rev:retry", "Fix the total", "Round to cents.", "refactor"]);
  assert.deepEqual(events.map((e) => e.type), ["EXECUTION_CREATED", "execution.plan", "EXECUTION_RETRIED"]);
  assert.equal((await run({ ...failed, status: "BLOCKED" })).result.id, "new", "a blocked run is retried too");

  // A ticket's /retry names no models: it keeps the ones chosen for the run before. The page can change each.
  const own = { ...failed, models: { code: sol, review: sol } };
  const stored = async (models) => (await run(own, "f", models)).created[0].models;
  assert.deepEqual(await stored(), { code: sol, review: sol });
  assert.deepEqual(await stored({ plan: luna, code: null }), { review: sol, plan: luna });
  assert.equal(await stored({ code: null, review: null }), Prisma.DbNull);

  for (const [why, execution, newest] of [
    ["canceled by a person", { ...failed, status: "CANCELED" }, "f"],
    ["still running", { ...failed, status: "RUNNING" }, "f"],
    ["a follow-up round", { ...failed, parentExecutionId: "root" }, "f"],
    ["not the ticket's newest (a second /retry)", failed, "new"],
  ]) {
    const attempt = await run(execution, newest);
    assert.equal(attempt.result, null, why);
    assert.equal(attempt.created.length, 0, why);
  }
});

test("repository token limits accept the range and reject non-whole values outside it", () => {
  assert.equal(executionPolicySchema.parse({ maxRunTokens: 500000 }).maxRunTokens, 500000);
  for (const value of [199999, 50000001, 200000.5, 50000]) {
    const result = executionPolicySchema.safeParse({ maxRunTokens: value });
    assert.equal(result.success, false);
    assert.match(result.error.issues[0].message, /maxRunTokens must be a whole number from 200,000 to 50,000,000/);
  }
});

test("new root and follow-up executions snapshot their repository token limit", async (t) => {
  const real = { execution: prisma.execution, plan: prisma.plan, $transaction: prisma.$transaction };
  t.after(() => Object.assign(prisma, real));
  let maxRunTokens = 50000000;
  let monthlyTokens = null;
  const created = [];
  const tx = {
    repository: { findUnique: async () => ({ executionPolicy: { maxRunTokens }, project: { monthlyTokens } }) },
    execution: { create: async ({ data }) => (created.push(data), { id: `e${created.length}`, correlationId: "c" }) },
    executionEvent: { findFirst: async () => null, create: async () => ({}) },
    outboxEvent: { create: async () => ({}) },
    plan: { create: async () => ({ id: "plan" }) },
    planTask: { create: async () => ({}) },
    approval: { create: async () => ({}) },
    executionFeedback: { updateMany: async () => ({ count: 1 }) },
  };
  tx.$queryRaw = async () => [];
  tx.execution.findFirst = async () => null;
  prisma.$transaction = async (fn) => fn(tx);
  prisma.execution = { findUnique: async () => null, count: async () => 0 };
  prisma.plan = { findFirst: async () => ({ acceptanceCriteria: [], tasks: [{ key: "implement", title: "Fix", description: "d", expectedOutput: {} }] }) };

  await createExecution({ ...input, taskType: "feature" });
  assert.equal(created[0].budget.maxTokens, 50000000);
  maxRunTokens = 500000;
  const root = { id: "root", projectId: "p", workItemId: "wi", repositoryId: "r", branchName: "agent/root", correlationId: "c", ticketTitle: "Fix the total", ticketDescription: "Round to cents.", taskType: "feature" };
  await createFollowUpExecution(root, ["f1"], "head");
  assert.equal(created[1].budget.maxTokens, 500000);
  maxRunTokens = 1000000;
  await createExecution({ ...input, revisionHash: "snapshot", taskType: "feature" });
  assert.equal(created[2].budget.maxTokens, 1000000);
  maxRunTokens = undefined;
  await createExecution({ ...input, revisionHash: "fallback", taskType: "feature" });
  assert.equal(created[3].budget.maxTokens, config.executionMaxTokens);
  assert.equal(created[1].budget.maxTokens, 500000, "an existing execution keeps its creation-time budget");
  maxRunTokens = 500000;
  monthlyTokens = 80000000;
  await createExecution({ ...input, revisionHash: "monthly", taskType: "feature" });
  assert.equal(created[4].budget.maxTokens, 80000000, "a project's monthly allowance takes the place of a run's own limit");
});

test("the snapshotted token budget is enforced by planning, agent, and review calls after execution creation", async (t) => {
  const originalTokensUsed = prismaUsageLedger.tokensUsedByExecution;
  const originalGenerateContent = llm.generateContent;
  t.after(() => {
    prismaUsageLedger.tokensUsedByExecution = originalTokensUsed;
    llm.generateContent = originalGenerateContent;
  });
  prismaUsageLedger.tokensUsedByExecution = async () => 500000;
  const calls = [];
  llm.generateContent = async (...args) => (calls.push(args), { text: "ok", usage: {} });
  const context = {
    executionId: "snapshotted-execution",
    agentProvider: "provider",
    agentModel: "model",
    callModels: {},
    reasoningEffort: {},
    maxTokens: 500000,
  };
  const prompt = (version) => ({ version, system: "system", user: "user" });
  for (const version of ["plan.v5", "implement.v2", "review.v6"]) {
    await assert.rejects(() => askAgent(context, prompt(version)), /Execution token budget reached: 500000 of 500000 tokens/);
  }
  assert.equal(calls.length, 0, "later graph work must use the stored limit before making model calls");
});

test("retryExecution snapshots the repository token limit while preserving the original execution budget", async () => {
  const originalExecution = prisma.execution;
  const originalRepository = prisma.repository;
  const originalTransaction = prisma.$transaction;
  const source = {
    id: "execution-to-retry",
    status: "FAILED",
    repositoryId: "repo-with-limit",
    rootExecutionId: "execution-to-retry",
    parentExecutionId: null,
    budget: { maxTokens: 500000 },
    idempotencyKey: "original-key",
    ticketTitle: "Ticket",
    ticketDescription: "Description",
    workItemId: "work-item-1",
    workItem: { tracker: "trello", externalId: "card-1", revisionHash: "rev-1" },
  };
  const created = [];
  prisma.execution = { findUnique: async () => source, findFirst: async () => ({ id: source.id }), create: async ({ data }) => (created.push(data), { id: "retry-execution", ...data }) };
  prisma.repository = { findUnique: async () => ({ executionPolicy: { maxRunTokens: 900000 } }) };
  prisma.$transaction = async (callback) => callback({
    execution: prisma.execution,
    repository: prisma.repository,
    executionEvent: { findFirst: async () => null, create: async () => ({}) },
    outboxEvent: { create: async () => ({}) },
    $queryRaw: async () => [],
  });
  try {
    await retryExecution(source.id, "trello:zack");
    assert.equal(source.budget.maxTokens, 500000);
    assert.equal(created[0].budget.maxTokens, 900000);
  } finally {
    prisma.execution = originalExecution;
    prisma.repository = originalRepository;
    prisma.$transaction = originalTransaction;
  }
});

test("repository API accepts and persists maxRunTokens and rejects values outside its range", async (t) => {
  const originalRepository = prisma.repository;
  const persisted = [];
  prisma.repository = { create: async ({ data }) => (persisted.push(data), { id: "repository-1", ...data }) };
  const app = express();
  app.use(express.json());
  app.use(executionRoutes);
  app.use(errorHandler);
  const server = await new Promise((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
  t.after(() => { prisma.repository = originalRepository; server.close(); });
  const request = (value) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ projectId: "00000000-0000-0000-0000-000000000001", owner: "owner", name: "repo", defaultBranch: "main", provider: "GITHUB", githubInstallationId: "1", executionPolicy: { maxRunTokens: value } });
    const req = http.request({ port: server.address().port, path: "/repositories", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(body);
  });
  const accepted = await request(500000);
  assert.equal(accepted.status, 201);
  assert.equal(persisted[0].executionPolicy.maxRunTokens, 500000);
  for (const value of [199999, 50000001, 200000.5, 50000]) {
    const rejected = await request(value);
    assert.equal(rejected.status, 400);
    assert.match(JSON.stringify(rejected.body), /maxRunTokens must be a whole number from 200,000 to 50,000,000/);
  }
});

test("the models chosen with a plan decision are stored in the same step as the decision, and a decision without any leaves them", async (t) => {
  const { approvePlan, requestPlanRevision } = require("../dist/services/executionService");
  const real = { $transaction: prisma.$transaction, plan: prisma.plan };
  t.after(() => Object.assign(prisma, real));
  prisma.plan = { findFirst: async () => null };
  let moved;
  const tx = {
    execution: { findUnique: async () => ({ id: "e", status: "AWAITING_PLAN_APPROVAL", correlationId: "c", models: { review: sol } }), updateMany: async ({ data }) => ((moved = data), { count: 1 }) },
    approval: { findFirst: async () => ({ id: "a", snapshotHash: "h" }), updateMany: async () => ({ count: 1 }), findUniqueOrThrow: async () => ({}) },
    plan: { count: async () => 1, updateMany: async () => ({}) },
    executionEvent: { findFirst: async () => null, create: async () => ({}) },
    outboxEvent: { create: async () => ({}) },
  };
  prisma.$transaction = async (fn) => fn(tx);
  await approvePlan("e", "h", "sam", undefined, [], { code: sol, review: null });
  assert.deepEqual(moved, { status: "QUEUED", models: { code: sol } });
  await requestPlanRevision("e", "h", "sam", "Keep the header", { plan: sol });
  assert.deepEqual(moved, { status: "PLANNING", models: { review: sol, plan: sol } });
  await approvePlan("e", "h", "sam");
  assert.deepEqual(moved, { status: "QUEUED" });
});
