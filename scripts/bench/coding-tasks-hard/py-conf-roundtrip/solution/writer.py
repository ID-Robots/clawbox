"""dumps: {section: {key: value}} to settings text. See FORMAT.md, "Writing"."""

ESCAPED = {"\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def _control(ch):
    return ord(ch) < 0x20 or ord(ch) == 0x7F


def _quoted(text):
    out = []
    for ch in text:
        if ch in ESCAPED:
            out.append(ESCAPED[ch])
        elif _control(ch):
            out.append(f"\\x{ord(ch):02x}")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def _must_quote(text):
    return text == "" or text[0] in " \t" or text[-1] in " \t" or any(ch in '"\\' or _control(ch) for ch in text)


def _value(value):
    return _quoted(value) if _must_quote(value) else value


def _key(key):
    return _quoted(key) if _must_quote(key) or "=" in key or key[0] in "#;[" else key


def _name(name):
    return _quoted(name) if _must_quote(name) or "]" in name else name


def _check(data):
    if not isinstance(data, dict):
        raise TypeError("dumps takes a dict of sections")
    for name, section in data.items():
        if not isinstance(name, str):
            raise TypeError(f"section name {name!r} is not a str")
        if not isinstance(section, dict):
            raise TypeError(f"section {name!r} is not a dict")
        for key, value in section.items():
            if not isinstance(key, str) or not isinstance(value, str):
                raise TypeError(f"{name!r}: key {key!r} and its value must be str")


def dumps(data):
    _check(data)
    blocks = []
    if data.get(""):
        blocks.append([f"{_key(k)} = {_value(v)}" for k, v in data[""].items()])
    for name, section in data.items():
        if name == "" and section:
            continue
        blocks.append([f"[{_name(name)}]"] + [f"{_key(k)} = {_value(v)}" for k, v in section.items()])
    return "\n".join("\n".join(lines) + "\n" for lines in blocks)
