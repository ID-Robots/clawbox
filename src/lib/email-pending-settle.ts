// Approving ONE queued draft as it was shown — the settle step of the SMTP
// approval queue (src/lib/email-pending.ts), shared by every surface that
// approves a draft by id and fingerprint: `approve_batch` on
// /setup-api/email/pending, and the Approvals view (email-approval.ts,
// `answerEmailApproval`).
//
// A module of its own, beside email-approval.ts rather than inside it, so the
// chat button it retires is always `retireChatPrompt` as that module exports
// it — the one seam every caller and test already shares.

import { toSmtpConfig, type EmailSettings } from "@/lib/email-config";
import { retireChatPrompt } from "@/lib/email-approval";
import { claimPendingIfUnchanged, restorePending, type PendingEmail } from "@/lib/email-pending";
import { emailStoresCleared, outcomeKindFor, recordOutcome, resolveSent, stillConnectedAs } from "@/lib/email-outcomes";
import { sendMail, SmtpError } from "@/lib/smtp-client";

/** What one frozen approval of a queued draft did. */
export type QueuedDraftApproval =
  | { kind: "sent"; draft: PendingEmail; messageId?: string }
  /** Not in the queue any more: decided somewhere else. Nothing was done. */
  | { kind: "gone" }
  /** Still queued, but not the text that was shown. Left in the queue, unsent. */
  | { kind: "changed" }
  /** Claimed, then the caller went away before anything was sent: put back. */
  | { kind: "aborted" }
  | {
      kind: "send_failed";
      draft: PendingEmail;
      error: string;
      /** The SMTP failure's own kind — "auth", "network", … — for the log. */
      smtpKind: string;
      /** What the receipt says, the only word a surface may render. */
      ending: "failed" | "unconfirmed";
    };

/**
 * APPROVE ONE QUEUED DRAFT AS IT WAS SHOWN — the step `approve_batch` takes for
 * each entry (/setup-api/email/pending) and the Approvals view takes for one.
 *
 * CLAIM BEFORE SEND: the draft is read-and-removed — only if it still carries
 * the fingerprint it was shown with — and only then handed to the SMTP client,
 * so a retry or a double click cannot put one message on the wire twice, and a
 * draft whose text moved is refused rather than sent. The cost is that a draft
 * whose send fails is out of the queue, which is why the failure carries the
 * whole draft back to the caller.
 *
 * Never logs: the caller says, in its own words, which surface failed.
 */
export async function approveQueuedDraft(
  entry: { id: string; fingerprint: string },
  settings: EmailSettings,
  signal?: AbortSignal,
): Promise<QueuedDraftApproval> {
  const claim = claimPendingIfUnchanged(entry.id, entry.fingerprint);
  if (!claim.ok) return { kind: claim.reason };
  const draft = claim.draft;
  const cleared = emailStoresCleared();

  // Claimed, but the caller went away in the moment between the claim and the
  // first byte. Nothing has reached a mail server, so putting the draft back
  // cannot duplicate anything — and NOT putting it back would delete a message
  // the owner never got told about, because an abandoned request has no reader
  // for the response that would have carried it.
  //
  // The window this closes is the safe one. An abort that lands once the send
  // is already in flight is deliberately NOT recovered: from here "it failed"
  // and "the server took it and the connection dropped before saying so" look
  // identical, and requeueing the second one mails a stranger twice.
  if (signal?.aborted) {
    restorePending(draft);
    return { kind: "aborted" };
  }
  // Only now, past the point where restorePending could put it back: a draft
  // that goes back into the queue keeps its chat button, because it is still
  // waiting and the owner can still answer it.
  await retireChatPrompt(draft.id);

  try {
    const { messageId } = await sendMail(
      toSmtpConfig(settings),
      {
        from: settings.address,
        fromName: settings.fromName || "ClawBox",
        to: draft.to,
        subject: draft.subject,
        text: draft.body,
      },
      { signal },
    );
    // Past the wire, so any identical copy still queued really is covered —
    // in a batch it is usually ON THE SAME CARD. Resolving it here is what
    // stops the next entry from mailing it a second time.
    // Not when the account changed meanwhile: the queue is the next account's.
    if (await stillConnectedAs(settings.address, cleared)) {
      for (const twin of resolveSent(draft)) await retireChatPrompt(twin.id);
    }
    return { kind: "sent", draft, ...(messageId ? { messageId } : {}) };
  } catch (err) {
    const smtpKind = err instanceof SmtpError ? err.kind : "network";
    const error = err instanceof SmtpError ? err.message : "Could not send the message.";
    // One judgement, written to the receipt AND handed back: a refusal the mail
    // server spoke is "not sent", a dropped connection is something this
    // process cannot know either way — and "not sent" there is how an owner is
    // talked into sending the same message twice.
    const ending = outcomeKindFor(err);
    if (await stillConnectedAs(settings.address, cleared)) recordOutcome(draft, ending, { error });
    return { kind: "send_failed", draft, error, smtpKind, ending };
  }
}

