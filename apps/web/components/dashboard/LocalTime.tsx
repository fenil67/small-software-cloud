"use client";

import { useSyncExternalStore } from "react";

type Format = "date" | "ago" | "ago-or-day" | "ago-or-date" | "datetime";

const DAY = 86_400_000;
const day = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const date = (d: Date, timeZone?: string) =>
  d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone });

function ago(d: Date): string {
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return "Just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / DAY)}d ago`;
}

function local(d: Date, format: Format): string {
  const age = Date.now() - d.getTime();
  if (format === "ago") return ago(d);
  if (format === "datetime") return d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  if (format === "ago-or-day") return age < DAY ? ago(d) : day(d);
  if (format === "ago-or-date") return age < 30 * DAY ? ago(d) : date(d);
  return date(d);
}

const never = () => () => {};

/**
 * A date in the visitor's own time zone. The server knows neither that zone nor
 * the browser's clock, so the server and the first browser render both show the UTC
 * date (same text, no hydration error) and React then switches to the local one.
 * Use this for every date in a component that is rendered on the server.
 */
export function LocalTime({ iso, format = "date" }: { iso: string; format?: Format }) {
  const inBrowser = useSyncExternalStore(never, () => true, () => false);
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return inBrowser ? local(d, format) : date(d, "UTC");
}
