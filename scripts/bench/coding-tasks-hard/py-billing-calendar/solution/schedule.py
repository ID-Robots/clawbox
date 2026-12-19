"""The charges of a subscription."""
from dataclasses import dataclass
from datetime import date, timedelta

from calendar_math import add_months
from money import prorate, split_cents


@dataclass(frozen=True)
class Charge:
    date: date
    period_end: date
    amount_cents: int


def billing_dates(anchor, count):
    """Each date counted from the anchor, so a 31st stays a 31st where the month has one."""
    return [add_months(anchor, k) for k in range(count)]


def schedule(anchor, plan, price_cents, count, first_day=None):
    if plan == "monthly":
        amounts = [price_cents] * 12
    elif plan == "yearly":
        amounts = split_cents(price_cents, 12)
    else:
        raise ValueError(f"unknown plan {plan!r}")
    dates = billing_dates(anchor, count + 1)
    charges = []
    for k in range(count):
        end = dates[k + 1] - timedelta(days=1)
        amount = amounts[k % 12]
        if k == 0 and first_day is not None:
            if not anchor <= first_day <= end:
                raise ValueError("first_day must be within the first period")
            amount = prorate(amount, (end - first_day).days + 1, (end - anchor).days + 1)
        charges.append(Charge(dates[k], end, amount))
    return charges
