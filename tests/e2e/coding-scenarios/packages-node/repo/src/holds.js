const ms = require("ms");

/** How long a reservation holds stock, in milliseconds, from text such as "3 days"; null when it is not a length of time. */
function holdLength(text) {
  const length = ms(text);
  return length > 0 ? length : null;
}

module.exports = { holdLength };
