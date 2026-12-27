"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { formatBytes } from "@/lib/format-bytes";
import { Button, Dialog, Note, Status } from "./kit";
import "./coding/coding.css";

/**
 * "Remove this project" — the dialog in front of the one Coding Agent action
 * that takes the owner's own code away.
 *
 * WHAT IT IS FOR. Not to ask "are you sure": a yes/no over a folder full of
 * work is a question nobody can answer. It STATES what is there — how big the
 * folder is, what git would say is unsaved, which secrets are filed against
 * it, how many runs worked in it — and only then offers the button. The box's
 * own preview is where every one of those facts comes from
 * (`GET …/projects/delete`), so the dialog can never promise something the
 * route would then refuse.
 *
 * TWO TAPS, NOT A TYPED NAME (2026-10-30: the app carries no inputs). The
 * first tap ARMS the button for five seconds and re-words it — "Really delete
 * My Shop?" — and the second tap removes. The route still wants the folder's
 * name back as `confirm`, byte for byte; the dialog sends the name it was
 * opened with, which is the same name the title shows.
 *
 * THE BUTTON SAYS WHAT IT WILL DO. A project with work that exists nowhere
 * else is listed first, exactly, and the button under the list reads "Delete
 * anyway, losing that work" and carries the route's `force`. A full shelf
 * (removing this would delete an older removal for good) is named the same
 * way, in the button's armed sentence, and carries `purgeOldest`. The owner
 * reads what the second tap costs before the second tap — a checkbox before
 * the list was a checkbox for skipping the reading.
 *
 * THE OTHER REFUSALS OFFER NOTHING. A live run, a folder that is not a project,
 * a path that leads out of the project roots, ClawBox's own checkout — each is
 * shown in the box's own words with no control beside it, because there is no
 * flag that makes any of them untrue.
 *
 * AFTERWARDS it says WHERE THE FOLDER WENT. The removal is a move into a
 * `.deleted-projects/` folder in the project's own root, and the path is the
 * whole point: it is what makes the red button honest.
 */

/** The shape the preview route answers with. */
export interface ProjectDeletePreview {
  folder: string;
  kind: "folder" | "codeProject";
  directory: string;
  size: { bytes: number; files: number; truncated: boolean };
  unsaved: {
    dirty: string[];
    dirtyCount: number;
    dirtyTruncated: boolean;
    unpushed: number | null;
    stashes: number;
    ignored: string[];
    ignoredCount: number;
    ignoredTruncated: boolean;
    worktrees: string[];
    notARepository: boolean;
    any: boolean;
  };
  liveRuns: { id: string; task: string }[];
  secretNames: string[];
  runCount: number;
  retentionDays: number;
  /** The count bound on the trash — the other half of the retention rule. */
  retentionMax: number;
  trashCount: number;
  /** What this removal would delete for good, straight away, to make room. */
  wouldPurge: string[];
  refusal: { code: string; message: string } | null;
}

/** The shape the DELETE answers with, once it has gone. */
export interface ProjectDeleteOutcome {
  folder: string;
  trashPath: string;
  retentionDays: number;
  retentionMax: number;
  secretsRemoved: string[];
  /** Another project of the same name still uses the secrets, so they stayed. */
  metadataKeptFor: string | null;
  /** Older removals the count bound took early to make room for this one. */
  prunedEarly: string[];
  runsKept: number;
}

export interface CodingProjectDeleteDialogProps {
  folder: string;
  kind: "folder" | "codeProject";
  /** The name the list shows, which for a code project is not the folder. */
  name: string;
  onClose: () => void;
  /** Called once the folder is gone, with the box's own answer. */
  onDeleted: (outcome: ProjectDeleteOutcome) => void;
}

/** How long the first tap arms the button. A timer, not blur: iOS Safari focuses no button on tap. */
export const DELETE_CONFIRM_MS = 5_000;

export default function CodingProjectDeleteDialog({
  folder, kind, name, onClose, onDeleted,
}: CodingProjectDeleteDialogProps) {
  const { t, locale } = useT();
  const [preview, setPreview] = useState<ProjectDeletePreview | null>(null);
  /** A refusal the PREVIEW itself met — the folder is not one this box may remove. */
  const [blocked, setBlocked] = useState<{ code: string; message: string } | null>(null);
  /** The first tap has been made; the second removes. */
  const [armed, setArmed] = useState(false);
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [busy, setBusy] = useState(false);
  /** A refusal the removal met, which is not always the one the preview showed. */
  const [failure, setFailure] = useState<{ code: string; message: string } | null>(null);
  const [done, setDone] = useState<ProjectDeleteOutcome | null>(null);

  const disarm = useCallback(() => {
    if (armTimer.current) clearTimeout(armTimer.current);
    armTimer.current = null;
    setArmed(false);
  }, []);
  const arm = () => {
    if (armTimer.current) clearTimeout(armTimer.current);
    armTimer.current = setTimeout(() => { armTimer.current = null; setArmed(false); }, DELETE_CONFIRM_MS);
    setArmed(true);
  };
  useEffect(() => () => { if (armTimer.current) clearTimeout(armTimer.current); }, []);

  /**
   * A refusal in the owner's language, falling back to the box's own sentence.
   *
   * Both halves matter. The code is what every locale has copy for, which is
   * the point of answering one; the box's English sentence is what an older
   * page — and a refusal this build has no key for — still shows rather than a
   * bare code. `t` answers the KEY itself when there is no entry, which is what
   * the comparison below detects.
   *
   * The route's codes are `snake_case` (they are the library's own type) and
   * translation keys in this project are camelCase — pinned by
   * translations.test.ts — so the one is spelled into the other here rather
   * than a second set of names being maintained on the server.
   */
  const refusalText = useCallback((code: string, fallback: string): string => {
    const key = `codingAgent.delete.refusal.${code.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())}`;
    const said = t(key);
    return said === key ? fallback : said;
  }, [t]);

  /**
   * Read the preview. Its own function because it is needed TWICE: once when
   * the dialog opens, and again after a `trash_full` refusal — see `remove`.
   *
   * `alive` is the effect's cancellation, passed in rather than captured, so
   * the refresh below can call this with nothing to cancel.
   */
  const loadPreview = useCallback(async (alive: () => boolean = () => true) => {
    const params = new URLSearchParams({ folder, kind });
    try {
      const res = await fetch(`/setup-api/coding-agent/projects/delete?${params}`, { cache: "no-store" });
      const body = await res.json().catch(() => null) as (ProjectDeletePreview & { error?: string; code?: string }) | null;
      if (!alive()) return;
      if (!res.ok || !body) {
        setBlocked({ code: body?.code ?? "failed", message: body?.error ?? t("codingAgent.delete.previewFailed") });
        return;
      }
      setPreview(body);
    } catch {
      if (alive()) setBlocked({ code: "failed", message: t("codingAgent.delete.previewFailed") });
    }
  }, [folder, kind, t]);

  useEffect(() => {
    let live = true;
    // The dialog has no other moment to ask, and each answer is one render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadPreview(() => live);
    return () => { live = false; };
  }, [loadPreview]);

  const unsaved = preview?.unsaved;
  // The ONE refusal a flag can clear. Everything else the preview reports keeps
  // the button off entirely.
  const unsavedOnly = preview?.refusal?.code === "unsaved_work";
  const hardRefusal = blocked ?? (preview?.refusal && !unsavedOnly ? preview.refusal : null);
  // Both flags are conditions, not preferences: each travels only when the box
  // has something to lose by it, and each is named on the button that sends it.
  const needsPurge = (preview?.wouldPurge.length ?? 0) > 0;
  const purgeNames = preview?.wouldPurge.join(", ") ?? "";
  const canRemove = !!preview && !hardRefusal && !busy;

  const remove = useCallback(async () => {
    if (!preview) return;
    disarm();
    setBusy(true);
    setFailure(null);
    try {
      const res = await fetch("/setup-api/coding-agent/projects/delete", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        // `confirm` is the folder's own name, byte for byte — the route
        // compares it so, and a folder name may legally end in a space. The
        // dialog sends the name it was opened with; the owner's yes is the
        // second tap on a button that names the folder.
        body: JSON.stringify({ folder, kind, confirm: folder, force: unsavedOnly, purgeOldest: needsPurge }),
      });
      const body = await res.json().catch(() => null) as (ProjectDeleteOutcome & { error?: string; code?: string }) | null;
      if (!res.ok || !body) {
        setFailure({ code: body?.code ?? "failed", message: body?.error ?? t("codingAgent.delete.failed") });
        // `trash_full` is the ONE refusal the owner can clear from inside this
        // dialog, and only once the dialog can show them what they would be
        // agreeing to. It fires when the shelf filled up since the preview was
        // read — so that preview is stale by definition, and with an empty
        // `wouldPurge` the button would post the same refused state for ever.
        // Re-read it: the next tap's sentence names the folders that go.
        if (body?.code === "trash_full") await loadPreview();
        return;
      }
      setDone(body);
      onDeleted(body);
    } catch {
      setFailure({ code: "failed", message: t("codingAgent.delete.failed") });
    } finally {
      setBusy(false);
    }
  }, [preview, folder, kind, unsavedOnly, needsPurge, onDeleted, t, loadPreview, disarm]);

  // The button's words: what it does, then — armed — what it costs.
  const restingLabel = busy
    ? t("codingAgent.delete.removing")
    : unsavedOnly
      ? t("codingAgent.delete.deleteAnyway")
      : t("codingAgent.delete.deleteProject");
  const armedLabel = needsPurge
    ? t("codingAgent.delete.reallyPurging", { name, names: purgeNames })
    : unsavedOnly
      ? t("codingAgent.delete.reallyLosing", { name })
      : t("codingAgent.delete.really", { name });

  const names = (list: string[], more: boolean) => <span className="k-mono co-line2">{list.join(", ")}{more && ` ${t("codingAgent.delete.andMore")}`}</span>;
  // WHERE IT WENT. The path is the message: it is what turns "deleted" back into something the owner can undo.
  if (done) {
    return (
      <Dialog open onClose={onClose} title={t("codingAgent.delete.gone", { name })} testId="coding-agent-delete-dialog" actions={<Button kind="main" onClick={onClose} testId="coding-agent-delete-close">{t("codingAgent.delete.close")}</Button>}>
        <div className="co-fold" data-testid="coding-agent-delete-done">
          <p>{t("codingAgent.delete.movedTo", { folder: done.folder })}</p>
          <p className="co-words k-mono" data-testid="coding-agent-delete-trash-path">{done.trashPath}</p>
          <p className="k-small">{t("codingAgent.delete.retention", { days: done.retentionDays, max: done.retentionMax })}</p>
          {/* What this removal cost somebody else: these folders were inside the thirty days the owner was promised for them. */}
          {done.prunedEarly.length > 0 && <Note tone="warn" testId="coding-agent-delete-purged">{t("codingAgent.delete.purged", { names: done.prunedEarly.join(", ") })}</Note>}
          {done.secretsRemoved.length > 0 && <p className="k-small">{t("codingAgent.delete.secretsRemoved", { names: done.secretsRemoved.join(", ") })}</p>}
          {done.runsKept > 0 && <p className="k-small">{t("codingAgent.delete.runsKept", { n: done.runsKept })}</p>}
          {/* Said plainly, or "no secrets went" would read as "there were none". */}
          {done.metadataKeptFor && <p className="k-small" data-testid="coding-agent-delete-metadata-kept">{t("codingAgent.delete.metadataKeptSecrets")}</p>}
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      open onClose={() => { disarm(); onClose(); }} locked={busy} title={t("codingAgent.delete.title", { name })} testId="coding-agent-delete-dialog"
      actions={
        <>
          <Button disabled={busy} onClick={() => { disarm(); onClose(); }} testId="coding-agent-delete-cancel">{t("cancel")}</Button>
          {/* Two presses. The first arms for DELETE_CONFIRM_MS and re-words the button with the folder's name and what the removal costs;
              the second removes. Drawn only once the box has said what is there. */}
          {preview && !hardRefusal && (
            <Button
              kind="danger" busy={busy} disabled={!canRemove} onClick={() => (armed ? void remove() : arm())} aria-pressed={armed}
              data-armed={armed || undefined} data-force={unsavedOnly || undefined} data-purge={needsPurge || undefined} testId="coding-agent-delete-confirm"
            >{armed ? armedLabel : restingLabel}</Button>
          )}
        </>
      }
    >
      <div className="co-fold">
        <p className="k-mono k-small co-here">{preview?.directory ?? folder}</p>
        {!preview && !blocked && <p data-testid="coding-agent-delete-loading"><Status tone="busy">{t("codingAgent.delete.loading")}</Status></p>}
        {/* No control beside it but asking again where the box did not answer: there is no flag that makes a live task, a protected
            checkout or a path outside the project roots into something this box will remove. */}
        {hardRefusal && (
          <div data-testid="coding-agent-delete-refusal" data-refusal={hardRefusal.code}>
            <Note tone="bad" action={blocked?.code === "failed" ? <Button small onClick={() => { setBlocked(null); void loadPreview(); }} testId="coding-agent-delete-again">{t("codingAgent.app.again")}</Button> : undefined}>{refusalText(hardRefusal.code, hardRefusal.message)}</Note>
          </div>
        )}
        {preview && !hardRefusal && (
          <>
            <div className="co-fold" data-testid="coding-agent-delete-facts">
              <p>
                {preview.size.files === 0 ? t("codingAgent.delete.empty") : t("codingAgent.delete.whatIsThere", { size: formatBytes(preview.size.bytes, locale) ?? "0 B", files: preview.size.files })}
                {preview.size.truncated && <> {t("codingAgent.delete.sizeAtLeast")}</>}
              </p>
              {/* BOTH bounds, always. The days alone read as a month's guarantee, which the count bound can cut to minutes. */}
              <p>{t("codingAgent.delete.willMove", { days: preview.retentionDays, max: preview.retentionMax })}</p>
              {preview.secretNames.length > 0 && <p>{t("codingAgent.delete.willRemoveSecrets", { names: preview.secretNames.join(", ") })}</p>}
              {preview.runCount > 0 && <p className="k-small">{t("codingAgent.delete.willKeepRuns", { n: preview.runCount })}</p>}
            </div>
            {/* The shelf is full, so THIS removal deletes an older one for good. Named here and again on the armed button. */}
            {needsPurge && <Note tone="warn" live={false} testId="coding-agent-delete-would-purge">{t("codingAgent.delete.willPurge", { names: purgeNames, max: preview.retentionMax })}</Note>}
            {/* EXACTLY what would be lost, before the button that would lose it is offered at all. */}
            {unsavedOnly && unsaved && (
              <Note tone="warn" live={false} title={t("codingAgent.delete.unsavedTitle")} testId="coding-agent-delete-unsaved">
                <ul className="co-lost">
                  {unsaved.notARepository && <li>{t("codingAgent.delete.unsavedNoGit")}</li>}
                  {unsaved.dirtyCount > 0 && <li>{t("codingAgent.delete.unsavedDirty", { n: unsaved.dirtyCount })}{names(unsaved.dirty, unsaved.dirtyTruncated)}</li>}
                  {(unsaved.unpushed ?? 0) > 0 && <li>{t("codingAgent.delete.unsavedUnpushed", { n: unsaved.unpushed ?? 0 })}</li>}
                  {unsaved.stashes > 0 && <li>{t("codingAgent.delete.unsavedStashes", { n: unsaved.stashes })}</li>}
                  {/* Named one by one, because git ignores what can be made again and what cannot by the same rule, and only the owner can
                      tell which of theirs is the only copy. */}
                  {unsaved.ignoredCount > 0 && <li>{t("codingAgent.delete.unsavedIgnored", { n: unsaved.ignoredCount })}{names(unsaved.ignored, unsaved.ignoredTruncated)}</li>}
                  {unsaved.worktrees.length > 0 && <li>{t("codingAgent.delete.unsavedWorktrees", { names: unsaved.worktrees.join(", ") })}</li>}
                </ul>
              </Note>
            )}
          </>
        )}
        {failure && <div data-testid="coding-agent-delete-error" data-refusal={failure.code}><Note tone="bad">{refusalText(failure.code, failure.message)}</Note></div>}
      </div>
    </Dialog>
  );
}
