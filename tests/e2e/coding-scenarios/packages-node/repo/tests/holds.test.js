const assert = require("node:assert/strict");
const test = require("node:test");
const { holdLength } = require("../src/holds");

test("reads a length of time", () => {
  assert.equal(holdLength("3 days"), 3 * 24 * 60 * 60 * 1000);
  assert.equal(holdLength("90m"), 90 * 60 * 1000);
});

test("gives null for text that is not a length of time", () => {
  assert.equal(holdLength("soon"), null);
  assert.equal(holdLength("-1h"), null);
});
