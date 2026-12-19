const { formatMoney } = require("./money");

/**
 * Plain-text invoice: one line per item, then the total. With a `taxRate`
 * (a fraction, 0.2 = 20%), a subtotal and a tax line come before the total.
 */
function renderInvoice(invoice) {
  const money = (cents) => formatMoney(cents, invoice.currency);
  const lines = invoice.lines.map((line) => `${line.description}: ${money(line.amountCents)}`);
  const subtotalCents = invoice.lines.reduce((sum, line) => sum + line.amountCents, 0);
  if (!invoice.taxRate) return [...lines, `Total: ${money(subtotalCents)}`].join("\n");
  const taxCents = Math.round(subtotalCents * invoice.taxRate);
  const percent = Number((invoice.taxRate * 100).toFixed(2));
  return [
    ...lines,
    `Subtotal: ${money(subtotalCents)}`,
    `Tax (${percent}%): ${money(taxCents)}`,
    `Total: ${money(subtotalCents + taxCents)}`,
  ].join("\n");
}

module.exports = { renderInvoice };
