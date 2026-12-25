import unittest

from parts.revisions import latest_revision, sort_revisions


class RevisionsTest(unittest.TestCase):
    def test_versions_are_ordered_by_number(self):
        self.assertEqual(sort_revisions(["1.10", "2.0", "1.9"]), ["1.9", "1.10", "2.0"])

    def test_an_old_part_number_comes_first(self):
        self.assertEqual(sort_revisions(["1.0", "rev7", "0.9"]), ["rev7", "0.9", "1.0"])

    def test_the_latest_revision_is_not_a_test_release(self):
        self.assertEqual(latest_revision(["1.0", "2.0b1", "1.2"]), "1.2")
        self.assertIsNone(latest_revision([]))


if __name__ == "__main__":
    unittest.main()
