"use client";

import { useRef, useState, type CSSProperties } from "react";
import { useAuth } from "@clerk/nextjs";
import type { AdminListResponse, BetaRequest } from "../../../../lib/api-types";
import { ErrorCard } from "../../../../components/dashboard/ErrorCard";
import { LocalTime } from "../../../../components/dashboard/LocalTime";
import { RequestDialog, type Action } from "./RequestDialog";
import { BUTTON, STATUS_COLOR } from "./styles";

interface Props {
  initial: AdminListResponse<BetaRequest> | null;
  error: string | null;
}

const STATUSES = [["pending", "Pending"], ["approved", "Approved"], ["declined", "Declined"], ["", "All"]] as const;

const CELL: CSSProperties = {
  padding: "12px", fontSize: "13px", color: "var(--fg-2)", maxWidth: "280px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
};

export function AdminBetaClient({ initial, error }: Props) {
  const { getToken } = useAuth();
  const [result, setResult] = useState(initial);
  const [status, setStatus] = useState<string>("pending");
  const [loadError, setLoadError] = useState(error);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<BetaRequest | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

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

  async function act(r: BetaRequest, action: Action) {
    setBusy(true);
    setActionError(null);
    try {
      const res = action === "delete" ? await call(`/${r.id}`, "DELETE") : await call(`/${r.id}/${action}`, "POST");
      if (!res.ok && res.status !== 404 && res.status !== 409) throw new Error();
      if (res.status === 409) {
        setActionError("This request is already approved.");
        setSelected({ ...r, status: "approved" });
      } else if (res.ok && action !== "delete") {
        setSelected({ ...r, status: action === "approve" ? "approved" : "declined", decided_at: new Date().toISOString() });
      }
      // Stay on the page, unless this was its last row.
      const page = result?.page ?? 1;
      await load(status, page > 1 && result?.items.length === 1 ? page - 1 : page);
      // 404: someone else deleted it. The new list shows that.
      if (action === "delete" || res.status === 404) setSelected(null);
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
        <h1 ref={heading} tabIndex={-1} style={{ outline: "none", fontSize: "30px", fontWeight: 600, color: "var(--fg)", margin: 0, marginBottom: "8px" }}>Beta requests</h1>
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

      {loadError ? (
        <ErrorCard message={loadError} />
      ) : items.length === 0 ? (
        <p style={{ fontSize: "14px", color: "var(--fg-3)" }}>No requests here.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", minWidth: "560px" }} aria-label="Beta requests">
            <thead>
              <tr style={{ background: "var(--surface-2)" }}>
                {["Name", "Email", "Status", "Date sent"].map((h) => (
                  <th key={h} style={{ textAlign: "left", fontSize: "12px", fontWeight: 500, color: "var(--fg-3)", padding: "10px 12px" }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} style={{ borderBottom: "1px solid var(--line)" }}>
                  <td style={CELL}>
                    <button
                      type="button"
                      id={`request-${r.id}`}
                      aria-haspopup="dialog"
                      onClick={() => { setActionError(null); setSelected(r); }}
                      style={{
                        maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", padding: 0, border: "none", background: "none", cursor: "pointer",
                        fontSize: "14px", fontWeight: 500, color: "var(--fg)", textDecoration: "underline", textUnderlineOffset: "3px",
                      }}
                    >
                      {r.first_name} {r.last_name}
                    </button>
                  </td>
                  <td style={CELL}>{r.email}</td>
                  <td style={{ ...CELL, fontWeight: 500, color: STATUS_COLOR[r.status], textTransform: "capitalize" }}>{r.status}</td>
                  <td style={CELL}><LocalTime iso={r.created_at} /></td>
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

      {selected && (
        <RequestDialog
          request={selected}
          busy={busy}
          error={actionError}
          onAction={(action) => void act(selected, action)}
          onClose={() => setSelected(null)}
          returnFocus={() => document.getElementById(`request-${selected.id}`) ?? heading.current}
        />
      )}
    </div>
  );
}
