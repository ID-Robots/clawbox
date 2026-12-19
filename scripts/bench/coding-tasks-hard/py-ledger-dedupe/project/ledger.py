"""The ledger: every transaction imported so far, each one once."""
from statement import parse_statement


class Ledger:
    def __init__(self):
        self._txns = []
        self._seen = set()

    def import_statement(self, text):
        """Add the statement's transactions not imported before; return how many were new."""
        added = 0
        for txn in parse_statement(text):
            key = txn.fingerprint()
            if key in self._seen:
                continue
            self._seen.add(key)
            self._txns.append(txn)
            added += 1
        return added

    def transactions(self):
        """By date; transactions of one day in the order they were imported."""
        return sorted(self._txns, key=lambda t: t.date)

    def balance_cents(self):
        return sum(t.amount_cents for t in self._txns)
