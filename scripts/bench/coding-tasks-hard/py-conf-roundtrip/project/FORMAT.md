# The settings format

A settings file holds sections; a section holds `key = value` pairs. Names,
keys and values are strings. `loads(text)` gives `{section: {key: value}}`;
`dumps(data)` writes such a dict back.

    # a comment
    timeout = 30

    [server]
    host = example.org
    motd = "Welcome!\nBe nice."

## Reading

1. Lines end at `\n` (and only there); a `\r` right before it is dropped.
2. A line that is empty or only spaces and tabs, or whose first character
   other than a space or tab is `#` or `;`, is a comment.
3. `[name]` starts a section. Spaces and tabs around the brackets and
   around the name are ignored; the name may be quoted (`["a ] b"]`). Only
   spaces and tabs may follow the `]`. Pairs before the first header belong
   to the section `""`, and `[""]` names that section too. A header seen a
   second time continues its section.
4. `key = value`. Spaces and tabs at the start and end of the line and
   around the `=` are not part of the key or the value. Nothing else is
   trimmed. An unquoted key ends at the first `=`; an unquoted value runs to
   the end of the line, and `#`, `;`, `=` and `"` inside it are ordinary
   characters. `key =` gives the empty string.
5. A name, key or value that starts with `"` is quoted: it ends at the next
   `"` not escaped. Escapes: `\\`, `\"`, `\n`, `\r`, `\t` and `\xHH`
   (exactly two hex digits, either case). Only spaces and tabs may follow a
   quoted value, and only spaces, tabs and the `=` a quoted key.
6. Errors raise `ConfError` (a `ValueError`) whose message starts with
   `line N: `, N counted from 1: a line that is neither a comment, a header
   nor a pair, an empty unquoted key, a header without its `]`, an
   unterminated quote, an unknown escape or a bad `\x`, text after a quoted
   value or a header, and a key given twice in one section.

## Writing

7. The section `""`, when it has pairs, comes first and has no header. Every
   other section — an empty `""` one included, written `[""]` — follows in
   the dict's order: a blank line before it (unless it is the first thing
   in the file), its header, then its pairs. A section with no pairs is just
   its header.
8. One `key = value` per line, in the dict's order. The text ends with a
   newline; an empty dict gives the empty string.
9. Quote only when needed. A name, key or value is quoted when it is empty,
   starts or ends with a space or tab, or contains `"`, `\`, or a character
   below U+0020 or U+007F. A key is also quoted when it contains `=` or
   starts with `#`, `;` or `[`; a name when it contains `]`.
10. Inside quotes: `\` is written `\\`, `"` `\"`, newline `\n`, carriage
    return `\r`, tab `\t`, any other character below U+0020 and U+007F
    `\xHH` with lower-case hex digits. Everything else — non-ASCII included
    — is written as it is.
11. `dumps` raises `TypeError` for a name, key or value that is not a
    `str`, or a section that is not a `dict`.
