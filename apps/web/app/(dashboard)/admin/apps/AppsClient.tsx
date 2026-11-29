"use client";

import React, { useState, useRef, useTransition } from "react";
import { useAuth } from "@clerk/nextjs";
import { useRouter } from "next/navigation";
import type { AdminApp, AdminAppsPagedResponse } from "../../../../lib/api-types";
import { ErrorCard } from "../../../../components/dashboard/ErrorCard";
import { AppStatusBadge } from "../../../../components/dashboard/AppStatusBadge";
import { resolveAppStatus } from "../../../../lib/status";
import type { DeployStatus } from "../../../../lib/api-types";

interface Props {
  initialApps: AdminApp[];
  initialTotal: number;
  initialPages: number;
  error: string | null;
}

export function AdminAppsClient({ initialApps, initialTotal, initialPages, error }: Props) {
  const { getToken } = useAuth();
  const router = useRouter();
  const [apps, setApps] = useState<AdminApp[]>(initialApps);
  const [total, setTotal] = useState(initialTotal);
  const [pages, setPages] = useState(initialPages);
  const [fetchError, setFetchError] = useState<string | null>(error);
  const [actionError, setActionError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [isPending, startTransition] = useTransition();
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Suspend dialog state
  const [suspendDialogId, setSuspendDialogId] = useState<string | null>(null);
  const [suspendReason, setSuspendReason] = useState("");
  const [suspendReasonError, setSuspendReasonError] = useState<string | null>(null);
  const [suspendingId, setSuspendingId] = useState<string | null>(null);

  // Unsuspend confirm state
  const [unsuspendConfirmId, setUnsuspendConfirmId] = useState<string | null>(null);
  const [unsuspendingId, setUnsuspendingId] = useState<string | null>(null);

  async function loadApps(q: string, p: number) {
    setFetchError(null);
    try {
      const token = await getToken();
      const params = new URLSearchParams({ page: String(p), limit: "50" });
      if (q.trim()) params.set("search", q.trim());
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_API_URL ?? ""}/v1/admin/apps?${params}`,
        { headers: { Authorization: `Bearer ${token ?? ""}` } },
      );
      if (!res.ok) { setFetchError("Could not load apps."); return; }
      const data = await res.json() as AdminAppsPagedResponse;
      if (data && Array.isArray(data.apps)) {
        setApps(data.apps);
        setTotal(data.total ?? 0);
        setPages(data.pages ?? 1);
      }
    } catch {
      setFetchError("Could not load apps.");
    }
  }

  function handleSearch(val: string) {
    setSearch(val);
    setPage(1);
    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    searchTimeout.current = setTimeout(() => {
      startTransition(() => { loadApps(val, 1); });
    }, 300);
  }

  function handlePage(p: number) {
    setPage(p);
    startTransition(() => { loadApps(search, p); });
  }

  function openSuspendDialog(appId: string) {
    setSuspendDialogId(appId);
    setSuspendReason("");
    setSuspendReasonError(null);
  }

  function closeSuspendDialog() {
    setSuspendDialogId(null);
    setSuspendReason("");
    setSuspendReasonError(null);
  }

  async function handleSuspend() {
    if (!suspendDialogId) return;
    const trimmed = suspendReason.trim();
    if (trimmed.length === 0) {
      setSuspendReasonError("Reason is required.");
      return;
    }
    if (trimmed.length > 500) {
      setSuspendReasonError("Reason must be 500 characters or fewer.");
      return;
    }
    setSuspendReasonError(null);
    setSuspendingId(suspendDialogId);
    setActionError(null);
    const appId = suspendDialogId;
    closeSuspendDialog();
    try {
      const token = await getToken();
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_API_URL ?? ""}/v1/admin/apps/${appId}/suspend`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token ?? ""}`, "Content-Type": "application/json" },
          body: JSON.stringify({ reason: trimmed }),
        },
      );
      if (!res.ok) { setActionError("Could not suspend app."); }
      else { router.refresh(); loadApps(search, page); }
    } catch {
      setActionError("Could not suspend app.");
    } finally {
      setSuspendingId(null);
    }
  }

  async function handleUnsuspend(appId: string) {
    if (unsuspendConfirmId !== appId) {
      setUnsuspendConfirmId(appId);
      return;
    }
    setUnsuspendConfirmId(null);
    setUnsuspendingId(appId);
    setActionError(null);
    try {
      const token = await getToken();
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_API_URL ?? ""}/v1/admin/apps/${appId}/unsuspend`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token ?? ""}`, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      if (!res.ok) { setActionError("Could not unsuspend app."); }
      else { router.refresh(); loadApps(search, page); }
    } catch {
      setActionError("Could not unsuspend app.");
    } finally {
      setUnsuspendingId(null);
    }
  }

  return (
    <div>
      <div style={{ marginBottom: "32px" }}>
        <h1 style={{ fontSize: "30px", fontWeight: 600, color: "var(--fg)", margin: 0, marginBottom: "8px" }}>
          Apps
        </h1>
        <p style={{ fontSize: "14px", color: "var(--fg-2)", margin: 0 }}>
          {total} {total === 1 ? "app" : "apps"} on Utir
        </p>
      </div>

      <div style={{ marginBottom: "24px" }}>
        <input
          type="search"
          placeholder="Search by name, owner or workspace"
          value={search}
          onChange={(e) => handleSearch(e.target.value)}
          style={{
            width: "360px",
            height: "36px",
            padding: "0 12px",
            borderRadius: "10px",
            border: "1px solid var(--line-strong)",
            background: "var(--surface)",
            color: "var(--fg)",
            fontSize: "14px",
            outline: "none",
            opacity: isPending ? 0.6 : 1,
          }}
        />
      </div>

      {fetchError ? (
        <ErrorCard message={fetchError} />
      ) : (
        <>
          {actionError && <ErrorCard message={actionError} />}
          {apps.length === 0 ? (
            <p style={{ fontSize: "14px", color: "var(--fg-3)" }}>No apps found.</p>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table
                style={{ width: "100%", borderCollapse: "collapse", minWidth: "800px" }}
                aria-label="All apps"
              >
                <thead>
                  <tr style={{ background: "var(--surface-2)" }}>
                    {["App", "Owner", "Workspace", "Status", "Actions"].map((h) => (
                      <th
                        key={h}
                        style={{ textAlign: "left", fontSize: "12px", fontWeight: 500, color: "var(--fg-3)", padding: "10px 12px" }}
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {apps.map((app) => (
                    <tr key={app.id} style={{ borderBottom: "1px solid var(--line)" }}>
                      <td style={{ padding: "12px", fontSize: "14px", color: "var(--fg)", fontWeight: 500 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          {app.name}
                          {app.suspended && (
                            <span
                              style={{
                                display: "inline-block",
                                padding: "2px 6px",
                                borderRadius: "999px",
                                background: "var(--surface-3)",
                                color: "var(--fg-3)",
                                fontSize: "11px",
                                fontWeight: 500,
                              }}
                            >
                              Suspended
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: "12px", fontSize: "13px", color: "var(--fg-2)" }}>
                        {app.owner_email ?? "Former member"}
                      </td>
                      <td style={{ padding: "12px", fontSize: "13px", color: "var(--fg-2)" }}>
                        {app.org_name ?? "—"}
                      </td>
                      <td style={{ padding: "12px" }}>
                        <AppStatusBadge
                          status={resolveAppStatus(
                            app.suspended,
                            "running",
                            app.latest_deployment_status as DeployStatus | null,
                          )}
                        />
                      </td>
                      <td style={{ padding: "12px" }}>
                        {app.suspended ? (
                          <button
                            type="button"
                            disabled={unsuspendingId === app.id}
                            onClick={() => handleUnsuspend(app.id)}
                            style={{
                              fontSize: "13px",
                              color: "var(--fg)",
                              background: "var(--surface-3)",
                              border: "none",
                              borderRadius: "8px",
                              padding: "4px 10px",
                              cursor: "pointer",
                            }}
                          >
                            {unsuspendConfirmId === app.id
                              ? "Confirm?"
                              : unsuspendingId === app.id
                              ? "Unsuspending..."
                              : "Unsuspend"}
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={suspendingId === app.id}
                            onClick={() => openSuspendDialog(app.id)}
                            style={{
                              fontSize: "13px",
                              color: "var(--fg-3)",
                              background: "transparent",
                              border: "1px solid var(--line-strong)",
                              borderRadius: "8px",
                              padding: "4px 10px",
                              cursor: "pointer",
                            }}
                          >
                            Suspend
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {pages > 1 && (
        <div style={{ display: "flex", gap: "8px", marginTop: "24px", alignItems: "center" }}>
          <button
            type="button"
            disabled={page <= 1 || isPending}
            onClick={() => handlePage(page - 1)}
            style={{
              height: "32px", padding: "0 12px", borderRadius: "8px",
              border: "1px solid var(--line-strong)", background: "transparent",
              color: "var(--fg-2)", fontSize: "13px", cursor: "pointer",
            }}
          >
            Previous
          </button>
          <span style={{ fontSize: "13px", color: "var(--fg-3)" }}>
            Page {page} of {pages}
          </span>
          <button
            type="button"
            disabled={page >= pages || isPending}
            onClick={() => handlePage(page + 1)}
            style={{
              height: "32px", padding: "0 12px", borderRadius: "8px",
              border: "1px solid var(--line-strong)", background: "transparent",
              color: "var(--fg-2)", fontSize: "13px", cursor: "pointer",
            }}
          >
            Next
          </button>
        </div>
      )}

      {/* Suspend dialog */}
      {suspendDialogId !== null && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="suspend-dialog-title"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 200,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "rgba(0,0,0,0.5)",
          }}
          onClick={(e) => { if (e.target === e.currentTarget) closeSuspendDialog(); }}
        >
          <div
            style={{
              background: "var(--surface)",
              border: "1px solid var(--line)",
              borderRadius: "16px",
              padding: "28px",
              width: "480px",
              maxWidth: "90vw",
              display: "flex",
              flexDirection: "column",
              gap: "20px",
            }}
          >
            <h2
              id="suspend-dialog-title"
              style={{ fontSize: "18px", fontWeight: 600, color: "var(--fg)", margin: 0 }}
            >
              Suspend app
            </h2>
            <p style={{ fontSize: "14px", color: "var(--fg-2)", margin: 0 }}>
              Provide a reason for suspending this app. This will be stored in the audit log.
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <label
                htmlFor="suspend-reason"
                style={{ fontSize: "13px", fontWeight: 500, color: "var(--fg-2)" }}
              >
                Reason
              </label>
              <textarea
                id="suspend-reason"
                value={suspendReason}
                onChange={(e) => { setSuspendReason(e.target.value); setSuspendReasonError(null); }}
                rows={4}
                maxLength={500}
                placeholder="Explain why this app is being suspended (1–500 chars)"
                style={{
                  resize: "vertical",
                  padding: "10px 12px",
                  borderRadius: "10px",
                  border: `1px solid ${suspendReasonError ? "var(--red)" : "var(--line-strong)"}`,
                  background: "var(--surface-2)",
                  color: "var(--fg)",
                  fontSize: "14px",
                  fontFamily: "inherit",
                  outline: "none",
                }}
              />
              {suspendReasonError && (
                <span style={{ fontSize: "13px", color: "var(--red)" }}>{suspendReasonError}</span>
              )}
              <span style={{ fontSize: "12px", color: "var(--fg-3)", textAlign: "right" }}>
                {suspendReason.length}/500
              </span>
            </div>
            <div style={{ display: "flex", gap: "12px", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={closeSuspendDialog}
                style={{
                  height: "36px", padding: "0 16px", borderRadius: "10px",
                  border: "1px solid var(--line-strong)", background: "transparent",
                  color: "var(--fg-2)", fontSize: "13px", fontWeight: 500, cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSuspend}
                disabled={suspendReason.trim().length === 0}
                style={{
                  height: "36px", padding: "0 16px", borderRadius: "10px",
                  border: "none", background: "var(--red)", color: "white",
                  fontSize: "13px", fontWeight: 500,
                  cursor: suspendReason.trim().length === 0 ? "not-allowed" : "pointer",
                  opacity: suspendReason.trim().length === 0 ? 0.5 : 1,
                }}
              >
                Suspend app
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
