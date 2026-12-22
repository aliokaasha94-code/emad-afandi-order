"use client";

import type { MouseEvent } from "react";

export interface SkipLinkProps {
  href?: string;
  label?: string;
  className?: string;
}

export function SkipLink({
  href = "#main-content",
  label = "تخطي إلى المحتوى الرئيسي",
  className = "",
}: SkipLinkProps) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    const id = href.replace(/^#/, "");
    const target = document.getElementById(id);
    if (target) {
      event.preventDefault();
      target.focus({ preventScroll: false });
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      if (window.location.hash !== href) {
        window.history.replaceState(null, "", href);
      }
    }
  };

  return (
    <a
      href={href}
      onClick={handleClick}
      className={`skip-link fixed top-3 start-3 z-[9999] -translate-y-[200%] rounded-xl bg-[#D4AF37] px-4 py-2.5 font-cairo text-sm font-extrabold text-[#121517] shadow-2xl transition-transform focus:translate-y-0 focus:outline-none focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-[#121517] ${className}`}
    >
      {label}
    </a>
  );
}
