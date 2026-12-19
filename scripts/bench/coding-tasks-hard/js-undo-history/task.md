The list editor's undo is half done (src/history.mjs, used through src/store.mjs; the document operations are in src/doc.mjs). Make it follow these rules exactly. Tests run with `node --test`; keep the existing ones passing. No packages.

History (`createHistory(doc, { limit })`, `reduce(history, action)`, `canUndo`, `canRedo`):

1. Every action that changes the document is one undo step. `{ type: "undo" }` goes back one step, `{ type: "redo" }` forward one.
2. An action that changes nothing — renaming an item to the name it has, moving an item to the index it is at, an empty batch — is not a step: `reduce` returns the very same history object, so the redo steps are kept too.
3. Every new step drops the redo steps.
4. Typing coalesces: a `rename` (actions carry `time`, in ms) of the same item as the step just before it, when that step was a rename too and this one is at most 1000 ms after the previous rename, is merged into that step, so one undo takes back the whole run of typing. A run can go on for longer than 1000 ms as long as each rename follows the last within 1000 ms. A run that ends where it started is still one step. An undo or a redo ends the run; a rename without a `time` never merges.
5. `{ type: "batch", actions: [...] }` applies its actions in order as one step. If any of them throws, the batch throws and nothing changes. `undo`, `redo` or `batch` inside a batch is a TypeError. A rename inside a batch never merges with anything, and a rename after a batch does not merge into it.
6. At most `limit` undo steps are kept (default 100); past that the oldest is forgotten. With `limit: 0` nothing can be undone, but actions still apply.
7. `undo` with nothing to undo and `redo` with nothing to redo return the very same history object.
8. `reduce` never modifies the history or the documents it is given. An action of an unknown type is a TypeError.

Store (`createStore(doc, options)`, `dispatch`, `subscribe`, `getState`):

9. Listeners are called only when the document changed, with the new document. An action that changes nothing calls no one.
10. The listeners called by a dispatch are exactly those subscribed when that dispatch started, in the order they subscribed, each once. Subscribing or unsubscribing during a notification (a listener removing itself or another one) takes effect from the next dispatch. Every `subscribe` call is a subscription of its own (the same function subscribed twice is called twice); its unsubscribe removes only that one, and calling it twice is harmless.
