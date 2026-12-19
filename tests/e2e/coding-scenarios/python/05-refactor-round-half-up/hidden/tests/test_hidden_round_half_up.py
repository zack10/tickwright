import unittest
from decimal import Decimal

from shop import money
from shop.invoice import invoice_total_cents


class HiddenRoundHalfUpTest(unittest.TestCase):
    def test_round_half_up_is_in_shop_money(self):
        self.assertTrue(hasattr(money, "round_half_up"), "shop/money.py has no round_half_up")

    def test_round_half_up_rounds_halves_away_from_zero_and_returns_an_int(self):
        self.assertTrue(hasattr(money, "round_half_up"), "shop/money.py has no round_half_up")
        for value, expected in [("2.5", 3), ("3.5", 4), ("-2.5", -3), ("0.49", 0), ("-0.5", -1), ("7", 7)]:
            result = money.round_half_up(Decimal(value))
            self.assertEqual(result, expected, value)
            self.assertIs(type(result), int, value)

    def test_to_cents_behaves_as_before(self):
        self.assertEqual(money.to_cents("0.005"), 1)
        self.assertEqual(money.to_cents("-0.005"), -1)
        self.assertEqual(money.to_cents("2.675"), 268)
        self.assertEqual(money.to_cents(0.125), 13)

    def test_invoice_discounts_behave_as_before(self):
        # 2550 * 15% = 382.5 cents, rounded up; 2550 * 2.5% = 63.75.
        self.assertEqual(invoice_total_cents([("10.00", 2), ("5.50", 1)], 15), 2167)
        self.assertEqual(invoice_total_cents([("10.00", 2), ("5.50", 1)], 2.5), 2486)
        self.assertEqual(invoice_total_cents([("0.05", 1)], 50), 2)
