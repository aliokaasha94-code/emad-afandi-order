"use client";

import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "object",
  "embed",
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

interface InertState {
  count: number;
  prevInert: boolean;
  prevAriaHidden: string | null;
}

const inertStateMap = new WeakMap<HTMLElement, InertState>();
const activeDialogStack: HTMLElement[] = [];

function isElementVisible(el: HTMLElement): boolean {
  if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (el.closest('[inert], [hidden], [aria-hidden="true"]')) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") {
    return false;
  }
  return el.getClientRects().length > 0;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => el.tabIndex >= 0 && isElementVisible(el));
}

function applyInertToBackground(dialogEl: HTMLElement): () => void {
  const affected: HTMLElement[] = [];
  let current: HTMLElement | null = dialogEl;

  while (current && current !== document.body && current.parentElement) {
    const parent: HTMLElement = current.parentElement;
    for (const child of Array.from(parent.children)) {
      if (
        child === current ||
        !(child instanceof HTMLElement) ||
        child.tagName === "SCRIPT" ||
        child.tagName === "STYLE" ||
        child.tagName === "LINK" ||
        child.tagName === "TEMPLATE"
      ) {
        continue;
      }

      const existing = inertStateMap.get(child);
      if (existing) {
        existing.count += 1;
      } else {
        inertStateMap.set(child, {
          count: 1,
          prevInert: child.inert,
          prevAriaHidden: child.getAttribute("aria-hidden"),
        });
        child.inert = true;
        child.setAttribute("aria-hidden", "true");
      }
      affected.push(child);
    }
    current = parent;
  }

  return () => {
    for (const child of affected) {
      const state = inertStateMap.get(child);
      if (!state) continue;
      state.count -= 1;
      if (state.count <= 0) {
        inertStateMap.delete(child);
        child.inert = state.prevInert;
        if (state.prevAriaHidden === null) {
          child.removeAttribute("aria-hidden");
        } else {
          child.setAttribute("aria-hidden", state.prevAriaHidden);
        }
      }
    }
  };
}

export interface UseFocusTrapOptions {
  onClose?: () => void;
  closeOnEscape?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  restoreFocus?: boolean;
  inertBackground?: boolean;
}

export function useFocusTrap(
  isOpen: boolean,
  containerRef: RefObject<HTMLElement | null>,
  options: UseFocusTrapOptions = {}
) {
  const {
    onClose,
    closeOnEscape = true,
    initialFocusRef,
    restoreFocus = true,
    inertBackground = true,
  } = options;

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const triggerElementRef = useRef<HTMLElement | null>(null);
  const prevIsOpenRef = useRef(false);
  if (isOpen && !prevIsOpenRef.current && typeof document !== 'undefined') {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      triggerElementRef.current = active;
    }
  }
  prevIsOpenRef.current = isOpen;

  useEffect(() => {
    if (!isOpen) return;
    const container = containerRef.current;
    if (!container) return;

    const capturedTrigger = triggerElementRef.current;
    const previousActiveElement =
      capturedTrigger && !container.contains(capturedTrigger)
        ? capturedTrigger
        : document.activeElement instanceof HTMLElement && !container.contains(document.activeElement)
          ? document.activeElement
          : null;

    activeDialogStack.push(container);
    const cleanupInert = inertBackground ? applyInertToBackground(container) : () => {};

    const rafId = window.requestAnimationFrame(() => {
      if (!container.isConnected) return;
      const explicitTarget = initialFocusRef?.current;
      if (explicitTarget && isElementVisible(explicitTarget)) {
        explicitTarget.focus();
        return;
      }
      if (
        document.activeElement instanceof HTMLElement &&
        container.contains(document.activeElement)
      ) {
        return;
      }
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        container.focus();
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (activeDialogStack[activeDialogStack.length - 1] !== container) {
        return;
      }

      if (event.key === "Escape" && closeOnEscape && onCloseRef.current) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key !== "Tab") return;

      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (event.shiftKey) {
        if (!active || active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else {
        if (!active || active === last || !container.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener("keydown", handleKeyDown, true);
      const stackIdx = activeDialogStack.lastIndexOf(container);
      if (stackIdx !== -1) {
        activeDialogStack.splice(stackIdx, 1);
      }
      cleanupInert();

      if (
        restoreFocus &&
        activeDialogStack.length === 0 &&
        previousActiveElement &&
        previousActiveElement.isConnected
      ) {
        previousActiveElement.focus();
      }
    };
  }, [isOpen, containerRef, closeOnEscape, initialFocusRef, restoreFocus, inertBackground]);
}
