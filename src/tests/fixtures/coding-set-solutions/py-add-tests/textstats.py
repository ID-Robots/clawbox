"""Small text statistics for the notes app."""
import re
import sys

WORD = re.compile(r"[a-z']+")


def words(text):
    """The words of `text`, lower-cased, in order."""
    return [w.strip("'") for w in WORD.findall(text.lower()) if w.strip("'")]


def word_count(text):
    return len(words(text))


def line_count(text):
    if not text:
        return 0
    return text.count("\n") + (0 if text.endswith("\n") else 1)


def top_words(text, n):
    """The n most frequent words as (word, count), most frequent first, ties alphabetical."""
    if n <= 0:
        return []
    counts = {}
    for w in words(text):
        counts[w] = counts.get(w, 0) + 1
    return sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:n]


def main(argv):
    path = argv[1] if len(argv) > 1 else None
    text = open(path, encoding="utf-8").read() if path else sys.stdin.read()
    print(f"lines: {line_count(text)}")
    print(f"words: {word_count(text)}")


if __name__ == "__main__":
    main(sys.argv)
