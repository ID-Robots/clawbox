"""The one-line page navigation printed under every list."""


def render_nav(current, total):
    """`‹ 1 [2] 3 ›`: every page, the current one in brackets."""
    if not 1 <= current <= total:
        raise ValueError("current page out of range")
    parts = []
    if current > 1:
        parts.append("‹")
    for page in range(1, total + 1):
        parts.append(f"[{page}]" if page == current else str(page))
    if current < total:
        parts.append("›")
    return " ".join(parts)
