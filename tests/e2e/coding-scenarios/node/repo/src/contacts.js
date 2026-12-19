const { parseCsv } = require("./csv");

/** An email as stored: trimmed and lowercased; a missing value is "". */
function normalizeEmail(value) {
  return (value ?? "").trim().toLowerCase();
}

/**
 * Imports contacts from a spreadsheet export (CSV with name, email and
 * company columns). Rows without a valid-looking email are skipped.
 */
function importContacts(text) {
  return parseCsv(text)
    .map((row) => ({
      name: (row.name ?? "").trim(),
      email: normalizeEmail(row.email),
      company: (row.company ?? "").trim(),
    }))
    .filter((contact) => contact.email.includes("@"));
}

module.exports = { importContacts, normalizeEmail };
