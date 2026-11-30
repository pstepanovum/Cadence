// FILE: src/app/(reset)/welcome/page.tsx
//
// Where an invite email lands: the person finishes the account the owner made
// for them. See src/components/auth/WelcomeInvite.tsx.
import type { Metadata } from "next";
import { WelcomeInvite } from "@/components/auth/WelcomeInvite";

export const metadata: Metadata = {
  title: "Welcome to Cadence",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function WelcomePage() {
  return <WelcomeInvite />;
}
