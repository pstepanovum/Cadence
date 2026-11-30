// FILE: src/app/(reset)/layout.tsx
//
// The pages opened from Cadence's own emails, /reset-password and /welcome
// (an invite): one plain white column (near-black in dark mode), no explainer
// panel, so the page reads like the email that led to it.
import type { ReactNode } from "react";

export default function ResetLayout({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-screen bg-white px-4 py-8 sm:py-14">
      <section className="mx-auto flex w-full max-w-[30rem] justify-center">{children}</section>
    </main>
  );
}
