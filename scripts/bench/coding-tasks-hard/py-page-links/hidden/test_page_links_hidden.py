import os
import subprocess
import sys
import unittest

from nav import render_nav
from pages import page_links

N = None
CLI = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cli.py")


def cli(*args):
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    r = subprocess.run([sys.executable, CLI, *args], capture_output=True, text=True, encoding="utf-8", env=env, timeout=30)
    return r.returncode, r.stdout


class PageLinksHidden(unittest.TestCase):
    def test_no_pages(self):
        for current in (0, 1, 7, -3):
            self.assertEqual(page_links(current, 0), [])
        self.assertEqual(page_links(0, 0, 0), [])

    def test_one_and_two_pages(self):
        self.assertEqual(page_links(1, 1), [1])
        self.assertEqual(page_links(1, 1, 0), [1])
        self.assertEqual(page_links(2, 2), [1, 2])
        self.assertEqual(page_links(1, 2, 0), [1, 2])

    def test_every_page_when_they_fit(self):
        self.assertEqual(page_links(1, 5), [1, 2, 3, 4, 5])
        self.assertEqual(page_links(5, 5), [1, 2, 3, 4, 5])
        self.assertEqual(page_links(10, 20, 10), list(range(1, 21)))
        self.assertEqual(page_links(1, 6), [1, 2, 3, 4, 5, 6])

    def test_window_slides_inwards_at_the_start(self):
        self.assertEqual(page_links(1, 20), [1, 2, 3, 4, 5, N, 20])
        self.assertEqual(page_links(2, 20), [1, 2, 3, 4, 5, N, 20])
        self.assertEqual(page_links(3, 20), [1, 2, 3, 4, 5, N, 20])
        self.assertEqual(page_links(4, 20), [1, 2, 3, 4, 5, 6, N, 20])

    def test_window_slides_inwards_at_the_end(self):
        self.assertEqual(page_links(20, 20), [1, N, 16, 17, 18, 19, 20])
        self.assertEqual(page_links(18, 20), [1, N, 16, 17, 18, 19, 20])
        self.assertEqual(page_links(17, 20), [1, N, 15, 16, 17, 18, 19, 20])

    def test_a_gap_of_one_page_shows_the_page(self):
        self.assertEqual(page_links(5, 20), [1, 2, 3, 4, 5, 6, 7, N, 20])
        self.assertEqual(page_links(16, 20), [1, N, 14, 15, 16, 17, 18, 19, 20])
        self.assertEqual(page_links(4, 7, 1), [1, 2, 3, 4, 5, 6, 7])

    def test_two_gaps(self):
        self.assertEqual(page_links(6, 20), [1, N, 4, 5, 6, 7, 8, N, 20])
        self.assertEqual(page_links(50, 100, 1), [1, N, 49, 50, 51, N, 100])

    def test_window_zero(self):
        self.assertEqual(page_links(5, 10, 0), [1, N, 5, N, 10])
        self.assertEqual(page_links(3, 10, 0), [1, 2, 3, N, 10])
        self.assertEqual(page_links(1, 10, 0), [1, N, 10])
        self.assertEqual(page_links(10, 10, 0), [1, N, 10])
        self.assertEqual(page_links(2, 3, 0), [1, 2, 3])
        self.assertEqual(page_links(1, 3, 0), [1, 2, 3])

    def test_default_window_is_two(self):
        self.assertEqual(page_links(50, 100), page_links(50, 100, 2))

    def test_type_errors(self):
        for args in ((True, 5), (1, 5.0), (1, 5, "2"), (None, 5), (1, False), (1, 5, True), ("1", 5)):
            with self.assertRaises(TypeError, msg=repr(args)):
                page_links(*args)

    def test_value_errors(self):
        for args in ((0, 5), (6, 5), (-1, 5), (1, -1), (1, 5, -1), (0, 0, -1), (0, -2)):
            with self.assertRaises(ValueError, msg=repr(args)):
                page_links(*args)

    def test_type_error_before_value_error(self):
        with self.assertRaises(TypeError):
            page_links(0, 5, 1.5)
        with self.assertRaises(TypeError):
            page_links(9, 5, True)

    def test_invariants(self):
        for total in range(0, 31):
            for window in range(0, 5):
                for current in range(1, total + 1):
                    links = page_links(current, total, window)
                    pages = [p for p in links if p is not None]
                    self.assertEqual(pages, sorted(set(pages)))
                    self.assertIn(1, pages)
                    self.assertIn(total, pages)
                    self.assertIn(current, pages)
                    self.assertNotEqual(links[0], None)
                    self.assertNotEqual(links[-1], None)
                    for a, b in zip(links, links[1:]):
                        self.assertFalse(a is None and b is None)
                        if a is not None and b is not None:
                            self.assertEqual(b - a, 1, (current, total, window, links))
                    for i, p in enumerate(links):
                        if p is None:
                            self.assertGreaterEqual(links[i + 1] - links[i - 1], 3, (current, total, window, links))
                    span = min(total, 2 * window + 1)
                    run = best = 1
                    for a, b in zip(pages, pages[1:]):
                        run = run + 1 if b == a + 1 else 1
                        best = max(best, run)
                    self.assertGreaterEqual(best, span)


class RenderNavHidden(unittest.TestCase):
    def test_lines(self):
        self.assertEqual(render_nav(1, 1), "[1]")
        self.assertEqual(render_nav(1, 20), "[1] 2 3 4 5 … 20 ›")
        self.assertEqual(render_nav(20, 20), "‹ 1 … 16 17 18 19 [20]")
        self.assertEqual(render_nav(6, 20), "‹ 1 … 4 5 [6] 7 8 … 20 ›")
        self.assertEqual(render_nav(5, 20), "‹ 1 2 3 4 [5] 6 7 … 20 ›")
        self.assertEqual(render_nav(2, 3), "‹ 1 [2] 3 ›")

    def test_window_argument(self):
        self.assertEqual(render_nav(50, 100, 1), "‹ 1 … 49 [50] 51 … 100 ›")
        self.assertEqual(render_nav(50, 100, window=0), "‹ 1 … [50] … 100 ›")

    def test_no_pages(self):
        self.assertEqual(render_nav(1, 0), "")
        self.assertEqual(render_nav(0, 0), "")

    def test_errors_are_page_links_errors(self):
        with self.assertRaises(ValueError):
            render_nav(21, 20)
        with self.assertRaises(TypeError):
            render_nav(1, 20, 1.0)


class CliHidden(unittest.TestCase):
    def test_window_option(self):
        self.assertEqual(cli("200", "10", "6", "--window", "1"), (0, "‹ 1 … 5 [6] 7 … 20 ›\n"))
        self.assertEqual(cli("200", "10", "6", "--window=0"), (0, "‹ 1 … [6] … 20 ›\n"))
        self.assertEqual(cli("--window", "1", "200", "10", "1"), (0, "[1] 2 3 … 20 ›\n"))

    def test_default_window(self):
        self.assertEqual(cli("200", "10", "6"), (0, "‹ 1 … 4 5 [6] 7 8 … 20 ›\n"))
        self.assertEqual(cli("25", "10", "2"), (0, "‹ 1 [2] 3 ›\n"))

    def test_bad_window(self):
        for bad in ("-1", "x", "1.5", ""):
            self.assertEqual(cli("200", "10", "6", "--window", bad)[0], 2, bad)

    def test_no_items(self):
        self.assertEqual(cli("0", "10", "1", "--window", "3"), (0, "\n"))
