// The palette the "the assistant is waiting for you" cards share — clarify
// (Hermes), operator approval, gateway question, and both e-mail cards. One
// situation, so one look: a raised card with an amber edge, the ask in the ink,
// one coral action (app/chat.css, `.chat-ask`; reasons in docs/design/chat.md).
// These constants are for the parts that are still styled inline.

export const CARD_BG = "var(--chat-raised)";
export const CARD_BORDER = "1px solid var(--chat-wait-edge)";
/** The card's own heading. */
export const TITLE_FG = "var(--chat-wait-ink)";
export const BODY_FG = "var(--chat-ink)";
export const MUTED_FG = "var(--chat-ink-3)";
/** A choice the person can press. */
export const CHOICE_BG = "transparent";
export const CHOICE_BORDER = "1px solid var(--chat-line-2)";
export const INPUT_BG = "var(--chat-ground)";
export const ERROR_FG = "var(--chat-bad-ink)";
/** The one primary action on a card, when it has one. */
export const PRIMARY_BG = "var(--chat-accent)";
export const PRIMARY_BORDER = "1px solid transparent";
export const PRIMARY_FG = "var(--chat-on-accent)";
