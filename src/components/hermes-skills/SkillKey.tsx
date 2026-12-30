'use client';

import { useEffect, useState } from 'react';
import { Button, ButtonLink, Buttons, Field, Pad } from '@/components/kit';
import { useCopy } from './copy';

/**
 * Write-only input for one API key a skill declares.
 *
 * WRITE-ONLY is the whole design. The route never returns a stored value, only
 * whether the variable is set, so this component asks that question once on
 * mount and otherwise holds the typed value in local state that is cleared the
 * moment it has been sent. There is no reveal affordance because there is
 * nothing to reveal it from.
 *
 * The key lands in ~/.hermes/.env, which is where Hermes reads environment
 * from — the same place `hermes config set TELEGRAM_BOT_TOKEN` puts the
 * Telegram token.
 */
export function SkillKey({ label, envVar, getUrl }: { label: string; envVar: string; getUrl?: string }) {
  const COPY = useCopy();
  const [value, setValue] = useState('');
  const [stored, setStored] = useState<boolean | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  useEffect(() => {
    let cancelled = false;
    fetch(`/setup-api/hermes/skills/secrets?keys=${encodeURIComponent(envVar)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled) setStored(d?.secrets?.[envVar] === true);
      })
      .catch(() => {
        if (!cancelled) setStored(null);
      });
    return () => {
      cancelled = true;
    };
  }, [envVar]);

  const save = async (next: string) => {
    setState('saving');
    try {
      const res = await fetch('/setup-api/hermes/skills/secrets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: envVar, value: next }),
      });
      if (!res.ok) throw new Error('save failed');
      setStored(next.length > 0);
      setValue('');
      setState(next ? 'saved' : 'idle');
    } catch {
      setState('error');
    }
  };

  return (
    <Pad testId={`skill-secret-${envVar}`}>
      <Field
        label={label}
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={COPY.secretPlaceholder}
        onChange={(e) => {
          setValue(e.target.value);
          if (state !== 'idle') setState('idle');
        }}
        onKeyDown={(e) => { if (e.key === 'Enter' && value && state !== 'saving') void save(value); }}
        error={state === 'error' ? COPY.secretFailed : undefined}
        help={state === 'saved' ? COPY.secretSaved : stored ? COPY.secretStored : COPY.secretHelp}
      />
      <Buttons>
        <Button onClick={() => void save(value)} disabled={!value} busy={state === 'saving'}>{state === 'saving' ? COPY.secretSaving : COPY.secretSave}</Button>
        {stored && <Button kind="quiet" tone="bad" icon="delete" onClick={() => void save('')} disabled={state === 'saving'}>{COPY.secretClear}</Button>}
        {getUrl && <ButtonLink kind="quiet" icon="open_in_new" href={getUrl}>{COPY.reqGetKey}</ButtonLink>}
      </Buttons>
    </Pad>
  );
}
