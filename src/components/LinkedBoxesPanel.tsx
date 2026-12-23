"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Buttons, CopyButton, Field, Fold, Loading, Menu, Note, Pad, Row, Section, Tag } from "./kit";
import { useT } from "@/lib/i18n";
import { LINKED_BOXES_CHANGED_EVENT, LINKED_BOXES_URL } from "@/lib/box-switcher";
import {
  MAX_BOX_NAME_LENGTH,
  MAX_BOX_URL_LENGTH,
  MAX_LINKED_BOXES,
  boxOrigin,
  isLoopbackHost,
  normalizeBoxName,
  normalizeBoxUrl,
  parseLinkedBoxesRead,
  type LinkedBox,
} from "@/lib/linked-boxes-shape";

/**
 * Settings → Linked ClawBoxes (TASK-2519): the owner's other boxes, in the
 * order Ctrl+Shift+2 … Ctrl+Shift+9 switch to them. Slot 1 is this box and
 * cannot move. Every add, remove and move saves the whole list at once
 * (`PUT /setup-api/linked-boxes`) and tells the desktop's switcher — and, in
 * the kiosk Chrome, the extension — to read it again.
 *
 * No other source knows the owner's other boxes (the portal heartbeat names
 * only this box's own address), so a box is added by hand; what this panel
 * can offer is THIS box's own addresses, to add on the others so the
 * shortcut leads back here.
 */

type ErrorKey =
  | "invalidName"
  | "invalidUrl"
  | "duplicate"
  | "self"
  | "tooMany"
  | "loadFailed"
  | "saveFailed";

const CODE_KEYS: Record<string, ErrorKey> = {
  invalid_name: "invalidName",
  invalid_url: "invalidUrl",
  duplicate: "duplicate",
  too_many: "tooMany",
  self: "self",
};

interface ListState {
  selfName: string;
  boxes: LinkedBox[];
}

function shortcutLabel(slot: number): string {
  return `Ctrl+Shift+${slot}`;
}

/** This box's own addresses, as another box would reach it. */
function useOwnAddresses(): string[] {
  const [addresses, setAddresses] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    const port = window.location.protocol === "http:" && window.location.port ? `:${window.location.port}` : "";
    const found: string[] = [];
    const add = (url: string | null) => {
      if (url && !found.includes(url)) found.push(url);
    };
    void Promise.all([
      fetch("/setup-api/tunnel/status", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch("/setup-api/system/hostname", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([tunnel, host]: [{ mode?: unknown; hostname?: unknown } | null, { fqdn?: unknown; ipv4?: unknown } | null]) => {
      if (!live) return;
      // The named tunnel's address is this box's for good; a quick tunnel's
      // changes with every start, so it is never offered.
      if (tunnel?.mode === "named" && typeof tunnel.hostname === "string") add(normalizeBoxUrl(`https://${tunnel.hostname}`));
      if (typeof host?.fqdn === "string") add(normalizeBoxUrl(`http://${host.fqdn}${port}`));
      if (typeof host?.ipv4 === "string") add(normalizeBoxUrl(`http://${host.ipv4}${port}`));
      setAddresses(found);
    });
    return () => {
      live = false;
    };
  }, []);
  return addresses;
}

export default function LinkedBoxesPanel() {
  const { t } = useT();
  const [list, setList] = useState<ListState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ErrorKey | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const ownAddresses = useOwnAddresses();
  const hereOrigin = typeof window !== "undefined" ? window.location.origin : "";

  // Every read and every save takes the next number; a read's answer is drawn
  // only while its number is still the newest, so a read that was on its way
  // when a save (or a newer read) started can never put an older list back.
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const res = await fetch(LINKED_BOXES_URL, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { self?: { name?: unknown }; boxes?: unknown };
      if (mine !== generation.current) return;
      setList({ selfName: normalizeBoxName(body?.self?.name) ?? "ClawBox", boxes: parseLinkedBoxesRead(body?.boxes) });
    } catch {
      if (mine === generation.current) setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async (next: LinkedBox[]): Promise<boolean> => {
    if (!list) return false;
    const before = list;
    // A read on its way is older than this save…
    generation.current += 1;
    setSaving(true);
    setError(null);
    setList({ ...list, boxes: next });
    try {
      const res = await fetch(LINKED_BOXES_URL, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ boxes: next }),
      });
      const body = (await res.json().catch(() => null)) as { code?: unknown; boxes?: unknown; self?: { name?: unknown } } | null;
      // …and again once it has landed: a read that started while it was on
      // its way may have read the list from before it.
      generation.current += 1;
      if (!res.ok) {
        setList(before);
        setError((typeof body?.code === "string" && CODE_KEYS[body.code]) || "saveFailed");
        return false;
      }
      if (Array.isArray(body?.boxes)) {
        setList({ selfName: normalizeBoxName(body?.self?.name) ?? before.selfName, boxes: parseLinkedBoxesRead(body?.boxes) });
      } else {
        // Saved, but the answer could not be read: keep what was sent and
        // ask the box for its list rather than draw (and later save) none —
        // awaited, so no edit starts (and no later save lands) before the
        // box's list is on screen.
        await load();
      }
      window.dispatchEvent(new Event(LINKED_BOXES_CHANGED_EVENT));
      return true;
    } catch {
      setList(before);
      setError("saveFailed");
      return false;
    } finally {
      setSaving(false);
    }
  }, [list, load]);

  const ownOrigins = useMemo(() => {
    const set = new Set<string>();
    if (hereOrigin) set.add(hereOrigin);
    for (const a of ownAddresses) {
      const o = boxOrigin(a);
      if (o) set.add(o);
    }
    return set;
  }, [hereOrigin, ownAddresses]);

  const boxes = list?.boxes ?? [];
  const full = boxes.length >= MAX_LINKED_BOXES;

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!list || saving) return;
    const cleanName = normalizeBoxName(name);
    if (!cleanName) return setError("invalidName");
    const cleanUrl = normalizeBoxUrl(url);
    if (!cleanUrl) return setError("invalidUrl");
    const origin = boxOrigin(cleanUrl);
    if ((origin && ownOrigins.has(origin)) || isLoopbackHost(new URL(cleanUrl).hostname)) return setError("self");
    if (boxes.some((b) => boxOrigin(b.url) === origin)) return setError("duplicate");
    if (full) return setError("tooMany");
    if (await save([...boxes, { name: cleanName, url: cleanUrl }])) {
      setName("");
      setUrl("");
    }
  };

  const move = (index: number, by: -1 | 1) => {
    const to = index + by;
    if (to < 0 || to >= boxes.length) return;
    const next = [...boxes];
    [next[index], next[to]] = [next[to], next[index]];
    void save(next);
  };

  const remove = (index: number) => {
    void save(boxes.filter((_, i) => i !== index));
  };

  /** One box: its number in the switcher, its name, its address, and the keys that jump to it. */
  const row = (slot: number, name: string, address: string, more: ReactNode) => (
    <li key={address || slot} className="set-box" data-testid={`linked-boxes-row-${slot}`}>
      <span className="set-order-at" data-on={slot === 1 ? "" : undefined} aria-hidden="true">{slot}</span>
      <div>
        <span className="k-row-label">{name}</span>
        <span className="k-row-help">{address}</span>
      </div>
      <kbd className="set-keys">{shortcutLabel(slot)}</kbd>
      {more}
    </li>
  );

  return (
    <div className="set-stack" data-testid="linked-boxes-panel">
      {loadFailed && <Note tone="bad" action={<Button small disabled={saving} onClick={() => { setLoadFailed(false); void load(); }} testId="linked-boxes-retry">{t("settings.linkedBoxes.retry")}</Button>}>{t("settings.linkedBoxes.error.loadFailed")}</Note>}
      {!list && !loadFailed && <Loading label={t("settings.linkedBoxes.loading")} rows={2} />}

      {list && (
        <Section testId="linked-boxes-list" title={t("set.linkedBoxes.list")}>
          <ol className="set-rows">
            {row(1, list.selfName, hereOrigin ? `${hereOrigin}/` : "", <Tag>{t("settings.linkedBoxes.thisBox")}</Tag>)}
            {boxes.map((box, i) => {
              const slot = i + 2;
              return row(slot, box.name, box.url, (
                <Menu label={t("set.moreFor", { name: box.name })} disabled={saving} testId={`linked-boxes-menu-${slot}`} items={[
                  ...(i > 0 ? [{ id: "up", icon: "arrow_upward", label: t("settings.linkedBoxes.moveUp", { name: box.name }), testId: `linked-boxes-up-${slot}`, onPick: () => move(i, -1) }] : []),
                  ...(i < boxes.length - 1 ? [{ id: "down", icon: "arrow_downward", label: t("settings.linkedBoxes.moveDown", { name: box.name }), testId: `linked-boxes-down-${slot}`, onPick: () => move(i, 1) }] : []),
                  { id: "remove", icon: "delete", tone: "bad", label: t("settings.linkedBoxes.remove", { name: box.name }), testId: `linked-boxes-remove-${slot}`, onPick: () => remove(i) },
                ]} />
              ));
            })}
          </ol>
          {boxes.length === 0 && <Pad testId="linked-boxes-empty"><p className="k-small">{t("settings.linkedBoxes.empty")}</p></Pad>}
        </Section>
      )}

      {list && (
        <form onSubmit={add} data-testid="linked-boxes-add-form">
          <Section title={t("settings.linkedBoxes.addTitle")}>
            <Pad>
              <Field label={t("settings.linkedBoxes.name")} type="text" value={name} maxLength={MAX_BOX_NAME_LENGTH} placeholder={t("settings.linkedBoxes.namePlaceholder")} disabled={full || saving} testId="linked-boxes-name-input" onChange={(e) => { setName(e.target.value); setError(null); }} />
              <Field label={t("settings.linkedBoxes.url")} type="text" inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={url} maxLength={MAX_BOX_URL_LENGTH} placeholder="https://laptop.example.com" disabled={full || saving} testId="linked-boxes-url-input" onChange={(e) => { setUrl(e.target.value); setError(null); }} />
              {full && <p className="k-small">{t("settings.linkedBoxes.full")}</p>}
              {error && <Note tone="bad" testId="linked-boxes-error">{t(`settings.linkedBoxes.error.${error}`)}</Note>}
              <Buttons><Button kind="main" type="submit" busy={saving} disabled={full || !name.trim() || !url.trim()} testId="linked-boxes-add">{t(saving ? "settings.linkedBoxes.saving" : "settings.linkedBoxes.add")}</Button></Buttons>
            </Pad>
          </Section>
        </form>
      )}

      {ownAddresses.length > 0 && (
        <Section testId="linked-boxes-own-addresses" title={t("settings.linkedBoxes.ownAddressTitle")} about={t("settings.linkedBoxes.ownAddressHint")}>
          {ownAddresses.map((address, i) => (
            <Row key={address} label={<span className="k-mono" data-testid={`linked-boxes-own-address-${i}`}>{address}</span>}><CopyButton text={address} label={t("settings.linkedBoxes.copy")} done={t("settings.linkedBoxes.copied")} /></Row>
          ))}
        </Section>
      )}

      <Fold icon="keyboard" title={t("settings.linkedBoxes.howTitle")} testId="linked-boxes-help" keep>
        <div className="k-pad">
          {["howBrowser", "howReturn", "howKiosk", "howFrames"].map((key) => <p key={key}>{t(`settings.linkedBoxes.${key}`)}</p>)}
        </div>
      </Fold>
    </div>
  );
}
