"""Reading a bank statement export (CSV: date,amount,description)."""
import csv
import io
import itertools
from decimal import Decimal, InvalidOperation

from model import Txn

_seq = itertools.count()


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
    """The statement's rows as Txn, in file order; the header row is skipped."""
    rows = list(csv.reader(io.StringIO(text)))
    if not rows or [c.strip().lower() for c in rows[0]] != ["date", "amount", "description"]:
        raise ValueError("expected a header: date,amount,description")
    txns = []
    for row in rows[1:]:
        if not row or not "".join(row).strip():
            continue
        date, amount, description = row
        txns.append(Txn(date.strip(), to_cents(amount), description, next(_seq)))
    return txns
