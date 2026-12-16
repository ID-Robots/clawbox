This little project has no tests at all. Please:

1. Add a function `top_words(text, n)` to textstats.py that returns the `n` most frequent words as a list of `(word, count)` tuples, most frequent first. Use the same idea of a word as `words()` (so it is case-insensitive). Words with the same count go in alphabetical order. `n` of 0 or less gives an empty list; asking for more words than there are just gives all of them.
2. Add unit tests (plain unittest, no extra packages) in a `tests/` folder, runnable with `python3 -m unittest discover -s tests`. Cover the new function properly and the existing `word_count` and `line_count` too.
