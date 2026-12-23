Our page navigation prints every page, which is useless at 400 pages. Implement `page_links(current, total, window=2)` in pages.py, make `render_nav` in nav.py use it, and give cli.py a `--window N` option (default 2). Add tests for `page_links` under tests/, with names the existing tests do not use. Stdlib only; the tests run with `python3 -m unittest discover -s tests`.

The rules — follow them exactly, there are no other cases:

1. `page_links` returns page numbers in increasing order, with `None` standing for pages left out (a gap).
2. Page 1 and page `total` are always in the list.
3. The window is `current` and up to `window` pages on each side of it. Where it would run past page 1 or past page `total`, it slides inwards instead of getting shorter, so it always covers `2 * window + 1` consecutive pages — unless there are not that many pages, and then every page is shown.
4. A gap never stands for exactly one page: that page is shown instead.
5. With `total == 0` the result is `[]`, whatever `current` is. Otherwise `current` must be between 1 and `total`.
6. `current`, `total` and `window` must be of type `int` (a `bool` is not accepted); anything else raises `TypeError`. A negative `total` or `window`, or a `current` out of range, raises `ValueError`. Type errors are reported before value errors.

`render_nav(current, total, window=2)` returns one line: `‹` first unless `current` is page 1, then the pages (`[n]` for the current one, the others as plain numbers, `…` for a gap), then `›` unless `current` is the last page, all separated by single spaces. With no pages it returns an empty string. It raises what `page_links` raises.

`python3 cli.py ITEMS PER_PAGE PAGE --window N` prints `render_nav` for that many items. `--window` takes a non-negative integer (`--window 1` and `--window=1`); any other value is a usage error (exit status 2), like the existing arguments.
