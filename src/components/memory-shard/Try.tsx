"use client";

import { useState } from "react";
import { documentFolder } from "@/lib/document-folder";
import { useT } from "@/lib/i18n";
import { useSettledSessionUser } from "@/lib/use-session-user";
import { dispatchOpenApp, dispatchOpenChat, onStandaloneAppPage } from "@/lib/ui-events";
import { Button, Note, Row, SearchBox, Section, Tag } from "../kit";
import { useTry, type Found } from "./use-try";

const last = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * "Does it know that?", asked here. Where the index is ClawBox's own the
 * passages come back on the page; where it is OpenClaw's, the assistant is the
 * one who can look, so the question goes to the chat, unsent.
 */
export default function Try({ on }: { on: boolean }) {
  const { t } = useT();
  const [text, setText] = useState("");
  const { by, asked, found, error, looking, ask, clear } = useTry(on);
  // A page of its own has no chat beside it to send the question to.
  const alone = onStandaloneAppPage();
  // Passages out of the owner's own documents: never drawn for a second user, nor before it is known who is asking.
  const user = useSettledSessionUser();
  if (!on || (by === "chat" && alone)) return null;
  if (by !== "chat" && (user === undefined || (user && !user.isOwner))) return null;
  const inChat = by === "chat";
  const go = () => { if (inChat) dispatchOpenChat(text.trim() ? { draft: text.trim() } : {}); else void ask(text); };
  const open = async (hit: Found) => {
    if (hit.source === "prime-radiant") { dispatchOpenApp("prime-radiant"); return; }
    const path = await documentFolder(hit.path);
    if (path !== null) dispatchOpenApp("files", { forceNew: true, meta: { path } });
  };
  return (
    <Section bare title={t("mem.try.title")} about={t(inChat ? "mem.try.chatAbout" : "mem.try.about")} testId="memory-shard-try">
      <div className="k-tools">
        <SearchBox value={text} label={t("mem.try.box")} clear={t("mem.try.clear")} busy={looking ? t("mem.try.looking") : null} testId="memory-shard-try-box"
          onChange={(next) => { setText(next); if (!next) clear(); }} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); go(); } }} />
        <Button disabled={!text.trim() || looking} onClick={go} testId="memory-shard-try-go">{t(inChat ? "mem.try.inChat" : "mem.try.go")}</Button>
      </div>
      {error && <Note tone="bad" testId="memory-shard-try-error">{error}</Note>}
      {found && (
        <div className="k-plate ms-found" aria-live="polite" aria-busy={looking || undefined} data-testid="memory-shard-try-found">
          {found.length === 0 && <div className="k-pad k-small">{t("mem.try.none", { q: asked })}</div>}
          {found.map((hit, i) => {
            const vault = hit.source === "prime-radiant";
            const row = { icon: vault ? "auto_stories" : "description", label: <>{hit.title ?? last(hit.path)} {vault && <Tag>Prime Radiant</Tag>}</>, help: <><span className="ms-passage">{hit.snippet}</span>{!vault && <span className="ms-from">{hit.path}</span>}</> };
            // A page of its own has no desktop to open another window on.
            return alone ? <Row key={i} {...row} /> : <Row key={i} {...row} onPress={() => void open(hit)} />;
          })}
        </div>
      )}
    </Section>
  );
}
