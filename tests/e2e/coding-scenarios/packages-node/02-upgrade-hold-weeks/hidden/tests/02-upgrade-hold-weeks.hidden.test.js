const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { holdLength } = require("../src/holds");

const installed = (name) => {
  const file = path.join(__dirname, "..", "node_modules", name, "package.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).version : null;
};

test("ms 2.1.3 is installed", () => {
  assert.equal(installed("ms"), "2.1.3");
});

test("a hold can be given in weeks", () => {
  const week = 7 * 24 * 60 * 60 * 1000;
  assert.equal(holdLength("2 weeks"), 2 * week);
  assert.equal(holdLength("1w"), week);
});

test("other results stay the same, a length below zero included", () => {
  assert.equal(holdLength("1.5h"), 90 * 60 * 1000);
  assert.equal(holdLength("-2 days"), null);
  assert.equal(holdLength("later"), null);
});
