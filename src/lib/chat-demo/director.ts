"use client";

import type { DemoBox, DemoReply, DemoTurn } from "./backend";
import type { ReplySuggestion } from "@/lib/chat-reply-suggestions";
import type { DemoHarness, DemoSurface } from "./protocol";
import type { ReplyBook } from "./reply-books";

/** Thrown into a scene whose stage went away. */
class SceneOver extends Error {}

export interface DemoStep {
  /** What happens, in the reviewer's words. */
  label: string;
  run: (stage: Director) => Promise<void> | void;
}

export interface DemoScene {
  id: string;
  title: string;
  /** What to look at. */
  note: string;
  /** Rows of redesign's EVENTS.md this scene shows. */
  events: string[];
  /** The harnesses this event exists on; both when absent. */
  harness?: DemoHarness;
  /** The surfaces that can show it; all when absent. */
  surfaces?: DemoSurface[];
  /** The box as the chat finds it, before it mounts. */
  prepare?: (box: DemoBox) => void;
  /** The chat of this scene offers replies, and these are the ones with an answer. */
  book?: ReplyBook;
  /** The language the scene is in, whatever the console is set to. */
  locale?: string;
  steps: DemoStep[];
}

const SURFACE = '[data-testid="chat-popup"], [data-testid="chatapp"]';

/**
 * Plays one scene: its steps in order, at a speed, paused and stepped from the
 * console. It acts on the chat only as a person can — typing into the composer,
 * pressing what is on screen — and as the box does, through `DemoBox`.
 */
export class Director {
  speed = 1;
  private paused = false;
  private stepping = false;
  private resume: (() => void)[] = [];
  private over = false;
  private takers: ((turn: DemoTurn) => void)[] = [];
  private waiting: DemoTurn[] = [];
  at = 0;
  /** A turn one step leaves open for the next. */
  held: DemoTurn | null = null;

  constructor(
    readonly box: DemoBox,
    readonly scene: DemoScene,
    private readonly report: (at: number, label: string, state: "playing" | "paused" | "done") => void,
    private readonly improvise: (stage: Director, turn: DemoTurn) => Promise<void>,
  ) {
    box.onTurn = (turn) => {
      const taker = this.takers.shift();
      if (taker) taker(turn);
      else if (this.done) void this.improvise(this, turn).catch(() => undefined);
      else this.waiting.push(turn);
    };
  }

  private done = false;
  get harness(): DemoHarness { return this.box.harness; }

  async play(): Promise<void> {
    try {
      for (const step of this.scene.steps) {
        if (this.paused) this.report(this.at, step.label, "paused");
        await this.gate();
        this.report(this.at, step.label, this.paused && !this.stepping ? "paused" : "playing");
        await step.run(this);
        this.at += 1;
        if (this.stepping) { this.stepping = false; this.paused = true; }
      }
      this.finish();
    } catch (error) {
      if (!(error instanceof SceneOver)) { console.error("[chat-demo]", this.scene.id, error); this.finish(); }
    }
  }

  /** From here the chat is free: whatever is typed gets a scripted answer. */
  private finish(): void {
    this.done = true;
    // A Step that ran the last step leaves the pause on, and an improvised
    // answer would wait in `gate()` with Play and Step gone.
    this.paused = false;
    this.stepping = false;
    this.release();
    // A taker whose `ask()` gave up would swallow the next message.
    this.takers.length = 0;
    this.report(this.at, this.scene.steps.at(-1)?.label ?? "", "done");
    for (const turn of this.waiting.splice(0)) void this.improvise(this, turn).catch(() => undefined);
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.stepping = false;
    if (!paused) this.release();
    if (!this.done) this.report(this.at, this.scene.steps[this.at]?.label ?? "", paused ? "paused" : "playing");
  }
  step(): void { if (!this.paused || this.done) return; this.stepping = true; this.release(); }
  end(): void { this.over = true; this.release(); }

  private release(): void { for (const go of this.resume.splice(0)) go(); }
  private async gate(): Promise<void> {
    while (this.paused && !this.stepping && !this.over) await new Promise<void>((go) => this.resume.push(go));
    if (this.over) throw new SceneOver();
  }

  /** Scene time: scaled by the speed, held by a pause. */
  async sleep(ms: number): Promise<void> {
    let left = ms;
    while (left > 0) {
      await this.gate();
      const slice = Math.min(left, 60 * this.speed);
      await new Promise((go) => setTimeout(go, slice / this.speed));
      left -= slice;
    }
    await this.gate();
  }

  /** The box's own time: what a component's timer or a route takes, whatever the speed. */
  async real(ms: number): Promise<void> {
    await new Promise((go) => setTimeout(go, ms));
    await this.gate();
  }

  /** A moment worth a picture: the screenshot run holds here, a person never notices. */
  async shot(name: string): Promise<void> {
    const w = window as unknown as { __demoHold?: (name: string) => Promise<void> };
    if (w.__demoHold) await w.__demoHold(name);
    await this.gate();
  }

  // ── The person at the chat ────────────────────────────────────────────────

  async find(selector: string, within = 8000): Promise<HTMLElement> {
    const from = Date.now();
    for (;;) {
      const el = document.querySelector<HTMLElement>(selector);
      if (el) return el;
      if (Date.now() - from > within) throw new Error(`nothing on screen matches ${selector}`);
      await new Promise((go) => setTimeout(go, 40));
      if (this.over) throw new SceneOver();
    }
  }

  async composer(): Promise<HTMLTextAreaElement> {
    const from = Date.now();
    for (;;) {
      const field = document.querySelector(SURFACE)?.querySelector("textarea");
      if (field && !field.disabled) return field;
      if (Date.now() - from > 60_000) throw new Error("the composer never opened");
      await new Promise((go) => setTimeout(go, 60));
      if (this.over) throw new SceneOver();
    }
  }

  async type(text: string): Promise<void> {
    const field = await this.composer();
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    const chunk = Math.max(2, Math.ceil(text.length / 24));
    for (let n = chunk; ; n += chunk) {
      const next = text.slice(0, n);
      set?.call(field, next);
      field.setSelectionRange(next.length, next.length);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      if (n >= text.length) break;
      await this.sleep(28);
    }
    await this.sleep(220);
  }

  async press(selector: string, index = 0): Promise<void> {
    await this.find(selector);
    const el = document.querySelectorAll<HTMLElement>(selector)[index];
    if (!el) throw new Error(`nothing to press at ${selector}[${index}]`);
    el.click();
    await this.sleep(160);
  }

  /** Press the button of this name inside `within`. */
  async pressText(within: string, text: string): Promise<void> {
    const root = await this.find(within);
    const el = [...root.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.includes(text));
    if (!el) throw new Error(`no "${text}" in ${within}`);
    el.click();
    await this.sleep(160);
  }

  key(key: string, target: EventTarget = document.activeElement ?? document): void {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }));
  }

  /** The turn the next message starts. Ask BEFORE it is sent. */
  next(): Promise<DemoTurn> {
    const held = this.waiting.shift();
    return held ? Promise.resolve(held) : new Promise((take) => this.takers.push(take));
  }

  /** Type it, send it, and hand back the turn it started. */
  async ask(text: string): Promise<DemoTurn> {
    const turn = this.next();
    await this.type(text);
    await this.send();
    return turn;
  }
  async send(): Promise<void> { (await this.find(`:is(${SURFACE}) .chat-send:not([data-stop])`)).click(); }

  /**
   * Press a suggested reply, and hand back the turn it started. A reviewer who
   * was quicker, with another bubble or with words of their own, is answered instead.
   * Their words can lead where nothing is offered: then the wait ends, and the scene with it.
   */
  async choose(index: number): Promise<DemoTurn> {
    for (let waited = 0; waited < 8000; waited += 80) {
      const theirs = this.waiting.shift();
      if (theirs) return theirs;
      const bubble = document.querySelectorAll<HTMLElement>('[data-testid="chat-reply-send"]')[index];
      if (bubble) {
        const turn = this.next();
        // `detail: 1`: a pointer's click, as a person's is.
        bubble.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
        return turn;
      }
      await this.sleep(80);
    }
    throw new Error("no suggested reply to press");
  }

  // ── The box answering ─────────────────────────────────────────────────────

  /** The answer, arriving. `from` is what is already on screen. */
  async stream(turn: DemoTurn, text: string, opts: { until?: number; from?: number; pace?: number } = {}): Promise<void> {
    const end = opts.until ?? text.length;
    for (let n = opts.from ?? 0; n < end && !turn.ended; ) {
      n = Math.min(end, n + 7 + Math.round(Math.random() * 9));
      turn.say(text.slice(0, n));
      await this.sleep(opts.pace ?? 34);
    }
  }

  async tool(turn: DemoTurn, name: string, detail: string | undefined, ms: number, ok = true): Promise<void> {
    const id = `t${this.toolSeq += 1}`;
    turn.tool("start", id, name, detail);
    await this.sleep(ms);
    turn.tool("result", id, name, detail, ok);
    await this.sleep(120);
  }
  private toolSeq = 0;

  /** Think, stream, land: a whole ordinary answer. */
  async answer(turn: DemoTurn, reply: DemoReply & { think?: number; pace?: number; suggest?: ReplySuggestion[] }): Promise<void> {
    turn.status("Thinking…");
    await this.sleep(reply.think ?? 700);
    await this.stream(turn, reply.text, { pace: reply.pace });
    await this.sleep(180);
    turn.finish(reply);
    if (!reply.suggest) return;
    // After the answer, as from a box that thinks about it: never with it.
    await this.sleep(700);
    this.box.suggest(reply.suggest, turn.key);
  }
}
