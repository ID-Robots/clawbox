// The editor's store: the history, and listeners told about changes.
import { createHistory, reduce } from "./history.mjs";

export function createStore(doc, options) {
  let history = createHistory(doc, options);
  let listeners = [];
  return {
    getState: () => history.present,
    getHistory: () => history,
    dispatch(action) {
      const before = history.present;
      history = reduce(history, action);
      if (history.present === before) return;
      // The listeners of the moment: changes during the calls count from the next dispatch.
      for (const fn of listeners) fn(history.present);
    },
    subscribe(fn) {
      const entry = (doc) => fn(doc);
      listeners = [...listeners, entry];
      return () => {
        listeners = listeners.filter((l) => l !== entry);
      };
    },
  };
}
