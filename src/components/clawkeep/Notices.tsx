"use client";

import { useEffect, useRef } from "react";
import { Fold, Note, Pad } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { formatBytes } from "../clawkeep-ui";
import { OPENCLAW_INSTALL_COMMAND, restartUnit, type BackupResponse, type ClawKeepStatus, type RestoreResponse, type SkippedLink } from "./model";

/** `path → target` per link, and how many more there were than are named. */
export function SkippedLinkList({ links, count }: { links: SkippedLink[]; count: number }) {
  const { t } = useT();
  return (
    <>
      {links.length > 0 && (
        <ul className="k-list k-small">
          {links.map((link) => <li key={link.path}><code className="k-mono">{link.path}</code> <span aria-hidden="true">→</span> <code className="k-mono">{link.target}</code></li>)}
        </ul>
      )}
      {count > links.length && <p className="k-small">{t("clawkeep.skippedLinks.more", { count: count - links.length })}</p>}
    </>
  );
}

/**
 * Big archive files the last backup still CARRIED. The box's own backups are
 * left out by the daemon; what is named here is everything else of that size in
 * the backed-up folders. Each one is sent again with every copy, which is how a
 * 2.5 GB box reached 13 GB copies and a full account without anyone being told.
 * The daemon writes it before it sends, so this can be up while it sends.
 */
export function LargeArchives({ status }: { status: ClawKeepStatus }) {
  const { t, locale } = useT();
  const count = status.largeArchiveCount ?? 0;
  if (count <= 0) return null;
  const named = status.largeArchives ?? [];
  return (
    <Note tone="warn" testId="clawkeep-large-archives" title={t("clawkeep.largeArchives.title")} icon="folder_zip">
      <p>{t("clawkeep.largeArchives.body", { count, size: formatBytes(status.largeArchiveBytes ?? 0, locale) })}</p>
      {named.length > 0 && (
        <ul className="k-list k-small">
          {named.map((one) => <li key={one.path}><code className="k-mono">{one.path}</code> · {formatBytes(one.bytes, locale)}</li>)}
        </ul>
      )}
      {count > named.length && <p className="k-small">{t("clawkeep.largeArchives.more", { count: count - named.length })}</p>}
      <p className="k-small">{t("clawkeep.largeArchives.hint")}</p>
    </Note>
  );
}

/**
 * Links the last backup SKIPPED (TASK-1304): one that points outside the backup
 * used to fail the whole run, late. Told, not a warning: nothing is wrong with
 * the box, and nothing it holds was lost.
 */
export function SkippedLinks({ status }: { status: ClawKeepStatus }) {
  const { t } = useT();
  const count = status.skippedLinkCount ?? 0;
  if (count <= 0) return null;
  return (
    <Note testId="clawkeep-skipped-links" title={t("clawkeep.skippedLinks.title")} icon="link_off">
      <p>{t("clawkeep.skippedLinks.body", { count })}</p>
      <SkippedLinkList links={status.skippedLinks ?? []} count={count} />
      <p className="k-small">{t("clawkeep.skippedLinks.hint")}</p>
    </Note>
  );
}

/** A part the backup needs is not on the box: what it is, and the command that brings it. */
export function MissingPart({ status }: { status: ClawKeepStatus }) {
  const { t } = useT();
  return (
    <Note tone="warn" title={t("clawkeep.system.setupNeeded")} testId="clawkeep-missing-part">
      <ul className="k-list">
        {/* Only on the edition that HAS a separate CLI: on Hermes the archiver ships inside the daemon.
            THE DEVICE'S OWN STEP, never a bare `npm install -g openclaw`: with the distro npm's prefix that
            leaves a second root-owned core no update ever moves, and with another prefix it installs npm's
            `latest` and not the pinned one under a gateway that restarts into it within seconds. */}
        {status.agent !== "hermes" && !status.openclawInstalled && <li><code className="k-code">openclaw</code> {t("clawkeep.system.notOnPath")} <code className="k-code">{OPENCLAW_INSTALL_COMMAND}</code>.</li>}
        {!status.daemonInstalled && <li><code className="k-code">clawkeepd</code> {t("clawkeep.system.notOnPathFrom")} <code className="k-code">clawbox/clawkeep</code> {t("clawkeep.system.run")} <code className="k-code">pip install --user .</code>.</li>}
      </ul>
    </Note>
  );
}

/** The results that were brought into view: one drawn again after later work must not take the page back to it. */
const seen = new WeakSet<object>();
/** Work that took minutes ends with a sentence: it is brought into view, wherever the page was scrolled to. */
function useSeen(result: object) {
  const here = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (seen.has(result)) return;
    seen.add(result);
    here.current?.scrollIntoView?.({ block: "center" });
  }, [result]);
  return here;
}

export function BackupDone({ result }: { result: BackupResponse }) {
  const { t } = useT();
  const here = useSeen(result);
  return (
    <div className="k-stack" ref={here}>
      <Note tone="good" title={t("clawkeep.result.backupOk")} testId="clawkeep-backup-done">{t("ck.done.about")}</Note>
      <Fold title={t("ck.details")} icon="receipt_long"><Pad><pre className="k-log">{result.stdoutTail || result.stderrTail || t("clawkeep.result.noOutput")}</pre></Pad></Fold>
    </div>
  );
}

export function RestoreDone({ result }: { result: RestoreResponse }) {
  const { t, locale } = useT();
  const pending = result.restartPending ?? [];
  const skipped = result.skippedMembers?.length ?? 0;
  const links = result.skippedLinkCount ?? 0;
  const here = useSeen(result);
  return (
    <div className="k-form" data-testid="clawkeep-restore-done" ref={here}>
      <Note tone="good" title={t("clawkeep.result.restoreOk")}>
        <p>{t("clawkeep.result.restoredPrefix")} <code className="k-mono">{result.archive}</code> ({formatBytes(result.archiveBytes, locale)}).</p>
        {pending.length > 0 && (
          // No warning and no command: it WAS restarted and is reading what this restore wrote, the slowest
          // start the box makes. A `systemctl restart` by hand would kill it in the middle.
          <p className="k-small" data-testid="clawkeep-restart-pending">{t("clawkeep.result.restartPending", { unit: restartUnit(pending) })}</p>
        )}
        {links > 0 && (
          // The restore IS complete: the copy never had these links, its backup skipped them.
          <div className="k-form" data-testid="clawkeep-restore-skipped-links">
            <p className="k-small">{t("clawkeep.result.skippedLinks", { count: links })}</p>
            <SkippedLinkList links={result.skippedLinks ?? []} count={links} />
          </div>
        )}
      </Note>
      {result.restartErrors.length > 0 && (
        // The unit is READ OFF the failure, not written here: which one holds the restored state differs per edition.
        <Note tone="warn"><p>{t("clawkeep.result.restartFailed", { count: result.restartErrors.length })} <code className="k-code">sudo systemctl restart {restartUnit(result.restartErrors)}</code> {t("clawkeep.result.manually")}</p></Note>
      )}
      {/* A restore that could not bring back part of the copy is not a clean one. */}
      {skipped > 0 && <Note tone="warn">{t("clawkeep.result.skipped", { count: skipped })}</Note>}
      {result.assets.length > 0 && (
        <Fold title={t("ck.details")} icon="receipt_long">
          <Pad>
            <ul className="k-list k-small">
              {result.assets.map((one) => <li key={one.targetPath}><code className="k-mono">{one.targetPath}</code> ({formatBytes(one.bytesRestored, locale)}{one.backupPath && <> — {t("clawkeep.result.previousAt")} <code className="k-mono">{one.backupPath}</code></>})</li>)}
            </ul>
          </Pad>
        </Fold>
      )}
    </div>
  );
}
