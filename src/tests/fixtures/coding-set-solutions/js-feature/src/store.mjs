// An in-memory to-do list.
function checkDate(due) {
  if (due === undefined || due === null) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(due));
  if (!m) throw new Error(`not a date: ${due}`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) throw new Error(`not a date: ${due}`);
  return due;
}

export function createStore() {
  const items = [];
  let nextId = 1;
  return {
    add(title, { due } = {}) {
      const clean = String(title ?? "").trim();
      if (!clean) throw new Error("a to-do needs a title");
      const item = { id: nextId++, title: clean, done: false, due: checkDate(due) };
      items.push(item);
      return { ...item };
    },
    complete(id) {
      const item = items.find((i) => i.id === id);
      if (!item) throw new Error(`no to-do ${id}`);
      item.done = true;
      return { ...item };
    },
    list() {
      return items.map((i) => ({ ...i }));
    },
    overdue(today) {
      return items.filter((i) => !i.done && i.due && i.due < today).sort((a, b) => a.due.localeCompare(b.due)).map((i) => ({ ...i }));
    },
  };
}
