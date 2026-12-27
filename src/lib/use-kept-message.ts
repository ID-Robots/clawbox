"use client";

import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";

/**
 * A message another page asks the chat to send (`askInChat`, src/lib/ui-events.ts),
 * which is never lost: it stands in the message box until it can go.
 *
 * `ready`: the chat can send now, so it goes at once. `opening`: the chat is
 * connecting for the first time, so it goes by itself once connected, unless the
 * person has touched the words meanwhile: then they are theirs. Otherwise it
 * stays in the box for the person to send. What was in the box before is kept.
 */
export function useKeptMessage({ ready, opening, input, setInput, send }: {
  ready: boolean;
  opening: boolean;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  send: (text: string) => void;
}): (text: string) => void {
  const [kept, setKept] = useState<{ text: string; before: string; shown: string } | null>(null);
  useEffect(() => {
    if (!kept) return;
    if (input !== kept.shown) {
      setKept(null);
    } else if (ready) {
      setKept(null);
      setInput(kept.before);
      send(kept.text);
    } else if (!opening) {
      setKept(null);
    }
  }, [kept, ready, opening, input, setInput, send]);
  return useCallback((text: string) => {
    const shown = [input.trim(), text].filter(Boolean).join("\n\n");
    setInput(shown);
    setKept({ text, before: input, shown });
  }, [input, setInput]);
}
