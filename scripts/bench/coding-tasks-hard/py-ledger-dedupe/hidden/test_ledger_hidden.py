import unittest

from ledger import Ledger
from statement import parse_statement

H = "date,amount,description\n"


def ledger_of(*statements):
    ledger = Ledger()
    return ledger, [ledger.import_statement(s) for s in statements]


class LedgerHidden(unittest.TestCase):
    def test_reimport_with_other_padding_adds_nothing(self):
        a = H + "2026-03-01,-4.50,Coffee Corner\n2026-03-02,10.00,Refund shop\n"
        b = H + "2026-03-01,-4.50,  coffee\tcorner \n2026-03-02,10.0,REFUND   SHOP\n"
        ledger, added = ledger_of(a, b)
        self.assertEqual(added, [2, 0])
        self.assertEqual(ledger.balance_cents(), 550)

    def test_two_identical_rows_are_two_transactions(self):
        s = H + "2026-03-01,-4.50,Coffee\n2026-03-01,-4.50,Coffee\n"
        ledger, added = ledger_of(s)
        self.assertEqual(added, [2])
        self.assertEqual(ledger.balance_cents(), -900)
        self.assertEqual(len(ledger.transactions()), 2)

    def test_reimport_of_identical_rows_adds_nothing(self):
        s = H + "2026-03-01,-4.50,Coffee\n2026-03-01,-4.50,Coffee\n2026-03-01,-4.50,coffee\n"
        ledger, added = ledger_of(s, s)
        self.assertEqual(added, [3, 0])
        self.assertEqual(ledger.balance_cents(), -1350)

    def test_overlapping_statement_with_one_more_identical_row(self):
        first = H + "2026-03-10,-2.00,Bus\n2026-03-12,-4.50,Coffee\n2026-03-12,-4.50,Coffee\n"
        second = H + "2026-03-12,-4.50,COFFEE\n2026-03-12,-4.50,Coffee\n2026-03-12,-4.50,coffee \n2026-03-20,-2.00,Bus\n"
        ledger, added = ledger_of(first, second)
        self.assertEqual(added, [3, 2])
        self.assertEqual(ledger.balance_cents(), -1750)

    def test_fewer_identical_rows_later_add_nothing(self):
        first = H + "2026-03-12,-4.50,Coffee\n2026-03-12,-4.50,Coffee\n"
        second = H + "2026-03-12,-4.50,Coffee\n"
        ledger, added = ledger_of(first, second)
        self.assertEqual(added, [2, 0])

    def test_same_day_same_amount_other_description(self):
        s = H + "2026-03-01,-4.50,Coffee\n2026-03-01,-4.50,Bakery\n2026-03-01,-4.50,Parking\n"
        ledger, added = ledger_of(s, s)
        self.assertEqual(added, [3, 0])
        self.assertEqual(sorted(t.description for t in ledger.transactions()), ["Bakery", "Coffee", "Parking"])

    def test_a_refund_is_not_the_purchase(self):
        s = H + "2026-03-01,-4.50,Coffee\n2026-03-01,4.50,Coffee\n"
        ledger, added = ledger_of(s)
        self.assertEqual(added, [2])
        self.assertEqual(ledger.balance_cents(), 0)

    def test_other_days_are_other_transactions(self):
        ledger, added = ledger_of(H + "2026-03-01,-4.50,Coffee\n", H + "2026-03-02,-4.50,Coffee\n")
        self.assertEqual(added, [1, 1])

    def test_description_shown_as_first_imported(self):
        ledger, _ = ledger_of(H + "2026-03-01,-4.50,Coffee Corner\n", H + "2026-03-01,-4.50,COFFEE  CORNER\n")
        self.assertEqual([t.description for t in ledger.transactions()], ["Coffee Corner"])

    def test_order_by_date_then_import_order(self):
        s1 = H + "2026-03-05,-1.00,B\n2026-03-01,-1.00,A\n2026-03-05,-1.00,C\n"
        s2 = H + "2026-03-05,-1.00,D\n2026-03-03,-1.00,E\n"
        ledger, _ = ledger_of(s1, s2)
        self.assertEqual([t.description for t in ledger.transactions()], ["A", "E", "B", "C", "D"])

    def test_parsing_has_no_memory(self):
        s = H + "2026-03-01,-4.50,Coffee\n2026-03-01,-4.50,Coffee\n2026-03-02,-1.00,Bus\n"
        self.assertEqual(parse_statement(s), parse_statement(s))
        Ledger().import_statement(s)
        self.assertEqual(parse_statement(s), parse_statement(s))

    def test_seq_counts_the_same_transaction_within_a_statement(self):
        s = H + "2026-03-01,-4.50,Coffee\n2026-03-01,-1.00,Bus\n2026-03-01,-4.50,COFFEE\n2026-03-01,-4.50, coffee\n2026-03-02,-4.50,Coffee\n"
        self.assertEqual([t.seq for t in parse_statement(s)], [0, 0, 1, 2, 0])

    def test_descriptions_are_kept_as_sent(self):
        s = H + "2026-03-01,-4.50,  Coffee   Corner \n"
        self.assertEqual(parse_statement(s)[0].description, "  Coffee   Corner ")

    def test_bad_input_still_refused(self):
        with self.assertRaises(ValueError):
            parse_statement("when,amount,what\n")
        with self.assertRaises(ValueError):
            parse_statement(H + "2026-03-01,abc,Coffee\n")
