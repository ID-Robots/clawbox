import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "..", "csvtool.py")


def run(*args):
    return subprocess.run([sys.executable, TOOL, *args], capture_output=True, text=True)


class CsvToolTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "people.csv")
        with open(self.path, "w", encoding="utf-8") as f:
            f.write("name,city\nAda,London\nAlan,Wilmslow\n")

    def tearDown(self):
        self.dir.cleanup()

    def test_stats(self):
        r = run("stats", self.path)
        self.assertEqual(r.returncode, 0)
        self.assertEqual(r.stdout, "rows: 2\ncolumns: 2\n")

    def test_head(self):
        r = run("head", self.path, "-n", "1")
        self.assertEqual(r.stdout, "name | city\nAda | London\n")

    def test_delimiter(self):
        semi = os.path.join(self.dir.name, "semi.csv")
        with open(semi, "w", encoding="utf-8") as f:
            f.write("a;b;c\n1;2;3\n")
        self.assertEqual(run("stats", semi, "--delimiter", ";").stdout, "rows: 1\ncolumns: 3\n")


if __name__ == "__main__":
    unittest.main()
