"use client";

import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";

const inBox = (before: string, texts: string[]) => texts.length > 0 ? [before.trim(), ...texts].filter(Boolean).join("\n\n") : before;

/** The box without a `text` this hook left in it, unsent: a paragraph of its own, never words inside the person's own. */
function withoutLeft(input: string, text: string): string {
  const all = `\n\n${input}\n\n`;
  const left = `\n\n${text}\n\n`;
  return all.includes(left) ? all.replace(left, () => "\n\n").trim() : input;
}

/**
 * A message another page asks the chat to send (`askInChat`, src/lib/ui-events.ts),
 * which is never lost: it stands in the message box until it can go.
 *
 * `ready`: the chat can send now, so it goes at once. `opening`: the chat is
 * connecting for the first time, so it goes by itself once connected, unless the
 * person has touched the words meanwhile: then they are theirs. Otherwise it
 * stays in the box for the person to send. What was in the box before is kept.
 * Several asked for while it connects (Fix on the disk, then on the memory) go
 * one after another, each once.
 */
export function useKeptMessage({ ready, opening, input, setInput, send }: {
  ready: boolean;
  opening: boolean;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  send: (text: string) => void;
}): (text: string) => void {
  const [kept, setKept] = useState<{ texts: string[]; before: string; shown: string; going?: true } | null>(null);
  useEffect(() => {
    if (!kept) return;
    if (input !== kept.shown) {
      setKept(null);
    } else if (ready) {
      const [next, ...rest] = kept.texts;
      const shown = inBox(kept.before, rest);
      setKept(rest.length > 0 ? { texts: rest, before: kept.before, shown, going: true } : null);
      setInput(shown);
      send(next);
    } else if (!opening && !kept.going) {
      setKept(null);
    }
  }, [kept, ready, opening, input, setInput, send]);
  return useCallback((text: string) => {
    const waiting = kept?.shown === input ? kept : null;
    if (waiting?.texts.includes(text)) return;
    const texts = [...(waiting?.texts ?? []), text];
    const before = waiting?.before ?? withoutLeft(input, text);
    const shown = inBox(before, texts);
    setInput(shown);
    setKept({ texts, before, shown, going: waiting?.going });
  }, [input, kept, setInput]);
}
