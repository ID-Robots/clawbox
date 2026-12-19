"""Print the page navigation for a list: cli.py ITEMS PER_PAGE PAGE [--window N]"""
import argparse
import sys

from nav import render_nav
from pages import page_count


def non_negative(text):
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not an integer: {text!r}")
    if value < 0:
        raise argparse.ArgumentTypeError("must be 0 or more")
    return value


def main(argv=None):
    parser = argparse.ArgumentParser(prog="cli.py", description="Print the page navigation for a list.")
    parser.add_argument("items", type=int, help="number of items in the list")
    parser.add_argument("per_page", type=int, help="items per page")
    parser.add_argument("page", type=int, help="the current page")
    parser.add_argument("--window", type=non_negative, default=2, help="pages shown on each side of the current one (default 2)")
    args = parser.parse_args(argv)
    if args.per_page < 1 or args.items < 0:
        parser.error("ITEMS must be 0 or more and PER_PAGE 1 or more")
    total = page_count(args.items, args.per_page)
    if total and not 1 <= args.page <= total:
        parser.error(f"PAGE must be between 1 and {total}")
    print(render_nav(args.page, total, args.window) if total else "")
    return 0


if __name__ == "__main__":
    sys.exit(main())
