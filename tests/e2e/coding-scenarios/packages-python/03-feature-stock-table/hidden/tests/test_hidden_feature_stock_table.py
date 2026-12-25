import unittest
from importlib.metadata import PackageNotFoundError, version

from parts import report


def installed(name):
    try:
        return version(name)
    except PackageNotFoundError:
        return None


class HiddenFeatureStockTableTest(unittest.TestCase):
    def test_tabulate_0_9_0_is_installed(self):
        self.assertEqual(installed("tabulate"), "0.9.0")

    def test_every_value_is_printed_as_it_is_stored(self):
        self.assertTrue(hasattr(report, "stock_table"), "stock_table exists")
        table = report.stock_table([("0012", "Bolt", 4), ("1e3", "Nut", 250), ("7.50", "Washer", 0)])
        cells = [[cell.strip() for cell in line.strip().strip("|").split("|")] for line in table.strip().splitlines()]
        self.assertEqual(cells[0], ["Code", "Name", "Quantity"])
        self.assertEqual(cells[2:], [["0012", "Bolt", "4"], ["1e3", "Nut", "250"], ["7.50", "Washer", "0"]])


if __name__ == "__main__":
    unittest.main()
