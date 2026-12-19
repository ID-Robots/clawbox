"""The one-line page navigation printed under every list."""
from pages import page_links


def render_nav(current, total, window=2):
    """`‹ 1 … 4 [5] 6 … 20 ›`: the pages page_links picks, the current one in brackets."""
    links = page_links(current, total, window)
    if not links:
        return ""
    parts = []
    if current > 1:
        parts.append("‹")
    for page in links:
        parts.append("…" if page is None else f"[{page}]" if page == current else str(page))
    if current < total:
        parts.append("›")
    return " ".join(parts)
