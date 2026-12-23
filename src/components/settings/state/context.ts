import type { PageId } from "../map";

/** What every part of Settings' state is given: the words, who is looking, and which page is on screen. */
export interface SettingsContext {
  t: (key: string, params?: Record<string, string | number>) => string;
  /** `t` with English under it, for keys the catalogue may not have. */
  tr: (key: string, english: string) => string;
  /** The box's own reads are allowed: it is known who is looking, and it is not a member of staff on an organisation box. */
  reads: boolean;
  /** The page on screen. The phone's list of pages counts as Home: it says the same things. */
  page: PageId;
  /** The phone's list of pages is up: it draws none of the box's figures, so nobody asks for them. */
  list: boolean;
  /**
   * What the first look does not need may be asked now. On Home that is once the
   * box has said how it is (or not, after a while): the chat apps, the pages only
   * some boxes have. Everywhere else it is so from the start.
   */
  later: boolean;
  /** On a trial box: opens "only on the real ClawBox" and answers true; elsewhere false. */
  gate: (what: "network") => boolean;
}
