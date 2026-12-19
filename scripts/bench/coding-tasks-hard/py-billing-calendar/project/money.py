"""Amounts in whole cents."""


def split_cents(total, parts):
    """`total` cents in `parts` instalments."""
    if parts < 1:
        raise ValueError("parts must be at least 1")
    return [round(total / parts)] * parts


def prorate(price_cents, used_days, period_days):
    """The part of `price_cents` that `used_days` of a `period_days` period cost."""
    if period_days < 1 or not 0 <= used_days <= period_days:
        raise ValueError("bad days")
    return round(price_cents * used_days / period_days)
