"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { emailEnding, endingAsAsked, type EmailEnding } from "@/lib/chat-email-batch";
import { installPendingRefresh } from "@/lib/email-pending-refresh";
import { settingsJobFetch } from "@/lib/settings-job-client";
import type { ChannelReads } from "./channels-type";
import { asksForChannel } from "../map";
import type { SettingsContext } from "./context";

const GMAIL_SMTP_HOST = "smtp.gmail.com";
export const GMAIL_IMAP_HOST = "imap.gmail.com";

/** Exactly what /setup-api/email/status returns. The address is already
 *  masked server-side and the password is only ever a boolean. */
export type EmailMode = "send" | "read" | "answer";

interface EmailStatus {
  configured: boolean;
  address: string | null;
  smtpHost: string | null;
  smtpPort: number | null;
  imapHost: string | null;
  allowedSenders: string[];
  inbound: boolean;
  inboundSupported: boolean;
  /** What the assistant may do with the mailbox. */
  mode: EmailMode;
  /** The explicit incoming-server override; null when it is being derived. */
  imapHostExplicit: string | null;
  /** When true, email_send queues a draft instead of sending. */
  askBeforeSend: boolean;
  /** How many drafts are waiting for approval. */
  pendingCount: number;
}

/** One outgoing message the assistant queued, waiting for the owner. */
interface PendingEmail {
  id: string;
  to: string[];
  subject: string;
  preview: string;
  createdAt: number;
}

/**
 * A draft that is no longer waiting, and what became of it.
 *
 * The strip above used to just stop listing such a draft, which is honest about
 * the queue and silent about the mail: an owner who approved on Telegram opened
 * this panel to nothing at all and could not tell "it went out" from "it was
 * deleted" from "this box never had it". The queue is where he comes to find
 * out, so it is where the answer belongs.
 */
interface HandledEmail {
  id: string;
  /**
   * DERIVED from `EMAIL_ENDINGS`, never spelled out again.
   *
   * That list exists so a sixth ending cannot be added in one place and go
   * unread in another — its own comment calls a partial copy "how a real ending
   * quietly becomes 'no idea'". A hand-written union here made this strip the
   * one reader the compiler could not warn; the renderer below carries the
   * other half of that promise, an exhaustive chain ending in `never`, because
   * the type alone would have let a sixth ending render as "Failed: " with no
   * reason.
   */
  kind: EmailEnding;
  at: number;
  to: string[];
  subject: string;
  error?: string;
}

/**
 * A draft that was approved, claimed out of the queue and then failed to send.
 * /setup-api/email/pending hands the whole message back for exactly this, so
 * the owner's approved mail is not lost to a transient SMTP error.
 */
interface LostDraft {
  to: string[];
  subject: string;
  body: string;
  /**
   * The send was never confirmed one way or the other, so the heading over this
   * draft must not say it was not sent.
   *
   * The route computes which failure it was and sends the receipt's word back
   * (`ending`). A dropped connection after DATA leaves nobody able to say
   * whether the message arrived, and a confident "This message was not sent" is
   * precisely how an owner is talked into sending it a second time — while the
   * handled strip on the same screen was about to say "could not be confirmed".
   */
  unconfirmed: boolean;
}

/**
 * "Approve from Telegram", as the panel sees it.
 *
 * `ownerChats` is a COUNT and never the ids: the panel only needs to warn that
 * nobody is paired yet, and publishing the household's Telegram user ids into
 * the DOM to say so would be a worse trade than the warning is worth.
 */
interface ChatApprovalState {
  enabled: boolean;
  botConfigured: boolean;
  botUsername: string | null;
  ownerChats: number;
}

/** One shape, one parser. Two hand-rolled copies drift the moment a field moves. */
function parseChatApprovalState(d: unknown): ChatApprovalState {
  const r = (typeof d === "object" && d !== null ? d : {}) as Record<string, unknown>;
  return {
    enabled: r.enabled === true,
    botConfigured: r.botConfigured === true,
    botUsername: typeof r.botUsername === "string" ? r.botUsername : null,
    ownerChats: typeof r.ownerChats === "number" ? r.ownerChats : 0,
  };
}

/** The assistant's mailbox: the account, what it may do with it, and the mails that wait for a yes. Moved as it was from SettingsApp (TASK-3907). */
export function useEmail({ t, reads, page, channels }: SettingsContext & { channels: ChannelReads }) {
  const { claimChannelRead, markChannelSettled, unsettleChannel } = channels;
  /* ── Email (SMTP) ── */
  // Gmail's submission endpoint, used only to prefill the form. The device
  // itself has no Gmail-specific path: any SMTP server works.
  // Only ever a placeholder now: leaving the incoming-server field blank lets
  // the device derive it from the outgoing one.
  const [emailStatus, setEmailStatus] = useState<EmailStatus | null>(null);
  const [emailAddress, setEmailAddress] = useState("");
  const [emailPassword, setEmailPassword] = useState("");
  const [emailShowPassword, setEmailShowPassword] = useState(false);
  const [emailHost, setEmailHost] = useState(GMAIL_SMTP_HOST);
  const [emailPort, setEmailPort] = useState("587");
  const [emailMode, setEmailMode] = useState<EmailMode>("send");
  // Empty means "derive it from the outgoing server" — the panel only sends a
  // value when the user typed one, so smtp.gmail.com keeps implying
  // imap.gmail.com without pinning it into the saved config.
  const [emailImapHost, setEmailImapHost] = useState("");
  const [emailAllowedSenders, setEmailAllowedSenders] = useState("");
  const [emailAskBeforeSend, setEmailAskBeforeSend] = useState(true);
  const [emailPending, setEmailPending] = useState<PendingEmail[]>([]);
  const [emailHandled, setEmailHandled] = useState<HandledEmail[]>([]);
  const [emailPendingBusy, setEmailPendingBusy] = useState<string | null>(null);
  const [emailLostDraft, setEmailLostDraft] = useState<LostDraft | null>(null);
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailTesting, setEmailTesting] = useState(false);
  const [emailReconfigure, setEmailReconfigure] = useState(false);
  // `info` is the third tone, and it exists because two are not enough here: a
  // send the box handed over and never heard back is neither a success nor a
  // failure, and both of the other two are a claim nothing can support.
  const [emailMsg, setEmailMsg] = useState<{ type: "success" | "error" | "info"; message: string } | null>(null);
  const emailSaveControllerRef = useRef<AbortController | null>(null);
  const [chatApproval, setChatApproval] = useState<ChatApprovalState | null>(null);
  const [chatApprovalToken, setChatApprovalToken] = useState("");
  const [chatApprovalBusy, setChatApprovalBusy] = useState(false);

  const refreshEmailStatus = useCallback(async () => {
    const isCurrent = claimChannelRead("email");
    try {
      const r = await fetch("/setup-api/email/status", { cache: "no-store" });
      if (!isCurrent() || !r.ok) return;
      const d = await r.json();
      if (!isCurrent()) return;
      // Every field is guarded: the component test's fetch stub answers unknown
      // URLs with {}, and a transient 5xx must not blank the panel either.
      setEmailStatus({
        configured: d?.configured === true,
        address: typeof d?.address === "string" ? d.address : null,
        smtpHost: typeof d?.smtpHost === "string" ? d.smtpHost : null,
        smtpPort: typeof d?.smtpPort === "number" ? d.smtpPort : null,
        imapHost: typeof d?.imapHost === "string" ? d.imapHost : null,
        allowedSenders: Array.isArray(d?.allowedSenders)
          ? d.allowedSenders.filter((s: unknown): s is string => typeof s === "string")
          : [],
        inbound: d?.inbound === true,
        inboundSupported: d?.inboundSupported === true,
        mode: d?.mode === "read" || d?.mode === "answer" ? d.mode : "send",
        imapHostExplicit: typeof d?.imapHostExplicit === "string" ? d.imapHostExplicit : null,
        // Absent means an older device that has no gate — reporting `false`
        // matches what such a device actually does.
        askBeforeSend: d?.askBeforeSend === true,
        pendingCount: typeof d?.pendingCount === "number" ? d.pendingCount : 0,
      });
    } catch {
      // keep the last known state rather than flashing "not configured"
    } finally {
      if (isCurrent()) markChannelSettled("email");
    }
  }, [markChannelSettled, claimChannelRead]);

  /**
   * The approval queue. Session-gated server-side (the MCP bearer is refused
   * there on purpose), so this only ever succeeds for a logged-in browser.
   */
  const refreshEmailPending = useCallback(async () => {
    try {
      const r = await fetch("/setup-api/email/pending", { cache: "no-store" });
      if (!r.ok) return;
      const d = await r.json();
      setEmailPending(
        Array.isArray(d?.pending)
          ? d.pending
              .filter((p: unknown): p is PendingEmail => typeof p === "object" && p !== null)
              .map((p: Record<string, unknown>) => ({
                id: String(p.id ?? ""),
                to: Array.isArray(p.to) ? p.to.filter((x): x is string => typeof x === "string") : [],
                subject: typeof p.subject === "string" ? p.subject : "",
                preview: typeof p.preview === "string" ? p.preview : "",
                createdAt: typeof p.createdAt === "number" ? p.createdAt : 0,
              }))
          : [],
      );
      // Read out of the SAME response as the queue, never a second request:
      // two requests can catch a draft in neither answer, and the panel would
      // then show the one state that is never true — no draft, and no word
      // about where it went.
      setEmailHandled(
        Array.isArray(d?.outcomes)
          ? d.outcomes
              .filter((o: unknown): o is Record<string, unknown> => typeof o === "object" && o !== null)
              // `emailEnding` is the vocabulary, so the wire is read through it
              // rather than against a fourth hand-written copy of the same five
              // words — and it NARROWS, which is what removes the cast the row
              // below used to need.
              .flatMap((o: Record<string, unknown>): HandledEmail[] => {
                const kind = emailEnding(o.kind);
                if (typeof o.id !== "string" || typeof o.at !== "number" || !kind) return [];
                return [{
                  id: o.id,
                  kind,
                  at: o.at,
                  to: Array.isArray(o.to) ? o.to.filter((x): x is string => typeof x === "string") : [],
                  subject: typeof o.subject === "string" ? o.subject : "",
                  ...(typeof o.error === "string" ? { error: o.error } : {}),
                }];
              })
          : [],
      );
    } catch {
      // keep the last known queue rather than blanking the strip
    }
  }, []);

  const refreshChatApproval = useCallback(async () => {
    try {
      const r = await fetch("/setup-api/email/chat-approval", { cache: "no-store" });
      if (!r.ok) return;
      setChatApproval(parseChatApprovalState(await r.json()));
    } catch {
      // keep the last known state
    }
  }, []);

  // The status the hub's dot and the pane's card both read. Unsettle-then-read,
  // as on the Telegram effect above.
  useEffect(() => {
    if (!reads || !asksForChannel(page, "email")) return;
    unsettleChannel("email");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
    refreshEmailStatus();
  }, [reads, page, refreshEmailStatus, unsettleChannel]);

  // Pane-only detail — the approvals strip and the chat-approval bot.
  useEffect(() => {
    if (!reads || page !== "email") return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this effect starts; moved as it was
    refreshEmailPending();
    refreshChatApproval();
  }, [reads, page, refreshEmailPending, refreshChatApproval]);

  /**
   * KEEP THE QUEUE HONEST WHILE THE PANEL IS OPEN.
   *
   * The approval strip used to be fetched on mount and after this panel's own
   * buttons, and nowhere else — so a draft approved ANYWHERE ELSE went on being
   * listed here as if it were still waiting. That was true of the chat card and
   * of a second browser tab already, and it is unavoidable now that a draft can
   * be approved from Telegram, where this page is not even open.
   *
   * A stale entry in an approvals list is not a cosmetic bug: the owner reads
   * it as "this message has not gone out", and the honest answers are either to
   * re-approve something already sent or to delete a draft that no longer
   * exists. So the strip re-reads the server whenever this tab could have
   * missed something — when it comes back to the foreground, and on a slow tick
   * while it is being looked at.
   *
   * Only while the section is actually on screen, and stopped the moment it is
   * not: this is a Jetson serving its own UI, and a poll that runs behind a
   * hidden tab is a poll nobody is reading.
   *
   * Which is why the guard is `emailPanelVisible` and not the `&& !isMobile`
   * shape the one-shot fetches above use. That shape inverts on a phone —
   * `!isMobile` is false, so the early return never fires and the section is
   * never consulted — and the WhatsApp heartbeat above learned the same lesson
   * the expensive way: an interval that could not be stopped by browsing away.
   * An extra GET on mount costs nothing; a timer that never stops does.
   */
  const emailPanelVisible = page === "email";

  useEffect(() => {
    if (!reads || !emailPanelVisible) return;
    // The pacing — interval, focus, visible-edge, and never behind a hidden tab
    // — is `installPendingRefresh`, shared with the chat surface's batch card so
    // the two cannot drift into disagreeing about how fresh this list is.
    return installPendingRefresh(() => {
      refreshEmailStatus();
      refreshEmailPending();
      // The panel's own state can go stale the same way: an owner who pairs
      // with the approvals bot in Telegram while this is open should stop
      // being told nobody can be asked.
      refreshChatApproval();
    });
  }, [reads, emailPanelVisible, refreshEmailStatus, refreshEmailPending, refreshChatApproval]);

  /** Save a token, flip the switch, or forget the bot. One busy flag for all three. */
  const submitChatApproval = async (body: { enabled?: boolean; botToken?: string } | null) => {
    setChatApprovalBusy(true);
    setEmailMsg(null);
    try {
      const r = await fetch("/setup-api/email/chat-approval", {
        method: body === null ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json" },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        setEmailMsg({ type: "error", message: typeof d?.error === "string" ? d.error : t("settings.failedSave") });
        return;
      }
      setChatApproval(parseChatApprovalState(d));
      setChatApprovalToken("");
    } catch {
      setEmailMsg({ type: "error", message: t("settings.failedSave") });
    } finally {
      setChatApprovalBusy(false);
    }
  };

  /**
   * Open the setup form on what is actually saved, rather than on the defaults.
   *
   * Done here, in the click, and not in an effect keyed on the status: an effect
   * would also fire on every background refresh and overwrite whatever the user
   * was halfway through typing.
   */
  const openEmailReconfigure = () => {
    setEmailMsg(null);
    if (emailStatus?.configured) {
      setEmailMode(emailStatus.mode);
      setEmailAskBeforeSend(emailStatus.askBeforeSend);
      // The outgoing server too, not only the new fields: leaving these at
      // the Gmail defaults means a Fastmail box reopens the form showing
      // smtp.gmail.com:587, and an owner who only retypes their password
      // saves that host over the working one.
      if (emailStatus.smtpHost) setEmailHost(emailStatus.smtpHost);
      if (emailStatus.smtpPort) setEmailPort(String(emailStatus.smtpPort));
      setEmailImapHost(emailStatus.imapHostExplicit ?? "");
      setEmailAllowedSenders(emailStatus.allowedSenders.join(", "));
    }
    setEmailReconfigure(true);
  };

  const decidePending = async (id: string, action: "approve" | "reject") => {
    setEmailPendingBusy(id);
    setEmailMsg(null);
    setEmailLostDraft(null);
    try {
      const res = await fetch("/setup-api/email/pending", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, id }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        /**
         * A decision somebody already made is NOT this click failing — but only
         * when it is the decision this click was asking for.
         *
         * The owner tapped *Approve & send* in Telegram, the message went out,
         * and this row was still on screen because the queue is re-read on a
         * schedule. The route answers 404 "no longer waiting" — correctly, this
         * request did nothing — and painting that red put a failure over a send
         * that succeeded, directly above the green "Sent ✓" the handled strip
         * was about to show for the same message.
         *
         * KEYED ON THE GESTURE, because the two directions are not symmetric and
         * reading the ending alone gets both of the crossed cases backwards.
         * *Discard* answered `sent` is the worst outcome available on that click
         * — the owner asked for a message NOT to go out and it went out — and a
         * green banner there congratulates him for it. *Approve & send* answered
         * `rejected` means nothing was sent and nothing will be; the words are
         * honest, and the colour is what is read first.
         *
         * `duplicate` is good news either way: an identical message reached the
         * recipient, so the send happened and this copy is not waiting. An
         * ending of `failed` or `unconfirmed`, and a 404 with no ending at all,
         * stay red — all three are something to look at.
         */
        const ending = emailEnding(data?.ending);
        // THE SHARED TABLE, not a second copy of it. The chat card weighs an
        // ending against a gesture with the same two lines, and the one time
        // these two surfaces each kept their own reading of a single message is
        // the defect this whole change exists to remove. `reject` is this
        // panel's word for the gesture the card calls `delete`; the endings and
        // the verdict are identical.
        const asAsked = ending !== undefined && endingAsAsked(ending, action === "approve" ? "approve" : "delete");
        /**
         * Neither a success nor a failure, and it needs its own tone.
         *
         * The 502 from an approve carries the receipt's ending too, and
         * `unconfirmed` means the box handed the message over and never heard
         * back. Red "Could not send the message." there is a positive claim
         * nothing in this process can support — and one `refreshEmailPending()`
         * later the handled strip below says "Could not be confirmed — check
         * your Sent folder" about the very same draft. Two verdicts on one
         * screen, and the definite one is the one the owner acts on, by mailing
         * the recipient twice. `info` is the amber StatusMessage already has;
         * the words are the strip's own.
         */
        const unconfirmed = ending === "unconfirmed";
        /**
         * The other event that is neither, and the one the chat card had
         * already ruled on.
         *
         * He pressed *Discard* and the message had gone out from Telegram
         * seconds earlier. Red is defensible — the deletion genuinely did not
         * happen — but there is nothing here to fix and everything to look at,
         * and the card settled on amber for this exact event in the same
         * change. Two screens speaking differently about one message is what
         * this whole thing is against, so they say it the same way. The WORDS
         * are the route's and unchanged: "That message was already sent."
         */
        const sentAnyway = action === "reject" && ending === "sent";
        /**
         * The third of them: a 404 the receipts could not explain.
         *
         * `whatBecameOf` found nothing, and THREE different things put it
         * there, which is why the amber says "no idea" rather than naming one:
         *
         *   - another surface is between claiming the draft and the end of its
         *     SMTP conversation, so the message may be going out this second;
         *   - the receipt EXPIRED — they live 24 h (`route.ts`), and a draft
         *     decided before that is indistinguishable here from one that was
         *     never queued;
         *   - `email-pending.json` could not be read at all, so the claim
         *     failed and produced this identical 404.
         *
         * Only the first is a race. The other two are recorded as filed-not-
         * fixed in the PR that introduced this branch: the way out of both is a
         * `kind` of its own from the route, which would let the strip say which
         * one it is instead of guessing. Red "That draft is no longer waiting."
         * over any of the three is a failure claimed over an unknown, and the
         * chat card renders the identical row muted. Narrowed to the stale
         * answer by `kind === "gone"`: a 409 with no account, a 400 or a 502 the
         * mail server spoke carry their own kinds and stay red, because those
         * really are this click failing.
         */
        const endingUnknown = data?.kind === "gone" && ending === undefined;
        setEmailMsg({
          type: unconfirmed || sentAnyway || endingUnknown ? "info" : asAsked ? "success" : "error",
          message: unconfirmed
            ? t("settings.emailHandledUnconfirmed")
            : data?.error || t("settings.emailApproveFailed"),
        });
        // The route claims a draft before it sends, so a failed send has
        // already taken it out of the queue and refreshEmailPending() is about
        // to remove the row. Hold what it handed back, or the message the
        // owner approved disappears from the screen with the error.
        const lost: unknown = data?.draft;
        if (lost && typeof lost === "object") {
          const d = lost as Partial<LostDraft>;
          if (Array.isArray(d.to) && typeof d.subject === "string" && typeof d.body === "string") {
            setEmailLostDraft({ to: d.to.map(String), subject: d.subject, body: d.body, unconfirmed });
          }
        }
      } else {
        setEmailMsg({
          type: "success",
          message: action === "approve" ? t("settings.emailApproved") : t("settings.emailRejected"),
        });
      }
    } catch (err) {
      setEmailMsg({ type: "error", message: err instanceof Error ? err.message : t("settings.emailApproveFailed") });
    } finally {
      setEmailPendingBusy(null);
      refreshEmailPending();
      refreshEmailStatus();
    }
  };

  const saveEmail = async () => {
    if (!emailAddress.trim()) {
      setEmailMsg({ type: "error", message: t("settings.emailEnterAddress") });
      return;
    }
    if (!emailPassword) {
      setEmailMsg({ type: "error", message: t("settings.emailEnterPassword") });
      return;
    }
    emailSaveControllerRef.current?.abort();
    const controller = new AbortController();
    emailSaveControllerRef.current = controller;
    setEmailSaving(true);
    setEmailMsg(null);
    try {
      const res = await settingsJobFetch("/setup-api/email/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          address: emailAddress.trim(),
          password: emailPassword,
          smtpHost: emailHost.trim(),
          smtpPort: Number(emailPort) || 587,
          mode: emailMode,
          askBeforeSend: emailAskBeforeSend,
          // Only ever the EXPLICIT override. Left blank, the device derives it
          // from the outgoing server (smtp.gmail.com -> imap.gmail.com).
          imapHost: emailMode === "send" ? "" : emailImapHost.trim(),
          allowedSenders: emailMode === "answer" ? emailAllowedSenders : "",
        }),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setEmailMsg({ type: "error", message: data?.error || t("settings.failedSave") });
        return;
      }
      // The app password is in memory for as long as this panel is open;
      // drop it the moment the device has accepted it.
      setEmailPassword("");
      setEmailReconfigure(false);
      refreshEmailPending();
      setEmailMsg({
        type: data.warning ? "error" : "success",
        message: data.warning || t("settings.emailConfigured"),
      });
      refreshEmailStatus();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setEmailMsg({ type: "error", message: err instanceof Error ? err.message : t("settings.failedSave") });
    } finally {
      if (!controller.signal.aborted) setEmailSaving(false);
    }
  };

  const sendTestEmail = async () => {
    setEmailTesting(true);
    setEmailMsg(null);
    try {
      const res = await fetch("/setup-api/email/test", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setEmailMsg({ type: "error", message: data?.error || t("settings.emailTestFailed") });
        return;
      }
      setEmailMsg({
        type: "success",
        message: t("settings.emailTestSent", { address: emailStatus?.address || "" }),
      });
    } catch (err) {
      setEmailMsg({ type: "error", message: err instanceof Error ? err.message : t("settings.emailTestFailed") });
    } finally {
      setEmailTesting(false);
    }
  };

  const disconnectEmail = async () => {
    setEmailSaving(true);
    setEmailMsg(null);
    try {
      const res = await settingsJobFetch("/setup-api/email/configure", { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setEmailMsg({ type: "error", message: data?.error || t("settings.failedSave") });
        return;
      }
      setEmailReconfigure(false);
      setEmailMode("send");
      setEmailPending([]);
      // The receipts go with the queue — the route clears them server-side for
      // the same reason, and leaving them on screen would keep the disconnected
      // account's recipients and subjects up until the next poll.
      setEmailHandled([]);
      // And the same for the one draft this panel keeps in full. It is rendered
      // on its own condition, not on `configured`, so a failed send from the
      // account just disconnected would sit there — recipients, subject and
      // body — until another approval happened to fail.
      setEmailLostDraft(null);
      setEmailMsg({ type: "success", message: t("settings.emailDisconnected") });
      refreshEmailStatus();
    } catch (err) {
      setEmailMsg({ type: "error", message: err instanceof Error ? err.message : t("settings.failedSave") });
    } finally {
      setEmailSaving(false);
    }
  };

  return {
    emailStatus,
    setEmailStatus,
    emailAddress,
    setEmailAddress,
    emailPassword,
    setEmailPassword,
    emailShowPassword,
    setEmailShowPassword,
    emailHost,
    setEmailHost,
    emailPort,
    setEmailPort,
    emailMode,
    setEmailMode,
    emailImapHost,
    setEmailImapHost,
    emailAllowedSenders,
    setEmailAllowedSenders,
    emailAskBeforeSend,
    setEmailAskBeforeSend,
    emailPending,
    setEmailPending,
    emailHandled,
    setEmailHandled,
    emailPendingBusy,
    setEmailPendingBusy,
    emailLostDraft,
    setEmailLostDraft,
    emailSaving,
    setEmailSaving,
    emailTesting,
    setEmailTesting,
    emailReconfigure,
    setEmailReconfigure,
    emailMsg,
    setEmailMsg,
    emailSaveControllerRef,
    chatApproval,
    setChatApproval,
    chatApprovalToken,
    setChatApprovalToken,
    chatApprovalBusy,
    setChatApprovalBusy,
    refreshEmailStatus,
    refreshEmailPending,
    refreshChatApproval,
    emailPanelVisible,
    submitChatApproval,
    openEmailReconfigure,
    decidePending,
    saveEmail,
    sendTestEmail,
    disconnectEmail,
  };
}
