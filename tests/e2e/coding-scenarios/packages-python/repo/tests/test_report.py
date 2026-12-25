import unittest

from parts.report import total_quantity


class ReportTest(unittest.TestCase):
    def test_quantities_are_added(self):
        self.assertEqual(total_quantity([("A1", "Bolt", 4), ("A2", "Nut", 6)]), 10)


if __name__ == "__main__":
    unittest.main()
