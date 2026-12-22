const assert = require("node:assert/strict");
const test = require("node:test");
const { LATE_FEE_BANDS, lateFee } = require("../src/lateFees");

test("the bands are exported as a table", () => {
  assert.ok(Array.isArray(LATE_FEE_BANDS) && LATE_FEE_BANDS.length > 1);
});

test("every band starts and ends on the same day as before", () => {
  const fees = [
    [-3, 0], [0, 0], [0.5, 0], [1, 500], [7, 500], [7.5, 2469], [8, 2469], [29, 2469],
    [29.5, 2469], [30, 6172], [60, 6172], [60.5, 9877], [61, 9877], [400, 9877],
  ];
  for (const [days, fee] of fees) assert.equal(lateFee(123459, days), fee, `${days} days late`);
});

test("small amounts keep each band's minimum", () => {
  for (const [days, fee] of [[0, 0], [5, 500], [15, 500], [45, 1000], [90, 1000]])
    assert.equal(lateFee(2000, days), fee, `${days} days late`);
});

test("a missing number of days still gives the last band's fee", () => {
  assert.equal(lateFee(123459, undefined), 9877);
});
