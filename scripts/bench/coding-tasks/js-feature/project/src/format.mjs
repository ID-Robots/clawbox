// Text output for the to-do list.
export function formatItem(item) {
  return `[${item.done ? "x" : " "}] ${item.id}. ${item.title}`;
}

export function formatList(items) {
  if (!items.length) return "Nothing to do.";
  return items.map((item) => formatItem(item)).join("\n");
}
