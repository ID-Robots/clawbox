import { Fragment, type ReactNode } from "react";

/**
 * A sentence with something drawn in one place of it: "Open {link} in Telegram".
 * A translation that dropped the slot keeps its whole sentence, after the thing.
 */
export function between(sentence: string, slot: string, thing: ReactNode): ReactNode {
  const at = sentence.indexOf(slot);
  const [before, after] = at < 0 ? ["", ` ${sentence}`] : [sentence.slice(0, at), sentence.slice(at + slot.length)];
  return <Fragment>{before}{thing}{after}</Fragment>;
}
