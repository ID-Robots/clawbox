"""loads: settings text to {section: {key: value}}."""
from lexer import ConfError, unquote


def loads(text):
    data = {}
    name = ""
    for line in text.splitlines():
        line = line.strip()
        if not line or line[0] in "#;":
            continue
        if line.startswith("[") and line.endswith("]"):
            name = line[1:-1].strip()
            data.setdefault(name, {})
            continue
        if "=" not in line:
            raise ConfError(f"not a key = value line: {line!r}")
        key, value = line.split("=", 1)
        data.setdefault(name, {})[key.strip()] = unquote(value.strip())
    return data
