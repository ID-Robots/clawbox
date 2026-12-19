import unittest

from pages import page_links


class PageLinksTest(unittest.TestCase):
    def test_small_totals_show_every_page(self):
        self.assertEqual(page_links(3, 5), [1, 2, 3, 4, 5])
        self.assertEqual(page_links(1, 1), [1])

    def test_window_slides_at_the_ends(self):
        self.assertEqual(page_links(1, 20), [1, 2, 3, 4, 5, None, 20])
        self.assertEqual(page_links(20, 20), [1, None, 16, 17, 18, 19, 20])

    def test_gaps(self):
        self.assertEqual(page_links(6, 20), [1, None, 4, 5, 6, 7, 8, None, 20])
        self.assertEqual(page_links(5, 20), [1, 2, 3, 4, 5, 6, 7, None, 20])

    def test_errors(self):
        self.assertEqual(page_links(0, 0), [])
        with self.assertRaises(TypeError):
            page_links(True, 5)
        with self.assertRaises(ValueError):
            page_links(6, 5)
        with self.assertRaises(ValueError):
            page_links(1, 5, -1)
