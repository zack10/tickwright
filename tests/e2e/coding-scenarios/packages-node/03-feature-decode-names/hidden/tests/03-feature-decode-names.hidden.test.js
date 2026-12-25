const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { cleanName } = require("../src/names");

const installed = (name) => {
  const file = path.join(__dirname, "..", "node_modules", name, "package.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).version : null;
};

test("he 1.2.0 is installed", () => {
  assert.equal(installed("he"), "1.2.0");
});

test("entities in a name are decoded, once only", () => {
  assert.equal(cleanName("Caf&eacute; &amp; Bar"), "Caf\u00e9 & Bar");
  assert.equal(cleanName("Price in &#8364;"), "Price in \u20ac");
  assert.equal(cleanName("&amp;lt;"), "&lt;");
});

test("spaces are cleaned, those written as entities included", () => {
  assert.equal(cleanName("&nbsp;Nut&nbsp;&nbsp;mix "), "Nut mix");
  assert.equal(cleanName("  Claw   hammer "), "Claw hammer");
});
