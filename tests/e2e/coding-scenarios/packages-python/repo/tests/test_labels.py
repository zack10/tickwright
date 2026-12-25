import unittest

from parts.labels import label_text


class LabelsTest(unittest.TestCase):
    def test_accents_are_removed(self):
        self.assertEqual(label_text(" Écrou à ailettes "), "Ecrou a ailettes")


if __name__ == "__main__":
    unittest.main()
