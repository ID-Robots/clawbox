"use client";

import type { AppBox } from "./app-boxes";

/**
 * A live line (`EventSource`) to a pretend app (TASK-3907): the app answers the
 * address with an ordinary event stream, as the box does, and this reads it out
 * frame by frame. An app that has no such address looks like a line that broke.
 */
export class AppStream extends EventTarget {
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  readyState = 0;
  readonly withCredentials = false;
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSED = 2;

  constructor(readonly url: string, apps: AppBox) {
    super();
    void this.read(apps).catch(() => undefined).then(() => this.broken());
  }

  close(): void { this.readyState = 2; }

  private broken() { if (this.readyState !== 2) this.onerror?.(new Event("error")); }

  private async read(apps: AppBox) {
    const said = await apps({ method: "GET", url: new URL(this.url, location.href), body: {} });
    if (!said?.ok || !said.body || this.readyState === 2) return;
    this.readyState = 1;
    this.onopen?.(new Event("open"));
    const reader = said.body.pipeThrough(new TextDecoderStream()).getReader();
    let held = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (this.readyState === 2) { void reader.cancel(); return; }
      if (done) return;
      held += value;
      const frames = held.split("\n\n");
      held = frames.pop() ?? "";
      for (const frame of frames) {
        const line = (name: string) => frame.split("\n").filter((l) => l.startsWith(`${name}:`)).map((l) => l.slice(name.length + 1).trimStart()).join("\n");
        const event = new MessageEvent(line("event") || "message", { data: line("data") });
        if (event.type === "message") this.onmessage?.(event);
        this.dispatchEvent(event);
        if ((this.readyState as number) === 2) return;
      }
    }
  }
}
