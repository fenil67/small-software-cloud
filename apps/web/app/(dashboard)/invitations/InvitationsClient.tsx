"use client";

import { useState, useTransition, useEffect } from "react";
import { useClerk } from "@clerk/nextjs";
import { fetchMyInvitations, acceptInvitation, declineInvitation } from "./actions";
import type { WorkspaceOwnInvitation } from "../../../lib/api-types";
import { navigateHard } from "../../../lib/navigate";

// ── Style primitives ──────────────────────────────────────────────────────────

const S = {
  section: { display: "flex", flexDirection: "column", gap: "16px" } as React.CSSProperties,
  h1: { margin: 0, fontSize: "20px", lineHeight: "28px", fontWeight: 600 } as React.CSSProperties,
  card: {
    padding: "16px",
    borderRadius: "10px",
    border: "1px solid var(--line)",
    background: "var(--surface)",
    display: "flex",
    flexDirection: "column",
    gap: "0",
  } as React.CSSProperties,
  row: {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "12px",
    padding: "12px 0",
    borderBottom: "1px solid var(--line)",
  } as React.CSSProperties,
  rowLast: {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "12px",
    padding: "12px 0",
  } as React.CSSProperties,
  empty: { fontSize: "14px", color: "var(--fg-3)", padding: "12px 0" } as React.CSSProperties,
  error: { margin: 0, fontSize: "12px", color: "var(--red)" } as React.CSSProperties,
};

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

// ── InvitationsClient ─────────────────────────────────────────────────────────

export function InvitationsClient() {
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
          r.error === "invitation_expired"    ? "This invitation has expired." :
          r.error === "invitation_not_pending" ? "This invitation is no longer pending." :
          r.error === "email_not_verified"     ? "This email address is not verified on your account." :
          r.error === "clerk_unavailable"      ? "Service unavailable. Please try again." :
          "Could not accept invitation. Please try again.";
        setActionErrors((prev) => ({ ...prev, [inv.id]: msg }));
        return;
      }
      // Remove from list
      setInvitations((prev) => prev?.filter((i) => i.id !== inv.id) ?? []);
      // Await setActive so Clerk registers the new org before the page loads.
      // If it throws (e.g. org not yet propagated), we still navigate — the
      // ?org= param tells DashboardShell to retry the switch on render.
      if (r.orgId) {
        try {
          await setActive({ organization: r.orgId });
        } catch { /* non-fatal */ }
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
      setInvitations((prev) => prev?.filter((i) => i.id !== inv.id) ?? []);
    });
  }

  return (
    <div style={S.section}>
      <h1 style={S.h1}>Workspace invitations</h1>

      {fetchError && <p style={S.error}>{fetchError}</p>}

      {!fetchError && invitations === null && (
        <p style={{ fontSize: "14px", color: "var(--fg-3)" }}>Loading…</p>
      )}

      {invitations !== null && (
        <div style={S.card}>
          {invitations.length === 0 && (
            <p style={S.empty}>No pending invitations.</p>
          )}
          {invitations.map((inv, idx) => {
            const isLast = idx === invitations.length - 1;
            return (
              <div key={inv.id} style={isLast ? S.rowLast : S.row}>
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
                    <p style={{ ...S.error, marginTop: "4px" }}>{actionErrors[inv.id]}</p>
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
    </div>
  );
}
