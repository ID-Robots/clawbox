import unittest
from datetime import date

from calendar_math import add_months, days_in_month, is_leap
from money import prorate, split_cents
from schedule import Charge, billing_dates, schedule

D = date


class CalendarHidden(unittest.TestCase):
    def test_month_ends(self):
        self.assertEqual(add_months(D(2025, 1, 31), 1), D(2025, 2, 28))
        self.assertEqual(add_months(D(2024, 1, 31), 1), D(2024, 2, 29))
        self.assertEqual(add_months(D(2025, 3, 31), 1), D(2025, 4, 30))
        self.assertEqual(add_months(D(2025, 3, 31), -1), D(2025, 2, 28))
        self.assertEqual(add_months(D(2024, 3, 30), -1), D(2024, 2, 29))

    def test_year_boundaries_and_zero(self):
        self.assertEqual(add_months(D(2025, 12, 15), 1), D(2026, 1, 15))
        self.assertEqual(add_months(D(2026, 1, 15), -1), D(2025, 12, 15))
        self.assertEqual(add_months(D(2026, 1, 31), -13), D(2024, 12, 31))
        self.assertEqual(add_months(D(2026, 5, 31), 0), D(2026, 5, 31))
        self.assertEqual(add_months(D(2025, 10, 31), 25), D(2027, 11, 30))

    def test_leap_years(self):
        self.assertEqual([is_leap(y) for y in (1900, 2000, 2023, 2024, 2100, 2400)], [False, True, False, True, False, True])
        self.assertEqual(days_in_month(2100, 2), 28)
        self.assertEqual(days_in_month(2000, 2), 29)
        self.assertEqual(add_months(D(2100, 1, 31), 1), D(2100, 2, 28))
        self.assertEqual(add_months(D(2024, 2, 29), 12), D(2025, 2, 28))
        self.assertEqual(add_months(D(2024, 2, 29), 48), D(2028, 2, 29))
        self.assertEqual(add_months(D(2096, 2, 29), 48), D(2100, 2, 28))

    def test_billing_dates_keep_the_anchor_day(self):
        self.assertEqual(billing_dates(D(2025, 1, 31), 6), [D(2025, 1, 31), D(2025, 2, 28), D(2025, 3, 31), D(2025, 4, 30), D(2025, 5, 31), D(2025, 6, 30)])
        self.assertEqual(billing_dates(D(2025, 8, 31), 4), [D(2025, 8, 31), D(2025, 9, 30), D(2025, 10, 31), D(2025, 11, 30)])
        self.assertEqual(billing_dates(D(2024, 1, 30), 3), [D(2024, 1, 30), D(2024, 2, 29), D(2024, 3, 30)])
        self.assertEqual(billing_dates(D(2025, 1, 1), 0), [])


class MoneyHidden(unittest.TestCase):
    def test_split_adds_up_larger_first(self):
        self.assertEqual(split_cents(10000, 3), [3334, 3333, 3333])
        self.assertEqual(split_cents(100, 12), [9] * 4 + [8] * 8)
        self.assertEqual(split_cents(5, 12), [1] * 5 + [0] * 7)
        self.assertEqual(split_cents(0, 4), [0, 0, 0, 0])
        self.assertEqual(split_cents(7, 1), [7])
        big = 10 ** 20 + 11
        parts = split_cents(big, 12)
        self.assertEqual(sum(parts), big)
        self.assertEqual(parts, sorted(parts, reverse=True))
        self.assertLessEqual(parts[0] - parts[-1], 1)

    def test_split_errors(self):
        for args in ((100, 0), (-1, 3)):
            with self.assertRaises(ValueError, msg=repr(args)):
                split_cents(*args)
        for args in ((100.0, 3), (100, 3.0), (True, 3), (100, True), ("100", 3)):
            with self.assertRaises(TypeError, msg=repr(args)):
                split_cents(*args)

    def test_prorate_halves_up(self):
        self.assertEqual(prorate(3000, 15, 30), 1500)
        self.assertEqual(prorate(5, 1, 2), 3)
        self.assertEqual(prorate(1, 1, 2), 1)
        self.assertEqual(prorate(999, 1, 2), 500)
        self.assertEqual(prorate(1000, 1, 3), 333)
        self.assertEqual(prorate(1000, 2, 3), 667)
        self.assertEqual(prorate(1000, 0, 31), 0)
        self.assertEqual(prorate(1000, 31, 31), 1000)

    def test_prorate_is_exact_for_big_amounts(self):
        self.assertEqual(prorate(10 ** 17 + 1, 1, 2), 5 * 10 ** 16 + 1)
        self.assertEqual(prorate(2 ** 60 + 3, 7, 7), 2 ** 60 + 3)
        self.assertEqual(prorate(9007199254740993, 1, 1), 9007199254740993)

    def test_prorate_errors(self):
        for args in ((100, 4, 3), (100, -1, 3), (100, 0, 0), (-5, 1, 2)):
            with self.assertRaises(ValueError, msg=repr(args)):
                prorate(*args)
        for args in ((100.0, 1, 2), (100, 1.0, 2), (100, True, 2), (100, 1, "2")):
            with self.assertRaises(TypeError, msg=repr(args)):
                prorate(*args)


class ScheduleHidden(unittest.TestCase):
    def test_monthly_from_the_31st(self):
        self.assertEqual(schedule(D(2025, 1, 31), "monthly", 1500, 4), [
            Charge(D(2025, 1, 31), D(2025, 2, 27), 1500),
            Charge(D(2025, 2, 28), D(2025, 3, 30), 1500),
            Charge(D(2025, 3, 31), D(2025, 4, 29), 1500),
            Charge(D(2025, 4, 30), D(2025, 5, 30), 1500),
        ])

    def test_periods_touch(self):
        charges = schedule(D(2024, 1, 31), "monthly", 100, 24)
        for a, b in zip(charges, charges[1:]):
            self.assertEqual((b.date - a.period_end).days, 1)

    def test_yearly_instalments_add_up(self):
        charges = schedule(D(2025, 5, 31), "yearly", 100000, 25)
        amounts = [c.amount_cents for c in charges]
        self.assertEqual(amounts[:12], [8334] * 4 + [8333] * 8)
        self.assertEqual(sum(amounts[:12]), 100000)
        self.assertEqual(sum(amounts[12:24]), 100000)
        self.assertEqual(amounts[24], 8334)

    def test_prorated_first_charge(self):
        first = schedule(D(2025, 1, 31), "monthly", 2800, 2, first_day=D(2025, 2, 14))[0]
        self.assertEqual(first, Charge(D(2025, 1, 31), D(2025, 2, 27), 1400))
        self.assertEqual(schedule(D(2025, 1, 31), "monthly", 2800, 1, first_day=D(2025, 1, 31))[0].amount_cents, 2800)
        self.assertEqual(schedule(D(2025, 1, 31), "monthly", 2800, 1, first_day=D(2025, 2, 27))[0].amount_cents, 100)
        self.assertEqual(schedule(D(2025, 4, 1), "monthly", 5, 1, first_day=D(2025, 4, 16))[0].amount_cents, 3)
        self.assertEqual(schedule(D(2025, 5, 31), "yearly", 100000, 2, first_day=D(2025, 6, 15))[1].amount_cents, 8334)

    def test_first_day_outside_the_first_period(self):
        for first_day in (D(2025, 1, 30), D(2025, 2, 28)):
            with self.assertRaises(ValueError):
                schedule(D(2025, 1, 31), "monthly", 2800, 2, first_day=first_day)

    def test_unknown_plan(self):
        with self.assertRaises(ValueError):
            schedule(D(2025, 1, 1), "weekly", 100, 1)
