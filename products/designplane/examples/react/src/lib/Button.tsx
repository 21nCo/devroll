import type { ReactNode } from "react";

export interface ButtonProps {
  readonly href: string;
  /** `primary` is the filled accent button; `secondary` is outlined. */
  readonly variant?: "primary" | "secondary";
  readonly children: ReactNode;
}

const TONES = {
  primary: "bg-accent text-ink hover:opacity-90",
  secondary: "border border-line text-fg hover:bg-surface",
} as const;

export function Button({ href, variant = "primary", children }: ButtonProps) {
  return (
    <a
      href={href}
      className={`inline-flex items-center justify-center rounded-control px-5 py-3 text-sm font-medium transition ${TONES[variant]}`}
    >
      {children}
    </a>
  );
}
