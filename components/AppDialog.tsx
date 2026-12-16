"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { useRef, type ReactNode } from "react";

interface AppDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  titleClassName?: string;
  srOnlyTitle?: boolean;
  description?: ReactNode;
  overlayClassName?: string;
  contentClassName?: string;
  dir?: "rtl" | "ltr";
  children: ReactNode;
}

export function AppDialog({
  open,
  onOpenChange,
  title,
  titleClassName,
  srOnlyTitle = false,
  description,
  overlayClassName = "fixed inset-0 z-50 bg-black/60 backdrop-blur-sm animate-in fade-in duration-300",
  contentClassName = "fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-center sm:p-4 pointer-events-none",
  dir,
  children,
}: AppDialogProps) {
  const wasOpenRef = useRef(false);
  const triggerRef = useRef<HTMLElement | null>(null);

  if (open && !wasOpenRef.current && typeof document !== "undefined") {
    const active = document.activeElement;
    triggerRef.current = active instanceof HTMLElement ? active : null;
  }
  wasOpenRef.current = open;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={overlayClassName} />
        <Dialog.Content
          dir={dir}
          aria-describedby={description ? undefined : undefined}
          className={contentClassName}
          onCloseAutoFocus={(event) => {
            const trigger = triggerRef.current;
            triggerRef.current = null;
            if (trigger && trigger.isConnected) {
              event.preventDefault();
              trigger.focus();
            }
          }}
        >
          {srOnlyTitle ? (
            <Dialog.Title className="sr-only">{title}</Dialog.Title>
          ) : (
            <Dialog.Title className={titleClassName}>{title}</Dialog.Title>
          )}
          {description ? (
            <Dialog.Description className="sr-only">{description}</Dialog.Description>
          ) : null}
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export { Dialog };
