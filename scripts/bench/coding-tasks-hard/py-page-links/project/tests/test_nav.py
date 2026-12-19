import unittest

from nav import render_nav


class NavTest(unittest.TestCase):
    def test_small_lists_show_every_page(self):
        self.assertEqual(render_nav(2, 3), "‹ 1 [2] 3 ›")
        self.assertEqual(render_nav(1, 1), "[1]")
        self.assertEqual(render_nav(3, 3), "‹ 1 2 [3]")

    def test_out_of_range(self):
        with self.assertRaises(ValueError):
            render_nav(4, 3)
