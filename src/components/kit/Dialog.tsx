"use client";

import { useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalDialog } from "@/hooks/useModalDialog";

/**
 * A question that has to be answered first. Focus goes in, stays in and comes
 * back; Escape and a press beside it mean "no" (not for `locked`, while work
 * that cannot be called back is running). It sits on the page, over every window.
 */
export default function Dialog({ open, onClose, title, children, actions, alert, locked, testId }: { open: boolean; onClose: () => void; title: ReactNode; children?: ReactNode; /** Cancel first, then the action. */ actions?: ReactNode; alert?: boolean; locked?: boolean; testId?: string }) {
  const id = useId();
  const close = () => { if (!locked) onClose(); };
  const panel = useModalDialog<HTMLDivElement>({ open, onClose: close });
  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <div className="k main-screen-scrim k-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div ref={panel} role={alert ? "alertdialog" : "dialog"} aria-modal="true" aria-labelledby={id} className="k-dialog" data-testid={testId} tabIndex={-1}>
        <h3 id={id} className="k-say">{title}</h3>
        {children}
        {actions && <div className="k-dialog-foot">{actions}</div>}
      </div>
    </div>,
    document.body,
  );
}
