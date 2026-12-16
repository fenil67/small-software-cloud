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
    <AuthCard title="You've been invited" subtitle="Sign in to accept the invitation.">
      <a
        href="/sign-in?redirect_url=%2Finvitations"
        className="mt-2 w-full block rounded-xl bg-btn-bg px-4 py-2.5 text-sm font-semibold text-btn-fg text-center transition-opacity hover:opacity-90"
      >
        Sign in
      </a>
      <p className="mt-4 text-center text-xs text-fg-3">
        New to Utir?{" "}
        <a
          href="/sign-up?redirect_url=%2Finvitations"
          className="font-medium text-fg underline underline-offset-3"
        >
          Create an account
        </a>
      </p>
    </AuthCard>
  );
}
