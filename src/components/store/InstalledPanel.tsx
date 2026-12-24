"use client";

import { Button, Buttons, Field, Loading, Note, Row, SecretField, Section, Select, State, Status, Switch } from "@/components/kit";
import { useT } from "@/lib/i18n";
import type { InstalledApp } from "./use-installed-app";

/** On or off, and what the app needs to be told: in the app's own window, and on its page in the Store. */
export default function InstalledPanel({ app, appId }: { app: InstalledApp; appId: string }) {
  const { t } = useT();
  if (app.loading) return <Loading label={t("installed.loading")} rows={2} />;
  if (app.missing) return <State icon="help" title={t("installed.notInstalled")}>{t("installed.notInstalledHint")}</State>;
  const tools = app.skillInfo?.requiredBins ?? [];
  const said = app.saveResult;
  return (
    <>
      <Section>
        <Row icon="smart_toy" label={t("installed.skillEnabled")} help={app.toggleError ? <Status tone="bad" live>{t("installed.toggleFailed")}</Status> : app.toggling ? t("installed.saving") : app.enabled ? t("installed.agentCanUse") : t("installed.inactive")}>
          <Switch on={app.enabled} onChange={() => { void app.toggle(); }} busy={app.toggling} label={t("installed.enableSkillAria")} />
        </Row>
        {!app.failed && app.fields.length === 0 && <Row icon="check_circle" label={t("installed.noConfig")} help={t("installed.worksOutOfBox")} />}
      </Section>
      {app.failed && <Note tone="warn" title={t("installed.loadFailed")}>{t("installed.cliUnavailable")}</Note>}
      {!app.failed && app.fields.length > 0 && (
        <Section title={t("installed.settings")} about={appId === "home-assistant" ? t("installed.haWebhookNote") : undefined}>
          <form className="k-pad k-form" onSubmit={(e) => { e.preventDefault(); void app.save(); }}>
            {tools.length > 0 && <Note tone="warn">{t("installed.missingTools")} <strong>{tools.join(", ")}</strong></Note>}
            {app.fields.map((field) => {
              const value = app.values[field.key];
              if (field.type === "toggle") return <Row key={field.key} label={field.label}><Switch on={!!value} onChange={(on) => app.setValue(field.key, on)} label={field.label} /></Row>;
              if (field.type === "select") return <label key={field.key} className="k-stack">{field.label}<Select value={(value as string) || field.options?.[0] || ""} onChange={(e) => app.setValue(field.key, e.target.value)}>{field.options?.map((one) => <option key={one}>{one}</option>)}</Select></label>;
              const same = { label: field.label, value: (value as string) || "", placeholder: field.placeholder, onChange: (e: { target: { value: string } }) => app.setValue(field.key, e.target.value), autoComplete: "off", spellCheck: false };
              return field.type === "password" ? <SecretField key={field.key} {...same} show={t("ck.eye.show")} hide={t("ck.eye.hide")} /> : <Field key={field.key} {...same} type="text" />;
            })}
            <Buttons>
              <Button kind="main" type="submit" busy={app.saving}>{app.saving ? t("installed.connecting") : t("installed.connect")}</Button>
              {/* A file write, never a probed connection: "saved" says the app may not be able to read it yet. */}
              {said === "connected" && <Status tone="good" live>{t("installed.savedToConfig")}</Status>}
              {said === "saved" && <Status tone="warn" live>{t("installed.saved")}</Status>}
            </Buttons>
            {said === "saved" && <p className="k-small">{t("installed.savedNotWired")}</p>}
            {said === "error" && <p className="k-small st-says" data-tone="bad" role="alert">{t("installed.saveFailed")}</p>}
          </form>
        </Section>
      )}
    </>
  );
}
