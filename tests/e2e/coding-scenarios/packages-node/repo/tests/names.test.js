const assert = require("node:assert/strict");
const test = require("node:test");
const { cleanName } = require("../src/names");

test("removes the extra spaces of a name", () => {
  assert.equal(cleanName("  Claw   hammer "), "Claw hammer");
});
