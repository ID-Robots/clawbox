"use client";

import { Fragment, useState } from "react";
import { CODING_PROVIDER_NAME_KEY } from "@/lib/coding-provider";
import { useT } from "@/lib/i18n";
import { dispatchOpenSettingsSection } from "@/lib/ui-events";
import CodingAgentAnthropicCard from "../../CodingAgentAnthropicCard";
import CodingAgentFolderPicker from "../../CodingAgentFolderPicker";
import CodingAgentOpenAICard from "../../CodingAgentOpenAICard";
import DeviceCodeCard from "../../DeviceCodeCard";
import { Button, Fold, InKit, Note, Pad, Row, Section, Status, Tag } from "../../kit";
import Ask from "../Ask";
import type { SettingsState } from "../use-settings";
import { Refused, useRefusedFold } from "./parts";

/** Where the work goes. The folder is chosen, never typed (CodingAgentFolderPicker). */
export function Folder({ s, open }: { s: SettingsState; /** Asked for: it opens with the page. */ open?: boolean }) {
  const { t } = useT();
  const [picking, setPicking] = useState(false);
  const dir = s.status?.defaultDirectory ?? null;
  const fold = useRefusedFold(s, "folder", open);
  return (
    <Fold {...fold} icon="folder" title={t("codingAgent.folderLabel")} about={t("codingAgent.app.folderAbout")} buttonTestId="coding-agent-settings-folder">
      <Row icon="folder" wrap label={<span className={dir ? "k-mono" : undefined} data-testid="coding-agent-folder" data-value={dir ?? ""}>{dir ?? t("codingAgent.folderUnset")}</span>}>
        <Button icon="folder_open" onClick={() => setPicking(true)} testId="coding-agent-folder-browse">{t("codingAgent.app.chooseFolder")}</Button>
      </Row>
      <Refused s={s} place="folder" />
      {picking && <CodingAgentFolderPicker initialDir={dir} onPick={(path) => { setPicking(false); s.pickDirectory(path); }} onClose={() => setPicking(false)} testId="coding-agent-folder-picker" />}
    </Fold>
  );
}

/**
 * Which account pays. Drawn only by a server that answers with the list. Under each account that can be the owner's own, its own fold:
 * a key pasted there is what makes "Connect" beside its name possible, so until then the button beside the name opens that fold.
 */
export function Accounts({ s }: { s: SettingsState }) {
  const { t } = useT();
  const { status, connectedProviders, saving } = s;
  const [own, setOwn] = useState<string | null>(null);
  const all = status?.providers ?? [];
  if (all.length === 0) return null;
  const name = (id: (typeof all)[number]) => t(CODING_PROVIDER_NAME_KEY[id]);
  return (
    <Section
      title={t("codingAgent.app.whoPays")} about={t("codingAgent.app.whoPaysAbout")} testId="coding-agent-providers"
      action={<Button kind="quiet" small icon="tune" onClick={() => dispatchOpenSettingsSection("ai")} testId="coding-agent-providers-setup">{t("codingAgent.providers.setUp")}</Button>}
    >
      {all.map((id) => {
        const connected = connectedProviders.includes(id);
        const verdict = s.providerVerdicts.find((v) => v.id === id);
        // Set up = its own credential is there. The box's shared problems (the coding tool, the wrapper) stop every account alike and are
        // said at the top; they do not grey one account.
        const setUp = !verdict || verdict.problems.length === 0;
        const last = connected && connectedProviders.length === 1;
        const first = status?.provider === id;
        // An account nobody chose is no fault: only one in use that stopped working is said in its colour, with the reason.
        const why = !setUp ? <span className={connected ? "co-warn" : undefined} data-testid={`coding-agent-provider-${id}-not-set-up`}>{connected ? t("codingAgent.providers.notSetUp", { provider: name(id), reason: verdict!.problems.join(" ") }) : t("codingAgent.app.accountNotSetUp")}</span>
          : last ? t("codingAgent.providers.lastOne") : undefined;
        const Card = id === "anthropic" && all.length > 1 ? CodingAgentAnthropicCard : id === "openai" ? CodingAgentOpenAICard : null;
        return (
          <Fragment key={id}>
          <Row
            icon={id === "local" ? "memory" : "account_balance_wallet"} wrap testId={`coding-agent-provider-${id}`} data={{ "data-connected": String(connected) }} help={why}
            label={<>{name(id)}{first && <> <Tag>{t("codingAgent.providers.default")}</Tag></>}</>}
          >
            {connected && <Status tone="good" testId={`coding-agent-provider-${id}-connected`}>{t("codingAgent.providers.connected")}</Status>}
            {/* Which connected account a task on its own, and a role left on Default, runs on. */}
            {connected && !first && <Button small disabled={saving} onClick={() => void s.saveSetting({ provider: id }, "providers", t("codingAgent.providerFailed"))} testId={`coding-agent-provider-default-${id}`}>{t("codingAgent.providers.makeDefault")}</Button>}
            {connected && !last && <Button small kind="quiet" disabled={saving} onClick={() => void s.disconnectProvider(id)} testId={`coding-agent-provider-disconnect-${id}`}>{t("codingAgent.providers.disconnect")}</Button>}
            {/* In use and broken too: its own card is where a new key goes in. */}
            {!setUp && <Button small onClick={() => (Card ? setOwn(id) : dispatchOpenSettingsSection("ai"))} testId={`coding-agent-provider-setup-${id}`}>{t("codingAgent.app.accountSetUp")}</Button>}
            {!connected && setUp && <Button small disabled={saving} onClick={() => void s.saveSetting({ providers: [...connectedProviders, id] }, "providers", t("codingAgent.providerFailed"))} testId={`coding-agent-provider-connect-${id}`}>{t("codingAgent.providers.connect")}</Button>}
          </Row>
          {Card && (setUp || own === id) && <Card open={own === id} onToggle={(open) => setOwn(open ? id : null)} onChanged={() => void s.refreshStatus()} />}
          </Fragment>
        );
      })}
      {/* The owner's own access, for a server that knows the selector at all, whichever account is chosen: connecting it is what a box has
          to do BEFORE it is chosen, so hiding it behind the choice would leave nothing to press. Anthropic's stays where only its row is missing. */}
      {all.length > 1 && !all.includes("anthropic") && <CodingAgentAnthropicCard open={own === "anthropic"} onToggle={(open) => setOwn(open ? "anthropic" : null)} onChanged={() => void s.refreshStatus()} />}
      {/* Under the local-only AI lock the box's engine is the one account: said, so the owner knows why the others are not in the list. */}
      {status?.cloudAiLocked && (
        <Pad><Note testId="coding-agent-providers-locked">{status.localEngineModel ? t("codingAgent.providers.locked", { model: status.localEngineModel }) : t("codingAgent.providers.lockedNoEngine")}</Note></Pad>
      )}
      {s.rolesReset && (
        <Pad>
          <Note tone="warn" testId="coding-agent-providers-roles-reset">
            {t("codingAgent.providers.rolesReset", { roles: s.rolesReset.roles.map((role) => t(`codingAgent.roleModels.${role}`)).join(", "), provider: name(s.rolesReset.provider) })}
          </Note>
        </Pad>
      )}
      <Refused s={s} place="accounts" />
    </Section>
  );
}

/** GitHub. gh keeps the token and lends it to git; ClawBox never handles it. Shown only when gh is on the box at all. */
export function GitHub({ s }: { s: SettingsState }) {
  const { t } = useT();
  const { github, deviceLogin } = s;
  const [asking, setAsking] = useState(false);
  if (!github?.installed) return null;
  // "Not connected" is said only when that is what was found: a github.com that could not be asked, and a gh that would not start, are
  // different faults with different ways out.
  const state = github.connected ? <Status tone="good">{t("codingAgent.app.connectedAs")} <strong data-testid="coding-agent-github-login">{github.login}</strong></Status>
    : github.reason === "unreachable" ? <Status tone="warn" testId="coding-agent-github-unreachable">{t("codingAgent.githubUnreachable")}</Status>
      : github.reason === "not_runnable" ? <Status tone="warn" testId="coding-agent-github-not-runnable">{t("codingAgent.githubNotRunnable")}</Status>
        : t("codingAgent.githubOff");
  return (
    <Section title="GitHub" about={t("codingAgent.app.githubAbout")} testId="coding-agent-github-card">
      <Row icon="cloud_upload" wrap label={t("codingAgent.app.githubAccount")} help={state}>
        {/* Not offered to a gh that would not start: the flow ends by handing the token to that very binary. */}
        {github.reason !== "not_runnable" && !deviceLogin && (
          <Button small={github.connected} busy={s.busy === "gh-connect"} onClick={() => void s.connectGithub()} testId="coding-agent-github-connect">{github.connected ? t("codingAgent.githubReconnect") : t("codingAgent.githubConnect")}</Button>
        )}
        {github.connected && <Button small kind="quiet" busy={s.busy === "gh-out"} onClick={() => setAsking(true)} testId="coding-agent-github-signout">{t("codingAgent.githubOut")}</Button>}
      </Row>
      {/* A device login in flight: the code, big and selectable, and a TAPPABLE link — `gh auth login` in a terminal on a phone tries to
          open a browser on the box and buries the address. The card polls; nothing else to type on this device. */}
      {deviceLogin && (
        <Pad>
          <div className="co-code" data-testid="coding-agent-github-device">
            <InKit value={true}>
              <DeviceCodeCard
                code={deviceLogin.userCode} verificationUrl={deviceLogin.verificationUri} polling onNewCode={() => void s.connectGithub()} testId="coding-agent-github-device-code"
                actions={
                  <>
                    <Button kind="quiet" onClick={s.cancelGithubLogin} testId="coding-agent-github-device-cancel">{t("codingAgent.githubDeviceCancel")}</Button>
                    <Button kind="quiet" onClick={s.connectGithubTerminal} testId="coding-agent-github-device-terminal">{t("codingAgent.githubDeviceTerminal")}</Button>
                  </>
                }
              />
            </InKit>
          </div>
        </Pad>
      )}
      <Refused s={s} place="github" />
      <Ask open={asking} title={t("codingAgent.app.signOutAsk")} yes={t("codingAgent.githubOut")} onNo={() => setAsking(false)} onYes={() => { setAsking(false); void s.disconnectGithub(); }} testId="coding-agent-github-signout">
        {t("codingAgent.app.signOutAbout")}
      </Ask>
    </Section>
  );
}
