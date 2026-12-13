import unittest

from pager import paginate, total_pages


class PagerTest(unittest.TestCase):
    def test_first_page(self):
        result = paginate(list(range(25)), 1, per_page=10)
        self.assertEqual(result["items"], list(range(10)))
        self.assertEqual(result["pages"], 3)

    def test_total_pages(self):
        self.assertEqual(total_pages(0, 10), 1)
        self.assertEqual(total_pages(21, 10), 3)


if __name__ == "__main__":
    unittest.main()
