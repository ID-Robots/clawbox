import unittest

from textstats import line_count, top_words, word_count


class TextStatsTest(unittest.TestCase):
    def test_top_words(self):
        self.assertEqual(top_words("b a b c c c", 2), [("c", 3), ("b", 2)])

    def test_ties(self):
        self.assertEqual(top_words("z y x", 2), [("x", 1), ("y", 1)])

    def test_bounds(self):
        self.assertEqual(top_words("a", 0), [])

    def test_word_count(self):
        self.assertEqual(word_count("One two"), 2)

    def test_line_count(self):
        self.assertEqual(line_count(""), 0)
        self.assertEqual(line_count("a\nb\n"), 2)


if __name__ == "__main__":
    unittest.main()
