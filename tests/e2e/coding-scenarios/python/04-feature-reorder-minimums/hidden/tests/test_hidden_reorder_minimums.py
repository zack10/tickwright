import unittest

from shop.inventory import reorder_list


class HiddenReorderMinimumsTest(unittest.TestCase):
    def reorder(self, *args, **kwargs):
        try:
            return reorder_list(*args, **kwargs)
        except TypeError as error:
            self.fail(f"reorder_list does not take per-SKU minimums: {error}")

    def test_a_sku_minimum_replaces_the_default_threshold(self):
        stock = {"apple": 4, "pear": 4, "plum": 12}
        self.assertEqual(self.reorder(stock, 5, minimums={"pear": 3, "plum": 15}), ["apple", "plum"])

    def test_a_sku_with_a_minimum_and_no_stock_is_listed(self):
        self.assertEqual(self.reorder({"apple": 10}, 5, minimums={"kiwi": 1}), ["kiwi"])

    def test_without_minimums_nothing_changes(self):
        stock = {"b": 1, "a": 2, "c": 9}
        self.assertEqual(self.reorder(stock, 5), ["a", "b"])
        self.assertEqual(self.reorder(stock, 5, minimums={}), ["a", "b"])
        self.assertEqual(self.reorder(stock, 5, minimums=None), ["a", "b"])

    def test_a_minimum_of_zero_never_reorders(self):
        self.assertEqual(self.reorder({"apple": 0}, 5, minimums={"apple": 0}), [])
