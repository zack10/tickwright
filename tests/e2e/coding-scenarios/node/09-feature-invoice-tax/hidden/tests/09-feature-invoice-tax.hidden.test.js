const assert = require("node:assert/strict");
const test = require("node:test");
const { renderInvoice } = require("../src/invoice");

const lines = [
  { description: "Widget", amountCents: 1250 },
  { description: "Shipping", amountCents: 500 },
];

test("an invoice with a tax rate shows the subtotal, the tax and the total with tax", () => {
  assert.equal(
    renderInvoice({ currency: "USD", taxRate: 0.2, lines }),
    "Widget: $12.50\nShipping: $5.00\nSubtotal: $17.50\nTax (20%): $3.50\nTotal: $21.00",
  );
});

test("tax is rounded to the nearest cent and the rate keeps its decimals", () => {
  assert.equal(
    renderInvoice({ currency: "EUR", taxRate: 0.075, lines: [{ description: "Widget", amountCents: 1250 }] }),
    "Widget: €12.50\nSubtotal: €12.50\nTax (7.5%): €0.94\nTotal: €13.44",
  );
});

test("a rate such as 7% is shown as 7%", () => {
  assert.match(renderInvoice({ currency: "USD", taxRate: 0.07, lines }), /^Tax \(7%\): \$1\.23$/m);
});

test("an invoice without a tax rate, or with 0, is unchanged", () => {
  const plain = "Widget: $12.50\nShipping: $5.00\nTotal: $17.50";
  assert.equal(renderInvoice({ currency: "USD", lines }), plain);
  assert.equal(renderInvoice({ currency: "USD", taxRate: 0, lines }), plain);
});
