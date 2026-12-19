// The document: an ordered list of items { id, name }. Every operation
// returns a new document and leaves the one it was given alone; one that
// changes nothing returns the document it was given.

export const emptyDoc = () => ({ items: [] });

const indexOf = (doc, id) => {
  const i = doc.items.findIndex((it) => it.id === id);
  if (i < 0) throw new Error(`no item ${id}`);
  return i;
};

export function addItem(doc, { id, name, at = doc.items.length }) {
  if (doc.items.some((it) => it.id === id)) throw new Error(`item ${id} exists`);
  if (!Number.isInteger(at) || at < 0 || at > doc.items.length) throw new RangeError(`bad index ${at}`);
  const items = [...doc.items];
  items.splice(at, 0, { id, name });
  return { ...doc, items };
}

export function removeItem(doc, id) {
  const i = indexOf(doc, id);
  return { ...doc, items: doc.items.filter((_, j) => j !== i) };
}

export function renameItem(doc, id, name) {
  const i = indexOf(doc, id);
  if (doc.items[i].name === name) return doc;
  return { ...doc, items: doc.items.map((it, j) => (j === i ? { ...it, name } : it)) };
}

export function moveItem(doc, id, to) {
  const i = indexOf(doc, id);
  if (!Number.isInteger(to) || to < 0 || to >= doc.items.length) throw new RangeError(`bad index ${to}`);
  if (i === to) return doc;
  const items = [...doc.items];
  const [it] = items.splice(i, 1);
  items.splice(to, 0, it);
  return { ...doc, items };
}

/** One document action: add, remove, rename or move. */
export function apply(doc, action) {
  switch (action?.type) {
    case "add": return addItem(doc, action);
    case "remove": return removeItem(doc, action.id);
    case "rename": return renameItem(doc, action.id, action.name);
    case "move": return moveItem(doc, action.id, action.to);
    default: throw new TypeError(`unknown action ${action?.type}`);
  }
}
