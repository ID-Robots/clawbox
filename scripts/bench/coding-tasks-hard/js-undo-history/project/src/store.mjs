// The editor's store: the history, and listeners told about changes.
import { createHistory, reduce } from "./history.mjs";

export function createStore(doc, options) {
  let history = createHistory(doc, options);
  const listeners = [];
  return {
    getState: () => history.present,
    getHistory: () => history,
    dispatch(action) {
      history = reduce(history, action);
      listeners.forEach((fn) => fn(history.present));
    },
    subscribe(fn) {
      listeners.push(fn);
      return () => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
}
