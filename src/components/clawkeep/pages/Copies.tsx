"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Dialog, Field, Fold, Loading, Menu, Pad, PageHeader, Section, State, Tag, type MenuItem } from "@/components/kit";
import { backupSourceFor } from "@/lib/harness/backup-source";
import { useT } from "@/lib/i18n";
import { formatBytes, timeAgo } from "../../clawkeep-ui";
import { copyTitle, parseSnapshotName, workingOn, type CloudSnapshot } from "../model";
import { RestoreDone } from "../Notices";
import Progress from "../Progress";
import type { ClawKeepPageProps } from "../types";
import { useCopies } from "../use-copies";

/** Every copy that is kept, newest first: go back to one, name it, protect it, delete it. */
export default function Copies({ ck, status, go }: ClawKeepPageProps) {
  const { t, locale } = useT();
  const { copies, failed, busyName, load, rename, protect, remove } = useCopies(ck.setError);
  const [editing, setEditing] = useState<{ name: string; text: string } | null>(null);
  const [deleting, setDeleting] = useState<CloudSnapshot | null>(null);
  const working = workingOn(ck.busy, status, ck.nowMs);
  const running = ck.busy !== "" || working !== null;
  // Pressed on the last copy, the bar at the top would start out of sight.
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => { if (working) bar.current?.scrollIntoView?.({ block: "center" }); }, [working]);
  const total = (copies ?? []).reduce((sum, one) => sum + one.size_bytes, 0);
  const about = copies?.length ? (copies.length === 1 ? t("ck.copies.one", { size: formatBytes(total, locale) }) : t("ck.copies.count", { n: copies.length, size: formatBytes(total, locale) })) : undefined;
  // By the time it is done another copy may be the one being named.
  const save = async (name: string, text: string) => { if (await rename(name, text)) setEditing((now) => (now?.name === name ? null : now)); };

  return (
    <>
      <PageHeader title={t("ck.nav.copies")} about={t("ck.copies.about")} />
      {/* Going back to a copy is started here, so how far it is stands here too. */}
      {working && <div ref={bar}><Progress kind={working} status={status} agent={ck.agent} onReset={ck.onResetStuck} /></div>}
      {ck.restoreResult && !working && <RestoreDone result={ck.restoreResult} />}
      {failed !== null ? (
        <>
          <State icon="cloud_off" alert title={t("ck.copies.noAnswer")} action={<Button kind="main" icon="refresh" onClick={() => void load()}>{t("clawkeep.retry")}</Button>}>{t("ck.offlineAbout")}</State>
          {failed && <Fold title={t("ck.said")}><Pad><p className="k-log">{failed}</p></Pad></Fold>}
        </>
      ) : copies === null ? (
        <Loading label={t("clawkeep.restoreModal.fetching")} rows={4} />
      ) : copies.length === 0 ? (
        <State icon="inventory_2" title={t("ck.copies.none")} action={<Button onClick={() => go("now")}>{t("ck.nav.now")}</Button>}>{t("ck.copies.noneAbout")}</State>
      ) : (
        <Section title={t("ck.copies.list")} about={about} testId="clawkeep-copies">
          {copies.map((one, i) => {
            const locked = !!one.locked;
            const stamp = parseSnapshotName(one.name, locale);
            const when = stamp ? `${stamp.date} · ${stamp.time}` : one.name;
            const title = copyTitle(one, locale);
            const mine = busyName === one.name;
            const items: MenuItem[] = [
              { id: "rename", label: t("clawkeep.snapshot.rename"), icon: "edit", onPick: () => setEditing({ name: one.name, text: one.label?.trim() ? one.label : "" }) },
              { id: "lock", label: locked ? t("clawkeep.snapshot.unlock") : t("clawkeep.snapshot.lock"), note: locked ? undefined : t("ck.copies.protectNote"), icon: locked ? "lock_open" : "lock", onPick: () => void protect(one.name, !locked) },
              { id: "delete", label: t("clawkeep.snapshot.delete"), note: locked ? t("clawkeep.snapshot.deleteLockedTooltip") : undefined, icon: "delete", tone: "bad", disabled: locked, onPick: () => setDeleting(one) },
            ];
            return editing?.name === one.name ? (
              <Pad key={one.name}>
                <form className="k-join" onSubmit={(e) => { e.preventDefault(); void save(one.name, editing.text); }}>
                  <Field quiet autoFocus label={t("clawkeep.snapshot.renamePlaceholder")} placeholder={t("clawkeep.snapshot.renamePlaceholder")} value={editing.text} maxLength={120}
                    onChange={(e) => setEditing({ name: one.name, text: e.target.value })}
                    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(null); } }} />
                  <Button type="submit" busy={mine}>{t("clawkeep.snapshot.save")}</Button>
                  <Button kind="quiet" onClick={() => setEditing(null)}>{t("clawkeep.cancel")}</Button>
                </form>
              </Pad>
            ) : (
              <div className="k-row" data-wrap="" key={one.name} data-testid="clawkeep-copy">
                <span className="k-row-text">
                  <span className="k-row-label k-btns">{title}{i === 0 && <Tag tone="good">{t("clawkeep.restoreModal.latest")}</Tag>}{locked && <Tag>{t("ck.copies.protected")}</Tag>}</span>
                  {/* The date is the part that gives way: the size and the age stay whole. */}
                  <span className="k-row-help ck-when">
                    {title !== when && <><span className="ck-stamp" title={when}>{when}</span><span aria-hidden="true">·</span></>}
                    <span>{formatBytes(one.size_bytes, locale)}</span><span aria-hidden="true">·</span><span>{timeAgo(one.last_modified_ms, t)}</span>
                  </span>
                </span>
                <span className="k-row-side">
                  <Button small icon="settings_backup_restore" disabled={mine || running} title={running ? t("ck.copies.busy") : undefined} onClick={() => ck.onRestore(one.name, title)}>{t("clawkeep.restoreButton")}</Button>
                  <Menu label={t("ck.copies.actions", { name: title })} items={items} busy={mine} disabled={running} />
                </span>
              </div>
            );
          })}
        </Section>
      )}
      <Fold icon="help" title={t("ck.copies.aside")}>
        <Pad><p>{t("ck.copies.asideAbout")} <code className="k-code">{`${backupSourceFor(status.agent === "hermes" ? "hermes" : "openclaw").stateDir}/*.bak-restore-*`}</code></p></Pad>
      </Fold>
      <Dialog open={deleting !== null} onClose={() => setDeleting(null)} title={t("ck.copies.deleteTitle", { name: deleting ? copyTitle(deleting, locale) : "" })} testId="clawkeep-delete-copy"
        actions={<><Button onClick={() => setDeleting(null)}>{t("clawkeep.cancel")}</Button><Button kind="danger" disabled={running} onClick={() => { const name = deleting?.name; setDeleting(null); if (name) void remove(name); }}>{t("clawkeep.snapshot.delete")}</Button></>}>
        <p>{t("ck.copies.deleteBody")}</p>
      </Dialog>
    </>
  );
}
