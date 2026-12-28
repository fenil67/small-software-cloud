/** Shown on the app page for apps that have a volume. Static sites have none. */
export function AppStorage({ hasStorage }: { hasStorage?: boolean }) {
  if (!hasStorage) return null;
  return <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-3)" }}>Storage: 1 GB at /data</p>;
}
