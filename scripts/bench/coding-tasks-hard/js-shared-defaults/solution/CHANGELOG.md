# Changelog

## Unreleased

- Fixed: options of one report no longer leak into later reports or into the caller's objects (`deepMerge` now copies nested objects and arrays instead of sharing them).

## 1.4.0

- Reports take a `columns` option; the total column is always shown.
- `labels.total` renames the total row.

## 1.3.0

- Amounts are rounded to `rounding.decimals` places (default 2).
