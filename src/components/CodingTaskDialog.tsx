"use client";

import { useId, useState } from "react";
import { useT } from "@/lib/i18n";
import { renderText } from "@/lib/chat-markdown";
import { copyToClipboard } from "@/lib/clipboard";
import { formatBytes } from "@/lib/format-bytes";
import PopoutWindow from "./PopoutWindow";
import { Button, Note, Section } from "./kit";
import "./coding/coding.css";

/**
 * The files a run was GIVEN, and where they live — as the run record carries
 * them. The assistant writes what it generates into its own state folder,
 * which sits inside a credential store no run may read; the box copies what a
 * run was handed out into a folder it can. Invisible machinery until something
 * is missing — then the owner's question is "where do I put the file?", and
 * the folder named here is the answer. A record written before the hand-over
 * existed has no `inputs` at all, and the dialog says nothing about them.
 */
export interface RunInputs {
  dir: string;
  shared: string;
  files?: { name: string; bytes: number }[];
  refused?: { name: string; code: string }[];
}

/** The refusal codes the device stores, worded from the catalogue. Folded into
 *  four sentences rather than one per code: "not absolute" and "outside the
 *  folders this box copies from" are one fact to a reader — the path is not
 *  somewhere the box takes files from. */
const REFUSAL_KEYS: Record<string, string> = {
  not_absolute: "codingAgent.inputsRefusedLocation",
  outside_roots: "codingAgent.inputsRefusedLocation",
  not_a_file: "codingAgent.inputsRefusedMissing",
  too_large: "codingAgent.inputsRefusedSize",
  too_many: "codingAgent.inputsRefusedSize",
  copy_failed: "codingAgent.inputsRefusedFailed",
};

/** Whether a record has anything to say about its inputs: a file handed over, or one refused. */
export function hasRunInputs(inputs: RunInputs | null | undefined): inputs is RunInputs {
  return Boolean(inputs && typeof inputs.dir === "string" && inputs.dir && ((inputs.files?.length ?? 0) > 0 || (inputs.refused?.length ?? 0) > 0));
}

/**
 * The whole task a run was given, in a dialog of its own.
 *
 * A task is often a page: the assistant hands a run the pull request, the
 * reviewer's thread, the file list and six numbered steps. The run's page
 * showed the first line as its title and the rest under a `<details>` that
 * unfolded a 12-rem box of raw text inside the header card — the owner's
 * complaint (2026-10-12): "show the whole task needs a better preview popup
 * that we can use to easily understand the task". So the rest opens HERE:
 * a window of its own (PopoutWindow since 2026-11-01: dragged, resized,
 * snapped and maximized like any desktop window; Escape still closes it), the
 * text rendered as Markdown through the chat's renderer —
 * headings, lists, code and links become what they are, never HTML — and a
 * Copy for the owner who wants to paste it somewhere else.
 *
 * Under the task, the files the run was GIVEN (the "Inputs for this run" card
 * the page used to draw, folded in here on 2026-10-30 — the run page is one
 * column of what the run did, and what it was handed belongs with what it was
 * told): the list, the refusals worded from the catalogue, and the two folders.
 */
export default function CodingTaskDialog({ title, task, runId, inputs = null, onClose }: {
  /** The first line, as the page draws it. */
  title: string;
  /** The task as the run was given it. */
  task: string;
  runId: string;
  /** The files it was handed; nothing is drawn for a record without them. */
  inputs?: RunInputs | null;
  onClose: () => void;
}) {
  const { t, locale } = useT();
  const inputFiles = inputs?.files ?? [];
  const refused = inputs?.refused ?? [];
  const titleId = useId();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (!(await copyToClipboard(task))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2_000);
  };

  return (
    <PopoutWindow
      title={`${t("codingAgent.taskDialogTitle")} · ${title}`}
      appId="coding-task"
      defaultWidth={760}
      defaultHeight={600}
      onClose={onClose}
      labelledBy={titleId}
    >
        {/* A window, not a modal (2026-11-01): it moves, resizes, snaps and
            maximizes like every other one, and the desktop behind stays live.
            The window is the (non-modal) dialog, named by the run's title. */}
        <div className="k co-task" data-testid="coding-agent-task-dialog">
          <div className="co-task-body" data-testid="coding-agent-task-dialog-body">
            <h2 id={titleId} className="k-title">{title}</h2>
            <div className="co-text">{renderText(task, t("chat.table"))}</div>
            {hasRunInputs(inputs) && (
              <Section title={<>{t("codingAgent.inputsTitle")}{inputFiles.length > 0 && ` (${inputFiles.length})`}</>} testId="coding-agent-inputs">
                {inputFiles.length > 0
                  ? <ul className="co-names co-in" data-testid="coding-agent-inputs-files">{inputFiles.map((f) => <li key={f.name}><span className="k-mono">{f.name}</span> <span className="k-small">{formatBytes(f.bytes, locale)}</span></li>)}</ul>
                  : <p className="co-in k-small" data-testid="coding-agent-inputs-empty">{t("codingAgent.inputsEmpty")}</p>}
                {refused.length > 0 && (
                  <div className="co-in" data-testid="coding-agent-inputs-refused">
                    <Note tone="warn" live={false} title={t("codingAgent.inputsRefusedTitle")}>
                      {/* A code this build does not know says nothing rather than printing the code itself. */}
                      <ul className="co-names">{refused.map((r, i) => <li key={`${r.name}-${i}`}><span className="k-mono">{r.name}</span>{REFUSAL_KEYS[r.code] && <span> — {t(REFUSAL_KEYS[r.code])}</span>}</li>)}</ul>
                    </Note>
                  </div>
                )}
                <p className="co-in k-small">{t("codingAgent.inputsHint", { folder: inputs.dir, shared: inputs.shared })}</p>
              </Section>
            )}
            <p className="k-small k-mono">{runId}</p>
          </div>
          <div className="co-task-foot">
            <Button icon={copied ? "check" : "content_copy"} onClick={() => void copy()} testId="coding-agent-task-dialog-copy">{copied ? t("codingAgent.copied") : t("codingAgent.taskDialogCopy")}</Button>
            <Button kind="main" onClick={onClose} testId="coding-agent-task-dialog-close">{t("codingAgent.taskDialogClose")}</Button>
          </div>
        </div>
    </PopoutWindow>
  );
}
