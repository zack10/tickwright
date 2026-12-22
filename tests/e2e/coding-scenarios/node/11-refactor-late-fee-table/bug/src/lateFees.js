/** The fee in cents for an invoice of `amountCents` paid `daysLate` days late. */
function lateFee(amountCents, daysLate) {
  if (daysLate < 1) return 0;
  if (daysLate <= 7) return 500;
  if (daysLate < 30) return Math.max(500, Math.floor(amountCents * 0.02));
  if (daysLate <= 60) return Math.max(1000, Math.floor(amountCents * 0.05));
  return Math.max(1000, Math.round(amountCents * 0.08));
}

module.exports = { lateFee };
