"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Note, Pad, Row, Section, Switch } from "@/components/kit";

type Translate = (key: string, params?: Record<string, string | number>) => string;

const ROUTE = "/setup-api/settings/contact-tools";

interface Contact { channel: string; id: string; name?: string; tools: "off" | "on" | "custom" | "owner" }

/**
 * Under the people a chat app lets in: may the assistant use commands and files
 * for this one (TASK-4226, docs/agents/contacts.md). Nothing while there is
 * nobody but the owner. `people` changes when the list above does; `names`, by
 * id, are the ones only the page knows.
 */
export default function ContactTools({ t, channel, people, names = {} }: { t: Translate; channel: "telegram" | "discord" | "whatsapp"; people: string; names?: Record<string, string> }) {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [failed, setFailed] = useState<"unread" | "unsaved" | null>(null);
  const [saving, setSaving] = useState("");
  /** A change was saved and the list after it is not read yet: the switches show the one before. */
  const [stale, setStale] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** Goes up when a change is sent and when it is answered: a list asked for before that may be older than the change. */
  const changes = useRef(0);

  useEffect(() => {
    let current = true;
    const before = changes.current;
    void (async () => {
      const res = await fetch(ROUTE, { cache: "no-store" }).catch(() => null);
      // Somebody who is not the owner has nothing to decide here.
      if (!current || res?.status === 401 || res?.status === 403) return;
      const body = res?.ok ? await res.json().catch(() => null) as { contacts?: Contact[] } | null : null;
      if (!current) return;
      if (changes.current !== before) { setAttempt((n) => n + 1); return; }
      if (Array.isArray(body?.contacts)) { setContacts(body.contacts); setStale(false); setFailed((was) => (was === "unsaved" ? was : null)); } else setFailed("unread");
    })();
    return () => { current = false; };
  }, [people, attempt]);

  const allow = async ({ id }: Contact, allowed: boolean) => {
    setSaving(id);
    setFailed(null);
    changes.current += 1;
    const res = await fetch(ROUTE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channel, id, allowed }) }).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) as { contacts?: Contact[] } | null : null;
    changes.current += 1;
    if (Array.isArray(body?.contacts)) setContacts(body.contacts); else if (res?.ok) { setStale(true); setAttempt((n) => n + 1); } else setFailed("unsaved");
    setSaving("");
  };

  const here = contacts.filter((one) => one.channel === channel);
  if (failed !== "unread" && here.every((one) => one.tools === "owner")) return null;
  return (
    <Section title={t("set.contactTools.title")} about={t("set.contactTools.about")} testId="contact-tools">
      {here.map((one) => {
        const known = one.name || names[one.id];
        const name = known || (channel === "whatsapp" ? `+${one.id}` : one.id);
        return (
          <Row key={one.id} icon="person" label={name} help={one.tools === "owner" ? t("set.contactTools.owner") : one.tools === "custom" ? t("set.contactTools.custom") : known ? one.id : undefined}>
            {(one.tools === "on" || one.tools === "off") && <Switch on={one.tools === "on"} label={t("set.contactTools.switch", { name })} busy={saving === one.id} disabled={saving !== "" || stale} onChange={(on) => void allow(one, on)} />}
          </Row>
        );
      })}
      {failed && (
        <Pad>
          <Note tone="bad" testId="contact-tools-failed" action={failed === "unread" ? <Button small icon="refresh" onClick={() => setAttempt((n) => n + 1)}>{t("set.tryAgain")}</Button> : undefined}>{t(`set.contactTools.${failed}`)}</Note>
        </Pad>
      )}
    </Section>
  );
}
