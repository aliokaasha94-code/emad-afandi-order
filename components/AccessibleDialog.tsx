"use client";

import React, { useRef, type ReactNode, type RefObject } from "react";
import { useFocusTrap } from "../hooks/useFocusTrap";

export interface AccessibleDialogProps {
  isOpen: boolean;
  onClose?: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  closeOnEscape?: boolean;
  closeOnBackdropClick?: boolean;
  backdropClassName?: string;
  panelClassName?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  inertBackground?: boolean;
  dir?: "rtl" | "ltr" | "auto";
  children: ReactNode;
}

export function AccessibleDialog({
  isOpen,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  closeOnEscape = true,
  closeOnBackdropClick = true,
  backdropClassName = "fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4",
  panelClassName = "",
  initialFocusRef,
  inertBackground = true,
  dir,
  children,
}: AccessibleDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(isOpen, dialogRef, {
    onClose,
    closeOnEscape,
    initialFocusRef,
    inertBackground,
  });

  if (!isOpen) return null;

  return (
    <div
      className={backdropClassName}
      onClick={(e) => {
        if (closeOnBackdropClick && e.target === e.currentTarget && onClose) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
        dir={dir}
        className={panelClassName}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
