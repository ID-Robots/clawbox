"""Split a list of items into pages for the listing screen."""
import math


def total_pages(count, per_page):
    if per_page < 1:
        raise ValueError("per_page must be at least 1")
    return max(1, math.ceil(count / per_page))


def paginate(items, page, per_page=10):
    """Return the items on `page` (1-based) and the page count.

    A page past the end is empty; a page below 1 is a mistake.
    """
    if page < 1:
        raise ValueError("page starts at 1")
    pages = total_pages(len(items), per_page)
    start = (page - 1) * per_page
    return {"items": items[start:start + per_page], "page": page, "pages": pages}
