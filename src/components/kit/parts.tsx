"use client";

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** What a colour says, the same everywhere: good = works, warn = needs you, bad = danger, busy = working on it. */
export type Tone = "good" | "warn" | "bad" | "busy";

export function Icon({ name, spin }: { name: string; spin?: boolean }) {
  return <span className={`k-i material-symbols-rounded${spin ? " k-spin" : ""}`} aria-hidden="true">{spin ? "progress_activity" : name}</span>;
}

// ── Words ──

/** How the whole thing is. `none`: there is nothing yet, which is no trouble and no work either. */
export type HeroTone = Tone | "none";
/**
 * Beside a statement, only when it asks for a look: a small flat dot for "needs
 * you" and "failed", the usual sign of work for "busy". When all is well there
 * is nothing: the words say it. It stands after the words, so they always begin
 * at the page's edge, and never alone on a line.
 */
export function StateMark({ tone }: { tone?: HeroTone }) {
  if (tone !== "warn" && tone !== "bad" && tone !== "busy") return null;
  return <span className="k-mark" data-tone={tone} aria-hidden="true">{"\u00a0"}{tone === "busy" ? <Icon name="" spin /> : <i />}</span>;
}

/** The top of a page: its name, one line on what it is for, and at most one action. A page whose title is a state says it with `tone`. */
export function PageHeader({ title, tone, about, action, id, level = 2, children }: { title: string; tone?: HeroTone; about?: ReactNode; action?: ReactNode; id?: string; level?: 1 | 2; children?: ReactNode }) {
  const Title = level === 1 ? "h1" : "h2";
  return (
    <header className="k-head">
      <div>
        <Title id={id} className="k-title">{title}<StateMark tone={tone} /></Title>
        {about && <p className="k-about">{about}</p>}
        {children}
      </div>
      {action}
    </header>
  );
}

/** A heading over one plate. Rows go straight in; anything else goes into <Pad>. */
export function Section({ title, about, action, children, bare, id, testId, titleId }: { title?: ReactNode; about?: ReactNode; action?: ReactNode; children: ReactNode; /** No plate: the content brings its own. */ bare?: boolean; id?: string; testId?: string; titleId?: string }) {
  const own = useId();
  const name = titleId ?? own;
  return (
    <section id={id} data-testid={testId} aria-labelledby={title ? name : undefined}>
      {(title || action) && (
        <div className="k-sec-head">
          <div>
            {title && <h3 id={name} className="k-sec-title">{title}</h3>}
            {about && <p className="k-sec-about">{about}</p>}
          </div>
          {action}
        </div>
      )}
      {bare ? children : <div className="k-plate">{children}</div>}
    </section>
  );
}
export function Pad({ children, testId }: { children: ReactNode; testId?: string }) {
  return <div className="k-pad" data-testid={testId}>{children}</div>;
}

export interface RowProps {
  label: ReactNode;
  help?: ReactNode;
  /** What it is set to, in words. */
  value?: ReactNode;
  /** The control. `stack`: it needs room, so it goes under the label when the page is narrow. */
  children?: ReactNode;
  stack?: boolean;
  wrap?: boolean;
  icon?: string;
  /** A picture in place of the icon: a brand's own mark. */
  mark?: ReactNode;
  /** The whole row is the way to somewhere else. */
  onPress?: () => void;
  href?: string;
  testId?: string;
  labelId?: string;
  disabled?: boolean;
  pressRef?: (el: HTMLButtonElement | null) => void;
  data?: Record<`data-${string}`, string | undefined>;
}
export function Row({ label, help, value, children, stack, wrap, icon, mark, onPress, href, testId, labelId, disabled, pressRef, data }: RowProps) {
  const inside = (
    <>
      {mark ?? (icon && <Icon name={icon} />)}
      <span className="k-row-text">
        <span className="k-row-label" id={labelId}>{label}</span>
        {help && <span className="k-row-help">{help}</span>}
      </span>
      {(value !== undefined || children) && <span className="k-row-side">{value !== undefined && <span className="k-row-value">{value}</span>}{children}</span>}
    </>
  );
  if (href) return <a className="k-row" data-press="" href={href} target="_blank" rel="noopener noreferrer" data-testid={testId} style={{ color: "inherit", textDecoration: "none" }} {...data}>{inside}<span className="k-i material-symbols-rounded k-go" aria-hidden="true">open_in_new</span></a>;
  if (onPress) return <button type="button" className="k-row" data-press="" onClick={onPress} disabled={disabled} data-testid={testId} ref={pressRef} {...data}>{inside}<span className="k-i material-symbols-rounded k-go" aria-hidden="true">chevron_right</span></button>;
  return <div className="k-row" data-stack={stack ? "" : undefined} data-wrap={wrap ? "" : undefined} data-testid={testId} {...data}>{inside}</div>;
}

// ── Saying how it is ──

export function Status({ tone, children, testId, live }: { tone?: Tone; children: ReactNode; testId?: string; live?: boolean }) {
  return <span className="k-status" data-tone={tone} data-testid={testId} role={live ? "status" : undefined}><span>{children}</span></span>;
}
export function Tag({ tone, children }: { tone?: Exclude<Tone, "busy">; children: ReactNode }) {
  return <span className="k-tag" data-tone={tone}>{children}</span>;
}

const NOTE_ICON: Record<Exclude<Tone, "busy"> | "info", string> = { info: "info", good: "check_circle", warn: "error", bad: "warning" };
/** A message on the page: what happened, and the one thing to do about it. An error is read out at once. */
export function Note({ tone, title, children, action, icon, testId, live = true }: { tone?: Exclude<Tone, "busy">; title?: ReactNode; children?: ReactNode; action?: ReactNode; icon?: string; testId?: string; /** False for a note that was there when the page opened. */ live?: boolean }) {
  return (
    <div className="k-note" data-tone={tone} data-testid={testId} role={live ? (tone === "bad" ? "alert" : "status") : undefined} aria-live={live ? (tone === "bad" ? "assertive" : "polite") : undefined} aria-atomic={live || undefined}>
      <Icon name={icon ?? NOTE_ICON[tone ?? "info"]} />
      <div>
        {title && <p><strong>{title}</strong></p>}
        {children && (typeof children === "string" ? <p>{children}</p> : children)}
        {action && <div className="k-btns">{action}</div>}
      </div>
    </div>
  );
}
/** The answer to a save, from `{type, message}` as the hooks keep it. */
export function Verdict({ said }: { said: { type: "success" | "error" | "info"; message: ReactNode } | null | undefined }) {
  if (!said) return null;
  return <Note tone={said.type === "success" ? "good" : said.type === "error" ? "bad" : "warn"}>{said.message}</Note>;
}

/** How far. `null` is "no figure": an empty bar, or a moving one while work runs that cannot say how far it is. */
export function Bar({ percent, tone, color, label, said, moving }: { percent: number | null; tone?: Exclude<Tone, "busy">; /** Its own colour, where a figure has one. */ color?: string; label?: string; /** The figure in words, where a percentage is not it. */ said?: string; moving?: boolean }) {
  const at = Math.max(0, Math.min(100, percent ?? 0));
  return <div className="k-bar" data-tone={tone} data-moving={moving && percent === null ? "" : undefined} role={label ? "progressbar" : undefined} aria-label={label} aria-valuenow={label && percent !== null ? Math.round(at) : undefined} aria-valuetext={said} aria-valuemin={label ? 0 : undefined} aria-valuemax={label ? 100 : undefined}><i style={{ width: `${at}%`, ...(color ? { background: color } : {}) }} /></div>;
}

const TICKS = 41;
/** One figure on a dial. `percent` lights the ticks, `shown` is the number in the middle. */
export function Gauge({ name, percent, shown, unit, note, tone, testId }: { name: string; percent: number; shown: string; unit?: string; note?: ReactNode; tone?: "warn" | "bad"; testId?: string }) {
  const lit = Math.round((Math.max(0, Math.min(100, percent)) / 100) * TICKS);
  return (
    <div className="k-gauge" data-tone={tone} data-testid={testId}>
      <svg viewBox="0 0 132 108" aria-hidden="true">
        {Array.from({ length: TICKS }, (_, i) => {
          const a = ((-210 + (240 * i) / (TICKS - 1)) * Math.PI) / 180;
          const [x, y] = [Math.cos(a), Math.sin(a)];
          return <line key={i} x1={66 + x * 50} y1={64 + y * 50} x2={66 + x * 60} y2={64 + y * 60} data-on={i < lit ? "" : undefined} />;
        })}
      </svg>
      <span className="k-gauge-num">{shown}{unit && <small>{unit}</small>}</span>
      <span className="k-gauge-name">{name}</span>
      {note && <span className="k-small">{note}</span>}
    </div>
  );
}

// ── Nothing, waiting, no answer ──

/** Rows still on their way: the page keeps its shape. */
export function Loading({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div className="k-plate" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="k-ghost"><i style={{ width: `${34 - i * 5}%` }} /><i style={{ width: "16%", marginInlineStart: "auto" }} /></div>)}
    </div>
  );
}
/** Empty, offline, no answer, not allowed: one shape, a sentence, and the way out. */
export function State({ icon, title, children, action, testId, alert }: { icon: string; title: ReactNode; children?: ReactNode; action?: ReactNode; testId?: string; alert?: boolean }) {
  return (
    <div className="k-plate" data-testid={testId} role={alert ? "alert" : undefined}>
      <div className="k-state">
        <Icon name={icon} />
        <p className="k-say">{title}</p>
        {children && <p>{children}</p>}
        {action && <div className="k-btns">{action}</div>}
      </div>
    </div>
  );
}

// ── Things that open, steps, danger ──

/** What most people never need, one press away. What is inside is not mounted (and asks for nothing) while it is shut. */
export function Fold({ title, about, icon, children, keep, plain, bare, contentOnly, open: start = false, onToggle, testId, buttonTestId, panelId }: { title: string; about?: ReactNode; /** One of several on a plate, which draws the edges. */ plain?: boolean; /** What opens brings its own plates, so it stands under this one and not in it. */ bare?: boolean; icon?: string; children: ReactNode; /** Mounted all the time, only not drawn while shut: for work it must go on following. */ keep?: boolean; /** What is in it alone, with no head and no plate, and still mounted: it has the page to itself for now. */ contentOnly?: boolean; open?: boolean; onToggle?: (open: boolean) => void; testId?: string; buttonTestId?: string; panelId?: string }) {
  const [own, setOwn] = useState(start);
  const open = onToggle ? start : own;
  const auto = useId();
  const id = panelId ?? auto;
  // What is kept in a shut fold stays there for the browser's own search, and a match opens it. React writes `hidden` as on or off only.
  const under = useRef<HTMLDivElement>(null);
  const findable = Boolean(keep) && !open && !contentOnly;
  useLayoutEffect(() => {
    const el = under.current;
    if (!findable || !el) return;
    el.setAttribute("hidden", "until-found");
    const show = () => (onToggle ? onToggle(true) : setOwn(true));
    el.addEventListener("beforematch", show);
    return () => el.removeEventListener("beforematch", show);
  }, [findable, onToggle]);
  const body = (open || keep || contentOnly) && <div ref={under} id={id} className={contentOnly ? undefined : bare ? "k-fold-under" : "k-fold-body"} hidden={!open && !contentOnly}>{children}</div>;
  const plate = (
    <div className={contentOnly ? undefined : plain ? "k-fold" : "k-plate k-fold"} data-testid={testId}>
      {!contentOnly && (
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => (onToggle ? onToggle(!open) : setOwn(!open))} data-testid={buttonTestId}>
          {icon && <Icon name={icon} />}
          <span className="k-row-text"><span className="k-row-label">{title}</span>{about && <span className="k-row-help">{about}</span>}</span>
          <Icon name="expand_more" />
        </button>
      )}
      {!bare && body}
    </div>
  );
  return bare ? <div>{plate}{body}</div> : plate;
}
export function Steps({ children }: { children: ReactNode }) {
  return <ol className="k-steps">{children}</ol>;
}
/** Things that cannot be taken back, away from everything else. Say what will happen, then the button. */
export function DangerZone({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div className="k-sec-head"><h3 id={id} className="k-sec-title">{title}</h3></div>
      <div className="k-danger">{children}</div>
    </section>
  );
}
