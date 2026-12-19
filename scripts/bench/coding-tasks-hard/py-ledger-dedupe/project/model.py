"""One bank transaction."""
from dataclasses import dataclass


@dataclass(frozen=True)
class Txn:
    """A row of a statement.

    date: ISO date string. amount_cents: signed int (spending is negative).
    description: as the bank sent it — shown to the user unchanged.
    seq: which occurrence this row is among the rows of ITS statement that
    are the same transaction (same date, same amount, same description):
    0 for the first, 1 for the second… Two coffees of the same price on the
    same day are two transactions, and a statement downloaded again must
    give each of its rows the same seq as before. Banks re-pad descriptions
    between downloads, so descriptions compare without regard to letter
    case and to runs of whitespace.
    """

    date: str
    amount_cents: int
    description: str
    seq: int = 0

    def fingerprint(self):
        """What identifies this transaction across downloads."""
        return (self.date, self.amount_cents, self.description, self.seq)
