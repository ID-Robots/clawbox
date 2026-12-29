"use client";

import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { deleteCharBackward, deleteCharForward, deleteGroupBackward, deleteGroupForward, history, historyKeymap, standardKeymap } from "@codemirror/commands";
import { ChangeSet, Compartment, EditorSelection, EditorState, StateEffect, StateField, Transaction, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, keymap, placeholder, WidgetType, type Command, type DecorationSet } from "@codemirror/view";
import { continueList, htmlToText, imageToken, indentLines, insertText, planMarkup, toggleInline, type EditResult, type LineMark } from "@/lib/plan-editor";

/**
 * The Create planner's one text field (TASK-4057): it always looks like the
 * finished page and can always be typed in. There is no Write and no Preview.
 *
 * The document IS the Markdown text — what the draft keeps and what the
 * message sends, letter for letter. What is drawn over it is only looks
 * (`planMarkup` in src/lib/plan-editor.ts): a heading is large and its `## `
 * is not shown, `- ` is a dot, `**bold**` is bold, `[image 2]` is that
 * picture, small, where it was put. The signs nobody sees are never something
 * a person trips over either: the arrows and Backspace step past them, and a
 * run cut in half keeps its style on what is left (`mend`).
 *
 * Why an editor library and not a contenteditable of our own: undo and redo,
 * composed input (Cyrillic on a phone, Japanese, Chinese), phone keyboards,
 * the clipboard and the caret beside a picture are the parts browsers disagree
 * on, and CodeMirror 6 is years of exactly those. It is 90 KB gzipped, MIT,
 * and loaded with the planner's window, never with the desktop
 * (NewAppCardSlot in CodingChatCards.tsx).
 */

/** A picture as the field draws it; null for one that is gone. `[image N]` is the Nth. */
export interface PlanPicture {
  src: string | undefined;
  name: string;
  uploading: boolean;
  /** What its × is called. */
  remove: string;
}

export interface PlanFieldHandle {
  focus: () => void;
  /** One of plan-editor's edits, applied to the text and its selection as one undo step. */
  edit: (fn: (value: string, selectionStart: number, selectionEnd: number) => EditResult | null) => void;
  /** Puts the caret where the pointer let go. */
  caretAt: (x: number, y: number) => void;
  /** Takes a picture that never arrived out of the text, past the undo history. */
  dropPicture: (n: number) => void;
  /** Empty again, with nothing to undo. */
  clear: () => void;
}

interface PlanFieldProps {
  ref: Ref<PlanFieldHandle>;
  /** The text to open with; from then on the field keeps its own and reports it. */
  text: string;
  /** What a screen reader calls the field. */
  label: string;
  /** Shown in grey while the field is empty, and never part of the text. */
  example: string;
  boldText: string;
  italicText: string;
  pictures: readonly (PlanPicture | null)[];
  uploadingLabel: string;
  testId: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
  /** Pictures pasted into the text, for the caret's place. */
  onPictures: (files: File[]) => void;
}

// ── What is drawn ────────────────────────────────────────────────────────────

const read = new WeakMap<Text, LineMark[]>();
function markup(doc: Text): LineMark[] {
  let lines = read.get(doc);
  if (!lines) read.set(doc, (lines = planMarkup(doc.toString())));
  return lines;
}

/** The signs of a line's styled runs, which are not drawn: where each opens, and where each closes. */
function signs(line: LineMark): { opens: { from: number; to: number }[]; closes: { from: number; to: number }[] } {
  const styled = line.inline.filter((m) => m.kind !== "image" && m.kind !== "link");
  return { opens: styled.map((m) => ({ from: m.from, to: m.start })), closes: styled.map((m) => ({ from: m.end, to: m.to })) };
}

/** A list item's sign: a dot, the number, a box. */
class ListSign extends WidgetType {
  constructor(readonly kind: LineMark["kind"], readonly sign: string) { super(); }
  eq(other: ListSign) { return other.kind === this.kind && other.sign === this.sign; }
  toDOM() {
    const el = document.createElement("span");
    el.className = "pl-sign";
    el.textContent = this.kind === "bullet" ? "•" : this.kind === "number" ? this.sign : this.sign === "x" ? "☑" : "☐";
    return el;
  }
  ignoreEvent() { return false; }
}

class Thumbnail extends WidgetType {
  constructor(readonly picture: PlanPicture, readonly uploadingLabel: string) { super(); }
  eq(other: Thumbnail) {
    const a = this.picture, b = other.picture;
    return a.src === b.src && a.name === b.name && a.uploading === b.uploading && a.remove === b.remove;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("span");
    el.className = "pl-picture";
    el.dataset.testid = "coding-agent-planner-image";
    const img = el.appendChild(document.createElement("img"));
    if (this.picture.src) img.src = this.picture.src;
    img.alt = this.picture.name;
    img.draggable = false;
    if (this.picture.uploading) {
      el.dataset.uploading = "";
      const wait = el.appendChild(document.createElement("span"));
      wait.className = "pl-wait k-i k-spin material-symbols-rounded";
      wait.setAttribute("role", "img");
      wait.setAttribute("aria-label", this.uploadingLabel);
      wait.textContent = "progress_activity";
    }
    const remove = el.appendChild(document.createElement("button"));
    remove.type = "button";
    remove.className = "pl-remove";
    remove.title = this.picture.remove;
    remove.setAttribute("aria-label", this.picture.remove);
    remove.dataset.testid = "coding-agent-planner-image-remove";
    const icon = remove.appendChild(document.createElement("span"));
    icon.className = "k-i material-symbols-rounded";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "close";
    // The focus stays where it was: on a phone a tap here must not raise the keyboard.
    remove.onmousedown = (e) => e.preventDefault();
    remove.onclick = () => {
      const at = view.posAtDOM(el);
      const picture = markup(view.state.doc).flatMap((l) => l.inline).find((m) => m.kind === "image" && m.from === at);
      if (picture) view.dispatch({ changes: withSpace(view.state.doc, picture.from, picture.to), userEvent: "delete.picture" });
    };
    return el;
  }
  // The button's own; a press on the picture itself places the caret.
  ignoreEvent(event: Event) { return event.target instanceof Element && event.target.closest("button") !== null; }
}

/** A picture's token and one space beside it, so taking it out leaves no double space. */
function withSpace(doc: Text, from: number, to: number): { from: number; to: number } {
  if (from > 0 && doc.sliceString(from - 1, from) === " ") return { from: from - 1, to };
  return { from, to: doc.sliceString(to, to + 1) === " " ? to + 1 : to };
}

const setPictures = StateEffect.define<{ list: readonly (PlanPicture | null)[]; uploadingLabel: string }>();

interface Drawn {
  pictures: readonly (PlanPicture | null)[];
  uploadingLabel: string;
  looks: DecorationSet;
  /** What the caret never stands inside of. */
  atoms: DecorationSet;
}

function draw(doc: Text, pictures: Drawn["pictures"], uploadingLabel: string): Drawn {
  const looks: Range<Decoration>[] = [];
  const atoms: Range<Decoration>[] = [];
  const hide = (from: number, to: number, widget?: WidgetType) => {
    const range = Decoration.replace({ widget }).range(from, to);
    looks.push(range);
    atoms.push(range);
  };
  for (const line of markup(doc)) {
    const list = line.kind === "bullet" || line.kind === "number" || line.kind === "check";
    if (line.kind !== "text") {
      looks.push(Decoration.line({
        class: line.kind === "heading" ? `pl-h pl-h${Math.min(line.level, 3)}` : list ? "pl-li" : `pl-${line.kind}`,
        attributes: list ? { style: `--pl-depth: ${line.level}` } : undefined,
      }).range(line.from));
    }
    if (line.body > line.from) hide(line.from, line.body, list ? new ListSign(line.kind, line.sign) : undefined);
    for (const m of line.inline) {
      if (m.kind === "image") {
        const picture = pictures[Number(/\d+/.exec(doc.sliceString(m.from, m.to))?.[0]) - 1];
        // One that never arrived is not drawn, nor sent (`settlePictures`): a redo can bring its token back.
        if (picture !== undefined) hide(m.from, m.to, picture ? new Thumbnail(picture, uploadingLabel) : undefined);
      } else {
        looks.push(Decoration.mark({ class: `pl-${m.kind}` }).range(m.start, m.end));
        // A link keeps its address in sight: it is the part that has to be right.
        if (m.kind === "link") looks.push(Decoration.mark({ class: "pl-dim" }).range(m.from, m.start), Decoration.mark({ class: "pl-dim" }).range(m.end, m.to));
      }
    }
    const { opens, closes } = signs(line);
    for (const s of [...opens, ...closes]) hide(s.from, s.to);
  }
  return { pictures, uploadingLabel, looks: Decoration.set(looks, true), atoms: Decoration.set(atoms, true) };
}

const drawn = StateField.define<Drawn>({
  create: (state) => draw(state.doc, [], ""),
  update(value, tr) {
    let { pictures, uploadingLabel } = value;
    let changed = tr.docChanged;
    for (const e of tr.effects) if (e.is(setPictures)) { pictures = e.value.list; uploadingLabel = e.value.uploadingLabel; changed = true; }
    return changed ? draw(tr.newDoc, pictures, uploadingLabel) : value;
  },
  provide: (field) => [
    EditorView.decorations.from(field, (d) => d.looks),
    EditorView.atomicRanges.of((view) => view.state.field(field).atoms),
  ],
});

// ── What typing keeps whole ──────────────────────────────────────────────────

const WORD = /[\p{L}\p{N}_]/u;

interface Mend { from: number; to?: number; insert?: string }

/**
 * After a person's own edit: the changes that keep every run of bold, italics
 * or code it touched a run, since they cannot see the signs to do it. Half of
 * one deleted: the other half is closed again. A new line inside one: both
 * lines are styled. Nothing left in one: its signs go. A space typed first in
 * one moves before it. And a list item, heading or quote pulled up behind
 * other text leaves its sign behind.
 *
 * Typed over a selection that ends past a run, the words carry on in its style
 * — so a sign only ever goes in AFTER what is typed: one put in before it would
 * move the letters an input method or a phone's keyboard is still composing.
 */
function mend(tr: Transaction): { changes: Mend[]; reopened: number } {
  const was = tr.startState.doc;
  const doc = tr.newDoc;
  const map = (pos: number, side: number) => tr.changes.mapPos(pos, side);
  const kept = (from: number, to: number) => {
    const a = map(from, 1), b = map(to, -1);
    return b - a === to - from && doc.sliceString(a, b) === was.sliceString(from, to);
  };
  // Inner runs close before outer ones and open after them.
  const cuts: Mend[] = [], closes: Mend[] = [], opens: Mend[] = [];
  let lo = Infinity, hi = -1, typedTo = -1, reopened = -1;
  tr.changes.iterChangedRanges((from, to, _, end) => { lo = Math.min(lo, from); hi = Math.max(hi, to); if (tr.isUserEvent("input.type")) typedTo = end; });

  for (const line of markup(was)) {
    if (line.to < lo || line.from > hi) continue;
    if (line.body > line.from && kept(line.from, line.body)) {
      const at = map(line.from, 1);
      if (doc.sliceString(doc.lineAt(at).from, at).trim()) cuts.push({ from: at, to: at + line.body - line.from });
    }
    for (const run of line.inline) {
      if (run.kind === "image" || run.kind === "link") continue;
      const open = was.sliceString(run.from, run.start);
      const close = was.sliceString(run.end, run.to);
      const opened = kept(run.from, run.start), closed = kept(run.end, run.to);
      if (!opened && !closed) continue;
      const openAt = map(run.from, 1), closeAt = map(run.to, -1) - close.length;
      const start = opened ? openAt + open.length : map(run.start, 1);
      const end = closed ? closeAt : Math.max(map(run.end, -1), typedTo);
      const inner = doc.sliceString(start, Math.max(start, end));
      const cutOpen = () => cuts.push({ from: openAt, to: openAt + open.length });
      const cutClose = () => cuts.push({ from: closeAt, to: closeAt + close.length });
      // A sign can be all there is to read: `*` in code, or a run this edit left as it was.
      const words = run.kind === "code" || inner === was.sliceString(run.start, run.end) ? inner : inner.replace(/`(?=[^`\n]*[^`\s])[^`\n]*`/g, "x").replace(/[*_`]/g, "");
      if (!words.trim()) {
        if (opened) cutOpen();
        if (closed) cutClose();
        continue;
      }
      const lines = inner.split("\n");
      const first = lines[0], last = lines[lines.length - 1];
      const lead = first.length - first.trimStart().length;
      // Its first line: closed before the break, or let go when nothing of it is left there.
      if (lines.length > 1) {
        if (first.trim()) closes.unshift({ from: start + first.trimEnd().length, insert: close });
        else if (opened) cutOpen();
      } else if (opened && lead > 0) {
        cutOpen();
        opens.push({ from: start + lead, insert: open });
      }
      if (!opened && (lines.length === 1 || first.trim())) opens.push({ from: start + lead, insert: open });
      // Its last line: opened again after the new line's own list sign.
      if (lines.length > 1) {
        const lastAt = end - last.length;
        const body = markup(doc).find((l) => l.from === lastAt)?.body ?? lastAt;
        const rest = doc.sliceString(body, end);
        if (rest.trim()) {
          reopened = body + rest.length - rest.trimStart().length;
          opens.push({ from: reopened, insert: open });
        } else if (closed) cutClose();
        // The lines between, pasted in: each is styled on its own, but for one that brings signs of its own.
        for (const l of markup(doc)) {
          const words = doc.sliceString(l.body, l.to);
          if (l.from <= start || l.to >= lastAt || !words.trim() || /[*_`]/.test(words)) continue;
          opens.push({ from: l.to - words.trimStart().length, insert: open });
          closes.unshift({ from: l.body + words.trimEnd().length, insert: close });
        }
      }
      if (!closed && (lines.length === 1 || last.trim())) closes.unshift({ from: end, insert: close });
      // An underscore styles nothing inside a word; a star does.
      if (opened && closed && lines.length === 1 && lead === 0 && open.startsWith("_")
        && (WORD.test(doc.sliceString(openAt - 1, openAt)) || WORD.test(doc.sliceString(closeAt + close.length, closeAt + close.length + 1)))) {
        const stars = "*".repeat(open.length);
        cuts.push({ from: openAt, to: openAt + open.length, insert: stars }, { from: closeAt, to: closeAt + close.length, insert: stars });
      }
    }
  }
  // In the order of the text: out of it, each change is worked into all the others.
  return { changes: [...cuts, ...closes, ...opens].sort((a, b) => a.from - b.from), reopened };
}

/** The filters run last to first: the text is mended, then the caret put past a line's sign. */
const keepWhole = [
  EditorState.transactionFilter.of((tr) => {
    const { main } = tr.newSelection;
    if ((!tr.selection && !tr.docChanged) || !main.empty) return tr;
    const line = markup(tr.newDoc)[tr.newDoc.lineAt(main.head).number - 1];
    return main.head < line.body ? [tr, { selection: { anchor: line.body }, sequential: true }] : tr;
  }),
  EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || !(tr.isUserEvent("input") || tr.isUserEvent("delete"))) return tr;
    const { changes, reopened } = mend(tr);
    if (changes.length === 0) return tr;
    // On a new line inside a run the caret stands behind the sign put there: what is typed next is in its style.
    const { main } = tr.newSelection;
    const selection = main.empty && main.head === reopened ? { anchor: ChangeSet.of(changes, tr.newDoc.length).mapPos(reopened, 1) } : undefined;
    return [tr, { changes, selection, sequential: true }];
  }),
];

// ── The keys ─────────────────────────────────────────────────────────────────

function apply(view: EditorView, next: EditResult, userEvent: string): void {
  const value = view.state.doc.toString();
  const max = Math.min(value.length, next.value.length);
  let from = 0;
  while (from < max && value[from] === next.value[from]) from += 1;
  let tail = 0;
  while (tail < max - from && value[value.length - 1 - tail] === next.value[next.value.length - 1 - tail]) tail += 1;
  view.dispatch({
    changes: { from, to: value.length - tail, insert: next.value.slice(from, next.value.length - tail) },
    selection: { anchor: next.selectionStart, head: next.selectionEnd },
    scrollIntoView: true,
    userEvent,
  });
}

/** Whether nothing between two places is drawn: only signs. */
function unseen(state: EditorState, from: number, to: number): boolean {
  let at = from;
  state.field(drawn).atoms.between(from, to, (a, b, deco) => {
    if (a <= at && b > at && !(deco.spec.widget instanceof Thumbnail)) at = b;
  });
  return at >= to;
}

/** An arrow moves by what is seen — but at the end of a line it stops first behind a closing sign, the way out of a bold. */
const step = (forward: boolean, extend: boolean): Command => (view) => {
  const { main } = view.state.selection;
  if (!extend && !main.empty) return false;
  let head = main;
  for (;;) {
    const next = view.moveByChar(head, forward);
    const skipped = next.head !== head.head && unseen(view.state, Math.min(head.head, next.head), Math.max(head.head, next.head));
    head = next;
    if (!skipped || (forward && head.head === view.state.doc.lineAt(head.head).to)) break;
  }
  view.dispatch({ selection: extend ? EditorSelection.range(main.anchor, head.head) : EditorSelection.cursor(head.head), scrollIntoView: true, userEvent: "select" });
  return true;
};

/** The caret past the signs it stands against: `edge` is the side they are on, `which` the kind it may cross. */
function past(state: EditorState, forward: boolean, which: readonly ("opens" | "closes")[]): number {
  let { head } = state.selection.main;
  const own = signs(markup(state.doc)[state.doc.lineAt(head).number - 1]);
  const all = which.flatMap((w) => own[w]);
  for (;;) {
    const sign = all.find((s) => (forward ? s.from : s.to) === head);
    if (!sign) return head;
    head = forward ? sign.to : sign.from;
  }
}

/** Backspace and Delete take what is seen beside the caret, never one of the signs in between. */
const erase = (forward: boolean, run: Command): Command => (view) => {
  const { main } = view.state.selection;
  if (main.empty) {
    const head = past(view.state, forward, ["opens", "closes"]);
    if (head !== main.head) view.dispatch({ selection: { anchor: head } });
  }
  return run(view);
};

/** A line break right before the first word of a heading, quote or item goes above it: behind its sign, the words would lose their look. */
function lineAbove(view: EditorView, at: number): boolean {
  const line = markup(view.state.doc)[view.state.doc.lineAt(at).number - 1];
  if (at !== line.body || line.body === line.from || line.to === line.body) return false;
  view.dispatch({ changes: { from: line.from, insert: "\n" }, scrollIntoView: true, userEvent: "input" });
  return true;
}

/** Enter: the list goes on, or ends on an empty item; at the edge of a bold the new line is a plain one. */
const newLine: Command = (view) => {
  const { state } = view;
  if (!state.selection.main.empty) {
    view.dispatch(state.replaceSelection("\n"), { scrollIntoView: true, userEvent: "input" });
    return true;
  }
  const outward = past(state, true, ["closes"]);
  const at = outward !== state.selection.main.head ? outward : past(state, false, ["opens"]);
  const value = state.doc.toString();
  const list = continueList(value, at, at);
  if (!list && lineAbove(view, at)) return true;
  apply(view, list ?? insertText(value, at, at, "\n"), "input");
  return true;
};

const plainLine: Command = (view) => {
  if (view.state.selection.main.empty && lineAbove(view, past(view.state, false, ["opens"]))) return true;
  view.dispatch(view.state.replaceSelection("\n"), { scrollIntoView: true, userEvent: "input" });
  return true;
};

export default function PlanField(props: PlanFieldProps) {
  const { ref, label, example, pictures, uploadingLabel, testId } = props;
  const host = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; });
  const [facing] = useState(() => new Compartment());

  const face = () => [
    placeholder(latest.current.example),
    EditorView.contentAttributes.of({
      "aria-label": latest.current.label,
      "data-testid": latest.current.testId,
      spellcheck: "true",
      autocorrect: "on",
      autocapitalize: "sentences",
    }),
  ];
  const open = (doc: string): EditorState => {
    const edit = (fn: (v: string, s: number, e: number) => EditResult | null): Command => (view) => {
      const { from, to } = view.state.selection.main;
      const next = fn(view.state.doc.toString(), from, to);
      if (next) apply(view, next, "format");
      return next !== null;
    };
    // Not while letters are being composed: that Enter is the input method's.
    const submit: Command = (view) => { if (!view.compositionStarted) latest.current.onSubmit(); return true; };
    return EditorState.create({
      doc,
      // Behind the first line's own sign, as everywhere (`keepWhole`).
      selection: { anchor: planMarkup(doc)[0].body },
      extensions: [
        history(),
        drawn,
        keepWhole,
        keymap.of([
          { key: "Mod-Enter", run: submit },
          { key: "Ctrl-Enter", run: submit },
          { key: "Enter", run: newLine, shift: plainLine },
          { key: "Mod-b", run: edit((v, s, e) => toggleInline(v, s, e, "**", latest.current.boldText)) },
          { key: "Mod-i", run: edit((v, s, e) => toggleInline(v, s, e, "_", latest.current.italicText)) },
          // Off a list Tab leaves the field, as it should.
          { key: "Tab", run: edit((v, s, e) => indentLines(v, s, e, false)), shift: edit((v, s, e) => indentLines(v, s, e, true)) },
          { key: "ArrowLeft", run: step(false, false), shift: step(false, true) },
          { key: "ArrowRight", run: step(true, false), shift: step(true, true) },
          { key: "Backspace", run: erase(false, deleteCharBackward), shift: erase(false, deleteCharBackward) },
          { key: "Delete", run: erase(true, deleteCharForward) },
          { key: "Mod-Backspace", mac: "Alt-Backspace", run: erase(false, deleteGroupBackward) },
          { key: "Mod-Delete", mac: "Alt-Delete", run: erase(true, deleteGroupForward) },
          ...historyKeymap,
          ...standardKeymap,
        ]),
        EditorView.lineWrapping,
        facing.of(face()),
        EditorView.updateListener.of((u) => { if (u.docChanged) latest.current.onChange(u.state.doc.toString()); }),
        EditorView.domEventHandlers({
          paste(event, view) {
            const data = event.clipboardData;
            if (!data) return false;
            const files = Array.from(data.files ?? []).filter((f) => f.type.startsWith("image/"));
            if (files.length > 0) { latest.current.onPictures(files); return true; }
            // The clipboard's own plain words are what goes in; one that holds only HTML is read for its words.
            if (data.getData("text/plain") || data.getData("text/uri-list")) return false;
            const words = htmlToText(data.getData("text/html"));
            if (words) view.dispatch(view.state.replaceSelection(words), { scrollIntoView: true, userEvent: "input.paste" });
            return true;
          },
          // The planner takes files anywhere over the field; the editor would type their bytes in.
          drop: (event) => (event.dataTransfer?.files.length ?? 0) > 0,
        }),
      ],
    });
  };

  useLayoutEffect(() => {
    const view = new EditorView({ state: open(latest.current.text), parent: host.current ?? undefined });
    viewRef.current = view;
    return () => { viewRef.current = null; view.destroy(); };
    // The editor lives as long as the field; everything it calls is read through `latest`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const view = viewRef.current;
    // A new picture makes its line taller, after the caret was last brought into sight.
    view?.dispatch({ effects: setPictures.of({ list: pictures, uploadingLabel }), scrollIntoView: pictures.length > view.state.field(drawn).pictures.length });
  }, [pictures, uploadingLabel]);

  // The other mode: the same text under another name, with another example.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: facing.reconfigure(face()) });
  }, [facing, label, example, testId]);

  useImperativeHandle(ref, (): PlanFieldHandle => ({
    focus: () => viewRef.current?.focus(),
    edit: (fn) => {
      const view = viewRef.current;
      if (!view) return;
      const { from, to } = view.state.selection.main;
      const next = fn(view.state.doc.toString(), from, to);
      if (next) apply(view, next, "format");
    },
    caretAt: (x, y) => {
      const at = viewRef.current?.posAtCoords({ x, y });
      if (typeof at === "number") viewRef.current?.dispatch({ selection: { anchor: at } });
    },
    dropPicture: (n) => {
      const view = viewRef.current;
      if (!view) return;
      const { doc } = view.state;
      const token = imageToken(n);
      const changes = markup(doc).flatMap((l) => l.inline).filter((m) => m.kind === "image" && doc.sliceString(m.from, m.to) === token).map((m) => withSpace(doc, m.from, m.to));
      if (changes.length > 0) view.dispatch({ changes, annotations: Transaction.addToHistory.of(false) });
    },
    clear: () => viewRef.current?.setState(open("")),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);

  return <div ref={host} className="pl-text" />;
}
