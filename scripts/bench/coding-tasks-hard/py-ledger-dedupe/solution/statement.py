"""Reading a bank statement export (CSV: date,amount,description)."""
import csv
import io
from collections import Counter
from decimal import Decimal, InvalidOperation

from model import Txn


def to_cents(text):
    try:
        value = Decimal(text.strip())
    except InvalidOperation:
        raise ValueError(f"not an amount: {text!r}")
    cents = value * 100
    if cents != cents.to_integral_value():
        raise ValueError(f"more than two decimals: {text!r}")
    return int(cents)


def parse_statement(text):
    """The statement's rows as Txn, in file order; the header row is skipped.

    Each row's seq counts the rows before it in THIS statement that are the
    same transaction, so a statement parsed again gets the same seqs.
    """
    rows = list(csv.reader(io.StringIO(text)))
    if not rows or [c.strip().lower() for c in rows[0]] != ["date", "amount", "description"]:
        raise ValueError("expected a header: date,amount,description")
    txns = []
    seen = Counter()
    for row in rows[1:]:
        if not row or not "".join(row).strip():
            continue
        date, amount, description = row
        txn = Txn(date.strip(), to_cents(amount), description)
        key = txn.same_as()
        txns.append(Txn(txn.date, txn.amount_cents, description, seen[key]))
        seen[key] += 1
    return txns
