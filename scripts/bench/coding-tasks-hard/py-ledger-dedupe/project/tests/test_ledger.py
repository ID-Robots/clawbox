import unittest

from ledger import Ledger

JAN = """date,amount,description
2026-01-03,-4.50,Coffee Corner
2026-01-05,2500.00,Monthly salary
2026-01-07,-61.20,Grocer & Sons
"""

# The same statement, downloaded again a week later.
JAN_AGAIN = """date,amount,description
2026-01-03,-4.50,COFFEE  CORNER
2026-01-05,2500.00,Monthly salary 
2026-01-07,-61.20,Grocer & Sons
"""


class LedgerTest(unittest.TestCase):
    def test_import(self):
        ledger = Ledger()
        self.assertEqual(ledger.import_statement(JAN), 3)
        self.assertEqual(ledger.balance_cents(), 243430)
        self.assertEqual([t.description for t in ledger.transactions()], ["Coffee Corner", "Monthly salary", "Grocer & Sons"])

    def test_reimport_adds_nothing(self):
        ledger = Ledger()
        ledger.import_statement(JAN)
        self.assertEqual(ledger.import_statement(JAN_AGAIN), 0)
        self.assertEqual(ledger.balance_cents(), 243430)

    def test_bad_amount(self):
        with self.assertRaises(ValueError):
            Ledger().import_statement("date,amount,description\n2026-01-03,-4.505,Coffee\n")
