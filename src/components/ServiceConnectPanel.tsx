"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { problemText, SIGN_IN_PROBLEMS, type ConnectionState, type ConnectionStatus } from "@/lib/connections/status";
import { useT } from "@/lib/i18n";
import { Button, ButtonLink, Buttons, CopyButton, Dialog, Note, Pad, Row, Section, Status } from "./kit";

type Service = "microsoft" | "slack";
const ICON: Record<Service, string> = { microsoft: "mail", slack: "tag" };
const STATES: readonly ConnectionState[] = ["none", "waiting", "connected", "expired"];
/** How often the card looks whether a sign-in in another tab came back. */
const LOOK_MS = 3_000;
/** Where the owner takes ClawBox's permission back at Microsoft, which gives an app no way to do it. */
const MICROSOFT_APPS = ["https://myapplications.microsoft.com", "https://account.microsoft.com"];

function asStatus(body: unknown): ConnectionStatus | null {
  const status = body as ConnectionStatus | null;
  return status && typeof status.configured === "boolean" && STATES.includes(status.state) ? status : null;
}

/** Text with its `{a}` and `{b}` as the links they stand for. */
function Linked({ text, links }: { text: string; links: Record<string, string> }) {
  return text.split(/(\{\w+\})/).map((part) => {
    const href = links[part.slice(1, -1)];
    return href ? <a key={part} className="k-link" href={href} target="_blank" rel="noopener noreferrer">{new URL(href).host}</a> : part;
  });
}

/**
 * One account in Settings → Connections (TASK-3709): its state in plain words,
 * Connect and Disconnect. It never holds a token: the box does, and answers
 * with the state alone. While a sign-in is out it asks until that is back.
 */
export default function ServiceConnectPanel({ service }: { service: Service }) {
  const { t } = useT();
  const [status, setStatus] = useState<ConnectionStatus | null>(null);
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The key of the sentence that says what went wrong. */
  const [problem, setProblem] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  /** The service's sign-in page, kept only when the browser did not let this page open it. */
  const [signInUrl, setSignInUrl] = useState<string | null>(null);

  /** Goes up when a button's request goes out and when it is answered: a look from before that says how it was. */
  const presses = useRef(0);

  /** Ask the box, and draw what it says. `what`: a button's route; none is a plain look. `shown`: the account to disconnect, and no other. */
  const ask = useCallback(async (what?: "start" | "poll" | "disconnect", shown?: string | null): Promise<Record<string, unknown> | null> => {
    const button = what === "start" || what === "disconnect";
    if (button) presses.current++;
    const since = presses.current;
    const answer = await fetch(`/setup-api/${service}/connect${what ? `/${what}` : ""}`, what
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(shown ? { account: shown } : {}) }
      : { cache: "no-store" }).then((r) => r.json(), () => null).catch(() => null) as Record<string, unknown> | null;
    if (button) presses.current++;
    else if (since !== presses.current) return null;
    const next = asStatus(answer);
    if (next) setStatus(next);
    const said = SIGN_IN_PROBLEMS.find((one) => one === (answer?.problem ?? answer?.code));
    if (said) setProblem(problemText(said));
    // Connected from another window meanwhile.
    else if (answer?.code === "already_connected") return ask();
    else if (answer?.revoked === false) setProblem("set.connections.slackNotRevoked");
    // A look that failed says nothing about the sign-in; a button that did nothing has to.
    else if (!next && button) setProblem("set.connections.problem.failed");
    return answer;
  }, [service]);

  useEffect(() => { void ask().finally(() => setAsked(true)); }, [ask]);

  const waiting = status?.state === "waiting";
  const withCode = !!status?.code;
  const everyMs = status?.code?.everyMs ?? LOOK_MS;
  useEffect(() => {
    if (!waiting) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout>;
    // Counted from the last answer, as the box counts for Microsoft: a look that comes sooner is one it does not pass on.
    const next = () => { timer = setTimeout(() => { void ask(withCode ? "poll" : undefined).finally(() => { if (!over) next(); }); }, everyMs); };
    next();
    return () => { over = true; clearTimeout(timer); };
  }, [waiting, withCode, everyMs, ask]);

  async function press(what: "start" | "disconnect", shown?: string | null) {
    setBusy(true);
    setProblem(null);
    setSignInUrl(null);
    // The service's page opens in a tab of its own, which a browser allows only inside the click. It closes again when there is a code to type instead.
    const tab = what === "start" ? window.open("", "_blank") : null;
    if (tab) tab.opener = null;
    const url = (await ask(what, shown))?.url;
    if (typeof url !== "string") tab?.close();
    else if (tab) tab.location.href = url;
    else setSignInUrl(url);
    setBusy(false);
  }

  const { state = "none", account = null, code } = status ?? {};
  const kept = state === "connected" || state === "expired";
  const says = !status ? t(asked ? "set.noAnswer" : "set.home.checking")
    : state === "connected" ? t("settings.googleConnect.connectedAs", { email: account ?? "" })
      : state === "expired" ? t("set.connections.expired")
        : !status.configured ? t("set.connections.unavailable")
          : t(waiting ? "set.connections.waiting" : "settings.googleConnect.notConnected");
  const id = `set-${service}`;

  return (
    <Section id={id} testId={`${service}-connect-panel`} title={t(`set.connections.${service}`)} about={t(`set.connections.${service}About`)}>
      <Row wrap={kept} icon={ICON[service]} label={<span data-testid={`${service}-connect-state`}>{says}</span>} help={state === "expired" ? account : undefined} data={{ "data-state": state }}>
        {state === "connected" && <Status tone="good">{t("connected")}</Status>}
        {status?.configured && (state === "none" || state === "expired") && <Button small busy={busy} onClick={() => void press("start")} testId={`${service}-connect-connect`}>{t(busy ? "settings.googleConnect.working" : "settings.connect")}</Button>}
        {waiting && <Button small kind="quiet" busy={busy} onClick={() => void press("disconnect")} testId={`${service}-connect-cancel`}>{t("cancel")}</Button>}
        {kept && <Button small kind="quiet" tone="bad" busy={busy} onClick={() => setLeaving(true)} testId={`${service}-connect-disconnect`}>{t("settings.googleConnect.disconnect")}</Button>}
      </Row>
      {waiting && code && (
        <Pad testId={`${service}-connect-code`}>
          <p>{t("set.connections.microsoftStep")}</p>
          <p className="k-mono" style={{ fontSize: 26, fontWeight: 620, letterSpacing: "0.06em" }}>{code.userCode}</p>
          <Buttons>
            <CopyButton text={code.userCode} label={t("copy")} done={t("copied")} />
            <ButtonLink small icon="open_in_new" href={code.url} testId={`${service}-connect-open`}>{t("set.connections.microsoftOpen")}</ButtonLink>
          </Buttons>
        </Pad>
      )}
      {waiting && !code && (
        <Pad>
          <p>{t(service === "microsoft" ? "set.connections.microsoftTab" : "set.connections.slackStep")}</p>
          {signInUrl && <Buttons><ButtonLink small icon="open_in_new" href={signInUrl} testId={`${service}-connect-open`}>{t(`set.connections.${service}Open`)}</ButtonLink></Buttons>}
        </Pad>
      )}
      {problem && <Pad><Note tone="bad" testId={`${service}-connect-problem`}>{t(problem)}</Note></Pad>}
      <Dialog open={leaving} onClose={() => setLeaving(false)} describedBy={`${id}-leave`} title={t("settings.googleConnect.disconnect")}
        actions={<><Button onClick={() => setLeaving(false)}>{t("cancel")}</Button><Button kind="danger" onClick={() => { setLeaving(false); void press("disconnect", account); }}>{t("settings.googleConnect.disconnect")}</Button></>}>
        <p><strong>{account}</strong></p>
        <p id={`${id}-leave`}><Linked text={t(`set.connections.${service}Leave`)} links={{ work: MICROSOFT_APPS[0], personal: MICROSOFT_APPS[1] }} /></p>
      </Dialog>
    </Section>
  );
}
