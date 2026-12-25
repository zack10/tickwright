import unittest
from importlib.metadata import version

from parts.labels import label_text


class HiddenUpgradeLabelFractionsTest(unittest.TestCase):
    def test_unidecode_1_3_8_is_installed(self):
        self.assertEqual(version("Unidecode"), "1.3.8")

    def test_one_space_after_a_fraction(self):
        self.assertEqual(label_text("½ inch bolt"), "1/2 inch bolt")
        self.assertEqual(label_text("¾ inch nut"), "3/4 inch nut")

    def test_other_labels_stay_the_same(self):
        self.assertEqual(label_text("Écrou  M8"), "Ecrou  M8")


if __name__ == "__main__":
    unittest.main()
