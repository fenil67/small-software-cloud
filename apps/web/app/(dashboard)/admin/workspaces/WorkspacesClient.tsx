"use client";

import React, { useState, useRef, useTransition } from "react";
import { useAuth } from "@clerk/nextjs";
import type { AdminWorkspace, AdminListResponse } from "../../../../lib/api-types";
import { ErrorCard } from "../../../../components/dashboard/ErrorCard";

interface Props {
  initial: AdminListResponse<AdminWorkspace> | null;
  error: string | null;
}

function timeAgo(iso: string): string {
  try {
    const diff = Date.now() - new Date(iso).getTime();
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    return `${Math.floor(diff / 86_400_000)}d ago`;
  } catch {
    return iso;
  }
}

export function AdminWorkspacesClient({ initial, error }: Props) {
  const { getToken } = useAuth();
  const [result, setResult] = useState<AdminListResponse<AdminWorkspace> | null>(initial);
  const [fetchError, setFetchError] = useState<string | null>(error);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [isPending, startTransition] = useTransition();
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  async function load(q: string, p: number) {
    setFetchError(null);
    try {
      const token = await getToken();
      const params = new URLSearchParams({ limit: "50", page: String(p) });
      if (q.trim()) params.set("search", q.trim());
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_API_URL ?? ""}/v1/admin/workspaces?${params}`,
        { headers: { Authorization: `Bearer ${token ?? ""}` } },
      );
      if (!res.ok) { setFetchError("Could not load workspaces."); return; }
      setResult(await res.json());
    } catch {
      setFetchError("Could not load workspaces.");
    }
  }

  function handleSearch(val: string) {
    setSearch(val);
    setPage(1);
    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    searchTimeout.current = setTimeout(() => {
      startTransition(() => { load(val, 1); });
    }, 300);
  }

  function handlePage(p: number) {
    setPage(p);
    startTransition(() => { load(search, p); });
  }

  const items = result?.items ?? [];
  const total = result?.total ?? 0;
  const pages = result?.pages ?? 1;

  return (
    <div>
      <div style={{ marginBottom: "32px" }}>
        <h1 style={{ fontSize: "30px", fontWeight: 600, color: "var(--fg)", margin: 0, marginBottom: "8px" }}>
          Workspaces
        </h1>
        <p style={{ fontSize: "14px", color: "var(--fg-2)", margin: 0 }}>
          {total} {total === 1 ? "workspace" : "workspaces"} on Utir
        </p>
      </div>

      <div style={{ marginBottom: "24px" }}>
        <input
          type="search"
          placeholder="Search by name"
          value={search}
          onChange={(e) => handleSearch(e.target.value)}
          style={{
            width: "320px",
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
      ) : items.length === 0 ? (
        <p style={{ fontSize: "14px", color: "var(--fg-3)" }}>No workspaces found.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table
            style={{ width: "100%", borderCollapse: "collapse", minWidth: "600px" }}
            aria-label="Workspaces"
          >
            <thead>
              <tr style={{ background: "var(--surface-2)" }}>
                {["Name", "Members", "Apps", "Created", "Status"].map((h) => (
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
              {items.map((w) => (
                <tr key={w.id} style={{ borderBottom: "1px solid var(--line)", opacity: w.deleted ? 0.6 : 1 }}>
                  <td style={{ padding: "12px", fontSize: "14px", color: "var(--fg)", fontWeight: 500 }}>
                    {w.name}
                  </td>
                  <td style={{ padding: "12px", fontSize: "13px", color: "var(--fg-2)" }}>
                    {w.member_count}
                  </td>
                  <td style={{ padding: "12px", fontSize: "13px", color: "var(--fg-2)" }}>
                    {w.app_count}
                  </td>
                  <td style={{ padding: "12px", fontSize: "13px", color: "var(--fg-3)" }}>
                    {timeAgo(w.created_at)}
                  </td>
                  <td style={{ padding: "12px" }}>
                    {w.deleted && (
                      <span
                        style={{
                          display: "inline-block",
                          padding: "2px 8px",
                          borderRadius: "999px",
                          background: "var(--surface-3)",
                          color: "var(--fg-3)",
                          fontSize: "12px",
                          fontWeight: 500,
                        }}
                      >
                        Deleted
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
    </div>
  );
}
