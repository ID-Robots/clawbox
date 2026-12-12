"""A small command line tool for looking at CSV files.

    python3 csvtool.py stats data.csv
    python3 csvtool.py head data.csv -n 5
"""
import argparse
import csv
import sys


def read_rows(path):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.reader(f))


def cmd_stats(args):
    rows = read_rows(args.file)
    header = rows[0] if rows else []
    print(f"rows: {max(len(rows) - 1, 0)}")
    print(f"columns: {len(header)}")
    return 0


def cmd_head(args):
    rows = read_rows(args.file)
    for row in rows[: args.n + 1]:
        print(" | ".join(row))
    return 0


def build_parser():
    parser = argparse.ArgumentParser(prog="csvtool", description="Look at CSV files.")
    sub = parser.add_subparsers(dest="command", required=True)
    stats = sub.add_parser("stats", help="count rows and columns")
    stats.add_argument("file")
    stats.set_defaults(func=cmd_stats)
    head = sub.add_parser("head", help="print the header and the first rows")
    head.add_argument("file")
    head.add_argument("-n", type=int, default=5, help="how many rows (default 5)")
    head.set_defaults(func=cmd_head)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
