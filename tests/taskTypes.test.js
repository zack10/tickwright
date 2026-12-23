const test = require("node:test");
const assert = require("node:assert/strict");
const { TASK_TYPES, describeTaskType, parseTaskTypeLabels, repeatedLabel, taskTypeForPlanner, taskTypeLabelsSchema, taskTypeOf, taskTypeRules, typedLabels } = require("../dist/services/taskTypes");

const setting = { feature: ["enhancement", "Feature"], refactor: ["cleanup"] };

test("a ticket's type is the one its labels name, matched without case as trackers' labels are", () => {
  assert.equal(taskTypeOf([{ name: "agent" }, { name: "ENHANCEMENT" }], setting), "feature");
  assert.equal(taskTypeOf([{ id: 3, name: "cleanup" }], setting), "refactor");
  assert.equal(taskTypeOf([{ name: "enhancement" }], { feature: [" enhancement "] }), "feature", "a setting stored through the API untrimmed still matches");
});

test("a ticket has no type when no label names one, its labels name two, or the source has no setting", () => {
  assert.equal(taskTypeOf([{ name: "agent" }], setting), null);
  assert.equal(taskTypeOf([{ name: "feature" }, { name: "cleanup" }], setting), null, "unsure means today's behaviour");
  assert.equal(taskTypeOf([{ name: "feature" }, { name: "enhancement" }], setting), "feature", "two labels of one type are one type");
  assert.equal(taskTypeOf([{ name: "feature" }], undefined), null);
  assert.equal(taskTypeOf(null, setting), null);
  assert.equal(taskTypeOf([{ name: "x" }], { chore: ["x"] }), null, "a stored word that is not a type is ignored");
});

test("a label given to two types is refused, whatever its case", () => {
  assert.equal(repeatedLabel({ feature: ["New"], refactor: ["new"] }), "new");
  assert.equal(repeatedLabel({ feature: ["new", "NEW"] }), undefined, "the same label twice under one type is one label");
  assert.equal(taskTypeLabelsSchema.safeParse({ feature: ["x"], bug: ["x"] }).success, false);
  assert.equal(taskTypeLabelsSchema.safeParse({ chore: ["x"] }).success, false, "only known types");
  assert.equal(taskTypeLabelsSchema.safeParse(setting).success, true);
});

test("the page's comma-separated labels become the stored setting and back", () => {
  const stored = parseTaskTypeLabels({ feature: " enhancement, Feature,", refactor: "cleanup", upgrade: " " });
  assert.deepEqual(stored, setting);
  assert.deepEqual(typedLabels(stored), { feature: "enhancement,Feature", refactor: "cleanup" });
  assert.deepEqual(typedLabels(undefined), {});
});

test("the pull request and the plan say the type and where it came from, a label before the plan's proposal, and nothing when neither gave one", () => {
  assert.equal(describeTaskType("refactor"), "\n\n**Task type:** refactor (from the ticket's label)");
  assert.equal(describeTaskType(null, { taskType: "feature", taskTypeReason: "Adds a tax line." }), "\n\n**Task type:** feature (Adds a tax line.)");
  assert.match(describeTaskType(null, { taskType: "feature", taskTypeReason: "" }), /feature \(as the plan reads the ticket\)/);
  assert.match(describeTaskType("refactor", { taskType: "feature" }), /refactor \(from the ticket's label\)/);
  assert.equal(describeTaskType(null, { taskType: null }), "");
  assert.equal(describeTaskType(null), "");
});

// Row 122: dynamic-csv #65's second plan turned a feature into a bug fix, and nothing said so.
test("a revised plan that changes the kind of task says what it was, and one that keeps it, a first plan or a label does not", () => {
  const bugFix = { taskType: "bug fix", taskTypeReason: "Wrong text." };
  assert.equal(describeTaskType(null, bugFix, "feature"), "\n\n**Task type:** bug fix, was feature (Wrong text.)");
  assert.equal(describeTaskType(null, bugFix, null), "\n\n**Task type:** bug fix, was change (Wrong text.)");
  assert.equal(describeTaskType(null, { taskType: null }, "feature"), "\n\n**Task type:** change, was feature (as the plan reads the ticket)");
  assert.doesNotMatch(describeTaskType(null, bugFix, "bug fix"), /was/);
  assert.doesNotMatch(describeTaskType(null, bugFix), /was/);
  assert.doesNotMatch(describeTaskType("refactor", bugFix, "feature"), /was/);
  assert.equal(describeTaskType(null, { taskType: null }, null), "");
});

test("only a bug fix, or a ticket with no known type, has to show the problem with a failing test first", () => {
  assert.deepEqual(TASK_TYPES.filter((type) => taskTypeRules(type).failingTestFirst), ["bug fix"]);
  for (const unknown of [null, undefined, "change", "chore"]) {
    const { failingTestFirst, needsNewTest, plannedFilesOnly } = taskTypeRules(unknown);
    assert.deepEqual([failingTestFirst, needsNewTest, plannedFilesOnly], [true, false, false], `${unknown} keeps the rules from before types`);
  }
});

// go/07, 2026-12-23: a feature's recorded test held the error its ticket asked to remove.
test("only a refactor records today's behaviour first, as only there every result must stay", () => {
  assert.deepEqual(TASK_TYPES.filter((type) => taskTypeRules(type).recordsBehaviour), ["refactor"]);
  assert.equal(taskTypeRules(null).recordsBehaviour, false);
});

test("the planner chooses from every type when no label set one, and is told the label's type when one did", () => {
  const open = taskTypeForPlanner(null);
  for (const type of [...TASK_TYPES, "change"]) assert.match(open, new RegExp(`^- ${type}: `, "m"));
  const set = taskTypeForPlanner("refactor");
  assert.match(set, /^refactor, set by a label on the ticket: leave taskType out/);
  assert.doesNotMatch(set, /feature/);
  assert.doesNotMatch(open, /Node|TypeScript|JavaScript|npm|\.(js|ts)\b/, "no language or tool is named");
});
