/**
 * Whether this server shows the chat demo (`/chat-demo`, docs/design/chat.md).
 *
 * Off in a production build unless `CLAWBOX_CHAT_DEMO=1` is in the server's own
 * environment. Read at request time, so one build serves both: a box that never
 * sets it answers 404 there. The demo holds no data — everything on it is
 * invented and answered inside the page — but a customer's box has no use for a
 * page of made-up conversations.
 */
export function chatDemoEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.CLAWBOX_CHAT_DEMO === "1") return true;
  return env.NODE_ENV === "development" && env.CLAWBOX_CHAT_DEMO !== "0";
}
