"""Paging helpers for list views."""


def page_count(total_items, per_page):
    """How many pages `total_items` items fill, `per_page` to a page."""
    if per_page < 1:
        raise ValueError("per_page must be at least 1")
    if total_items < 0:
        raise ValueError("total_items must not be negative")
    return -(-total_items // per_page)


def page_slice(items, page, per_page):
    """The items on `page` (1-based); past the last page, an empty list."""
    if page < 1:
        raise ValueError("page must be at least 1")
    start = (page - 1) * per_page
    return list(items[start:start + per_page])
