"use client";

import { useEffect, useId, useRef, useState, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref, type SelectHTMLAttributes } from "react";
import { copyToClipboard } from "@/lib/clipboard";
import { Icon } from "./parts";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** main = the one orange action of the page. key = the usual. quiet = beside another. danger = cannot be taken back. */
  kind?: "main" | "key" | "quiet" | "danger";
  icon?: string;
  busy?: boolean;
  small?: boolean;
  tone?: "bad";
  ref?: Ref<HTMLButtonElement>;
  /** Only the icon is drawn; then `aria-label` names it. */
  only?: boolean;
  testId?: string;
}
export function Button({ kind = "key", icon, busy, small, tone, only, testId, children, disabled, ...rest }: ButtonProps) {
  return (
    <button type="button" {...rest} className="k-btn" data-kind={kind} data-small={small ? "" : undefined} data-only={only ? "" : undefined} data-tone={tone} data-testid={testId} disabled={disabled || busy} aria-busy={busy || undefined}>
      {(icon || busy) && <Icon name={icon ?? ""} spin={busy} />}
      {children}
    </button>
  );
}
export function ButtonLink({ kind = "key", icon, small, testId, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & Pick<ButtonProps, "kind" | "icon" | "small" | "testId"> & { ref?: Ref<HTMLAnchorElement> }) {
  return <a target="_blank" rel="noopener noreferrer" {...rest} className="k-btn" data-kind={kind} data-small={small ? "" : undefined} data-testid={testId}>{icon && <Icon name={icon} />}{children}</a>;
}
export function Buttons({ children }: { children: ReactNode }) {
  return <div className="k-btns">{children}</div>;
}

/** On or off, at once. `label` is what it switches; the row beside it shows the same words. */
export function Switch({ on, onChange, label, busy, disabled, testId, describedBy }: { on: boolean; onChange: (on: boolean) => void; label: string; busy?: boolean; disabled?: boolean; testId?: string; describedBy?: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} aria-busy={busy || undefined} aria-describedby={describedBy} disabled={disabled || busy} onClick={() => onChange(!on)} className="k-switch" data-testid={testId} />;
}

interface FieldShell { label?: ReactNode; help?: ReactNode; error?: ReactNode; /** The name is said but not drawn: the row beside it draws it. */ quiet?: boolean }
export interface FieldProps extends FieldShell, Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  tail?: ReactNode;
  testId?: string;
  ref?: Ref<HTMLInputElement>;
}
export function Field({ label, help, error, quiet, tail, testId, id, ...input }: FieldProps) {
  const auto = useId();
  const own = id ?? auto;
  return (
    <div className="k-field">
      {label && <label htmlFor={own} className={quiet ? "k-sr" : "k-field-label"}>{label}</label>}
      <div className="k-box" data-bad={error ? "" : undefined}>
        <input {...input} id={own} data-testid={testId} aria-invalid={error ? true : undefined} aria-describedby={help || error ? `${own}-help` : undefined} />
        {tail && <span className="k-box-tail">{tail}</span>}
      </div>
      {(error || help) && <span id={`${own}-help`} className="k-help" data-bad={error ? "" : undefined} role={error ? "alert" : undefined}>{error || help}</span>}
    </div>
  );
}
/** A password, a token, a key: dots until the eye is pressed. */
export function SecretField({ show, hide, label, help, error, quiet, testId, id, ...input }: Omit<FieldProps, "tail" | "type"> & { /** What the eye is called, both ways. */ show: string; hide: string }) {
  const [seen, setSeen] = useState(false);
  const auto = useId();
  const own = id ?? auto;
  return (
    <div className="k-field">
      {label && <label htmlFor={own} className={quiet ? "k-sr" : "k-field-label"}>{label}</label>}
      <div className="k-box" data-bad={error ? "" : undefined}>
        <input spellCheck={false} autoComplete="off" {...input} id={own} type={seen ? "text" : "password"} data-testid={testId} aria-invalid={error ? true : undefined} aria-describedby={help || error ? `${own}-help` : undefined} />
        <button type="button" className="k-btn" data-kind="quiet" data-only="" data-small="" aria-label={seen ? hide : show} onClick={() => setSeen(!seen)}><Icon name={seen ? "visibility_off" : "visibility"} /></button>
      </div>
      {(error || help) && <span id={`${own}-help`} className="k-help" data-bad={error ? "" : undefined} role={error ? "alert" : undefined}>{error || help}</span>}
    </div>
  );
}
export function Select({ testId, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement> & { testId?: string }) {
  return <select {...rest} className="k-select" data-testid={testId}>{children}</select>;
}
export function Slider({ min, max, value, testId, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, "min" | "max" | "value"> & { min: number; max: number; value: number; testId?: string }) {
  return <input {...rest} type="range" min={min} max={max} value={value} className="k-range" data-testid={testId} style={{ "--k-at": `${((value - min) / (max - min)) * 100}%` } as CSSProperties} />;
}

export interface Option<T extends string> { id: T; label: string; help?: ReactNode; icon?: string; disabled?: boolean; testId?: string }
/** One of two or three, side by side. */
export function Segments<T extends string>({ label, options, value, onPick, disabled }: { label: string; options: readonly Option<T>[]; value: T | null | undefined; onPick: (id: T) => void; disabled?: boolean }) {
  return (
    <div className="k-seg" role="group" aria-label={label}>
      {options.map((one) => <button key={one.id} type="button" aria-pressed={one.id === value} disabled={disabled || one.disabled} onClick={() => onPick(one.id)} data-testid={one.testId}>{one.label}</button>)}
    </div>
  );
}
/** One of several that need a word each. */
export function Choices<T extends string>({ label, name, options, value, onPick, disabled }: { label: string; name: string; options: readonly Option<T>[]; value: T | null | undefined; onPick: (id: T) => void; disabled?: boolean }) {
  const base = useId();
  return (
    <div role="radiogroup" aria-label={label}>
      {options.map((one) => (
        <label key={one.id} className="k-pick" data-off={disabled || one.disabled ? "" : undefined}>
          {/* Two windows can show the same question: each is a group of its own. */}
          <input type="radio" name={`${name}-${base}`} value={one.id} checked={one.id === value} disabled={disabled || one.disabled} onChange={() => onPick(one.id)} data-testid={one.testId} aria-labelledby={`${base}-${one.id}`} aria-describedby={one.help ? `${base}-${one.id}-help` : undefined} />
          <span className="k-row-text"><span id={`${base}-${one.id}`} className="k-row-label">{one.label}</span>{one.help && <span id={`${base}-${one.id}-help`} className="k-row-help">{one.help}</span>}</span>
        </label>
      ))}
    </div>
  );
}
export function Check({ on, onChange, label, help, disabled, testId }: { on: boolean; onChange: (on: boolean) => void; label: ReactNode; help?: ReactNode; disabled?: boolean; testId?: string }) {
  const base = useId();
  return (
    <label className="k-pick" data-off={disabled ? "" : undefined}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} data-testid={testId} aria-labelledby={base} aria-describedby={help ? `${base}-help` : undefined} />
      <span className="k-row-text"><span id={base} className="k-row-label">{label}</span>{help && <span id={`${base}-help`} className="k-row-help">{help}</span>}</span>
    </label>
  );
}

/** Pages inside a page: arrow keys, Home and End, one tab stop. The panel takes `tabPanel(id)`. */
export function Tabs<T extends string>({ label, tabs, value, onPick, base, testId }: { label: string; tabs: readonly { id: T; label: string; testId?: string }[]; value: T | null; onPick: (id: T) => void; base: string; testId?: string }) {
  const go = (e: KeyboardEvent) => {
    const at = tabs.findIndex((tab) => tab.id === value);
    const last = tabs.length - 1;
    const to = e.key === "ArrowRight" ? (at + 1) % tabs.length : e.key === "ArrowLeft" ? (at + last) % tabs.length : e.key === "Home" ? 0 : e.key === "End" ? last : -1;
    if (to < 0) return;
    e.preventDefault();
    onPick(tabs[to].id);
    document.getElementById(`${base}-tab-${tabs[to].id}`)?.focus();
  };
  return (
    <div className="k-seg" role="tablist" aria-label={label} onKeyDown={go} data-testid={testId}>
      {tabs.map((tab) => <button key={tab.id} type="button" role="tab" id={`${base}-tab-${tab.id}`} aria-selected={tab.id === value} aria-controls={tab.id === value ? `${base}-panel-${tab.id}` : undefined} tabIndex={tab.id === value ? 0 : -1} onClick={() => onPick(tab.id)} data-testid={tab.testId}>{tab.label}</button>)}
    </div>
  );
}
export const tabPanel = (base: string, id: string) => ({ role: "tabpanel", id: `${base}-panel-${id}`, "aria-labelledby": `${base}-tab-${id}` }) as const;

/** Closes what floats: a press beside it, or Escape, which stops here and does not close the window behind. */
function useAway(open: boolean, close: (refocus: boolean) => void) {
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef(close);
  useEffect(() => { latest.current = close; });
  useEffect(() => {
    if (!open) return;
    const press = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) latest.current(false); };
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); latest.current(true); } };
    document.addEventListener("mousedown", press);
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("mousedown", press); document.removeEventListener("keydown", key, true); };
  }, [open]);
  return box;
}

/** A long list to choose one from, with something to see on each row (a flag, a picture). */
export function Picker<T extends string>({ id, labelId, options, value, onPick, startOpen }: { /** Somebody came here for exactly this: the list is open already. */ startOpen?: boolean; id: string; labelId: string; options: readonly { id: T; label: string; mark?: ReactNode }[]; value: T; onPick: (id: T) => void }) {
  const [active, setActive] = useState(() => (startOpen ? Math.max(0, options.findIndex((one) => one.id === value)) : -1));
  const open = active >= 0;
  const chosen = options.find((one) => one.id === value) ?? options[0];
  const close = (refocus: boolean) => { setActive(-1); if (refocus) document.getElementById(id)?.focus(); };
  const box = useAway(open, close);
  const start = (last?: boolean) => setActive(last ? options.length - 1 : Math.max(0, options.findIndex((one) => one.id === value)));
  const pick = (one: T) => { onPick(one); close(true); };
  // Focus follows the active row: the arrows move it, one tab stop for the whole list.
  useEffect(() => {
    if (active < 0) return;
    const row = box.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[active];
    row?.focus();
    row?.scrollIntoView?.({ block: "nearest" });
  }, [active, box]);
  const keys = (e: KeyboardEvent) => {
    const last = options.length - 1;
    const to = e.key === "ArrowDown" ? (active >= last ? 0 : active + 1) : e.key === "ArrowUp" ? (active <= 0 ? last : active - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : -1;
    if (to >= 0) { e.preventDefault(); setActive(to); return; }
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (options[active]) pick(options[active].id); }
    if (e.key === "Tab") close(true);
  };
  return (
    <div style={{ position: "relative", minWidth: 0 }} ref={box}>
      <button type="button" id={id} className="k-select" style={{ display: "flex", alignItems: "center", gap: 9, textAlign: "start" }} aria-labelledby={`${labelId} ${id}`} aria-haspopup="listbox" aria-expanded={open}
        onClick={() => (open ? close(false) : start())} onKeyDown={(e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); start(e.key === "ArrowUp"); } }}>
        {chosen.mark && <span aria-hidden="true">{chosen.mark}</span>}<span>{chosen.label}</span>
      </button>
      {open && (
        <div role="listbox" aria-labelledby={labelId} className="k-pop" style={{ insetInlineEnd: 0, marginTop: 6, width: "100%" }} onKeyDown={keys}>
          {options.map((one, i) => (
            <button key={one.id} type="button" role="option" aria-selected={one.id === value} tabIndex={i === active ? 0 : -1} onClick={() => pick(one.id)}>
              {one.mark && <span aria-hidden="true">{one.mark}</span>}<span style={{ flex: 1 }}>{one.label}</span>{one.id === value && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface MenuItem { id: string; label: string; /** Why it is off, or what it does. */ note?: string; icon?: string; tone?: "bad"; disabled?: boolean; testId?: string; onPick: () => void }
/** What can be done with one row, behind three dots. */
export function Menu({ label, items, testId, disabled, busy }: { label: string; items: readonly MenuItem[]; testId?: string; disabled?: boolean; /** Off for as long as something runs, but it keeps the focus it has. */ busy?: boolean }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = (refocus: boolean) => { setOpen(false); if (refocus) trigger.current?.focus(); };
  const box = useAway(open, close);
  useEffect(() => { if (open) box.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus(); }, [open, box]);
  const keys = (e: KeyboardEvent) => {
    const rows = [...(box.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === "ArrowDown" ? (at + 1) % rows.length : e.key === "ArrowUp" ? (at + rows.length - 1) % rows.length : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : -1;
    if (to >= 0) { e.preventDefault(); rows[to]?.focus(); }
    if (e.key === "Tab") close(false);
  };
  return (
    <div style={{ position: "relative" }} ref={box}>
      <button ref={trigger} type="button" className="k-btn" data-kind="quiet" data-only="" data-small="" aria-label={label} aria-haspopup="menu" aria-expanded={open} disabled={disabled} aria-disabled={busy || undefined} onClick={() => { if (!busy) setOpen(!open); }} data-testid={testId}><Icon name="more_horiz" /></button>
      {open && (
        <div role="menu" aria-label={label} className="k-pop" style={{ insetInlineEnd: 0, marginTop: 4 }} onKeyDown={keys}>
          {items.map((item) => <button key={item.id} type="button" role="menuitem" tabIndex={-1} data-tone={item.tone} disabled={item.disabled} data-testid={item.testId} onClick={() => { close(true); item.onPick(); }}>{item.icon && <Icon name={item.icon} />}{item.note ? <span>{item.label}<span className="k-pop-note">{item.note}</span></span> : item.label}</button>)}
        </div>
      )}
    </div>
  );
}

/** Copies, and says so for a moment. */
export function CopyButton({ text, label, done, said, small = true }: { text: string; label: string; done: string; /** Read out when it worked. */ said?: string; small?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <>
      <Button small={small} icon={copied ? "check" : "content_copy"} onClick={async () => { if (await copyToClipboard(text)) { setCopied(true); if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1500); } }}>{copied ? done : label}</Button>
      <span className="k-sr" aria-live="polite">{copied ? said ?? done : ""}</span>
    </>
  );
}
