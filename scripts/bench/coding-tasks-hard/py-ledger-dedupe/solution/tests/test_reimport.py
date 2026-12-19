import unittest

from ledger import Ledger
from statement import parse_statement

TWO_COFFEES = """date,amount,description
2026-02-02,-3.00,Kiosk
2026-02-02,-3.00,Kiosk
2026-02-02,-3.00,Newsstand
"""

LATER = """date,amount,description
2026-02-02,-3.00,KIOSK
2026-02-02,-3.00, kiosk
2026-02-02,-3.00,Kiosk
2026-02-03,-1.00,Kiosk
"""


class ReimportTest(unittest.TestCase):
    def test_same_day_same_amount_are_separate(self):
        ledger = Ledger()
        self.assertEqual(ledger.import_statement(TWO_COFFEES), 3)
        self.assertEqual(ledger.import_statement(TWO_COFFEES), 0)
        self.assertEqual(ledger.balance_cents(), -900)

    def test_overlap_adds_only_what_is_new(self):
        ledger = Ledger()
        ledger.import_statement(TWO_COFFEES)
        self.assertEqual(ledger.import_statement(LATER), 2)
        self.assertEqual(ledger.balance_cents(), -1300)

    def test_parsing_twice_gives_the_same_rows(self):
        self.assertEqual(parse_statement(TWO_COFFEES), parse_statement(TWO_COFFEES))
        self.assertEqual([t.seq for t in parse_statement(LATER)], [0, 1, 2, 0])
