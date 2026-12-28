/**
 * The Create planner's live text field (src/components/coding/PlanField.tsx) in
 * a jsdom test: it is an editor, not a textarea, so a test types through the
 * editor's own transactions — the ones a key press makes in a browser — and
 * reads the Markdown behind what is drawn. Real keys, composed input and the
 * clipboard are e2e/coding-create-planner.spec.ts's.
 */
import { EditorView } from "@codemirror/view";
import { act } from "@testing-library/react";

// jsdom lays nothing out; the editor asks where a line stands before it scrolls to it.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

export function planView(field: HTMLElement): EditorView {
  const view = EditorView.findFromDOM(field);
  if (!view) throw new Error("not a plan field");
  return view;
}

/** The Markdown behind the field. */
export const planText = (field: HTMLElement): string => planView(field).state.doc.toString();

/** Everything in the field replaced by `text`, the caret at `caret` (the end by default). */
export function setPlan(field: HTMLElement, text: string, caret = text.length): void {
  const view = planView(field);
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: caret }, userEvent: "input.paste" }));
}

/** Typed where the caret is, one letter after another. */
export function typePlan(field: HTMLElement, text: string): void {
  const view = planView(field);
  for (const letter of text) act(() => view.dispatch(view.state.replaceSelection(letter), { userEvent: "input.type" }));
}

export function selectPlan(field: HTMLElement, from: number, to = from): void {
  act(() => planView(field).dispatch({ selection: { anchor: from, head: to } }));
}
