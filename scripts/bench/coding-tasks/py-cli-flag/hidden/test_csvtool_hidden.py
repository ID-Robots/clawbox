import os
import subprocess
import sys
import tempfile
import unittest

TOOL = os.path.abspath("csvtool.py")


def run(*args):
    return subprocess.run([sys.executable, TOOL, *args], capture_output=True, text=True)


class CsvToolHiddenTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.semi = os.path.join(self.dir.name, "export.csv")
        with open(self.semi, "w", encoding="utf-8") as f:
            f.write('account;amount;note\n1001;12,50;"rent; March"\n1002;3,99;coffee\n1003;0,00;\n')
        self.comma = os.path.join(self.dir.name, "people.csv")
        with open(self.comma, "w", encoding="utf-8") as f:
            f.write("name,city\nAda,London\n")

    def tearDown(self):
        self.dir.cleanup()

    def test_stats_with_long_and_short_option(self):
        for args in (["--delimiter", ";"], ["-d", ";"], ["--delimiter=;"]):
            r = run("stats", self.semi, *args)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(r.stdout, "rows: 3\ncolumns: 3\n")

    def test_head_with_option_keeps_quoted_semicolons(self):
        r = run("head", self.semi, "-n", "1", "-d", ";")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout, "account | amount | note\n1001 | 12,50 | rent; March\n")

    def test_option_before_the_file(self):
        r = run("stats", "-d", ";", self.semi)
        self.assertEqual(r.stdout, "rows: 3\ncolumns: 3\n")

    def test_default_is_still_a_comma(self):
        self.assertEqual(run("stats", self.comma).stdout, "rows: 1\ncolumns: 2\n")
        self.assertEqual(run("stats", self.semi).stdout, "rows: 3\ncolumns: 1\n")
        self.assertEqual(run("head", self.comma).stdout, "name | city\nAda | London\n")

    def test_bad_delimiter_is_a_usage_error(self):
        for bad in ("", ";;", "ab"):
            r = run("stats", self.semi, "--delimiter", bad)
            self.assertEqual(r.returncode, 2, f"{bad!r}: {r.stdout}{r.stderr}")
            self.assertIn("usage", r.stderr.lower())

    def test_help_mentions_it(self):
        for cmd in ("stats", "head"):
            r = run(cmd, "--help")
            self.assertEqual(r.returncode, 0)
            self.assertIn("--delimiter", r.stdout)
            self.assertIn("-d", r.stdout)


if __name__ == "__main__":
    unittest.main()
