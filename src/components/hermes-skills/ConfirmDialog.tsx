'use client';

import type { ReactNode } from 'react';
import { Button, Dialog } from '@/components/kit';
import { useCopy } from './copy';

// One question for both install and removal. The three things that matter (the
// dialog role on the panel, focus moving in and coming back, Tab staying
// inside) are the kit's Dialog, which every ClawBox app shares. Cancel is
// first, so a stray Enter cannot confirm an install nobody read.

export function ConfirmDialog({ title, icon, tone = 'brand', confirmLabel, onConfirm, onCancel, children }: {
  title: string;
  icon: string;
  tone?: 'brand' | 'danger';
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const COPY = useCopy();
  return (
    <Dialog
      open
      onClose={onCancel}
      title={title}
      actions={
        <>
          <Button onClick={onCancel}>{COPY.cancel}</Button>
          <Button kind={tone === 'danger' ? 'danger' : 'main'} icon={icon} onClick={onConfirm}>{confirmLabel}</Button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}
