import unittest

from pages import page_count, page_slice


class PagesTest(unittest.TestCase):
    def test_page_count(self):
        self.assertEqual(page_count(0, 10), 0)
        self.assertEqual(page_count(10, 10), 1)
        self.assertEqual(page_count(11, 10), 2)

    def test_page_slice(self):
        self.assertEqual(page_slice(list(range(25)), 3, 10), [20, 21, 22, 23, 24])
        self.assertEqual(page_slice(list(range(5)), 2, 10), [])
