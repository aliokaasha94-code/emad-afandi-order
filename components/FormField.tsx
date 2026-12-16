"use client";

import React, { useId } from "react";

export interface FormFieldProps {
  label: React.ReactNode;
  id?: string;
  srOnlyLabel?: boolean;
  asFragment?: boolean;
  className?: string;
  labelClassName?: string;
  children:
    | React.ReactElement<{ id?: string }>
    | ((props: { id: string }) => React.ReactNode);
}

/**
 * Shared FormField primitive using React 19 useId() to bind <label htmlFor={id}>
 * to its associated <input>, <select>, or <textarea> per WCAG 2.2 Technique H44.
 */
export function FormField({
  label,
  id,
  srOnlyLabel = false,
  asFragment = false,
  className,
  labelClassName,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;

  const resolvedLabelClass = srOnlyLabel
    ? "sr-only"
    : labelClassName ?? "block text-xs font-semibold mb-1";

  const control =
    typeof children === "function"
      ? children({ id: fieldId })
      : React.cloneElement(children, {
          id: children.props.id ?? fieldId,
        });

  const content = (
    <>
      <label htmlFor={fieldId} className={resolvedLabelClass}>
        {label}
      </label>
      {control}
    </>
  );

  if (asFragment) {
    return content;
  }

  return <div className={className}>{content}</div>;
}
