'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button, Buttons, Pad, Section } from '@/components/kit';
import { HttpsLinksOnly, renderText } from '@/lib/chat-markdown';
import type { HermesSkillDetail } from '@/lib/hermes-skills';
import { useCopy } from './copy';

const COLLAPSE_ABOVE = 1500;

/**
 * Neutralise every link a SKILL.md could carry that isn't a plain https URL.
 *
 * chat-markdown's own href check accepts http/https/mailto AND resolves
 * RELATIVE hrefs against the current origin — so `[refs](references/x.md)` in a
 * skill would render as a link into the ClawBox UI itself. Skill text is
 * third-party content, so anything that isn't https becomes plain text plus the
 * literal target. Done here rather than in chat-markdown because the chat
 * renderer legitimately needs mailto:. The target goes in `<…>`: chat-markdown
 * links a code span that holds one address and nothing else, and a rejected
 * target must not come back as a link that way. Whatever still becomes a link
 * (an address in the text, a link label) is held to https by `HttpsLinksOnly`
 * around the rendered body.
 */
function hardenMarkdownLinks(markdown: string): string {
  // Code is matched first and returned as written: a link inside a code span
  // or a fenced block is text there, and rewriting it would cut the span.
  return markdown.replace(/```[\s\S]*?```|`[^`\n]+`|\[([^\]\n]+)\]\(([^)\n]+)\)/g, (match, text?: string, href?: string) => {
    if (text === undefined || href === undefined) return match;
    const target = href.trim();
    if (/^https:\/\//i.test(target)) return match;
    return `${text} (\`<${target.replace(/`/g, '')}>\`)`;
  });
}

/** Collapsed by default only for long documents — derived, never synced. */
function docsCollapsible(body: string): boolean {
  return body.length > COLLAPSE_ABOVE;
}

/**
 * The Documentation section while the phase-2 fetch is still running.
 *
 * Phase 2 shells out to `hermes skills inspect`, which takes 9.5-14.6 s on a
 * Hermes box (measured read-only, 2026-09-04); the CLI cost is paid once per
 * skill per store session, since `useSkillDetail` serves a reopen from its
 * 50-entry cache and only a remount of the store pays it again. For all of
 * that the section was five grey bars carrying `aria-hidden` with the only
 * words in an `sr-only` paragraph: a sighted owner had nothing on screen to
 * distinguish a slow fetch from a dead panel. Say what is being fetched, and
 * count the seconds so a long wait reads as progressing rather than stuck.
 *
 * Entirely `aria-hidden`, and deliberately: `role="status"` is implicitly
 * atomic, so a number ticking inside one makes a screen reader re-read the
 * whole line every second for the length of the fetch — the same trap
 * `ChatPopup`'s voice clock and `CodingAgentActivityPill` each had to close.
 * What IS announced is the persistently-mounted region in `SkillDetail`, whose
 * text changes at most twice per skill.
 *
 * The counter runs only in `docs`, the phase that shells out. Phase 1 never
 * spawns the CLI, and `useSkillDetail` reports `meta` for a frame on every
 * selection change, so counting there would put a stopwatch on a request that
 * is usually sub-second and is not what the label names.
 *
 * The counter is not a timeout and never fails the section: the fetch's own
 * outcome — body, or the `docs` failure note the panel already renders — is
 * what ends this.
 */
export function DocsPending({ fetching }: { fetching: boolean }) {
  const COPY = useCopy();
  const [elapsed, setElapsed] = useState(0);

  // No reset here, and none needed: the caller keys this component on the
  // identity the FETCH uses — `identifier || id` plus the list the pick came
  // from — and on whether the docs phase is running, so a new fetch is a new
  // mount and `elapsed` starts at 0 by construction. Resetting it in the
  // effect instead is a setState in an effect body, which cascades a render
  // and which `react-hooks/set-state-in-effect` refuses.
  useEffect(() => {
    if (!fetching) return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [fetching]);

  return (
    <Section title={COPY.sectionDocs}>
      <div aria-hidden="true">
        <Pad><p className="k-small">{fetching && elapsed >= 2 ? COPY.docsLoadingElapsed(elapsed) : COPY.docsLoading}</p></Pad>
        {[86, 74, 60].map((width) => <div key={width} className="k-ghost"><i style={{ width: `${width}%` }} /></div>)}
      </div>
    </Section>
  );
}

/** The skill's own pages. Long ones start short; what they cover is said first. */
export function Docs({ detail }: { detail: HermesSkillDetail }) {
  const COPY = useCopy();
  const body = detail.body || '';
  // Derived from the body with an explicit choice keyed to that body, so
  // another skill starts over without an effect that draws the page twice.
  const key = `${detail.id}:${body.length}`;
  const [asked, setAsked] = useState<{ key: string; open: boolean } | null>(null);
  const open = asked?.key === key ? asked.open : !docsCollapsible(body);
  const rendered = useMemo(() => renderText(hardenMarkdownLinks(body)), [body]);
  const headings = detail.headings && detail.headings.length > 2 ? detail.headings : null;
  return (
    <Section title={COPY.sectionDocs} about={detail.bodyTruncated ? COPY.docsPreview : undefined} action={headings && <span className="k-small">{COPY.docsSections(headings.length)}</span>}>
      <Pad>
        {/* An outline of what the text covers. It is a summary, not a jump
            list: the markdown renderer emits no heading ids, so offering
            anchors that don't work would be worse than this. */}
        {headings && !open && <p className="k-small" style={{ marginBottom: 10 }}>{COPY.docsOutline}: {headings.slice(0, 12).map((h) => h.text).join(' · ')}</p>}
        <div className="hs-doc k-art" data-short={open ? undefined : ''}><HttpsLinksOnly.Provider value>{rendered}</HttpsLinksOnly.Provider></div>
        {docsCollapsible(body) && <Buttons><Button small icon={open ? 'expand_less' : 'expand_more'} aria-expanded={open} onClick={() => setAsked({ key, open: !open })}>{open ? COPY.showLess : COPY.readMore}</Button></Buttons>}
      </Pad>
    </Section>
  );
}
