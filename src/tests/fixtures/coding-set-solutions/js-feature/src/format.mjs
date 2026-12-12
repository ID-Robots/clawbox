// Text output for the to-do list.
export function formatItem(item, today) {
  let line = `[${item.done ? "x" : " "}] ${item.id}. ${item.title}`;
  if (item.due) {
    line += ` (due ${item.due})`;
    if (today && !item.done && item.due < today) line += " OVERDUE";
  }
  return line;
}

export function formatList(items, today) {
  if (!items.length) return "Nothing to do.";
  return items.map((item) => formatItem(item, today)).join("\n");
}
