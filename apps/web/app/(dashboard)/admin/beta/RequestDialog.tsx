"use client";

import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { BetaRequest } from "../../../../lib/api-types";
import { LocalTime } from "../../../../components/dashboard/LocalTime";
import { BUTTON, STATUS_COLOR } from "./styles";

export type Action = "approve" | "decline" | "delete";

interface Props {
  request: BetaRequest;
  busy: boolean;
  error: string | null;
  onAction: (action: Action) => void;
  onClose: () => void;
  /** Gets the focus back after closing. */
  returnFocus: () => HTMLElement | null;
}

const BAR: CSSProperties = { display: "flex", alignItems: "center", gap: "12px", padding: "16px 20px", flexShrink: 0 };
const time = (iso: string) => <LocalTime iso={iso} format="datetime" />;

function Fields({ title, rows }: { title?: string; rows: Array<[string, ReactNode]> }) {
  return (
    <section>
      {title && <h3 style={{ fontSize: "13px", fontWeight: 600, color: "var(--fg)", margin: "0 0 12px" }}>{title}</h3>}
      <dl style={{ display: "flex", flexDirection: "column", gap: "12px", margin: 0 }}>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt style={{ fontSize: "12px", color: "var(--fg-3)", marginBottom: "2px" }}>{label}</dt>
            <dd style={{ fontSize: "14px", color: "var(--fg)", margin: 0, whiteSpace: "pre-wrap" }}>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const agreed = (iso: string | null) => (iso ? <>Yes, {time(iso)}</> : "No");

/** Everything about one beta request, with the actions. */
export function RequestDialog({ request: r, busy, error, onAction, onClose, returnFocus }: Props) {
  const [confirming, setConfirming] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const latest = useRef({ onClose, returnFocus });
  useEffect(() => { latest.current = { onClose, returnFocus }; });

  // The buttons change with the status and the confirmation, so the panel takes the focus.
  useEffect(() => { if (!confirming) panel.current?.focus(); }, [confirming, r.status]);

  useEffect(() => {
    // On the document: a button that was just disabled or removed gets no key events.
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") { latest.current.onClose(); return; }
      if (e.key !== "Tab" || !panel.current) return;
      const stops = [...panel.current.querySelectorAll<HTMLElement>("button:not([disabled]), [tabindex='0']")];
      const first = stops[0];
      const last = stops.at(-1);
      const inside = stops.includes(document.activeElement as HTMLElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first?.focus(); }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      latest.current.returnFocus()?.focus();
    };
  }, []);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="request-title"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 200, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.5)" }}
    >
      <div
        ref={panel}
        tabIndex={-1}
        style={{
          width: "min(560px, calc(100vw - 32px))", maxHeight: "calc(100dvh - 64px)", display: "flex", flexDirection: "column", overflow: "hidden",
          background: "var(--surface)", border: "1px solid var(--line)", borderRadius: "16px", outline: "none", overflowWrap: "anywhere",
        }}
      >
        <div style={{ ...BAR, borderBottom: "1px solid var(--line)" }}>
          <h2 id="request-title" style={{ flex: 1, minWidth: 0, fontSize: "18px", fontWeight: 600, color: "var(--fg)", margin: 0 }}>{r.first_name} {r.last_name}</h2>
          <button type="button" onClick={onClose} aria-label="Close" style={{ ...BUTTON, width: "32px", padding: 0, fontSize: "16px", flexShrink: 0 }}>×</button>
        </div>

        {/* Takes the focus, so the arrow keys can scroll it. */}
        <div role="group" aria-label="Details" tabIndex={0} style={{ flex: 1, minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", padding: "20px", display: "flex", flexDirection: "column", gap: "24px" }}>
          <Fields rows={[
            ["Email", r.email],
            ["Company or role", r.company ?? "Not given"],
            ["Phone", <>{r.phone_e164} ({r.phone_country}) <span style={{ color: r.phone_verified ? "var(--green)" : "var(--orange)" }}>{r.phone_verified ? "Verified" : "Not verified"}</span></>],
            ["What they want to build", r.building],
            ["AI tool", r.ai_tool],
          ]} />
          <Fields title="Agreements" rows={[
            ["18 or older", agreed(r.age_confirmed_at)],
            [`Terms and Privacy Policy (version ${r.policy_version})`, agreed(r.terms_accepted_at)],
            ["Calls and texts", agreed(r.contact_consent_at)],
          ]} />
          <Fields title="Request" rows={[
            ["Status", <span key="s" style={{ color: STATUS_COLOR[r.status], fontWeight: 500, textTransform: "capitalize" }}>{r.status}</span>],
            ["Date sent", time(r.created_at)],
            ["Date decided", r.decided_at ? time(r.decided_at) : "Not decided yet"],
          ]} />
        </div>

        <div style={{ ...BAR, flexWrap: "wrap", justifyContent: "flex-end", borderTop: "1px solid var(--line)" }}>
          {error && <p role="alert" style={{ flexBasis: "100%", fontSize: "13px", color: "var(--red)", margin: 0 }}>{error}</p>}
          {confirming ? (
            <Fragment key="confirm">
              <p style={{ flexBasis: "100%", fontSize: "14px", color: "var(--fg-2)", margin: 0 }}>
                This deletes everything {r.email} sent us. It cannot be undone.
                {r.status === "approved" && " If they have not created an account yet, they lose their access."}
              </p>
              <button type="button" autoFocus disabled={busy} onClick={() => setConfirming(false)} style={BUTTON}>Cancel</button>
              <button type="button" disabled={busy} onClick={() => onAction("delete")} style={{ ...BUTTON, border: "none", background: "var(--red)", color: "var(--btn-fg)" }}>Delete request</button>
            </Fragment>
          ) : (
            <Fragment key="actions">
              <button type="button" disabled={busy} onClick={() => setConfirming(true)} style={{ ...BUTTON, color: "var(--red)", marginRight: "auto" }}>Delete</button>
              {r.status === "pending" && <button type="button" disabled={busy} onClick={() => onAction("decline")} style={BUTTON}>Decline</button>}
              {r.status !== "approved" && <button type="button" disabled={busy} onClick={() => onAction("approve")} style={BUTTON}>Approve</button>}
            </Fragment>
          )}
        </div>
      </div>
    </div>
  );
}
