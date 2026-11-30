"use client";

// useClawdleCanvas(id) — one shared canvas, live, in the browser (TASK-2881).
//
//   const { doc, status, canUndo, canRedo, error, apply, undo, redo } = useClawdleCanvas("current");
//
// Reads the canvas's stream (GET …/<id>/events) and changes it through the
// ops route (POST …/<id>/ops). The copy it shows is the server's CONFIRMED
// doc with this client's own ops not yet confirmed laid over it
// (optimistic); everyone else's ops — the agent's, another window's — are
// applied as their frames arrive, strictly in rev order. A missing rev means
// the copy is refetched; a reconnect starts with a fresh `doc` frame anyway.
//
// Own calls go out one at a time, in order, each tagged with a clientId of
// this hook's own, so its frames are recognised and not applied twice. An
// add without an id gets one HERE, so the optimistic copy and the server's
// agree. Undo and redo are not optimistic: the shared timeline is the
// server's, and their frames carry what they restored.
//
// status: "loading" (no doc yet), "live", "reconnecting" (the stream dropped;
// the doc is the last one seen), "missing" (no such canvas, or deleted).
//
// `onOp` hears every op the stream confirmed, once, as it lands on the copy —
// who made it (`actor`) and whether it was this hook's own — so the window
// can draw the agent's strokes in as they arrive.

import { useCallback, useEffect, useRef, useState } from "react";
import { applyOps, newObjectId, replayOps, type AppliedOp, type ClawdleDoc, type ClawdleOp } from "./model";

export const CLAWDLE_API = "/setup-api/clawdle";
/** How long a stream the server closed waits before it is opened again. */
export const CLAWDLE_RECONNECT_MS = 2_000;
/** How long one call to the ops route may take, its answer read included. */
export const CLAWDLE_WRITE_MS = 20_000;
/** How long a read of the canvas (a resync) may take, its body included. */
export const CLAWDLE_READ_MS = 15_000;

export type ClawdleStatus = "loading" | "live" | "reconnecting" | "missing";

export type ClawdleApplyAnswer =
  | { ok: true; rev: number; applied: AppliedOp[] }
  | { ok: false; error: string; code: string };

export interface ClawdleCanvasSnapshot {
  doc: ClawdleDoc | null;
  status: ClawdleStatus;
  canUndo: boolean;
  canRedo: boolean;
  /** This client's last refused call, until its next accepted one. */
  error: { error: string; code: string } | null;
}

export interface ClawdleCanvasState extends ClawdleCanvasSnapshot {
  apply: (ops: ClawdleOp[]) => Promise<ClawdleApplyAnswer>;
  undo: () => Promise<ClawdleApplyAnswer>;
  redo: () => Promise<ClawdleApplyAnswer>;
}

interface DocFrame {
  doc: ClawdleDoc;
  canUndo?: boolean;
  canRedo?: boolean;
}

/** An op the stream confirmed, as `onOp` hears it. */
export interface ClawdleOpEvent {
  rev: number;
  op: AppliedOp;
  /** "owner" or "agent"; null when the frame did not say. */
  actor: string | null;
  /** This hook sent it. */
  own: boolean;
}

export interface ClawdleCanvasOptions {
  onOp?: (event: ClawdleOpEvent) => void;
}

interface OpFrame {
  rev: number;
  op: AppliedOp;
  actor?: string;
  clientId?: string | null;
  canUndo?: boolean;
  canRedo?: boolean;
}

interface Batch {
  tag: string;
  ops: ClawdleOp[];
  /** How many of its ops have come back as frames. */
  seen: number;
  /** The rev the server answered it with; null until it answered. */
  endRev: number | null;
  sent: boolean;
  resolve: (answer: ClawdleApplyAnswer) => void;
}

const INITIAL: ClawdleCanvasSnapshot = { doc: null, status: "loading", canUndo: false, canRedo: false, error: null };
const CLOSED: ClawdleApplyAnswer = { ok: false, error: "The canvas is closed.", code: "closed" };

function parse<T>(data: unknown): T | null {
  try {
    return typeof data === "string" ? (JSON.parse(data) as T) : null;
  } catch {
    return null;
  }
}

let hooks = 0;

/** The hook's engine: plain object, so the order of events is easy to follow. */
class CanvasSync {
  private confirmed: ClawdleDoc | null = null;
  private serverUndo = false;
  private serverRedo = false;
  private status: ClawdleStatus = "loading";
  private error: { error: string; code: string } | null = null;
  private pending: Batch[] = [];
  private sending = false;
  private source: EventSource | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private resyncing = false;
  /** Counts the docs taken in, so a read the stream overtook is known for stale. */
  private docs = 0;
  private buffered: OpFrame[] = [];
  private stopped = false;
  private seq = 0;
  private readonly tagBase: string;

  constructor(
    private readonly id: string,
    private readonly emit: (s: ClawdleCanvasSnapshot) => void,
    private readonly heard: (e: ClawdleOpEvent) => void = () => {},
  ) {
    hooks += 1;
    this.tagBase = `h${hooks.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }

  start(): void {
    // A hook moved to another id shows nothing of the last one.
    this.publish();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.source?.close();
    this.source = null;
    if (this.retry) clearTimeout(this.retry);
    for (const batch of this.pending) batch.resolve(CLOSED);
    this.pending = [];
  }

  apply(ops: ClawdleOp[]): Promise<ClawdleApplyAnswer> {
    if (this.stopped) return Promise.resolve(CLOSED);
    const withIds = ops.map((op): ClawdleOp =>
      op.op === "add" && !op.object.id ? { ...op, object: { ...op.object, id: newObjectId() } } : op);
    return new Promise((resolve) => {
      this.seq += 1;
      this.pending.push({ tag: `${this.tagBase}-${this.seq}`, ops: withIds, seen: 0, endRev: null, sent: false, resolve });
      this.publish();
      void this.pump();
    });
  }

  /** The canvas's own id once the stream named it, so `current` moving on does not move our ops. */
  private url(suffix = ""): string {
    return `${CLAWDLE_API}/${encodeURIComponent(this.confirmed?.id ?? this.id)}${suffix}`;
  }

  private publish(): void {
    if (this.stopped) return;
    this.emit({ doc: this.view(), status: this.status, canUndo: this.serverUndo, canRedo: this.serverRedo, error: this.error });
  }

  /** The confirmed doc with this client's unconfirmed ops over it. */
  private view(): ClawdleDoc | null {
    let doc = this.confirmed;
    if (!doc) return null;
    for (const batch of this.pending) {
      for (const op of batch.ops.slice(batch.seen)) {
        if (op.op === "undo" || op.op === "redo") continue;
        const result = applyOps(doc, [op]);
        if (result.ok) doc = result.doc;
      }
    }
    return doc;
  }

  private connect(): void {
    if (this.stopped) return;
    if (typeof EventSource === "undefined") {
      // No streams here (a test, an old engine): one read, no live updates.
      this.resync();
      return;
    }
    const source = new EventSource(`${CLAWDLE_API}/${encodeURIComponent(this.id)}/events`);
    this.source = source;
    source.addEventListener("doc", (e) => this.onDoc(parse<DocFrame>((e as MessageEvent).data)));
    source.addEventListener("op", (e) => this.onOp(parse<OpFrame>((e as MessageEvent).data)));
    source.addEventListener("deleted", () => this.gone());
    source.onerror = () => {
      if (this.stopped || this.status === "missing" || this.source !== source) return;
      this.status = "reconnecting";
      this.publish();
      // A dropped connection is retried by the browser itself (its first
      // frame is a fresh doc); a refused one (401, 404) is closed for good.
      if (source.readyState === 2) {
        source.close();
        this.source = null;
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = null;
      void (async () => {
        // The resync read's deadline: a probe that stalls is tried again later, not waited on for good.
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), CLAWDLE_READ_MS);
        const res = await fetch(this.url(), { cache: "no-store", signal: deadline.signal }).catch(() => null);
        clearTimeout(timer);
        if (this.stopped) return;
        if (deadline.signal.aborted) return this.scheduleReconnect();
        if (res?.status === 404) return this.gone();
        this.connect();
      })();
    }, CLAWDLE_RECONNECT_MS);
  }

  private gone(): void {
    this.status = "missing";
    this.source?.close();
    this.source = null;
    for (const batch of this.pending) batch.resolve({ ok: false, error: "The canvas was deleted.", code: "not_found" });
    this.pending = [];
    this.publish();
  }

  private onDoc(frame: DocFrame | null): void {
    if (this.stopped || !frame?.doc || typeof frame.doc.rev !== "number") return;
    if (this.confirmed && this.confirmed.id !== frame.doc.id) {
      // `current` now names another canvas: our queued edits were for the old one.
      for (const batch of this.pending) batch.resolve({ ok: false, error: "Another canvas is open now.", code: "moved" });
      this.pending = [];
    }
    this.docs += 1;
    this.confirmed = frame.doc;
    if (typeof frame.canUndo === "boolean") this.serverUndo = frame.canUndo;
    if (typeof frame.canRedo === "boolean") this.serverRedo = frame.canRedo;
    this.status = "live";
    this.settle();
    this.resyncing = false;
    const buffered = this.buffered;
    this.buffered = [];
    for (const f of buffered) this.onOp(f, false);
    this.publish();
  }

  private onOp(frame: OpFrame | null, publish = true): void {
    if (this.stopped || !frame || typeof frame.rev !== "number") return;
    if (this.resyncing || !this.confirmed) {
      this.buffered.push(frame);
      return;
    }
    if (frame.rev <= this.confirmed.rev) return;
    if (frame.rev !== this.confirmed.rev + 1) {
      // A rev went missing: the copy cannot be trusted until it is read again.
      this.buffered.push(frame);
      this.resync();
      return;
    }
    const result = replayOps(this.confirmed, [frame.op]);
    if (!result.ok) {
      this.resync();
      return;
    }
    this.confirmed = result.doc;
    if (typeof frame.canUndo === "boolean") this.serverUndo = frame.canUndo;
    if (typeof frame.canRedo === "boolean") this.serverRedo = frame.canRedo;
    const own = frame.clientId ? this.pending.find((b) => b.tag === frame.clientId) : undefined;
    if (own) own.seen += 1;
    this.settle();
    this.heard({
      rev: frame.rev,
      op: frame.op,
      actor: typeof frame.actor === "string" ? frame.actor : null,
      own: !!own || (!!frame.clientId && frame.clientId.startsWith(`${this.tagBase}-`)),
    });
    if (publish) this.publish();
  }

  /** Drops the batches the confirmed doc already holds. */
  private settle(): void {
    const rev = this.confirmed?.rev ?? -1;
    this.pending = this.pending.filter((b) => !(b.seen >= b.ops.length || (b.endRev !== null && b.endRev <= rev)));
  }

  private resync(): void {
    if (this.resyncing || this.stopped) return;
    this.resyncing = true;
    const docs = this.docs;
    // A deadline for the read and its body: a stalled one would hold the
    // stream's frames back while the window still says live. Past it the read
    // counts as unreadable, below, and the stream starts over.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), CLAWDLE_READ_MS);
    void (async () => {
      const res = await fetch(this.url(), { cache: "no-store", signal: deadline.signal }).catch(() => null);
      // The stream brought a fresh doc meanwhile (a reconnect): this read is older than it.
      if (this.stopped || this.docs !== docs) return clearTimeout(timer);
      if (res?.status === 404) {
        clearTimeout(timer);
        this.resyncing = false;
        return this.gone();
      }
      const body = res?.ok ? await res.json().catch(() => null) as DocFrame | null : null;
      clearTimeout(timer);
      if (this.stopped || this.docs !== docs) return;
      const older = !!body?.doc && this.confirmed?.id === body.doc.id && body.doc.rev < this.confirmed.rev;
      if (!body?.doc || older) {
        // Unreadable for now: start the stream over, whose first frame is the doc.
        this.resyncing = false;
        this.buffered = [];
        this.status = "reconnecting";
        this.source?.close();
        this.source = null;
        this.publish();
        this.scheduleReconnect();
        return;
      }
      this.onDoc(body);
    })();
  }

  private async pump(): Promise<void> {
    if (this.sending || this.stopped) return;
    const batch = this.pending.find((b) => !b.sent);
    if (!batch) return;
    this.sending = true;
    batch.sent = true;
    let answer: ClawdleApplyAnswer;
    // One deadline for the request AND its body: a stalled answer must not hold every later edit behind it.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), CLAWDLE_WRITE_MS);
    try {
      const res = await fetch(this.url("/ops"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ops: batch.ops, clientId: batch.tag }),
        signal: deadline.signal,
      });
      const body = await res.json().catch(() => null) as Record<string, unknown> | null;
      if (deadline.signal.aborted) throw new Error("timed out");
      if (res.ok && body && typeof body.rev === "number") {
        answer = { ok: true, rev: body.rev, applied: Array.isArray(body.applied) ? body.applied as AppliedOp[] : [] };
        batch.endRev = body.rev;
        this.error = null;
        // No stream to bring the result (no EventSource here): read it, or an undo would never show.
        if (typeof EventSource === "undefined") this.resync();
      } else {
        answer = {
          ok: false,
          error: typeof body?.error === "string" ? body.error : "The change was refused.",
          code: typeof body?.code === "string" ? body.code : "refused",
        };
        this.error = { error: answer.error, code: answer.code };
        this.pending = this.pending.filter((b) => b !== batch);
      }
    } catch {
      // It may or may not have landed: drop the guess and read the truth.
      answer = { ok: false, error: "The canvas could not be reached.", code: "offline" };
      this.error = { error: answer.error, code: answer.code };
      this.pending = this.pending.filter((b) => b !== batch);
      this.resync();
    } finally {
      clearTimeout(timer);
    }
    this.sending = false;
    if (this.stopped) return batch.resolve(CLOSED);
    this.settle();
    batch.resolve(answer);
    this.publish();
    void this.pump();
  }
}

export function useClawdleCanvas(id: string = "current", opts: ClawdleCanvasOptions = {}): ClawdleCanvasState {
  const [snapshot, setSnapshot] = useState<ClawdleCanvasSnapshot>(INITIAL);
  const sync = useRef<CanvasSync | null>(null);
  const onOp = useRef(opts.onOp);
  useEffect(() => {
    onOp.current = opts.onOp;
  }, [opts.onOp]);

  useEffect(() => {
    const engine = new CanvasSync(id, setSnapshot, (e) => onOp.current?.(e));
    sync.current = engine;
    engine.start();
    return () => {
      engine.stop();
      if (sync.current === engine) sync.current = null;
    };
  }, [id]);

  const apply = useCallback((ops: ClawdleOp[]) => sync.current?.apply(ops) ?? Promise.resolve(CLOSED), []);
  const undo = useCallback(() => apply([{ op: "undo" }]), [apply]);
  const redo = useCallback(() => apply([{ op: "redo" }]), [apply]);

  return { ...snapshot, apply, undo, redo };
}
