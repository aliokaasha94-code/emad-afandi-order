"use client";

import React from "react";

export interface FieldsetProps
  extends React.FieldsetHTMLAttributes<HTMLFieldSetElement> {
  legend: React.ReactNode;
  srOnlyLegend?: boolean;
  legendClassName?: string;
}

/**
 * Shared Fieldset primitive that pairs <fieldset> and <legend> per WCAG 2.2
 * Technique H71 while resetting default browser borders and padding.
 */
export function Fieldset({
  legend,
  srOnlyLegend = false,
  legendClassName,
  className = "",
  children,
  ...rest
}: FieldsetProps) {
  return (
    <fieldset
      className={`border-0 p-0 m-0 min-w-0 ${className}`.trim()}
      {...rest}
    >
      <legend
        className={
          srOnlyLegend
            ? "sr-only"
            : `p-0 ${legendClassName ?? "block text-sm font-semibold mb-2"}`.trim()
        }
      >
        {legend}
      </legend>
      {children}
    </fieldset>
  );
}
