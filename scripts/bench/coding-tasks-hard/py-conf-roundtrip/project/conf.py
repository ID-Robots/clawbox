"""Settings files: loads(text) -> {section: {key: value}}, dumps(data) -> text. See FORMAT.md."""
from lexer import ConfError
from reader import loads
from writer import dumps

__all__ = ["ConfError", "dumps", "loads"]
