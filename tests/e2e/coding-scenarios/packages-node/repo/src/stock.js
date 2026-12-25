const { parse } = require("csv-parse/sync");

/**
 * Reads a supplier's stock file: a header line, then one line per product.
 * Suppliers type quotes inside names (5" pipe) and leave rows with only commas in them.
 */
function readStock(text) {
  const rows = parse(text, {
    columns: true,
    trim: true,
    relax_quotes: true,
    skip_records_with_empty_values: true,
  });
  return rows.map((row) => ({ code: row.code, name: row.name, quantity: Number(row.quantity) }));
}

module.exports = { readStock };
