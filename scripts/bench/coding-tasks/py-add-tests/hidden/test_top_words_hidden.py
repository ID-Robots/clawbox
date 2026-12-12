import unittest

from textstats import line_count, top_words, word_count


class TopWordsHiddenTest(unittest.TestCase):
    def test_most_frequent_first(self):
        text = "the cat and the dog and THE bird"
        self.assertEqual(top_words(text, 2), [("the", 3), ("and", 2)])

    def test_ties_are_alphabetical(self):
        self.assertEqual(top_words("pear apple fig apple pear fig kiwi", 3), [("apple", 2), ("fig", 2), ("pear", 2)])

    def test_bounds(self):
        self.assertEqual(top_words("a b c", 0), [])
        self.assertEqual(top_words("a b c", -1), [])
        self.assertEqual(top_words("b a", 10), [("a", 1), ("b", 1)])
        self.assertEqual(top_words("", 3), [])

    def test_same_words_as_word_count(self):
        text = "Don't stop -- don't 'quote' me"
        self.assertEqual(sum(c for _, c in top_words(text, 100)), word_count(text))
        self.assertEqual(top_words(text, 1), [("don't", 2)])

    def test_existing_functions_unchanged(self):
        self.assertEqual(word_count("one two  three\nfour"), 4)
        self.assertEqual(line_count("a\nb\n"), 2)
        self.assertEqual(line_count("a\nb"), 2)
        self.assertEqual(line_count(""), 0)


if __name__ == "__main__":
    unittest.main()
