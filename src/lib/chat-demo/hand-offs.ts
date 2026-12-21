"use client";

import { dispatchOpenChat } from "@/lib/ui-events";

/** The desktop's own hand-off into the chat's composer (ui-events.ts), as an app beside it would make it. */
export function openChatWithDraft(draft: string): void {
  dispatchOpenChat({ draft });
}
