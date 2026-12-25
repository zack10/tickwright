const assert = require("node:assert/strict");
const test = require("node:test");
const { readStock } = require("../src/stock");

test("reads the products of a stock file", () => {
  assert.deepEqual(readStock("code,name,quantity\nA1,Hammer,4\nB2, Nails ,250\n"), [
    { code: "A1", name: "Hammer", quantity: 4 },
    { code: "B2", name: "Nails", quantity: 250 },
  ]);
});

test("keeps a quote typed inside a name", () => {
  assert.deepEqual(readStock('code,name,quantity\nP5,5" pipe,12\n'), [{ code: "P5", name: '5" pipe', quantity: 12 }]);
});
