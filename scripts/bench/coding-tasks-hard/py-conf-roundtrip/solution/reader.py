"""loads: settings text to {section: {key: value}}. See FORMAT.md, "Reading"."""
from lexer import ConfError, read_quoted, skip_blanks, strip_blanks


def _lines(text):
    # Only "\n" ends a line (str.splitlines would also split at \x0b, \x85, U+2028…).
    lines = text.split("\n")
    for lineno, line in enumerate(lines, 1):
        yield lineno, line[:-1] if line.endswith("\r") and lineno < len(lines) else line


def _only_blanks_after(line, pos, lineno, what):
    if skip_blanks(line, pos) != len(line):
        raise ConfError(lineno, f"unexpected text after {what}")


def _header(line, pos, lineno):
    pos = skip_blanks(line, pos)
    if pos < len(line) and line[pos] == '"':
        name, pos = read_quoted(line, pos, lineno)
        pos = skip_blanks(line, pos)
        if pos >= len(line) or line[pos] != "]":
            raise ConfError(lineno, "section header without ]")
        end = pos
    else:
        end = line.find("]", pos)
        if end < 0:
            raise ConfError(lineno, "section header without ]")
        name = strip_blanks(line[pos:end])
    _only_blanks_after(line, end + 1, lineno, "the section header")
    return name


def _pair(line, pos, lineno):
    if line[pos] == '"':
        key, pos = read_quoted(line, pos, lineno)
        pos = skip_blanks(line, pos)
        if pos >= len(line) or line[pos] != "=":
            raise ConfError(lineno, "expected = after the quoted key")
    else:
        eq = line.find("=", pos)
        if eq < 0:
            raise ConfError(lineno, "expected a comment, a [section] or key = value")
        key = strip_blanks(line[pos:eq])
        if not key:
            raise ConfError(lineno, "empty key")
        pos = eq
    pos = skip_blanks(line, pos + 1)
    if pos < len(line) and line[pos] == '"':
        value, pos = read_quoted(line, pos, lineno)
        _only_blanks_after(line, pos, lineno, "the quoted value")
    else:
        value = strip_blanks(line[pos:])
    return key, value


def loads(text):
    data = {}
    name = ""
    for lineno, line in _lines(text):
        pos = skip_blanks(line, 0)
        if pos == len(line) or line[pos] in "#;":
            continue
        if line[pos] == "[":
            name = _header(line, pos + 1, lineno)
            data.setdefault(name, {})
            continue
        key, value = _pair(line, pos, lineno)
        section = data.setdefault(name, {})
        if key in section:
            raise ConfError(lineno, f"key {key!r} given twice in section {name!r}")
        section[key] = value
    return data
