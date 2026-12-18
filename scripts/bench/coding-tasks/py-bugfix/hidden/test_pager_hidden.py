import unittest

from pager import paginate, total_pages


class PagerHiddenTest(unittest.TestCase):
    def test_every_page_in_order(self):
        items = list(range(25))
        seen = []
        for page in range(1, 4):
            seen.extend(paginate(items, page, per_page=10)["items"])
        self.assertEqual(seen, items)

    def test_last_partial_page(self):
        self.assertEqual(paginate(list(range(25)), 3, per_page=10)["items"], [20, 21, 22, 23, 24])

    def test_past_the_end_is_empty(self):
        result = paginate(list(range(5)), 4, per_page=2)
        self.assertEqual(result["items"], [])
        self.assertEqual(result["pages"], 3)
        self.assertEqual(result["page"], 4)

    def test_below_one_is_refused(self):
        with self.assertRaises(ValueError):
            paginate([1, 2, 3], 0)

    def test_default_page_size(self):
        self.assertEqual(paginate(list(range(30)), 2)["items"], list(range(10, 20)))

    def test_bad_page_size(self):
        with self.assertRaises(ValueError):
            total_pages(10, 0)


if __name__ == "__main__":
    unittest.main()
