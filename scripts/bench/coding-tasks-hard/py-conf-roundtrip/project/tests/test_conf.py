import unittest

from conf import dumps, loads

TEXT = """# defaults
timeout = 30

[server]
host = example.org
motd = "Welcome!\\nBe nice."
"""


class ConfTest(unittest.TestCase):
    def test_loads(self):
        self.assertEqual(loads(TEXT), {"": {"timeout": "30"}, "server": {"host": "example.org", "motd": "Welcome!\nBe nice."}})

    def test_dumps(self):
        data = {"": {"timeout": "30"}, "server": {"host": "example.org", "motd": "Welcome!\nBe nice."}}
        self.assertEqual(dumps(data), "timeout = 30\n\n[server]\nhost = example.org\nmotd = \"Welcome!\\nBe nice.\"\n")

    def test_round_trip(self):
        data = {"db": {"user": "app", "note": 'say "hi"'}}
        self.assertEqual(loads(dumps(data)), data)
