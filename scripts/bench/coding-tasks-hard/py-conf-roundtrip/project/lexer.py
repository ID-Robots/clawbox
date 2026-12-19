"""The pieces of a line."""


class ConfError(ValueError):
    """A settings file that does not follow FORMAT.md."""


def unquote(text):
    """A value as written: a quoted one loses its quotes and escapes."""
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        return text[1:-1].replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\")
    return text
