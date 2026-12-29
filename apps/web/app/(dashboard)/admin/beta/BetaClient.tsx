"use client";

import { useState, type CSSProperties } from "react";
import { useAuth } from "@clerk/nextjs";
import type { AdminListResponse, BetaRequest } from "../../../../lib/api-types";
import { ErrorCard } from "../../../../components/dashboard/ErrorCard";
import { LocalTime } from "../../../../components/dashboard/LocalTime";

interface Props {
  initial: AdminListResponse<BetaRequest> | null;
  error: string | null;
}

const STATUSES = [["pending", "Pending"], ["approved", "Approved"], ["declined", "Declined"], ["", "All"]] as const;
const STATUS_COLOR = { pending: "var(--orange)", approved: "var(--green)", declined: "var(--fg-3)" };

const BUTTON: CSSProperties = {
  height: "32px", padding: "0 12px", borderRadius: "8px", border: "1px solid var(--line-strong)",
  background: "transparent", color: "var(--fg)", fontSize: "13px", fontWeight: 500, cursor: "pointer",
};
const CELL: CSSProperties = { padding: "12px", fontSize: "13px", color: "var(--fg-2)", verticalAlign: "top" };
const NOTE: CSSProperties = { fontSize: "12px", color: "var(--fg-3)" };

export function AdminBetaClient({ initial, error }: Props) {
  const { getToken } = useAuth();
  const [result, setResult] = useState(initial);
  const [status, setStatus] = useState<string>("pending");
  const [loadError, setLoadError] = useState(error);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<BetaRequest | null>(null);

  async function call(path: string, method = "GET") {
    const token = await getToken();
    return fetch(`${process.env.NEXT_PUBLIC_API_URL ?? ""}/v1/admin/beta${path}`, {
      method,
      headers: { Authorization: `Bearer ${token ?? ""}` },
    });
  }

  async function load(nextStatus: string, page: number) {
    setBusy(true);
    setLoadError(null);
    setStatus(nextStatus);
    try {
      const params = new URLSearchParams({ limit: "50", page: String(page) });
      if (nextStatus) params.set("status", nextStatus);
      const res = await call(`?${params}`);
      if (!res.ok) throw new Error();
      setResult(await res.json());
    } catch {
      setLoadError("Could not load beta requests.");
    } finally {
      setBusy(false);
    }
  }

  async function act(r: BetaRequest, action: "approve" | "decline" | "delete") {
    setBusy(true);
    setActionError(null);
    setDeleting(null);
    try {
      const res = action === "delete" ? await call(`/${r.id}`, "DELETE") : await call(`/${r.id}/${action}`, "POST");
      if (res.status === 409) setActionError("This request is already approved.");
      // 404: someone else deleted it. The new list shows that.
      else if (!res.ok && res.status !== 404) throw new Error();
      // Stay on the page, unless this was its last row.
      const page = result?.page ?? 1;
      await load(status, page > 1 && result?.items.length === 1 ? page - 1 : page);
    } catch {
      setActionError("That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const items = result?.items ?? [];
  const total = result?.total ?? 0;
  const page = result?.page ?? 1;
  const pages = result?.pages ?? 1;

  return (
    <div>
      <div style={{ marginBottom: "32px" }}>
        <h1 style={{ fontSize: "30px", fontWeight: 600, color: "var(--fg)", margin: 0, marginBottom: "8px" }}>Beta requests</h1>
        <p style={{ fontSize: "14px", color: "var(--fg-2)", margin: 0 }}>
          {total} {status} {total === 1 ? "request" : "requests"}
        </p>
      </div>

      <div role="group" aria-label="Filter by status" style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginBottom: "24px" }}>
        {STATUSES.map(([value, label]) => (
          <button
            key={label}
            type="button"
            aria-pressed={status === value}
            disabled={busy}
            onClick={() => void load(value, 1)}
            style={{ ...BUTTON, background: status === value ? "var(--surface-3)" : "transparent" }}
          >
            {label}
          </button>
        ))}
      </div>

      {actionError && <p role="alert" style={{ fontSize: "13px", color: "var(--red)", margin: "0 0 16px" }}>{actionError}</p>}

      {loadError ? (
        <ErrorCard message={loadError} />
      ) : items.length === 0 ? (
        <p style={{ fontSize: "14px", color: "var(--fg-3)" }}>No requests here.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", minWidth: "900px" }} aria-label="Beta requests">
            <thead>
              <tr style={{ background: "var(--surface-2)" }}>
                {["Person", "Phone", "Answers", "Status", "Actions"].map((h) => (
                  <th key={h} style={{ textAlign: "left", fontSize: "12px", fontWeight: 500, color: "var(--fg-3)", padding: "10px 12px" }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} style={{ borderBottom: "1px solid var(--line)" }}>
                  <td style={CELL}>
                    <div style={{ fontSize: "14px", fontWeight: 500, color: "var(--fg)" }}>{r.first_name} {r.last_name}</div>
                    <div>{r.email}</div>
                    {r.company && <div style={NOTE}>{r.company}</div>}
                  </td>
                  <td style={{ ...CELL, whiteSpace: "nowrap" }}>
                    <div>{r.phone_e164} ({r.phone_country})</div>
                    {!r.phone_verified && <div style={{ ...NOTE, color: "var(--orange)" }}>Not verified</div>}
                    <div style={NOTE}>{r.contact_consent ? "Calls and texts: agreed" : "Calls and texts: not agreed"}</div>
                  </td>
                  <td style={{ ...CELL, maxWidth: "360px", overflowWrap: "anywhere" }}>
                    <div style={{ whiteSpace: "pre-wrap" }}>{r.building}</div>
                    <div style={NOTE}>AI tool: {r.ai_tool}</div>
                  </td>
                  <td style={{ ...CELL, whiteSpace: "nowrap" }}>
                    <div style={{ fontWeight: 500, color: STATUS_COLOR[r.status], textTransform: "capitalize" }}>{r.status}</div>
                    <div style={NOTE}>Sent <LocalTime iso={r.created_at} /></div>
                    {r.decided_at && <div style={NOTE}>Decided <LocalTime iso={r.decided_at} /></div>}
                  </td>
                  <td style={{ ...CELL, whiteSpace: "nowrap" }}>
                    <div style={{ display: "flex", gap: "8px" }}>
                      {r.status !== "approved" && (
                        <button type="button" disabled={busy} onClick={() => void act(r, "approve")} aria-label={`Approve ${r.email}`} style={BUTTON}>Approve</button>
                      )}
                      {r.status === "pending" && (
                        <button type="button" disabled={busy} onClick={() => void act(r, "decline")} aria-label={`Decline ${r.email}`} style={BUTTON}>Decline</button>
                      )}
                      <button type="button" disabled={busy} onClick={() => setDeleting(r)} aria-label={`Delete ${r.email}`} style={{ ...BUTTON, color: "var(--red)" }}>Delete</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 && (
        <div style={{ display: "flex", gap: "8px", marginTop: "24px", alignItems: "center" }}>
          <button type="button" disabled={page <= 1 || busy} onClick={() => void load(status, page - 1)} style={BUTTON}>Previous</button>
          <span style={{ fontSize: "13px", color: "var(--fg-3)" }}>Page {page} of {pages}</span>
          <button type="button" disabled={page >= pages || busy} onClick={() => void load(status, page + 1)} style={BUTTON}>Next</button>
        </div>
      )}

      {deleting && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-request-title"
          onKeyDown={(e) => { if (e.key === "Escape") setDeleting(null); }}
          onClick={(e) => { if (e.target === e.currentTarget) setDeleting(null); }}
          style={{ position: "fixed", inset: 0, zIndex: 200, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.5)" }}
        >
          <div style={{ background: "var(--surface)", border: "1px solid var(--line)", borderRadius: "16px", padding: "28px", width: "480px", maxWidth: "90vw", display: "flex", flexDirection: "column", gap: "20px" }}>
            <h2 id="delete-request-title" style={{ fontSize: "18px", fontWeight: 600, color: "var(--fg)", margin: 0 }}>Delete request</h2>
            <p style={{ fontSize: "14px", color: "var(--fg-2)", margin: 0 }}>
              This deletes everything {deleting.email} sent us. It cannot be undone.
              {deleting.status === "approved" && " If they have not created an account yet, they lose their access."}
            </p>
            <div style={{ display: "flex", gap: "12px", justifyContent: "flex-end" }}>
              <button type="button" autoFocus onClick={() => setDeleting(null)} style={BUTTON}>Cancel</button>
              <button type="button" onClick={() => void act(deleting, "delete")} style={{ ...BUTTON, border: "none", background: "var(--red)", color: "white" }}>Delete request</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
