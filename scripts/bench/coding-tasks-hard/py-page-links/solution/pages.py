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


def page_links(current, total, window=2):
    """The pages a navigation shows, in order, None for a gap (see the rules in nav.py's callers)."""
    for name, value in (("current", current), ("total", total), ("window", window)):
        if not isinstance(value, int) or isinstance(value, bool):
            raise TypeError(f"{name} must be an int")
    if total < 0:
        raise ValueError("total must not be negative")
    if window < 0:
        raise ValueError("window must not be negative")
    if total == 0:
        return []
    if not 1 <= current <= total:
        raise ValueError("current page out of range")
    span = 2 * window + 1
    if total <= span:
        low, high = 1, total
    else:
        low, high = current - window, current + window
        if low < 1:
            low, high = 1, span
        elif high > total:
            low, high = total - span + 1, total
    links = []
    for page in sorted({1, total, *range(low, high + 1)}):
        if links and page - links[-1] == 2:
            links.append(page - 1)
        elif links and page - links[-1] > 2:
            links.append(None)
        links.append(page)
    return links
