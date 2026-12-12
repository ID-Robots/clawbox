"""Invoice arithmetic for the shop."""

TAX_RATE = 0.20


def apply_discount(amount, percent):
    """`amount` less `percent` per cent. Not rounded: callers round once, at the end."""
    if not 0 <= percent <= 100:
        raise ValueError("percent must be between 0 and 100")
    return amount * (100 - percent) / 100


def tax_on(amount):
    return amount * TAX_RATE


def invoice_total(lines, discount_percent=0):
    """Total of an invoice, rounded to cents.

    `lines` is a list of (quantity, unit_price). The discount applies to the
    subtotal, and tax is charged on what the customer actually pays.
    """
    subtotal = sum(quantity * price for quantity, price in lines)
    discounted = apply_discount(subtotal, discount_percent)
    return round(discounted + tax_on(discounted), 2)
