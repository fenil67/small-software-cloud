"use client";

import { useEffect } from "react";
import { useUser } from "@clerk/nextjs";
import { AuthCard } from "../../../components/auth/AuthCard";

/**
 * Legacy accept-invite landing page.
 *
 * All invite flows are now Utir-managed: invitees sign in (or create an account)
 * with the invited email, then accept on /invitations.  Old invitation email links
 * pointed here, so this page just redirects:
 *   • signed in  → /invitations
 *   • signed out → /sign-in?redirect_url=%2Finvitations
 *
 * Any __clerk_ticket params are stripped by proxy.ts before reaching here.
 */
export default function AcceptInvitePage() {
  const { isLoaded, isSignedIn } = useUser();

  useEffect(() => {
    if (!isLoaded) return;
    if (isSignedIn) {
      window.location.replace("/invitations");
    } else {
      window.location.replace("/sign-in?redirect_url=%2Finvitations");
    }
  }, [isLoaded, isSignedIn]);

  return (
    <AuthCard title="Joining workspace" subtitle="Just a moment…">
      <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-3)", textAlign: "center" }}>
        Redirecting…
      </p>
    </AuthCard>
  );
}
