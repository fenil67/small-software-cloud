import type { CSSProperties } from "react";

export const STATUS_COLOR = { pending: "var(--orange)", approved: "var(--green)", declined: "var(--fg-3)" };

export const BUTTON: CSSProperties = {
  height: "32px", padding: "0 12px", borderRadius: "8px", border: "1px solid var(--line-strong)",
  background: "transparent", color: "var(--fg)", fontSize: "13px", fontWeight: 500, cursor: "pointer",
};
