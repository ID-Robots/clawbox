"use client";

import { BackgroundTaskInline } from "@/components/BackgroundTaskProgress";
import MailDraftApprovalPanel from "@/components/MailDraftApprovalPanel";
import { useT } from "@/lib/i18n";
import { Button, Buttons, Check, Choices, Field, Fold, Loading, Note, Pad, Row, SecretField, Section, State, Status, Steps, Switch, Verdict } from "@/components/kit";
import type { PageProps } from "../SettingsPage";
import { GMAIL_IMAP_HOST, type EmailMode } from "../state/use-email";
import { ChannelTop } from "./Channels";

/** The three modes, in increasing order of what the assistant may do with the mailbox. */
const MODES: { id: EmailMode; label: string; help: string }[] = [
  { id: "send", label: "settings.emailModeSend", help: "settings.emailModeSendHint" },
  { id: "read", label: "settings.emailModeRead", help: "settings.emailModeReadHint" },
  { id: "answer", label: "settings.emailModeAnswer", help: "settings.emailModeAnswerHint" },
];
type Mail = PageProps["state"]["email"];

/** What became of a draft, each ending in its own words: "not sent" over a deletion or a duplicate would send the owner looking for a fault where there is none. */
function Ending({ entry, t }: { entry: Mail["emailHandled"][number]; t: PageProps["state"]["t"] }) {
  const { locale } = useT();
  switch (entry.kind) {
    case "sent": return <Status tone="good">{t("settings.emailHandledSent", { time: new Date(entry.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) })}</Status>;
    case "rejected": return <Status>{t("settings.emailHandledDeleted")}</Status>;
    case "duplicate": return <Status>{t("settings.emailHandledDuplicate")}</Status>;
    // Never "Not sent": the box handed the message over and never heard back, and a confident "not sent" is how a person sends it twice.
    case "unconfirmed": return <Status tone="warn">{t("settings.emailHandledUnconfirmed")}</Status>;
    case "failed": return <Status tone="bad">{t("settings.emailHandledFailed", { reason: entry.error || "" })}</Status>;
    default: {
      // A sixth member of `EMAIL_ENDINGS` is a COMPILE ERROR here; reached anyway, it answers with the one sentence that claims nothing.
      const unhandled: never = entry.kind;
      void unhandled;
      return <Status tone="warn">{t("settings.emailHandledUnconfirmed")}</Status>;
    }
  }
}

export default function Email(props: PageProps) {
  const { state } = props;
  const { t, channelState, channels, jobFor } = state;
  const mail = state.email;
  const { emailStatus, chatApproval, emailLostDraft: lost } = mail;
  const job = jobFor("email");
  const setUp = emailStatus?.configured === true && !mail.emailReconfigure;
  const unknown = emailStatus === null && channelState("email") !== "unreachable";
  // One main action a page: the waiting email's, else the setup's.
  const waiting = mail.emailPending.length > 0;
  return (
    <div data-testid="settings-section-email" className="set-stack">
      <ChannelTop {...props} title={t("settings.email")} about={t("set.email.about")} />
      <BackgroundTaskInline taskId={job?.id ?? null} testId="settings-channel-job-email" />

      {unknown && <Loading label={t("set.loading")} rows={2} />}
      {emailStatus === null && !unknown && <State icon="cloud_off" title={t("set.noAnswer")} action={<Button onClick={() => { channels.unsettleChannel("email"); void mail.refreshEmailStatus(); }}>{t("set.tryAgain")}</Button>}>{t("set.noAnswerHint")}</State>}

      {/* The draft the owner approved and that did not go out: held here, because the queue has already let go of it. The
          heading is a verdict of its own: over a dropped connection nobody knows, and "not sent" gets the recipient mailed twice. */}
      {lost !== null && (
        <Note tone="warn" live={false} testId="settings-email-lost-draft" title={t(lost.unconfirmed ? "settings.emailApproveUnconfirmedDraft" : "settings.emailApproveFailedDraft")}>
          <p className="k-small">{t("settings.emailPendingTo")}: {lost.to.join(", ")}</p>
          <p><strong>{lost.subject}</strong></p>
          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{lost.body}</p>
        </Note>
      )}

      {/* Everything in a draft is written by the assistant: text, never markup. */}
      {waiting && (
        <Section title={t("set.email.waiting")} testId="settings-email-approvals">
          {mail.emailPending.map((draft, i) => (
            <Pad key={draft.id}>
              <div>
                <p className="k-small">{t("settings.emailPendingTo")}: {draft.to.join(", ")}</p>
                <p className="k-say" style={{ overflowWrap: "anywhere" }}>{draft.subject}</p>
                <p style={{ marginTop: 6, color: "var(--k-ink-2)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{draft.preview}</p>
              </div>
              <Buttons>
                <Button kind={i === 0 ? "main" : "key"} busy={mail.emailPendingBusy === draft.id} disabled={mail.emailPendingBusy !== null} onClick={() => void mail.decidePending(draft.id, "approve")}>{t("settings.emailApprove")}</Button>
                <Button kind="quiet" tone="bad" disabled={mail.emailPendingBusy !== null} onClick={() => void mail.decidePending(draft.id, "reject")}>{t("settings.emailReject")}</Button>
              </Buttons>
            </Pad>
          ))}
        </Section>
      )}

      {setUp && emailStatus && (
        <Section title={t("set.email.account")}>
          <Row wrap label={t("settings.emailConnected", { address: emailStatus.address || "" })} help={`${emailStatus.smtpHost}:${emailStatus.smtpPort}`}><Status tone="good">{t("set.telegram.works")}</Status></Row>
          <Row label={t("settings.emailMode")} value={t(MODES.find((one) => one.id === emailStatus.mode)?.label ?? MODES[0].label)} help={emailStatus.inboundSupported ? t(emailStatus.inbound ? "settings.emailInboundOn" : "settings.emailInboundOff") : undefined} />
          <Row label={t("settings.emailAskBeforeSend")} value={t(emailStatus.askBeforeSend ? "set.on" : "set.off")} />
          <Pad>
            <Buttons>
              <Button busy={mail.emailTesting} onClick={() => void mail.sendTestEmail()}>{mail.emailTesting ? t("settings.emailSendingTest") : t("settings.emailSendTest")}</Button>
              <Button kind="quiet" onClick={mail.openEmailReconfigure}>{t("settings.emailReconfigure")}</Button>
              <Button kind="quiet" tone="bad" disabled={mail.emailSaving || job !== null} onClick={() => void mail.disconnectEmail()}>{t("settings.emailDisconnect")}</Button>
            </Buttons>
          </Pad>
        </Section>
      )}
      {!mail.emailReconfigure && <Verdict said={mail.emailMsg} />}

      {/* What became of the ones that no longer wait; it fades by itself, the receipts live a day. */}
      {mail.emailHandled.length > 0 && (
        <Section title={t("settings.emailHandled")} testId="settings-email-handled">
          {mail.emailHandled.map((entry) => (
            <Row key={entry.id} wrap label={entry.subject} help={`${t("settings.emailPendingTo")}: ${entry.to.join(", ")}`} data={{ "data-outcome-id": entry.id, "data-outcome-kind": entry.kind }}><Ending entry={entry} t={t} /></Row>
          ))}
        </Section>
      )}

      {(emailStatus?.configured === false || mail.emailReconfigure) && (
        <>
          <Section title={t("settings.emailGuideTitle")}>
            <Pad>
              <Steps>
                <li>{t("settings.emailGuideStep1")}</li>
                <li>{t("settings.emailGuideStep2")} <a className="k-link" href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener noreferrer">{t("settings.emailGuideLink")}</a></li>
                <li>{t("settings.emailGuideStep3")}</li>
              </Steps>
              <p className="k-small">{t("settings.emailGuideOther")}</p>
              <Field id="settings-email-address" type="email" label={t("settings.emailAddress")} placeholder="you@gmail.com" spellCheck={false} autoComplete="off" value={mail.emailAddress} onChange={(e) => { mail.setEmailAddress(e.target.value); mail.setEmailMsg(null); }} />
              <SecretField id="settings-email-password" label={t("settings.emailAppPassword")} show={t("login.showPassword")} hide={t("login.hidePassword")} placeholder="abcd efgh ijkl mnop" help={t("settings.emailSecurityNote")} value={mail.emailPassword}
                onChange={(e) => { mail.setEmailPassword(e.target.value); mail.setEmailMsg(null); }} onKeyDown={(e) => { if (e.key === "Enter" && job === null && !mail.emailSaving) void mail.saveEmail(); }} />
            </Pad>
          </Section>
          {/* ONE choice: "answers senders but may not read them" is not a thing, and two switches would spell it. */}
          <Section title={t("settings.emailMode")}>
            <Choices label={t("settings.emailMode")} name="settings-email-mode" value={mail.emailMode} onPick={(id) => { mail.setEmailMode(id); mail.setEmailMsg(null); }}
              options={MODES.map((one) => {
                // "Answer senders" is Hermes' own; on OpenClaw it is shown with the reason, not silently missing.
                const off = one.id === "answer" && !emailStatus?.inboundSupported;
                return { id: one.id, label: t(one.label), help: t(off ? "settings.emailModeAnswerUnavailable" : one.help), disabled: off, testId: `settings-email-mode-${one.id}` };
              })} />
            {mail.emailMode === "answer" && <Pad><Field id="settings-email-allowed" label={t("settings.emailAllowedSenders")} help={t("settings.emailAllowedSendersHint")} placeholder="you@work.com, colleague@work.com" spellCheck={false} autoComplete="off" value={mail.emailAllowedSenders} onChange={(e) => { mail.setEmailAllowedSenders(e.target.value); mail.setEmailMsg(null); }} /></Pad>}
            <Check on={mail.emailAskBeforeSend} onChange={(on) => { mail.setEmailAskBeforeSend(on); mail.setEmailMsg(null); }} label={t("settings.emailAskBeforeSend")} help={t("settings.emailAskBeforeSendHint")} testId="settings-email-ask-before-send" />
          </Section>
          <Fold icon="dns" title={t("set.email.server")} about={t("set.email.serverAbout")} buttonTestId="settings-email-server">
            <Pad>
              <div className="k-join">
                <Field id="settings-email-host" label={t("settings.emailHost")} spellCheck={false} autoComplete="off" value={mail.emailHost} onChange={(e) => { mail.setEmailHost(e.target.value); mail.setEmailMsg(null); }} />
                <div style={{ width: 96 }}><Field id="settings-email-port" label={t("settings.emailPort")} inputMode="numeric" value={mail.emailPort} onChange={(e) => { mail.setEmailPort(e.target.value.replace(/[^0-9]/g, "")); mail.setEmailMsg(null); }} /></div>
              </div>
              {mail.emailMode !== "send" && <Field id="settings-email-imap" label={t("settings.emailImapHost")} help={t("settings.emailImapHostHint")} placeholder={GMAIL_IMAP_HOST} spellCheck={false} autoComplete="off" value={mail.emailImapHost} onChange={(e) => { mail.setEmailImapHost(e.target.value); mail.setEmailMsg(null); }} />}
            </Pad>
          </Fold>
          {mail.emailReconfigure && <Verdict said={mail.emailMsg} />}
          <Buttons>
            <Button kind={waiting ? "key" : "main"} busy={mail.emailSaving} disabled={job !== null || !mail.emailAddress.trim() || !mail.emailPassword} onClick={() => void mail.saveEmail()}>{mail.emailSaving ? t("connecting") : t("settings.connect")}</Button>
            {mail.emailReconfigure && <Button kind="quiet" onClick={() => { mail.setEmailReconfigure(false); mail.setEmailMsg(null); mail.setEmailPassword(""); }}>{t("cancel")}</Button>}
          </Buttons>
        </>
      )}

      {/* Only with an account, and only when the owner asked to be asked: with that off there is nothing to approve. */}
      {emailStatus?.configured && emailStatus.askBeforeSend && (
        <Fold icon="forum" title={t("settings.emailChatApproval")} about={chatApproval?.botConfigured ? t("settings.emailChatApprovalConnected", { bot: chatApproval.botUsername ?? "" }) : undefined} testId="settings-email-chat-approval" buttonTestId="settings-email-chat-approval-open">
          <Pad><p className="k-small">{t("settings.emailChatApprovalHelp")}</p></Pad>
          {chatApproval?.botConfigured ? (
            <>
              <Row label={t("settings.emailChatApprovalOn")} help={t("settings.emailChatApprovalConnected", { bot: chatApproval.botUsername ?? "" })}>
                <Switch on={chatApproval.enabled} label={t("settings.emailChatApprovalOn")} disabled={mail.chatApprovalBusy} onChange={(on) => void mail.submitChatApproval({ enabled: on })} testId="settings-email-chat-approval-toggle" />
              </Row>
              <Pad>
                {chatApproval.ownerChats === 0 && <Note tone="warn" live={false} testId="settings-email-chat-approval-no-peers">{t("settings.emailChatApprovalNoPeers")}</Note>}
                <Buttons><Button kind="quiet" tone="bad" disabled={mail.chatApprovalBusy} onClick={() => void mail.submitChatApproval(null)}>{t("settings.emailChatApprovalDisconnect")}</Button></Buttons>
              </Pad>
            </>
          ) : (
            <Pad>
              <div className="k-join">
                <SecretField label={t("settings.emailChatApprovalToken")} show={t("set.show")} hide={t("set.hide")} value={mail.chatApprovalToken} onChange={(e) => mail.setChatApprovalToken(e.target.value)} testId="settings-email-chat-approval-token" />
                <Button busy={mail.chatApprovalBusy} disabled={mail.chatApprovalToken.trim().length === 0} onClick={() => void mail.submitChatApproval({ botToken: mail.chatApprovalToken.trim(), enabled: true })}>{t("settings.emailChatApprovalConnect")}</Button>
              </div>
            </Pad>
          )}
        </Fold>
      )}
      {/* The send service an e-mail draft goes out through, on a person's press in the chat.
          Independent of the account above; the owner's alone (it draws nothing for anyone else). */}
      <MailDraftApprovalPanel />
    </div>
  );
}
