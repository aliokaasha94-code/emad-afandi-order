"use client";

import { useEffect } from "react";

export type DocumentLocale = "ar" | "en";

export function useDocumentLocale(lang: DocumentLocale): void {
  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.lang = lang;
    root.dir = lang === "ar" ? "rtl" : "ltr";
  }, [lang]);
}
