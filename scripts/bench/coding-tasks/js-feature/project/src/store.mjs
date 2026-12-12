// An in-memory to-do list.
export function createStore() {
  const items = [];
  let nextId = 1;
  return {
    add(title) {
      const clean = String(title ?? "").trim();
      if (!clean) throw new Error("a to-do needs a title");
      const item = { id: nextId++, title: clean, done: false };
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
  };
}
