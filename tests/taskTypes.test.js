const test = require("node:test");
const assert = require("node:assert/strict");
const { describeTaskType, parseTaskTypeLabels, repeatedLabel, taskTypeLabelsSchema, taskTypeOf, typedLabels } = require("../dist/services/taskTypes");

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

test("the pull request and the plan say the type only when a label set it", () => {
  assert.equal(describeTaskType("refactor"), "\n\n**Task type:** refactor (from the ticket's label)");
  assert.equal(describeTaskType(null), "");
});
