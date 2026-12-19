import random
import unittest

from conf import ConfError, dumps, loads


class RoundTripTest(unittest.TestCase):
    def test_reported_cases(self):
        data = {"": {"a=b": "trailing ", "path": "C:\\temp"}}
        self.assertEqual(loads(dumps(data)), data)
        self.assertEqual(dumps(data), '"a=b" = "trailing "\npath = "C:\\\\temp"\n')

    def test_random_round_trips(self):
        rng = random.Random(7)
        alphabet = ["a", "Z", " ", "\t", "\n", "\r", '"', "\\", "=", "#", ";", "[", "]", "é", "\u2028", "\xa0", "\x00"]
        word = lambda: "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 6)))
        for _ in range(200):
            data = {word(): {word(): word() for _ in range(3)} for _ in range(3)}
            self.assertEqual(loads(dumps(data)), data)

    def test_only_needed_quotes(self):
        self.assertEqual(dumps({"s": {"k": "a # b", "n": "Zoë"}}), "[s]\nk = a # b\nn = Zoë\n")

    def test_errors_have_line_numbers(self):
        with self.assertRaisesRegex(ConfError, r"^line 2: "):
            loads('a = 1\nb = "open\n')
