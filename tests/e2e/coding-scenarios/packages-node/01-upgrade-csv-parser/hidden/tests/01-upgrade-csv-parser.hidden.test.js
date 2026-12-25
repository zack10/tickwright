const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { readStock } = require("../src/stock");

const installed = (name) => {
  const file = path.join(__dirname, "..", "node_modules", name, "package.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).version : null;
};

test("csv-parse 5.6.0 is installed", () => {
  assert.equal(installed("csv-parse"), "5.6.0");
});

test("rows with only commas in them are still skipped", () => {
  assert.deepEqual(readStock("code,name,quantity\nA1,Hammer,4\n,,\nB2,Nails,250\n"), [
    { code: "A1", name: "Hammer", quantity: 4 },
    { code: "B2", name: "Nails", quantity: 250 },
  ]);
});

test("a quote inside a name is still kept, and a quoted name is still read", () => {
  assert.deepEqual(readStock('code,name,quantity\nP5,5" pipe,12\nQ1,"Nails, long",3\n'), [
    { code: "P5", name: '5" pipe', quantity: 12 },
    { code: "Q1", name: "Nails, long", quantity: 3 },
  ]);
});
