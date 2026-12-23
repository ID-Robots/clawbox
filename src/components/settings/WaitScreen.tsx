"use client";

import type { ReactNode, Ref } from "react";
import CrabWaitMark from "@/components/CrabWaitMark";
import { Icon, Status } from "@/components/kit";

export interface WaitStep { id: string; label: string; status: "pending" | "running" | "completed" }

/** Over everything while the box is away: what is happening, how far it is, and that nothing has to be done. */
export default function WaitScreen({ title, children, steps, done, link, panelRef }: { title: string; children?: ReactNode; steps?: readonly WaitStep[]; /** Finished, or switched off: nothing turns any more. */ done?: "check" | "power"; link?: string; panelRef?: Ref<HTMLDivElement> }) {
  return (
    <div ref={panelRef} className="k main-screen-scrim set-wait" role={link ? "alertdialog" : "dialog"} tabIndex={-1} aria-modal="true" aria-labelledby="settings-wait-title">
      <div role="status" aria-live="polite" aria-atomic="true">
        {done ? <span className="set-wait-mark" data-done={done}><Icon name={done === "check" ? "check" : "power_settings_new"} /></span> : <CrabWaitMark size={120} />}
        <h2 id="settings-wait-title" className="k-title">{title}</h2>
        {children && <p style={{ color: "var(--k-ink-2)" }}>{children}</p>}
        {link && <a className="k-link k-mono" href={link}>{link}</a>}
        {steps && <ul className="set-wait-steps">{steps.map((step) => <li key={step.id}><Status tone={step.status === "completed" ? "good" : step.status === "running" ? "busy" : undefined}>{step.label}</Status></li>)}</ul>}
      </div>
    </div>
  );
}
