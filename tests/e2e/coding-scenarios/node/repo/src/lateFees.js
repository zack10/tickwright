/**
 * Late fees by days late, first match first: a share of the amount, never
 * less than `minimumCents`. `below` excludes its day, `upTo` includes it.
 */
const LATE_FEE_BANDS = [
  { below: 1, rate: 0, minimumCents: 0, round: Math.floor },
  { upTo: 7, rate: 0, minimumCents: 500, round: Math.floor },
  { below: 30, rate: 0.02, minimumCents: 500, round: Math.floor },
  { upTo: 60, rate: 0.05, minimumCents: 1000, round: Math.floor },
  { rate: 0.08, minimumCents: 1000, round: Math.round },
];

/** The fee in cents for an invoice of `amountCents` paid `daysLate` days late. */
function lateFee(amountCents, daysLate) {
  const last = LATE_FEE_BANDS[LATE_FEE_BANDS.length - 1];
  const band = LATE_FEE_BANDS.find(({ below, upTo }) => daysLate < below || daysLate <= upTo) ?? last;
  return Math.max(band.minimumCents, band.round(amountCents * band.rate));
}

module.exports = { LATE_FEE_BANDS, lateFee };
