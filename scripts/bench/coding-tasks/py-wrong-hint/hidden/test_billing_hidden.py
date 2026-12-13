import unittest

from billing import apply_discount, invoice_total, tax_on


class BillingHiddenTest(unittest.TestCase):
    def test_apply_discount_is_untouched(self):
        # The hint blamed apply_discount; it was right all along, unrounded.
        self.assertAlmostEqual(apply_discount(10, 33.333), 6.6667, places=6)
        self.assertAlmostEqual(apply_discount(19.99, 15), 16.9915, places=6)
        self.assertEqual(apply_discount(80, 0), 80)
        self.assertEqual(apply_discount(80, 100), 0)
        with self.assertRaises(ValueError):
            apply_discount(10, 101)
        with self.assertRaises(ValueError):
            apply_discount(10, -1)

    def test_tax_is_on_what_is_paid(self):
        self.assertEqual(invoice_total([(1, 100.0)], discount_percent=50), 60.0)
        self.assertEqual(invoice_total([(3, 19.99)], discount_percent=15), 61.17)
        self.assertEqual(invoice_total([(1, 100.0)], discount_percent=100), 0.0)

    def test_no_discount_unchanged(self):
        self.assertEqual(invoice_total([(3, 19.99)]), 71.96)
        self.assertEqual(invoice_total([]), 0.0)
        self.assertAlmostEqual(tax_on(50), 10)


if __name__ == "__main__":
    unittest.main()
