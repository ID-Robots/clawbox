Please add due dates to my to-do list:

- `store.add(title, { due: "2026-03-01" })` keeps the due date on the item as `due` (a `YYYY-MM-DD` string). It stays optional: without one, `due` is `null`. A due date that is not a real calendar date (like `2026-13-01` or `tomorrow`) must be refused with an error.
- A new `store.overdue(today)` (today is a `YYYY-MM-DD` string) returns the items that are not done and whose due date is before today, oldest due date first. Something due today is not overdue yet.
- `formatItem(item, today)` and `formatList(items, today)` show ` (due 2026-03-01)` after the title when there is a due date, and ` OVERDUE` at the end when the item is overdue on `today`. Without `today`, nothing is marked overdue. Items without a due date look exactly as they do now.

Add tests for the new behaviour and keep the existing ones passing (`npm test`).
