import random
import unittest

from conf import ConfError, dumps, loads

TRICKY = ["a", "b", "Z", "0", " ", "\t", "\n", "\r", '"', "\\", "=", "#", ";", "[", "]", "x",
          "é", "Ω", "\u2028", "\u2029", "\x85", "\x0b", "\x0c", "\x1c", "\xa0", "\u3000", "\x00", "\x7f", "\x1b"]


class RoundTripHidden(unittest.TestCase):
    def test_generated(self):
        rng = random.Random(3782)
        word = lambda: "".join(rng.choice(TRICKY) for _ in range(rng.randint(0, 7)))
        for i in range(400):
            data = {}
            for _ in range(rng.randint(0, 4)):
                data[word()] = {word(): word() for _ in range(rng.randint(0, 4))}
            text = dumps(data)
            self.assertEqual(loads(text), data, (i, text))
            self.assertEqual(dumps(loads(text)), text, (i, text))

    def test_each_tricky_character_alone(self):
        for ch in TRICKY:
            for text in (ch, f"a{ch}", f"{ch}a", f"a{ch}b"):
                data = {text: {text: text}}
                self.assertEqual(loads(dumps(data)), data, repr(text))
                data = {"": {text: text}}
                self.assertEqual(loads(dumps(data)), data, repr(text))


class DumpsHidden(unittest.TestCase):
    def test_plain_text_is_not_quoted(self):
        self.assertEqual(dumps({"s": {"host": "example.org", "msg": "a b  c", "hash": "a # b", "semi": "x;y", "eq": "1=2",
                                      "uni": "Zoë Ω", "nbsp": "\xa0x\xa0", "inner": "a\u2028b", "lead": "#x", "br": "[x]"}}),
                         "[s]\nhost = example.org\nmsg = a b  c\nhash = a # b\nsemi = x;y\neq = 1=2\nuni = Zoë Ω\n"
                         "nbsp = \xa0x\xa0\ninner = a\u2028b\nlead = #x\nbr = [x]\n")

    def test_values_quoted_when_needed(self):
        cases = {"": '""', " a": '" a"', "a\t": '"a\\t"', 'say "hi"': '"say \\"hi\\""', "C:\\x": '"C:\\\\x"',
                 "a\nb": '"a\\nb"', "a\rb": '"a\\rb"', "\x01": '"\\x01"', "\x7f": '"\\x7f"', "\x1b[0m": '"\\x1b[0m"', "\x0b": '"\\x0b"'}
        for value, written in cases.items():
            self.assertEqual(dumps({"s": {"k": value}}), f"[s]\nk = {written}\n", repr(value))

    def test_keys_quoted_when_needed(self):
        cases = {"a=b": '"a=b"', "#k": '"#k"', ";k": '";k"', "[k": '"[k"', "k]": "k]", "a#b": "a#b", "": '""', " k": '" k"', 'k"': '"k\\""'}
        for key, written in cases.items():
            self.assertEqual(dumps({"s": {key: "v"}}), f"[s]\n{written} = v\n", repr(key))

    def test_names_quoted_when_needed(self):
        self.assertEqual(dumps({"a]b": {}}), '["a]b"]\n')
        self.assertEqual(dumps({"a[b": {}}), "[a[b]\n")
        self.assertEqual(dumps({" x": {}}), '[" x"]\n')
        self.assertEqual(dumps({"x y": {}}), "[x y]\n")

    def test_layout(self):
        self.assertEqual(dumps({}), "")
        self.assertEqual(dumps({"a": {"k": "1"}, "": {"t": "2"}, "b": {}}), "t = 2\n\n[a]\nk = 1\n\n[b]\n")
        self.assertEqual(dumps({"a": {}, "": {}}), '[a]\n\n[""]\n')
        self.assertEqual(dumps({"": {"t": "2"}}), "t = 2\n")

    def test_type_errors(self):
        for bad in ({"s": {"k": 1}}, {"s": {1: "v"}}, {1: {}}, {"s": [("k", "v")]}, {"s": {"k": None}}):
            with self.assertRaises(TypeError, msg=repr(bad)):
                dumps(bad)


class LoadsHidden(unittest.TestCase):
    def test_rules(self):
        text = (
            "  # comment\r\n"
            "\t; another\r\n"
            "top =  1 \r\n"
            "  spaced key\t=\tvalue with  spaces\t\n"
            "empty =\n"
            "quoted = \"a \\\"b\\\" \\\\ \\t \\x41\\x4a\" \t\n"
            "\"k=q\" = v\n"
            "hash = a # not a comment ; \"x\"\n"
            "[ sec ]\n"
            "x = 1\n"
            "[ \"odd ] name\" ]  \n"
            "y = 2\n"
            "[sec]\n"
            "z = 3\n"
            "[\"\"]\n"
            "late = 4\n"
        )
        self.assertEqual(loads(text), {
            "": {"top": "1", "spaced key": "value with  spaces", "empty": "", "quoted": 'a "b" \\ \t AJ', "k=q": "v",
                 "hash": 'a # not a comment ; "x"', "late": "4"},
            "sec": {"x": "1", "z": "3"},
            "odd ] name": {"y": "2"},
        })

    def test_only_newline_ends_a_line(self):
        self.assertEqual(loads("a = x\u2028y\x85z\x0bw\x0cv\x1cu\n"), {"": {"a": "x\u2028y\x85z\x0bw\x0cv\x1cu"}})

    def test_a_carriage_return_is_dropped_only_before_a_newline(self):
        self.assertEqual(loads("a = 1\r\nb = 2\r"), {"": {"a": "1", "b": "2\r"}})

    def test_only_spaces_and_tabs_are_trimmed(self):
        self.assertEqual(loads("a = \xa0x\u3000\n\u3000b = 1\n"), {"": {"a": "\xa0x\u3000", "\u3000b": "1"}})

    def test_empty_section_and_no_trailing_newline(self):
        self.assertEqual(loads("[a]"), {"a": {}})
        self.assertEqual(loads(""), {})
        self.assertEqual(loads("k = v"), {"": {"k": "v"}})

    def test_errors_with_line_numbers(self):
        cases = {
            "a = 1\nb = \"open\n": 2,
            "a = \"\\q\"\n": 1,
            "\n\na = \"\\x4\"\n": 3,
            "a = \"\\xZZ\"\n": 1,
            "a = \"v\" x\n": 1,
            "a = 1\n[s]\na = 1\na = 2\n": 4,
            "a = 1\njust words\n": 2,
            " = x\n": 1,
            "[s\n": 1,
            "[s] x\n": 1,
            "[\"s\" x]\n": 1,
            "\"k\" x = 1\n": 1,
            "a = \"ends with backslash\\\n": 1,
        }
        for text, line in cases.items():
            with self.assertRaises(ConfError, msg=repr(text)) as caught:
                loads(text)
            self.assertIsInstance(caught.exception, ValueError)
            self.assertTrue(str(caught.exception).startswith(f"line {line}: "), (text, str(caught.exception)))

    def test_same_key_in_other_sections_is_fine(self):
        self.assertEqual(loads("a = 1\n[s]\na = 2\n"), {"": {"a": "1"}, "s": {"a": "2"}})
