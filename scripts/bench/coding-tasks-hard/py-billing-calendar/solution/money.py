"""Amounts in whole cents; exact integer arithmetic only."""


def _whole(name, value):
    if not isinstance(value, int) or isinstance(value, bool):
        raise TypeError(f"{name} must be an int")


def split_cents(total, parts):
    """`total` cents in `parts` instalments that add up to it, the larger ones first."""
    _whole("total", total)
    _whole("parts", parts)
    if parts < 1:
        raise ValueError("parts must be at least 1")
    if total < 0:
        raise ValueError("total must not be negative")
    base, extra = divmod(total, parts)
    return [base + 1] * extra + [base] * (parts - extra)


def prorate(price_cents, used_days, period_days):
    """price × used / period to the nearest cent, halves up."""
    for name, value in (("price_cents", price_cents), ("used_days", used_days), ("period_days", period_days)):
        _whole(name, value)
    if price_cents < 0:
        raise ValueError("price_cents must not be negative")
    if period_days < 1 or not 0 <= used_days <= period_days:
        raise ValueError("used_days must be within 0..period_days, period_days at least 1")
    return (2 * price_cents * used_days + period_days) // (2 * period_days)
