"use client";

import { useState, useTransition, useEffect } from "react";
import { useClerk } from "@clerk/nextjs";
import { fetchMyInvitations, acceptInvitation, declineInvitation } from "../../(dashboard)/invitations/actions";
import type { WorkspaceOwnInvitation } from "../../../lib/api-types";
import { navigateHard } from "../../../lib/navigate";
import { Logo } from "../../../components/brand/Logo";

function btnSmall(variant: "default" | "danger" | "primary"): React.CSSProperties {
  const base: React.CSSProperties = {
    height: "28px",
    padding: "0 10px",
    borderRadius: "6px",
    fontSize: "12px",
    fontWeight: 500,
    cursor: "pointer",
    whiteSpace: "nowrap",
  };
  if (variant === "danger") return { ...base, background: "transparent", border: "1px solid var(--red)", color: "var(--red)" };
  if (variant === "primary") return { ...base, background: "var(--btn-bg)", border: 0, color: "var(--btn-fg)" };
  return { ...base, background: "transparent", border: "1px solid var(--line-strong)", color: "var(--fg)" };
}

function roleBadge(role: string): React.CSSProperties {
  return {
    display: "inline-block",
    padding: "1px 7px",
    borderRadius: "4px",
    fontSize: "11px",
    fontWeight: 500,
    background: role === "org:admin" ? "var(--surface-3)" : "var(--surface-2)",
    color: role === "org:admin" ? "var(--fg)" : "var(--fg-2)",
  };
}

function roleLabel(role: string): string {
  return role === "org:admin" ? "Admin" : "Member";
}

export function PendingInvitationsClient() {
  const { setActive } = useClerk();
  const [invitations, setInvitations] = useState<WorkspaceOwnInvitation[] | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    void fetchMyInvitations().then((r) => {
      if ("error" in r) {
        setFetchError("Could not load invitations.");
      } else {
        // No pending invitations — go straight to workspace creation.
        if (r.invitations.length === 0) {
          navigateHard("/onboarding");
          return;
        }
        setInvitations(r.invitations);
      }
    });
  }, []);

  function clearActionError(id: string) {
    setActionErrors((prev) => { const n = { ...prev }; delete n[id]; return n; });
  }

  function handleAccept(inv: WorkspaceOwnInvitation) {
    clearActionError(inv.id);
    startTransition(async () => {
      const r = await acceptInvitation(inv.id);
      if (r.error) {
        const msg =
          r.error === "invitation_expired"     ? "This invitation has expired." :
          r.error === "invitation_not_pending" ? "This invitation is no longer pending." :
          r.error === "email_not_verified"     ? "This email address is not verified on your account." :
          r.error === "clerk_unavailable"      ? "Service unavailable. Please try again." :
          "Could not accept invitation. Please try again.";
        setActionErrors((prev) => ({ ...prev, [inv.id]: msg }));
        return;
      }
      // For new users (no existing workspace), call setActive to refresh the
      // JWT cookie before navigating — without this the dashboard layout would
      // see orgId=null and redirect back to /onboarding.
      if (r.orgId) {
        try { await setActive({ organization: r.orgId }); } catch { /* non-fatal */ }
        navigateHard(`/apps?org=${encodeURIComponent(r.orgId)}`);
      } else {
        navigateHard("/apps");
      }
    });
  }

  function handleDecline(inv: WorkspaceOwnInvitation) {
    clearActionError(inv.id);
    startTransition(async () => {
      const r = await declineInvitation(inv.id);
      if (r.error) {
        const msg =
          r.error === "invitation_not_pending" ? "This invitation is no longer pending." :
          "Could not decline invitation. Please try again.";
        setActionErrors((prev) => ({ ...prev, [inv.id]: msg }));
        return;
      }
      const remaining = invitations?.filter((i) => i.id !== inv.id) ?? [];
      if (remaining.length === 0) {
        navigateHard("/onboarding");
        return;
      }
      setInvitations(remaining);
    });
  }

  return (
    <main
      style={{
        minHeight: "100vh",
        boxSizing: "border-box",
        background: "var(--bg)",
        color: "var(--fg)",
        fontFamily: "var(--font-sans, system-ui, sans-serif)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "48px 16px",
        gap: "32px",
      }}
    >
      <Logo height={40} />

      <section
        style={{
          width: "100%",
          maxWidth: "480px",
          boxSizing: "border-box",
          background: "var(--surface)",
          border: "1px solid var(--line)",
          borderRadius: "24px",
          padding: "40px 32px 32px",
          display: "flex",
          flexDirection: "column",
          gap: "24px",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <h1 style={{ margin: 0, fontSize: "24px", lineHeight: "32px", fontWeight: 600, letterSpacing: "-0.01em" }}>
            Workspace invitations
          </h1>
          <p style={{ margin: 0, fontSize: "14px", lineHeight: "20px", color: "var(--fg-2)" }}>
            You&apos;ve been invited to join a workspace.
          </p>
        </div>

        {fetchError && (
          <p style={{ margin: 0, fontSize: "13px", color: "var(--red)" }}>{fetchError}</p>
        )}

        {!fetchError && invitations === null && (
          <p style={{ fontSize: "14px", color: "var(--fg-3)" }}>Loading…</p>
        )}

        {invitations !== null && invitations.length > 0 && (
          <div
            style={{
              borderRadius: "12px",
              border: "1px solid var(--line)",
              background: "var(--surface)",
              overflow: "hidden",
            }}
          >
            {invitations.map((inv, idx) => {
              const isLast = idx === invitations.length - 1;
              return (
                <div
                  key={inv.id}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: "12px",
                    padding: "12px 16px",
                    borderBottom: isLast ? "none" : "1px solid var(--line)",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: "2px", flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "14px", fontWeight: 500, color: "var(--fg)" }}>
                        {inv.workspaceName || "Unnamed workspace"}
                      </span>
                      <span style={roleBadge(inv.role)}>{roleLabel(inv.role)}</span>
                    </div>
                    <span style={{ fontSize: "12px", color: "var(--fg-3)" }}>
                      From {inv.inviterName || inv.inviterEmail}
                    </span>
                    {actionErrors[inv.id] && (
                      <p style={{ margin: "4px 0 0", fontSize: "12px", color: "var(--red)" }}>
                        {actionErrors[inv.id]}
                      </p>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: "8px", flexShrink: 0 }}>
                    <button
                      style={btnSmall("primary")}
                      disabled={pending}
                      onClick={() => handleAccept(inv)}
                    >
                      Accept
                    </button>
                    <button
                      style={btnSmall("danger")}
                      disabled={pending}
                      onClick={() => handleDecline(inv)}
                    >
                      Decline
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <a
          href="/onboarding"
          style={{
            fontSize: "13px",
            color: "var(--fg-3)",
            textAlign: "center",
            textDecoration: "none",
          }}
        >
          Create my own workspace instead
        </a>
      </section>
    </main>
  );
}
