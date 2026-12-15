"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useSignIn, useSignUp, useClerk, useUser, useSession } from "@clerk/nextjs";
import { AuthCard } from "../../../components/auth/AuthCard";
import { navigateHard } from "../../../lib/navigate";
import { safeRedirectPath } from "../../../lib/safe-redirect";

type PageState = "init" | "ready" | "accepting" | "wrong_account" | "done" | "error" | "used_invitation";

const SS_PREFIX = "accept-invite-v1:";

function ticketErrorMsg(code: string): string {
  // Codes verified in @clerk/shared localization types and user bug report.
  if (code === "organization_invitation_revoked_code" || code === "invitation_revoked")
    return "This invitation was cancelled. Ask the workspace admin to send a new one.";
  if (code === "ticket_expired_code" || code === "invitation_expired")
    return "This invitation has expired. Ask the workspace admin to send a new one.";
  if (
    code === "invitation_already_accepted" ||
    code === "already_a_member_in_organization" ||
    code === "already_a_member"
  ) return "This invitation was already used. Sign in to continue.";
  if (code === "ticket_invalid_code") return "This invitation link is not valid.";
  if (code === "not_allowed_access") return "This invitation is not valid for your account.";
  if (code === "missing_requirements") return "Additional information is required to complete sign-up.";
  if (code === "timeout") return "The request timed out. Please try again or contact your workspace admin.";
  return "Could not accept the invitation. Please try again or contact your workspace admin.";
}

function extractCode(err: unknown): string {
  if (typeof err !== "object" || err === null) return "";
  const e = err as { errors?: Array<{ code?: string }> };
  return e.errors?.[0]?.code ?? "";
}

function ssGet(key: string): string | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function ssSet(key: string, value: string): void {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(key, value);
  } catch { /* private browsing */ }
}

export default function AcceptInvitePage() {
  const params = useSearchParams();
  // Read once from searchParams. history.replaceState (called on mount) does
  // not trigger a Next.js router update, so these values remain stable.
  // Even if they became empty, hasRun.current prevents the effect from re-running.
  const ticket = params.get("__clerk_ticket") ?? params.get("__clerk_invitation_token") ?? "";
  const targetOrgId = params.get("org") ?? "";
  // __clerk_status is set by FAPI when redirecting back after processing a ticket.
  // Any non-empty value means the invitation flow came through FAPI (used ticket path).
  const clerkStatus = params.get("__clerk_status") ?? "";

  const { signIn } = useSignIn();
  const { signUp } = useSignUp();
  const { setActive, signOut, client: clerkClient } = useClerk();
  const { user, isLoaded } = useUser();
  const { session } = useSession();
  // Stable ref to latest user — read inside async callbacks to avoid stale closures.
  const userRef = useRef(user);
  // eslint-disable-next-line react-hooks/refs
  userRef.current = user;

  const [state, setState] = useState<PageState>("init");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [errorCode, setErrorCode] = useState<string>("");
  const [userEmail, setUserEmail] = useState<string>("");
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");

  // Run-once guard: prevents the detection effect from firing again if Clerk
  // briefly toggles isLoaded false→true after setActive (which would loop).
  const hasRun = useRef(false);

  // Navigate-once guard: prevents double navigation from async races.
  const navigated = useRef(false);

  function safeNavigate(path: string) {
    if (navigated.current) return;
    navigated.current = true;
    navigateHard(path);
  }

  // Navigation destination for accept flows: include ?org= so DashboardShell
  // can verify the org is active after a new session is established.
  function appsDestination(): string {
    return targetOrgId ? `/apps?org=${encodeURIComponent(targetOrgId)}` : "/apps";
  }

  function showError(msg: string, code = "") {
    setErrorMsg(msg);
    setErrorCode(code);
    setState("error");
    // Record failure in sessionStorage so a reload doesn't re-run the ticket.
    if (ticket) ssSet(SS_PREFIX + ticket, `error:${code}`);
  }

  /**
   * Check org membership with paging. Single sweep — no polling, no reload.
   * Uses ClerkPaginationParams (pageSize/initialPage) and ClerkPaginatedResponse (total_count).
   */
  async function isMemberOfPaged(u: NonNullable<typeof user>, orgId: string): Promise<boolean> {
    const PAGE_SIZE = 50;
    for (let page = 1; page <= 20; page++) {
      const { data, total_count } = await u.getOrganizationMemberships({ pageSize: PAGE_SIZE, initialPage: page });
      if (data.some((m: { organization: { id: string } }) => m.organization.id === orgId)) return true;
      if (data.length < PAGE_SIZE || page * PAGE_SIZE >= total_count) return false;
    }
    return false;
  }

  /**
   * Page through the user's pending invitations to find one for orgId.
   * Returns the matching invitation object or null.
   */
  async function findMatchingInvitationPaged(u: NonNullable<typeof user>, orgId: string) {
    type Inv = { accept(): Promise<unknown>; publicOrganizationData: { id: string } };
    type InvUser = {
      getOrganizationInvitations(params: {
        status: "pending";
        pageSize: number;
        initialPage: number;
      }): Promise<{ data: Inv[]; total_count: number }>;
    };
    const PAGE_SIZE = 50;
    for (let page = 1; page <= 20; page++) {
      const { data, total_count } = await (u as unknown as InvUser).getOrganizationInvitations({
        status: "pending",
        pageSize: PAGE_SIZE,
        initialPage: page,
      });
      const match = data.find((inv) => inv.publicOrganizationData.id === orgId);
      if (match) return match;
      if (data.length < PAGE_SIZE || page * PAGE_SIZE >= total_count) return null;
    }
    return null;
  }

  // Strip all invite-related params from the address bar immediately on mount —
  // BEFORE any async work. ticket, targetOrgId, and clerkStatus are captured
  // above from useSearchParams() at render time and remain valid after the strip.
  // Strip runs unconditionally so it also covers the __clerk_status-only path
  // (used-link redirect), where router.refresh() after setActive would
  // otherwise find params still in the router state and re-trigger the branch.
  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("__clerk_ticket");
    url.searchParams.delete("__clerk_invitation_token");
    url.searchParams.delete("__clerk_status");
    url.searchParams.delete("org");
    history.replaceState(null, "", url.pathname + url.search);
  }, []);

  // 15-second hard timeout: if still in a pending state, show error.
  useEffect(() => {
    const timer = setTimeout(() => {
      setState((s) => {
        if (s === "init" || s === "accepting") {
          setErrorMsg(ticketErrorMsg("timeout"));
          setErrorCode("timeout");
          if (ticket) ssSet(SS_PREFIX + ticket, "error:timeout");
          return "error";
        }
        return s;
      });
    }, 15000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function detectSignedInState() {
    const currentUser = userRef.current;
    if (!currentUser) return;
    try {
      const matching = await findMatchingInvitationPaged(currentUser, targetOrgId);

      if (matching) {
        try {
          await matching.accept();
        } catch (err) {
          const code = extractCode(err);
          if (code !== "invitation_already_accepted" && code !== "already_a_member" && code !== "already_a_member_in_organization") {
            console.error("[accept-invite]", code);
            showError(ticketErrorMsg(code), code);
            return;
          }
        }
        setState("done");
        ssSet(SS_PREFIX + ticket, "done");
        try {
          await setActive({ organization: targetOrgId });
        } catch { /* non-fatal */ }
        safeNavigate("/apps");
        return;
      }

      // No matching pending invitation for this org — with a valid __clerk_ticket
      // present, this means the invitation belongs to a different account.
      // Show wrong_account regardless of whether the signed-in user is already a member.
      setUserEmail(currentUser.primaryEmailAddress?.emailAddress ?? "");
      setState("wrong_account");
    } catch {
      showError(ticketErrorMsg(""), "");
    }
  }

  async function finishSignUp(sessionId: string | null) {
    const { error } = await signUp!.finalize();
    if (error) {
      const code = extractCode(error);
      console.error("[accept-invite]", code);
      showError(ticketErrorMsg(code), code);
      return;
    }
    setState("done");
    ssSet(SS_PREFIX + ticket, "done");
    try {
      await setActive({ session: sessionId ?? undefined, organization: targetOrgId || undefined });
    } catch { /* non-fatal */ }
    safeNavigate(appsDestination());
  }

  /**
   * Signs out only the active session, then navigates back to this page with
   * the ticket in the URL so the signed-out Accept flow can proceed.
   *
   * We call navigateHard ourselves rather than relying on Clerk's redirectUrl,
   * because Clerk's internal navigation does not reliably fire in this app
   * (same issue as setActive with navigateHard documented in CLAUDE.md).
   *
   * ticket is read from the in-memory value captured at initial render (before
   * history.replaceState stripped it from the URL), so it is always available
   * here even though the address bar no longer shows it.
   */
  async function handleSignOutAndContinue() {
    if (!ticket) {
      showError("Open the link from your invitation email again.");
      return;
    }
    setSigningOut(true);
    setSignOutError("");
    try {
      await signOut({ sessionId: session?.id });
    } catch {
      setSigningOut(false);
      setSignOutError("Could not sign out. Please try again.");
      return;
    }
    const qs = `__clerk_ticket=${encodeURIComponent(ticket)}${targetOrgId ? `&org=${encodeURIComponent(targetOrgId)}` : ""}`;
    navigateHard(`/accept-invite?${qs}`);
  }

  /**
   * Pre-check: is this ticket for a new, existing, or unknown account?
   * Returns "new" only when the invitation is found and the email has no Clerk user.
   * Returns "unknown" on any network or Clerk error (fail-closed).
   * Never logs the ticket.
   */
  async function callInvitationCheck(t: string, orgId: string): Promise<{ status: "new" | "existing" | "unknown"; orgName?: string }> {
    try {
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/v1/invitations/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket: t, orgId }),
      });
      if (!res.ok) return { status: "unknown" };
      const data = await res.json() as { status?: string; orgName?: string };
      const status: "new" | "existing" | "unknown" =
        data.status === "new" ? "new" : data.status === "existing" ? "existing" : "unknown";
      return { status, orgName: typeof data.orgName === "string" ? data.orgName : undefined };
    } catch {
      // Network failure — fail closed: redirect to sign-in rather than risk
      // redeeming a ticket that may belong to an existing account.
      return { status: "unknown" };
    }
  }

  async function handleAccept() {
    if (!signIn || !signUp) return;
    setState("accepting");

    // Multi-session guard: if any signed-in sessions exist on this client but
    // no active user is set (e.g. mid-session-switch), do not proceed with the
    // ticket sign-in — it would silently add a second session. Show the Wrong
    // account card for the first existing session instead.
    const signedInSessions = clerkClient?.signedInSessions ?? [];
    if (signedInSessions.length > 0) {
      setUserEmail(signedInSessions[0].publicUserData.identifier);
      setState("wrong_account");
      return;
    }

    // Pre-check: is this ticket for a new, existing, or unknown account?
    // Redeem the ticket ONLY when status === "new".
    // "existing" and "unknown" both redirect to sign-in without touching the ticket.
    const { status: checkStatus } = await callInvitationCheck(ticket, targetOrgId);
    if (checkStatus !== "new") {
      const returnPath = safeRedirectPath(
        `/accept-invite${targetOrgId ? `?org=${encodeURIComponent(targetOrgId)}` : ""}`,
        window.location.origin,
      );
      safeNavigate(`/sign-in?redirect_url=${encodeURIComponent(returnPath)}`);
      return;
    }

    const { error: siError } = await signIn.ticket({ ticket });

    if (!siError && signIn.status === "complete") {
      // signIn.ticket() returned complete: the email already has a Clerk account.
      // The pre-check confirmed "new" but Clerk disagrees — a race condition or a
      // stale check result.  Sign out the auto-activated session before redirecting
      // so that the sign-in page doesn't show "Continue as…" for a session the
      // user didn't intentionally create.
      try { await signOut({ sessionId: signIn.createdSessionId ?? undefined }); } catch { /* non-fatal */ }
      const returnPath = safeRedirectPath(
        `/accept-invite${targetOrgId ? `?org=${encodeURIComponent(targetOrgId)}` : ""}`,
        window.location.origin,
      );
      safeNavigate(`/sign-in?redirect_url=${encodeURIComponent(returnPath)}`);
      return;
    }

    const siCode = extractCode(siError);

    if (siCode === "identifier_already_signed_in") {
      await detectSignedInState();
      return;
    }

    // "external_account_not_found": SSO account has no matching Clerk user yet.
    // "organization_invitation_identification_not_exist": email has no Clerk account.
    // Both mean "not found in sign-in DB" — fall through to signUp.ticket().
    if (siError && siCode !== "external_account_not_found" && siCode !== "organization_invitation_identification_not_exist") {
      console.error("[accept-invite]", siCode);
      showError(ticketErrorMsg(siCode), siCode);
      return;
    }

    // Try sign-up path
    const { error: suError } = await signUp.ticket({ ticket });
    if (suError) {
      const suCode = extractCode(suError);
      console.error("[accept-invite]", suCode);
      showError(ticketErrorMsg(suCode), suCode);
      return;
    }
    if (signUp.status === "complete") {
      await finishSignUp(signUp.createdSessionId);
    } else if (signUp.status === "missing_requirements") {
      showError(ticketErrorMsg("missing_requirements"), "missing_requirements");
    } else {
      showError(ticketErrorMsg(""), "");
    }
  }

  // Effect deps are stable primitives only (user?.id, isLoaded, ticket, targetOrgId).
  // Using user?.id instead of user object prevents re-firing when Clerk returns
  // a new object identity for the same user after setActive.
  // hasRun ref ensures detection runs at most once per page load even if
  // isLoaded briefly toggles false→true after setActive.
  const userId = user?.id ?? null;
  useEffect(() => {
    if (!isLoaded) return;
    if (hasRun.current) return;
    hasRun.current = true;

    if (!ticket) {
      if (!clerkStatus) {
        if (userId && targetOrgId) {
          // Return-from-sign-in path: arrived here with org= after the visitor
          // authenticated normally (redirected from handleAccept when the ticket
          // belonged to an existing account). Check for a pending invitation
          // without consuming a ticket — only the signed-in user's own invitations
          // are visible, so the email match is enforced by Clerk's API.
          // eslint-disable-next-line react-hooks/set-state-in-effect
          void detectSignedInState();
          return;
        }
        // No ticket and no __clerk_status: direct navigation without an invite link.
        showError("Open the link from your invitation email again.");
        return;
      }
      // __clerk_status present (any value): arrived via FAPI from a used invitation link.
      // Check if the signed-in user is already a member of the target org.
      if (!userId) {
        // Not signed in — show used-invitation card with sign-in link.
        setState("used_invitation");
        return;
      }
      // Signed in — check membership once (single sweep, no polling, no reload).
      void (async () => {
        const currentUser = userRef.current;
        if (!currentUser) {
          setState("used_invitation");
          return;
        }
        try {
          const isMember = targetOrgId ? await isMemberOfPaged(currentUser, targetOrgId) : false;
          if (isMember) {
            // Do NOT call setActive here: setActive triggers Clerk's router.refresh(),
            // which can unmount/remount this page before navigateHard fires, restarting
            // the loop. DashboardShell handles the org switch at /apps?org=.
            setState("done");
            safeNavigate(appsDestination());
          } else {
            setState("used_invitation");
          }
        } catch {
          setState("used_invitation");
        }
      })();
      return;
    }

    // sessionStorage guard: if we already processed this ticket, skip re-running.
    // Covers: (1) page reload after navigateHard, (2) Clerk RSC re-fetch causing
    // a full reload before the new page has loaded.
    const stored = ssGet(SS_PREFIX + ticket);
    if (stored === "done") {
      safeNavigate(appsDestination());
      return;
    }
    if (stored?.startsWith("error:")) {
      const code = stored.slice(6);
      showError(ticketErrorMsg(code), code);
      return;
    }

    if (userId) {
      void detectSignedInState();
    } else {
      setState("ready");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, userId, ticket, targetOrgId]);

  if (state === "init") {
    return (
      <AuthCard title="Joining workspace" subtitle="Just a moment…">
        <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-3)", textAlign: "center" }}>
          Checking invitation…
        </p>
      </AuthCard>
    );
  }

  if (state === "ready") {
    return (
      <AuthCard title="You've been invited" subtitle="Join a workspace on Utir.">
        <button
          type="button"
          onClick={() => void handleAccept()}
          disabled={state !== "ready"}
          className="mt-4 w-full rounded-xl bg-btn-bg px-4 py-2.5 text-sm font-semibold text-btn-fg transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          Accept invitation
        </button>
      </AuthCard>
    );
  }

  if (state === "accepting") {
    return (
      <AuthCard title="Joining workspace" subtitle="Just a moment…">
        <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-3)", textAlign: "center" }}>
          Accepting invitation…
        </p>
      </AuthCard>
    );
  }

  if (state === "done") {
    return (
      <AuthCard title="Joining workspace" subtitle="">
        <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-3)", textAlign: "center" }}>
          Invitation accepted. Redirecting…
        </p>
      </AuthCard>
    );
  }

  if (state === "used_invitation") {
    return (
      <AuthCard title="Invitation already used" subtitle="">
        <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-2)", textAlign: "center", marginBottom: "16px" }}>
          This invitation has already been used. If you left or were removed from the workspace,
          ask an admin to send you a new invitation.
        </p>
        <a
          href={userId ? "/apps" : "/sign-in"}
          className="w-full rounded-xl bg-surface-2 px-4 py-2.5 text-sm font-semibold text-fg transition-opacity hover:opacity-90 text-center block"
        >
          {userId ? "Go to my apps" : "Sign in"}
        </a>
      </AuthCard>
    );
  }

  if (state === "wrong_account") {
    return (
      <AuthCard title="Wrong account" subtitle="">
        <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-2)", textAlign: "center", marginBottom: "16px" }}>
          This invitation is for another account. You&apos;re signed in as {userEmail}.
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          {signOutError && (
            <p role="alert" style={{ margin: 0, fontSize: "13px", color: "var(--red)", textAlign: "center" }}>
              {signOutError}
            </p>
          )}
          <button
            type="button"
            onClick={() => void handleSignOutAndContinue()}
            disabled={signingOut}
            className="w-full rounded-xl bg-btn-bg px-4 py-2.5 text-sm font-semibold text-btn-fg transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {signingOut ? "Signing out\u2026" : "Sign out and continue"}
          </button>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a
            href="/apps"
            className="w-full rounded-xl bg-surface-2 px-4 py-2.5 text-sm font-semibold text-fg transition-opacity hover:opacity-90 text-center block"
          >
            Go to my apps
          </a>
        </div>
      </AuthCard>
    );
  }

  // error state
  return (
    <AuthCard title="Joining workspace" subtitle="">
      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <p role="alert" style={{ margin: 0, fontSize: "13px", color: "var(--red)", textAlign: "center" }}>
          {errorMsg}
        </p>
        {errorCode && (
          <p style={{ margin: 0, fontSize: "12px", color: "var(--fg-3)", textAlign: "center" }}>
            Error code: <code>{errorCode}</code>
          </p>
        )}
        <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-3)", textAlign: "center" }}>
          <a href="/sign-in" style={{ color: "var(--fg)", textDecoration: "underline" }}>
            Go to sign-in
          </a>
        </p>
      </div>
    </AuthCard>
  );
}
