const he = require("he");

/** A product name as the shop shows it: no spaces around it, and single spaces inside. */
function cleanName(raw) {
  return he.decode(raw).replace(/\s+/g, " ").trim();
}

module.exports = { cleanName };
