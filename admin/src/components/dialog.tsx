"use client";

import { Dialog as UiDialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** App dialog: title, body, optional footer actions. `dismissable={false}` blocks closing by clicking outside or Escape. */
export function Dialog({ isOpen, onClose, title, children, footer, dismissable = true }: { isOpen: boolean; onClose: () => void; title: string; children: React.ReactNode; footer?: React.ReactNode; dismissable?: boolean }) {
  return (
    <UiDialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        showCloseButton={dismissable}
        onInteractOutside={(e) => { if (!dismissable) e.preventDefault(); }}
        onEscapeKeyDown={(e) => { if (!dismissable) e.preventDefault(); }}
        aria-describedby={undefined}
      >
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        {children}
        {footer && <DialogFooter>{footer}</DialogFooter>}
      </DialogContent>
    </UiDialog>
  );
}
