Importing the same bank statement twice doubles the transactions in the ledger. The bank lets you download a statement again later, and the second download (`JAN_AGAIN` in tests/test_ledger.py) should add nothing — but test_reimport_adds_nothing fails (`python3 -m unittest discover -s tests`).

I had a look: the duplicate check in ledger.py compares far too much. Just make it compare the date and the amount, that is enough to recognise a transaction. Please fix it and add a regression test in a test file of its own (leave tests/test_ledger.py as it is). Stdlib only.
