"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, ButtonLink, Buttons, Check, Field, Fold, Icon, Loading, Note, Pad, PageHeader, Row, Section, State, Status } from "@/components/kit";
import { useT } from "@/lib/i18n";
import type { MySkill, MySkills as Answer, SkillFile, SkillScreen, UploadOff } from "@/lib/my-skills";
import "./store.css";

/**
 * "My skills" (TASK-4110): the skills made on this box, and one button that
 * puts one in the ClawBox Store. The App Store and Hermes Skills draw this same
 * page, to the owner only. What is listed, what goes public and what stops it
 * are the server's (src/lib/my-skills.ts); this shows it and takes the yeses.
 */
const ROUTE = "/setup-api/apps/my-skills";
/** A longer file is there to be opened, not laid out at once. */
const OPEN_CHARS = 20_000;

interface Said {
  ok?: boolean;
  code?: string;
  screen?: SkillScreen;
  version?: string;
  storeUrl?: string;
}

/** The route's answer; null when there was none. Never throws. */
async function ask<T extends Said>(query = "", body?: unknown): Promise<T | null> {
  try {
    const res = await fetch(`${ROUTE}${query}`, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** Why uploading is off, as one of the page's own sentences. */
function offKey(off: UploadOff): string {
  if (off === "skills_not_taken") return "st.own.off.skills";
  if (off === "not_linked" || off === "token_rejected") return "st.own.off.account";
  return off === "coming_soon" ? "st.own.off.plan" : "st.own.off.store";
}
/** The refusals with a sentence of their own; any other gets the plain one. */
const REFUSALS: Record<string, string> = {
  changed: "st.own.e.changed", confirm: "st.own.e.changed", slug: "st.own.e.slug", slug_taken: "st.own.e.slugTaken", no_description: "st.own.e.noDescription", name_too_long: "st.own.e.nameTooLong",
  too_large: "st.own.e.tooLarge", package_too_large: "st.own.e.tooLarge", not_found: "st.own.e.notFound", unanswered: "st.own.e.unanswered",
  not_linked: "st.own.off.account", token_rejected: "st.own.off.account", coming_soon: "st.own.off.plan", skills_not_taken: "st.own.off.skills",
  store_unavailable: "st.own.off.store", unreachable: "st.own.off.store", upstream: "st.own.off.store",
};
const refusalKey = (code: string | undefined) => REFUSALS[code ?? ""] ?? "st.own.e.failed";

export default function MySkills() {
  const { t } = useT();
  const [list, setList] = useState<Answer | null>(null);
  const [failed, setFailed] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const box = useRef<HTMLElement>(null);
  const cameFrom = useRef<string | null>(null);
  const asked = useRef(0);

  const load = useCallback(async () => {
    const mine = ++asked.current;
    const answer = await ask<Said & Answer>();
    if (mine !== asked.current) return;
    const good = answer?.ok === true && Array.isArray(answer.skills);
    setFailed(!good);
    if (good) setList(answer);
  }, []);
  useEffect(() => {
    // The list is the box's to say; asking is what this effect is for.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    return () => { asked.current += 1; };
  }, [load]);
  // Back to the row it was opened from.
  useLayoutEffect(() => {
    if (openId || !cameFrom.current) return;
    for (const row of box.current?.querySelectorAll<HTMLElement>("[data-own-skill]") ?? []) if (row.dataset.ownSkill === cameFrom.current) row.focus();
    cameFrom.current = null;
  }, [openId]);

  if (openId) return <OneSkill key={openId} id={openId} onBack={() => { setOpenId(null); void load(); }} />;

  const where = (skill: MySkill) => {
    if (skill.store === undefined) return null;
    if (skill.store === null) return <Status>{t("st.own.out")}</Status>;
    return <>{skill.store.newer && <Status tone="warn">{t("st.own.newer")}</Status>}<Status tone="good">{t("st.own.in", { version: skill.store.version })}</Status></>;
  };
  const again = <Button icon="refresh" onClick={() => { setFailed(false); void load(); }}>{t("set.tryAgain")}</Button>;
  return (
    <section ref={box} className="k-stack" data-testid="my-skills" aria-labelledby="my-skills-title">
      <PageHeader id="my-skills-title" title={t("st.own.title")} about={t("st.own.about")} />
      {list && failed && <Note tone="bad" title={t("st.own.failed")} action={again} />}
      {!list ? (failed ? <State icon="cloud_off" alert title={t("st.own.failed")} action={again} /> : <Loading label={t("set.loading")} rows={4} />) : (
        <>
          {list.off && <OffNote off={list.off} />}
          {list.skills.length === 0
            ? <State icon="lightbulb" title={t("st.own.none")}>{t("st.own.noneHint")}</State>
            : (
              <Section>
                {list.skills.map((skill) => (
                  <Row key={skill.id} label={skill.name} help={skill.description || t("st.own.noDescription")} testId={`my-skill-${skill.id}`} data={{ "data-own-skill": skill.id }} onPress={() => { cameFrom.current = skill.id; setOpenId(skill.id); }}>
                    <span className="st-own-where">{where(skill)}</span>
                  </Row>
                ))}
              </Section>
            )}
        </>
      )}
    </section>
  );
}

function OffNote({ off }: { off: UploadOff }) {
  const { t } = useT();
  return <Note title={t("st.own.off")} testId="my-skills-off" live={false}>{t(offKey(off))}</Note>;
}

const blocks = (file: SkillFile) => file.findings.some((one) => one.kind === "secret");

/** Exactly what would go public of one skill, and the button that sends it. */
function OneSkill({ id, onBack }: { id: string; onBack: () => void }) {
  const { t } = useT();
  const [screen, setScreen] = useState<SkillScreen | null>(null);
  const [slug, setSlug] = useState("");
  const [yes, setYes] = useState<ReadonlySet<string>>(new Set());
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Said | null>(null);
  const gone = useRef(false);

  /** A new screen starts over: a yes was for what the last one showed. */
  const show = (next: SkillScreen) => {
    setScreen(next);
    setSlug(next.slug ?? "");
    setYes(new Set());
  };
  const look = useCallback(async () => {
    const answer = await ask(`?id=${encodeURIComponent(id)}`);
    if (gone.current) return;
    setBusy(false);
    if (answer?.screen) show(answer.screen);
    setRefusal(answer?.screen ? null : refusalKey(answer?.code));
  }, [id]);
  useEffect(() => {
    gone.current = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void look();
    return () => { gone.current = true; };
  }, [look]);

  const send = async () => {
    if (!screen) return;
    setBusy(true);
    setRefusal(null);
    const answer = await ask("", { id, digest: screen.digest, version: screen.version, slug: slug.trim(), confirmed: [...yes] });
    if (gone.current) return;
    setBusy(false);
    if (answer?.ok) setDone(answer);
    else {
      if (answer?.screen) show(answer.screen);
      // A secret has its own note, over the files it is in.
      setRefusal(answer?.code === "secret" ? null : refusalKey(answer?.code));
    }
  };

  const back = <button type="button" className="k-back k-back-in" autoFocus onClick={onBack}><Icon name="chevron_left" />{t("st.own.title")}</button>;
  const refused = refusal && <Note tone="bad" testId="my-skill-refusal">{t(refusal)}</Note>;
  const again = <Button icon="refresh" busy={busy} onClick={() => { setBusy(true); void look(); }}>{t("st.own.again")}</Button>;
  if (done) {
    return (
      <div className="k-stack" data-testid="my-skill-done">
        {back}
        <Note tone="good" title={t("st.own.done", { name: screen?.name ?? "", version: done.version ?? "" })} action={done.storeUrl && <ButtonLink href={done.storeUrl} icon="open_in_new">{t("st.own.see")}</ButtonLink>} />
      </div>
    );
  }
  if (!screen) return <div className="k-stack">{back}{refused || <Loading label={t("set.loading")} rows={5} />}{refused && again}</div>;

  const bad = screen.files.filter(blocks);
  const waiting = screen.files.filter((file) => file.findings.length > 0 && !yes.has(file.path));
  const sentence = bad.length ? t("st.own.secret") : screen.off ? t(offKey(screen.off)) : waiting.length ? t("st.own.waiting", { n: waiting.length }) : null;
  return (
    <div className="k-stack" data-testid="my-skill-screen">
      {back}
      <PageHeader title={screen.name} about={t("st.own.goes")} />
      {refused}
      {bad.length > 0 && (
        <Note tone="bad" title={t("st.own.secret")} testId="my-skill-secret" action={again}>
          <p>{t("st.own.secretHint")}</p>
          <ul className="st-own-finds">{bad.map((file) => <li key={file.path}>{file.path}</li>)}</ul>
        </Note>
      )}
      <Section title={t("st.own.listing")}>
        <Row label={t("files.name")} value={screen.name} />
        <Row label={t("st.own.what")} help={screen.description || t("st.own.noDescription")} />
        <Row label={t("st.own.maker")} value={t("st.own.makerIs")} />
        <Row label={t("store.version")} value={screen.isNew ? screen.version : t("st.own.next", { version: screen.version })} />
        <Pad><Field label={t("st.own.address")} help={t("st.own.addressHint")} value={slug} onChange={(e) => setSlug(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={64} testId="my-skill-slug" /></Pad>
      </Section>
      <Section title={t("st.own.files", { n: screen.files.length })} about={t("st.own.filesAbout")} bare>
        <div className="k-stack">
          {screen.files.map((file) => <OneFile key={`${screen.digest} ${file.path}`} file={file} yes={yes.has(file.path)} onYes={(on) => setYes((all) => { const next = new Set(all); if (on) next.add(file.path); else next.delete(file.path); return next; })} />)}
        </div>
      </Section>
      {screen.left.length > 0 && (
        <Section title={t("st.own.left")} about={t("st.own.leftAbout")} testId="my-skill-left">
          {screen.left.map((one) => <Row key={one.path} label={<span className="k-mono">{one.path}</span>} value={t(`st.own.left.${one.why}`)} />)}
        </Section>
      )}
      <Buttons>
        <Button kind="main" icon="upload" busy={busy} disabled={sentence !== null} aria-describedby={sentence ? "my-skill-why" : undefined} onClick={() => { void send(); }} testId="my-skill-upload">{t(screen.isNew ? "st.own.upload" : "st.own.uploadNext", { version: screen.version })}</Button>
        {sentence && <span id="my-skill-why" className="k-small" data-testid="my-skill-why">{sentence}</span>}
      </Buttons>
    </div>
  );
}

/** One file as it would be sent: what was found in it, all of its text, and the owner's yes when something was found. */
function OneFile({ file, yes, onYes }: { file: SkillFile; yes: boolean; onYes: (on: boolean) => void }) {
  const { t } = useT();
  const stopped = blocks(file);
  return (
    <Fold title={file.path} icon={file.findings.length === 0 ? "description" : stopped ? "warning" : "error"} open={(file.text?.length ?? 0) <= OPEN_CHARS} testId={`my-skill-file-${file.path}`} about={file.findings.length > 0 ? t(stopped ? "st.own.stopped" : "st.own.look") : t("st.own.clean")}>
      <Pad>
        {file.findings.length > 0 && (
          <ul className="st-own-finds">
            {file.findings.map((one, at) => (
              <li key={at} data-tone={one.kind === "secret" ? "bad" : "warn"}>
                <strong>{t(`st.own.k.${one.kind}`)}</strong>
                {one.text !== null && <span className="k-code">{one.text}</span>}
                {one.line !== null && <span className="k-small">{t("st.own.line", { n: one.line })}</span>}
              </li>
            ))}
          </ul>
        )}
        {file.text !== null && <pre className="k-log st-own-text" tabIndex={0} aria-label={file.path}>{file.text}</pre>}
        {file.findings.length > 0 && !stopped && <Check on={yes} onChange={onYes} label={t("st.own.yes")} testId={`my-skill-yes-${file.path}`} />}
      </Pad>
    </Fold>
  );
}
