import unittest
from datetime import date

from calendar_math import add_months
from money import prorate, split_cents
from schedule import Charge, schedule


class BillingTest(unittest.TestCase):
    def test_add_months(self):
        self.assertEqual(add_months(date(2026, 1, 15), 1), date(2026, 2, 15))
        self.assertEqual(add_months(date(2026, 11, 10), 3), date(2027, 2, 10))

    def test_split_even(self):
        self.assertEqual(split_cents(120000, 12), [10000] * 12)

    def test_prorate(self):
        self.assertEqual(prorate(3000, 15, 30), 1500)

    def test_monthly(self):
        self.assertEqual(schedule(date(2026, 3, 10), "monthly", 999, 2), [
            Charge(date(2026, 3, 10), date(2026, 4, 9), 999),
            Charge(date(2026, 4, 10), date(2026, 5, 9), 999),
        ])
