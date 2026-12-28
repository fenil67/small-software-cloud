"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { PendingEnvChange } from "../../lib/api-types";
import { applyEnvVars } from "../../app/(dashboard)/apps/actions";

const ERROR_MESSAGES: Record<string, string> = {
  fly_error:          "Could not restart the app. Your changes are still saved. Try again in a moment.",
  app_not_deployed:   "This app isn't running on Utir yet. Deploy it once, then set its variables.",
  app_suspended:      "This app is suspended, so changes can't be applied.",
  org_admin_required: "Only workspace admins can apply changes.",
  not_authenticated:  "Session expired. Please reload.",
};

const PUBLIC_RE = /^(VITE_|REACT_APP_|NEXT_PUBLIC_|PUBLIC_)/;

/**
 * Env var changes that are saved but not live yet. `pending` always comes from
 * the API, so changes made with the CLI or by an AI show up here too.
 */
export function EnvPendingBanner({
  appId,
  pending,
  canApply,
}: {
  appId: string;
  pending: PendingEnvChange[];
  canApply: boolean;
}) {
  const router = useRouter();
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(null);
  const [applying, startTransition] = useTransition();

  if (pending.length === 0) return null;

  const publicNames = pending.filter((p) => !p.removed && PUBLIC_RE.test(p.name)).map((p) => p.name);

  function apply() {
    setMessage(null);
    startTransition(async () => {
      const result = await applyEnvVars(appId).catch(() => ({ error: "apply_failed", updated: undefined }));
      // Inside a transition: the button stays on "Applying…" until the page has refreshed.
      startTransition(() => {
        if (result.error) {
          setMessage({ text: ERROR_MESSAGES[result.error] ?? "Could not apply the changes. Try again in a moment.", isError: true });
        } else if (result.updated === 0) {
          setMessage({ text: "The app has nothing running to restart. Your changes go live with the next deploy.", isError: false });
        } else {
          router.refresh();
        }
      });
    });
  }

  return (
    <div
      role="status"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "12px",
        marginBottom: "24px",
        padding: "12px 16px",
        borderRadius: "12px",
        background: "var(--surface-2)",
        border: "1px solid var(--line)",
        fontSize: "13px",
        color: "var(--fg-2)",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 }}>
        <span style={{ fontWeight: 600, color: "var(--fg)" }}>Changes not live yet</span>
        <span style={{ fontFamily: "monospace", fontSize: "12px", overflowWrap: "anywhere" }}>
          {pending.map((p) => (p.removed ? `${p.name} (removed)` : p.name)).join(", ")}
        </span>
        <span style={{ fontSize: "12px", color: "var(--fg-3)" }}>
          {canApply
            ? "Applying restarts the app. It is unavailable for a moment."
            : "They go live when an admin applies them, or with the next deploy."}
        </span>
        {publicNames.length > 0 && (
          <span style={{ fontSize: "12px", color: "var(--fg-3)" }}>
            {`If your app uses ${publicNames.join(", ")} in the browser, deploy it again instead: the value is built into the app.`}
          </span>
        )}
        {message && (
          <span role={message.isError ? "alert" : undefined} style={{ fontSize: "12px", color: message.isError ? "var(--red)" : "var(--fg-2)" }}>
            {message.text}
          </span>
        )}
      </div>
      {canApply && (
        <button
          onClick={apply}
          disabled={applying}
          style={{
            height: "32px",
            padding: "0 14px",
            borderRadius: "8px",
            background: "var(--btn-bg)",
            color: "var(--btn-fg)",
            border: "none",
            fontSize: "13px",
            fontWeight: 500,
            cursor: applying ? "default" : "pointer",
            opacity: applying ? 0.6 : 1,
          }}
        >
          {applying ? "Applying…" : "Apply now (restarts the app)"}
        </button>
      )}
    </div>
  );
}
