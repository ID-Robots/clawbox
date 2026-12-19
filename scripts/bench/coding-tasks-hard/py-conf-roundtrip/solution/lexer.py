"""The pieces of a line: blanks, quoted strings and their escapes."""

BLANKS = " \t"
ESCAPES = {"\\": "\\", '"': '"', "n": "\n", "r": "\r", "t": "\t"}
HEX = set("0123456789abcdefABCDEF")


class ConfError(ValueError):
    """A settings file that does not follow FORMAT.md; the message starts with `line N: `."""

    def __init__(self, lineno, message):
        super().__init__(f"line {lineno}: {message}")
        self.lineno = lineno


def skip_blanks(line, pos):
    """The first position at or after `pos` that is not a space or tab."""
    while pos < len(line) and line[pos] in BLANKS:
        pos += 1
    return pos


def strip_blanks(text):
    """`text` without spaces and tabs at either end (and nothing else)."""
    return text.strip(BLANKS)


def read_quoted(line, pos, lineno):
    """The string quoted at line[pos] (a `"`), unescaped, and the position after its closing quote."""
    out = []
    i = pos + 1
    while i < len(line):
        ch = line[i]
        if ch == '"':
            return "".join(out), i + 1
        if ch == "\\" and i + 1 < len(line):
            esc = line[i + 1]
            if esc in ESCAPES:
                out.append(ESCAPES[esc])
                i += 2
                continue
            if esc == "x":
                digits = line[i + 2:i + 4]
                if len(digits) != 2 or not set(digits) <= HEX:
                    raise ConfError(lineno, "\\x needs two hex digits")
                out.append(chr(int(digits, 16)))
                i += 4
                continue
            raise ConfError(lineno, f"unknown escape \\{esc}")
        if ch == "\\":
            break
        out.append(ch)
        i += 1
    raise ConfError(lineno, "unterminated quote")
