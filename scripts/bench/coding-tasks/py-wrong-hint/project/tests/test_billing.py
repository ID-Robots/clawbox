import unittest

from billing import apply_discount, invoice_total


class BillingTest(unittest.TestCase):
    def test_discount(self):
        self.assertAlmostEqual(apply_discount(200, 25), 150)

    def test_invoice_without_discount(self):
        self.assertEqual(invoice_total([(2, 10.0), (1, 5.0)]), 30.0)

    def test_invoice_with_discount(self):
        self.assertEqual(invoice_total([(1, 100.0)], discount_percent=10), 108.0)


if __name__ == "__main__":
    unittest.main()
