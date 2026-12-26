const assert = require("node:assert/strict");
const test = require("node:test");

const prisma = require("../dist/db").default;
const { answersIn, describeDecision, earlierAnswers, readDecisions, settleDecisions } = require("../dist/services/planDecisions");
const { approvePlan } = require("../dist/services/executionService");
const { handleTicketReplies, formatPlanComment } = require("../dist/services/ticketConversation");
const { describeApprovedPlan, describeRevisions, planFromReply } = require("../dist/services/agentGraph/planning");
const { PLAN_TOOLS, executeTool } = require("../dist/services/sandbox/tools");

const decision = (question = "If a rare file cannot be kept the same, what then?", recommended = 2) => ({
  question,
  options: [{ answer: "Stop", leadsTo: "nothing is changed" }, { answer: "Keep the change", leadsTo: "the file is named in the pull request" }],
  recommended,
});

test("a question without real choices, or past the third, cannot be asked and is left as a note", () => {
  const bad = [{ question: "Only one?", options: [{ answer: "a", leadsTo: "b" }], recommended: 1 }, { ...decision("Which one?"), recommended: 3 }, "text", null];
  const { decisions, unasked } = readDecisions([decision("one"), ...bad, decision("two"), decision("three"), decision("four")]);
  assert.deepEqual(decisions.map(({ question }) => question), ["one", "two", "three"]);
  assert.deepEqual(unasked, ["Only one?", "Which one?", "", "", "four"]);
  assert.deepEqual(readDecisions(undefined), { decisions: [], unasked: [] }, "a plan from before has none");
});

test("every question needs an answer, and only the recommended answers keep the plan as it is", () => {
  const decisions = [decision("A?"), decision("B?", 1)];
  assert.deepEqual(settleDecisions(decisions, [2]).open.map(({ question }) => question), ["B?"]);
  assert.equal(settleDecisions(decisions, [2, "  "]).open.length, 1, "blank words are no answer");
  assert.equal(settleDecisions(decisions, [2, 9]).open.length, 1, "nor is a choice that does not exist");
  assert.equal(settleDecisions(decisions, [2, 1]).replan, false);
  assert.equal(settleDecisions(decisions, [1, 1]).replan, true);
  const own = settleDecisions(decisions, [2, "ask\nme"]);
  assert.deepEqual([own.open.length, own.replan], [0, true], "their own words always have the plan written for them");
  assert.equal(own.text, "Answers to the plan's questions:\n- A? → Keep the change (the file is named in the pull request)\n- B? → ask me");
  assert.deepEqual(settleDecisions([], []), { open: [], replan: false, text: "" });
});

test("answers are read from a ticket reply, as letters or in the person's words", () => {
  assert.deepEqual(answersIn("1b 2a", 2), { answers: [2, 1], rest: undefined });
  assert.deepEqual(answersIn("1B, 2a. keep the log line", 2), { answers: [2, 1], rest: "keep the log line" });
  assert.deepEqual(answersIn("1: stop only for real files\n2: b", 2), { answers: ["stop only for real files", 2], rest: undefined });
  assert.deepEqual(answersIn("please go", 1), { answers: [null], rest: "please go" });
  assert.deepEqual(answersIn("3a 1a", 1), { answers: [null], rest: "3a 1a" }, "a question that was not asked is not guessed at");
});

test("the ticket shows each question with its choices and how to answer, before the notes", () => {
  const text = formatPlanComment({ ...planFromReply({ summary: "s", expectedBehaviour: ["e"], questions: ["a note"], decisions: [decision()] }, "t"), answered: ["Old? → yes"] }, 1);
  assert.match(text, /already answered:\*\*\n- Old\? → yes[\s\S]*need your answer before I can start[\s\S]*1\. If a rare file[^\n]*\n {3}a\) Stop: nothing is changed\n {3}b\) Keep the change: [^\n]*\(recommended\)[\s\S]*a note/);
  assert.match(text, /`\/approve 1a 2b`/);
});

test("answers reach the next plan, and stay with it when the person approves it later", () => {
  const { text } = settleDecisions([decision("A?"), decision("B?")], [1, "only for real files"]);
  assert.deepEqual(earlierAnswers([null, "make it shorter", `${text}\n\nand be quick`, settleDecisions([decision("A?")], [2]).text]), [
    "A? → Keep the change (the file is named in the pull request)",
    "B? → only for real files",
  ]);
  const plan = { version: 1, summary: "s", snapshotHash: "h", createdAt: new Date(), tasks: [{ expectedOutput: { expectedBehaviour: ["e"], decisions: [decision()], answered: ["A? → Stop"] } }] };
  assert.match(describeRevisions([plan], [{ snapshotHash: "h", actor: "zack", comment: "1b" }]), /Decisions it asked for:\n1\. If a rare file[\s\S]*b\) Keep the change[\s\S]*Feedback from zack: 1b/);
  const followed = JSON.parse(describeApprovedPlan(plan, { comment: text }));
  assert.deepEqual(followed.answersToEarlierQuestions, ["A? → Stop"]);
  assert.match(followed.approverNote, /B\? → only for real files/);
  assert.equal(followed.decisions, undefined);
});

test("submit_plan sends badly formed questions back, and a decision covers a requirement", async () => {
  const ctx = { requirements: { list: ["Every file reads the same"], refusals: 0 } };
  const plan = { summary: "s", expectedBehaviour: ["given a, now b; after c"], risk: "low" };
  const first = await executeTool(ctx, "submit_plan", { ...plan, decisions: [{ question: "Stop?" }], requirements: [{ requirement: 1, example: 1 }] }, PLAN_TOOLS);
  assert.equal(first.status, "FAILED");
  assert.match(first.output, /1 of the decisions cannot be asked/);
  assert.deepEqual(first.plan.questions, ["Stop?"], "still shown if the planner runs out");
  const second = await executeTool(ctx, "submit_plan", { ...plan, decisions: [decision()], requirements: [{ requirement: 1, decision: 1 }] }, PLAN_TOOLS);
  assert.equal(second.status, "COMPLETED", second.output);
  assert.equal(second.plan.decisions.length, 1);
  assert.match(describeDecision(second.plan.decisions[0], 0), /^1\. If a rare file/);
});

/** A plan with one question waiting for approval; every status it moves to is recorded. */
const stubPlan = (t, decisions = [decision()]) => {
  const names = ["plan", "execution", "inboxReceipt", "$transaction"];
  const real = Object.fromEntries(names.map((name) => [name, prisma[name]]));
  t.after(() => Object.assign(prisma, real));
  const moves = [];
  const plan = { snapshotHash: "h", tasks: [{ expectedOutput: { decisions } }] };
  const waiting = { id: "e", status: "AWAITING_PLAN_APPROVAL", correlationId: "c", workItem: { externalId: "card" }, plans: [plan], approvals: [{ type: "PLAN", snapshotHash: "h", requestedAt: new Date(0) }] };
  const tx = {
    execution: { findUnique: async () => waiting, updateMany: async ({ data }) => (moves.push(data.status), { count: 1 }) },
    approval: {
      findFirst: async () => ({ id: "a", snapshotHash: "h" }),
      updateMany: async ({ data }) => (moves.push(data.comment), { count: 1 }),
      findUniqueOrThrow: async () => ({ id: "a", status: "APPROVED" }),
    },
    plan: { count: async () => 1, updateMany: async () => ({ count: 1 }) },
    outboxEvent: { create: async () => ({}) },
    executionEvent: { findFirst: async () => null, create: async () => ({}) },
  };
  prisma.plan = { findFirst: async ({ where }) => (where.snapshotHash === "h" ? plan : null) };
  prisma.execution = { findMany: async () => [waiting] };
  prisma.inboxReceipt = { findUnique: async () => null, create: async () => ({}) };
  prisma.$transaction = async (run) => run(tx);
  return moves;
};

test("a plan with an open question is not approved; the recommended answer starts the run and another has it rewritten", async (t) => {
  const moves = stubPlan(t);
  await assert.rejects(approvePlan("e", "h", "api", "go"), (error) => error.statusCode === 409 && /needs an answer[\s\S]*rare file/.test(error.message));
  assert.deepEqual(moves, [], "nothing was decided");
  await approvePlan("e", "h", "api", "be quick", [2]);
  assert.match(moves[0], /^Answers to the plan's questions:\n- If a rare file.* → Keep the change .*\n\nbe quick$/);
  assert.equal(moves[1], "QUEUED");
  moves.length = 0;
  assert.deepEqual(await approvePlan("e", "h", "api", undefined, [1]), { revised: true });
  assert.equal(moves[1], "PLANNING");
  await assert.rejects(approvePlan("e", "other", "api", undefined, [2]), /does not match/, "a plan that changed since is refused");
});

test("/approve on the ticket asks again for what is open, and acts once it is answered", async (t) => {
  const moves = stubPlan(t);
  const said = [];
  const reply = async (text) => {
    said.length = 0;
    const adapter = { externalSystem: "TRELLO", comment: async (_config, _id, message) => said.push(message), fetchComments: async () => [{ id: text, text, authorId: "z", authorName: "zack", createdAt: new Date() }] };
    await handleTicketReplies(adapter, { repositoryId: "r", approvers: ["zack"] });
    return said.join("\n");
  };
  assert.match(await reply("/approve"), /can't start yet[\s\S]*1\. If a rare file[\s\S]*a\) Stop/);
  assert.deepEqual(moves, []);
  assert.match(await reply("/approve 1a"), /answers change the plan/);
  assert.equal(moves[1], "PLANNING");
  moves.length = 0;
  assert.match(await reply("/approve 1b"), /Plan approved/);
  assert.equal(moves[1], "QUEUED");
});

// Row 136: giving up used to delete a change that met all but a rare case.
test("finish names what the change does not meet, and the person reads it before anything else", async () => {
  const { SANDBOX_TOOLS } = require("../dist/services/sandbox/tools");
  const { describeUnmetForReviewer } = require("../dist/services/agentGraph/executionGraph");
  const { describeVerification } = require("../dist/services/workspaceService");
  const finish = (args) => executeTool({ reproduction: { shown: false, newTest: false } }, "finish", { summary: "s", ...args }, SANDBOX_TOOLS);
  assert.deepEqual((await finish({ status: "done", notMet: ["\"every file\":\n a.x reads 1, was 2", "", 3] })).finish.notMet, ['"every file": a.x reads 1, was 2']);
  assert.deepEqual((await finish({ status: "done", notMet: "all of it" })).finish.notMet, undefined, "a badly filled list does not cost the finish");
  const text = describeVerification({ checksRun: 1, results: [{ script: "test", passed: true }], unmet: ["a.x reads 1"], reviewObjections: ["No test for a.x"] });
  assert.match(text, /^\*\*This does not meet everything the ticket asks:\*\*\n- a\.x reads 1\n[\s\S]*No test for a\.x/);
  assert.doesNotMatch(describeVerification({ checksRun: 1, results: [{ script: "test", passed: true }] }), /does not meet/);
  assert.equal(describeUnmetForReviewer([]), "");
  assert.match(describeUnmetForReviewer(["a.x reads 1"]), /its claim, not proof[\s\S]*Judge the change as always/);
});
