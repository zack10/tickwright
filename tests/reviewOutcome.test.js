const assert = require("node:assert/strict");
const test = require("node:test");

const { reviewOutcome } = require("../dist/services/agentGraph/reviewer");

const rejected = { approved: false, issues: ["NextRun is unchanged"], summary: "Rejected", suggestions: ["rename x"] };

test("an approved change goes to publish approval with its suggestions and no objections", () => {
  assert.deepEqual(reviewOutcome({ approved: true, issues: [], summary: "ok", suggestions: ["rename x"] }, true), {
    route: "artifact",
    reviewSuggestions: ["rename x"],
    reviewObjections: [],
  });
});

test("objections with attempts left go to the next attempt", () => {
  assert.deepEqual(reviewOutcome(rejected, true), { route: "retry", lastFailure: "NextRun is unchanged", requestedTests: [], keepChanges: false });
});

// Row 85: on the 10c proof the missing case moved from attempt to attempt, each rewriting a change the reviewer had no objection to.
test("a rejection only over tests keeps the change and tells the next attempt the code passed", () => {
  const outcome = reviewOutcome({ ...rejected, issues: ["no test for quoted values"], testsOnly: true }, true);
  assert.equal(outcome.keepChanges, true);
  assert.equal(outcome.lastFailure, "The reviewer found nothing wrong with the code; only the tests fall short:\nno test for quoted values");
  assert.equal(reviewOutcome({ ...rejected, testsOnly: true }, false).route, "artifact", "the last attempt still goes to the person");
});

// c622e020: three reviews named three different missing tests, and the third attempt changed no code (row 140).
test("a change is sent back over tests alone once, then goes to the person with the gap", () => {
  const tests = { ...rejected, issues: ["no test updates a repository"], testsOnly: true, nothingBesidesTests: true };
  assert.equal(reviewOutcome(tests, true).route, "retry", "the first time the agent writes them");
  assert.deepEqual(reviewOutcome(tests, true, true), { route: "artifact", reviewSuggestions: ["rename x"], reviewObjections: ["no test updates a repository"] });
  assert.equal(reviewOutcome({ ...tests, nothingBesidesTests: false }, true, true).route, "retry", "an issue listed beside the missing test still gets its attempt");
  assert.equal(reviewOutcome(rejected, true, true).route, "retry", "a problem in the code still gets its attempt");
});

test("the tests a rejecting review names go to the next attempt", () => {
  const missingTests = [{ case: "report.json errors", mustReach: ["RunReporter"] }];
  assert.deepEqual(reviewOutcome({ ...rejected, missingTests }, true).requestedTests, missingTests);
});

test("objections on the last attempt go to the approver instead of blocking", () => {
  assert.deepEqual(reviewOutcome(rejected, false), {
    route: "artifact",
    reviewSuggestions: ["rename x"],
    reviewObjections: ["NextRun is unchanged"],
  });
  // A rejection without listed issues still tells the approver why.
  assert.deepEqual(reviewOutcome({ approved: false, issues: [], summary: "No verdict" }, false).reviewObjections, ["No verdict"]);
});
