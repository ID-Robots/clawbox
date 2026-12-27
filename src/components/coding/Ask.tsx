"use client";

import { useId, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { Button, Dialog } from "../kit";

/** One question before something that is not easily taken back: what will happen, a way out, and the press that does it. */
export default function Ask({ open, title, yes, children, onNo, onYes, testId }: { open: boolean; title: string; yes: string; children: ReactNode; onNo: () => void; onYes: () => void; testId: string }) {
  const { t } = useT();
  const says = useId();
  return (
    <Dialog open={open} alert title={title} describedBy={says} onClose={onNo} testId={`${testId}-ask`} actions={<><Button onClick={onNo}>{t("cancel")}</Button><Button kind="danger" onClick={onYes} testId={`${testId}-yes`}>{yes}</Button></>}>
      <div id={says}>{children}</div>
    </Dialog>
  );
}
