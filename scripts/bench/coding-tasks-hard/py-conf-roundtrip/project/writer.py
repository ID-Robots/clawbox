"""dumps: {section: {key: value}} to settings text."""


def _value(value):
    if '"' in value or "\n" in value:
        return '"' + value.replace('"', '\\"').replace("\n", "\\n") + '"'
    return value


def dumps(data):
    out = []
    for name, section in data.items():
        if name:
            if out:
                out.append("")
            out.append(f"[{name}]")
        for key, value in section.items():
            out.append(f"{key} = {_value(value)}")
    return "\n".join(out) + "\n" if out else ""
