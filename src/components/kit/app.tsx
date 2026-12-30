"use client";

import { useId, useRef, useState, type InputHTMLAttributes, type ReactNode, type RefObject } from "react";
import { useMobileBack } from "@/lib/mobile-back";
import { Button } from "./controls";
import Frame, { useNarrow, type NavGroup } from "./Frame";
import { Icon, StateMark, Status, type HeroTone, type Tone } from "./parts";

/**
 * What the apps beside Settings share (TASK-3907): the frame that opens on the
 * page and keeps the list one step behind it on a phone, the statement at the
 * top of an app, a strip of facts, and the bar of work whose end is not known.
 */

export interface AppFrameProps<P extends string> {
  /** The app's name: the document's title for a screen reader, the list's name, and what Back says on a phone. */
  label: string;
  groups: readonly NavGroup[];
  page: P;
  onPage: (page: P) => void;
  testId: string;
  search?: ReactNode;
  found?: ReactNode;
  children: ReactNode;
  /** The page needs the whole width: a map, a table, a canvas. */
  wide?: boolean;
  /** A page inside a page (one run, one app): what Back goes to instead of the list. */
  back?: { label: string; onBack: () => void; /** Which one: another starts at its top. */ id?: string } | null;
  frameRef?: RefObject<HTMLDivElement | null>;
  /** Told by the frame, for a page that draws itself differently when it is small. */
  narrowUnder?: number;
  /** Whether the list is asked for where only one of the two fits, for an app that also leaves it by itself. */
  atList?: readonly [boolean, (atList: boolean) => void];
}

/** Sidebar and page. On a phone the app opens on its page: how things are comes before what else there is. */
export function AppFrame<P extends string>({ label, groups, page, onPage, testId, search, found, children, wide, back, frameRef, narrowUnder, atList: listAsked }: AppFrameProps<P>) {
  const own = useRef<HTMLDivElement>(null);
  const box = frameRef ?? own;
  const narrow = useNarrow(box, narrowUnder);
  const ownList = useState(false);
  const [atList, setAtList] = listAsked ?? ownList;
  const one = groups.reduce((sum, group) => sum + group.items.length, 0) < 2;
  const listed = narrow && atList && !one;
  useMobileBack(narrow && (!!back || (!atList && !one && page !== groups[0]?.items[0]?.id)), () => (back ? back.onBack() : onPage(groups[0].items[0].id as P)));
  const title = useId();
  return (
    <div className="k-app" data-wide={wide ? "" : undefined} data-one={one ? "" : undefined} data-deep={back ? "" : undefined}>
      <Frame
        frameRef={box} label={label} groups={groups} current={page} narrow={narrow} showList={listed} testId={testId} pageKey={back ? `${page}/${back.id ?? "in"}` : page} titleId={title}
        search={search ?? <strong className="k-app-name" aria-hidden="true">{label}</strong>} found={found}
        onPick={(id) => { setAtList(false); onPage(id as P); }}
        onBack={() => (back ? back.onBack() : setAtList(true))} backLabel={back?.label ?? label}
      >
        {/* One name for the app in every one of its pages; the page's own title is the h2 under it. */}
        <h1 className="k-sr" id={title}>{label}</h1>
        {back && !narrow && <button type="button" className="k-back k-back-in" onClick={back.onBack} data-testid={`${testId}-back`}><Icon name="chevron_left" />{back.label}</button>}
        {children}
      </Frame>
    </div>
  );
}

/** An app of one page: no list beside it. */
export function OnePage({ label, children, wide, testId, frameRef }: { label: string; children: ReactNode; wide?: boolean; testId?: string; frameRef?: RefObject<HTMLDivElement | null> }) {
  const id = useId();
  return (
    <div className="k-app" data-wide={wide ? "" : undefined}>
      <div className="k k-frame" data-testid={testId} ref={frameRef}>
        <div className="k-main"><section className="k-page" aria-labelledby={id}><h1 className="k-sr" id={id}>{label}</h1>{children}</section></div>
      </div>
    </div>
  );
}

/** What the page is searched with. The cross empties it and keeps the cursor in it. */
export function SearchBox({ value, onChange, label, clear, busy, testId, inputRef, ...rest }: { value: string; onChange: (value: string) => void; label: string; /** What the cross is called. */ clear: string; /** What is said while it looks. */ busy?: string | null; testId?: string; inputRef?: RefObject<HTMLInputElement | null> } & Pick<InputHTMLAttributes<HTMLInputElement>, "onKeyDown" | "autoFocus" | "placeholder">) {
  const own = useRef<HTMLInputElement>(null);
  const input = inputRef ?? own;
  return (
    <div className="k-search">
      <div className="k-box">
        {busy ? <span role="status" aria-label={busy} className="k-search-busy"><Icon name="" spin /></span> : <Icon name="search" />}
        <input ref={input} type="search" className="k-input" placeholder={label} aria-label={label} autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId} {...rest} />
        {value && <Button kind="quiet" small only icon="close" aria-label={clear} onClick={() => { onChange(""); input.current?.focus(); }} />}
      </div>
    </div>
  );
}

/** The state of the whole thing in one sentence, and what to do about it. */
export function Hero({ tone, title, children, actions, testId, saysId }: { tone: HeroTone; title: ReactNode; children?: ReactNode; actions?: ReactNode; testId?: string; saysId?: string }) {
  return (
    <div className="k-hero" role="status" data-tone={tone} data-testid={testId}>
      <h2 className="k-title" id={saysId}>{title}<StateMark tone={tone} /></h2>
      {children && <div className="k-about">{children}</div>}
      {actions && <div className="k-btns">{actions}</div>}
    </div>
  );
}

export interface Fact { id: string; name: ReactNode; says: ReactNode; tone?: Tone; /** Where it leads, when it leads somewhere. */ onPress?: () => void }
/** Two to six things that are so. */
export function Facts({ facts, testId }: { facts: readonly Fact[]; testId?: string }) {
  return (
    <ul className="k-plate k-told" data-n={facts.length} data-testid={testId}>
      {facts.map((fact) => {
        const inside = <><span className="k-small">{fact.name}</span><span className="k-told-says">{fact.tone ? <Status tone={fact.tone}>{fact.says}</Status> : fact.says}</span></>;
        return <li key={fact.id}>{fact.onPress ? <button type="button" onClick={fact.onPress} data-testid={testId && `${testId}-${fact.id}`}>{inside}</button> : <div data-testid={testId && `${testId}-${fact.id}`}>{inside}</div>}</li>;
      })}
    </ul>
  );
}

/** Work that says how far it is, or only that it goes on (`percent` left out). */
export function Working({ percent, label, tone }: { percent?: number | null; label: string; tone?: "good" | "warn" }) {
  const known = typeof percent === "number";
  const at = known ? Math.max(0, Math.min(100, percent)) : 0;
  return (
    <div className="k-bar" data-tone={tone} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={known ? 100 : undefined} aria-valuenow={known ? Math.round(at) : undefined}>
      {known ? <i style={{ width: `${at}%` }} /> : (
        <div className="indeterminate-bar" style={{ ["--indeterminate-duration" as string]: "1.6s" }}>
          <div className="k-bar-piece" />
          <div className="indeterminate-bar-tail k-bar-piece" />
        </div>
      )}
    </div>
  );
}
