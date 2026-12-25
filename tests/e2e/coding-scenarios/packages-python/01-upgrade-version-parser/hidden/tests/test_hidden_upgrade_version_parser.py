import unittest
from importlib.metadata import version

from parts.revisions import latest_revision, sort_revisions


class HiddenUpgradeVersionParserTest(unittest.TestCase):
    def test_packaging_24_1_is_installed(self):
        self.assertEqual(version("packaging"), "24.1")

    def test_an_old_part_number_still_comes_before_every_version(self):
        self.assertEqual(sort_revisions(["1.10", "rev7", "0.1", "1.9"]), ["rev7", "0.1", "1.9", "1.10"])

    def test_old_part_numbers_are_still_ordered_by_their_number(self):
        self.assertEqual(sort_revisions(["rev10", "1.0", "rev2"]), ["rev2", "rev10", "1.0"])
        self.assertEqual(latest_revision(["rev10", "rev2"]), "rev10")

    def test_the_latest_revision_with_old_part_numbers(self):
        self.assertEqual(latest_revision(["rev7", "1.0", "2.0b1"]), "1.0")
        self.assertEqual(latest_revision(["rev7"]), "rev7")
        self.assertEqual(latest_revision(["rev7", "2.0b1"]), "rev7")


if __name__ == "__main__":
    unittest.main()
