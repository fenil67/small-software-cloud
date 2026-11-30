"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useAuth } from "@clerk/nextjs";
import type { RuntimeLogEntry } from "../../../../lib/api-types";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "";

type Tab = "build" | "runtime";

interface Props {
  appId: string;
  latestDeploymentId: string | null;
  latestDeploymentVersion: number | null;
}

export function LogsSection({ appId, latestDeploymentId, latestDeploymentVersion }: Props) {
  const [tab, setTab] = useState<Tab>("runtime");

  return (
    <div
      style={{
        borderRadius: "12px",
        background: "var(--surface)",
        border: "1px solid var(--line)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {/* Tab bar */}
      <div
        role="tablist"
        style={{
          display: "flex",
          borderBottom: "1px solid var(--line)",
          padding: "0 16px",
          gap: "2px",
        }}
      >
        {(["runtime", "build"] as Tab[]).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            style={{
              padding: "10px 14px",
              fontSize: "13px",
              fontWeight: tab === t ? 600 : 400,
              color: tab === t ? "var(--fg)" : "var(--fg-3)",
              background: "transparent",
              border: "none",
              borderBottom: tab === t ? "2px solid var(--fg)" : "2px solid transparent",
              cursor: "pointer",
              marginBottom: "-1px",
            }}
          >
            {t === "runtime" ? "Runtime" : "Build"}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div style={{ minHeight: "180px" }}>
        {tab === "runtime" && <RuntimeLogsTab appId={appId} />}
        {tab === "build" && (
          <BuildLogsTab
            appId={appId}
            deploymentId={latestDeploymentId}
            version={latestDeploymentVersion}
          />
        )}
      </div>
    </div>
  );
}

// ─── Runtime tab ──────────────────────────────────────────────────────────────

type StreamStatus = "live" | "paused" | "reconnecting" | "idle";

function RuntimeLogsTab({ appId }: { appId: string }) {
  const { getToken } = useAuth();
  const [lines, setLines] = useState<RuntimeLogEntry[]>([]);
  const [status, setStatus] = useState<StreamStatus>("idle");
  const [paused, setPaused] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showPlatform, setShowPlatform] = useState(false);
  const [newLinesCount, setNewLinesCount] = useState(0);

  const containerRef = useRef<HTMLDivElement | null>(null);
  // true while user is at or within 40 px of the bottom; starts true so initial backfill jumps
  const atBottomRef = useRef<boolean>(true);
  // These refs are only accessed in callbacks/effects, never during render
  const highWaterRef = useRef<string | null>(null);
  const pausedRef = useRef(false);
  const pendingRef = useRef<RuntimeLogEntry[]>([]);
  const connectRef = useRef<(() => Promise<void>) | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const backoffMsRef = useRef(1_000);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamOpenAtRef = useRef<number | null>(null);
  const showPlatformRef = useRef(false);

  // Sync showPlatform to ref so connect() always reads latest value
  useEffect(() => {
    showPlatformRef.current = showPlatform;
  });

  // Sync paused state to ref (effect runs after render, not during)
  useEffect(() => {
    pausedRef.current = paused;
  });

  function scheduleReconnect(): void {
    const jitter = Math.floor(Math.random() * 1_000);
    const delay = backoffMsRef.current + jitter;
    backoffMsRef.current = Math.min(backoffMsRef.current * 2, 30_000);
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      void connectRef.current?.();
    }, delay);
  }

  const connect = useCallback(async () => {
    // Clear any pending reconnect timer
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    // Abort any existing connection
    abortRef.current?.abort();

    const token = await getToken().catch(() => null);
    if (!token) return;

    setStatus("reconnecting");

    const platformParam = showPlatformRef.current ? "include_platform=1" : "";
    const afterPart = highWaterRef.current ? `after=${highWaterRef.current}` : "";
    const qs = [platformParam, afterPart].filter(Boolean).join("&");
    const url = `${API_URL}/v1/apps/${appId}/runtime-logs/stream${qs ? `?${qs}` : ""}`;

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    }).then(async (res) => {
      if (res.status === 429) {
        setErrorMsg("Too many open log views. Close other tabs showing logs.");
        setStatus("reconnecting");
        scheduleReconnect();
        return;
      }
      if (!res.ok || !res.body) {
        scheduleReconnect();
        return;
      }

      setStatus("live");
      setErrorMsg(null);
      streamOpenAtRef.current = Date.now();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";

        for (const part of parts) {
          const lines2 = part.split("\n");
          let eventName = "message";
          let data = "";
          for (const line of lines2) {
            if (line.startsWith("event: ")) eventName = line.slice(7).trim();
            if (line.startsWith("data: ")) data = line.slice(6);
          }
          if (!data) continue;

          if (eventName === "log") {
            try {
              const entry = JSON.parse(data) as RuntimeLogEntry;
              const entryId = parseInt(entry.id, 10);
              if (highWaterRef.current === null || entryId > parseInt(highWaterRef.current, 10)) {
                highWaterRef.current = entry.id;
              }
              if (pausedRef.current) {
                pendingRef.current.push(entry);
                setPendingCount((n) => n + 1);
              } else {
                setLines((prev) => {
                  const next = [...prev, entry].sort((a, b) => {
                    const td = new Date(a.ts).getTime() - new Date(b.ts).getTime();
                    return td !== 0 ? td : parseInt(a.id, 10) - parseInt(b.id, 10);
                  });
                  return next.length > 2000 ? next.slice(next.length - 2000) : next;
                });
                if (!atBottomRef.current) {
                  setNewLinesCount((c) => c + 1);
                }
              }
            } catch { /* ignore malformed */ }
          } else if (eventName === "done") {
            ctrl.abort();
            setStatus("idle");
            return;
          }
        }
      }

      // Stream ended: reset backoff if it was open long enough
      const openMs = Date.now() - (streamOpenAtRef.current ?? 0);
      if (openMs >= 60_000) backoffMsRef.current = 1_000;
      setStatus("reconnecting");
      scheduleReconnect();
    }).catch((err: unknown) => {
      if ((err as { name?: string }).name === "AbortError") return;
      scheduleReconnect();
    });

  // showPlatform is not read directly in the callback body (we use showPlatformRef.current
  // to avoid stale closures), but it must be in deps so the callback re-creates on toggle,
  // which makes the useEffect([connect]) re-run and open a new stream with the updated param.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appId, getToken, showPlatform]);

  // Keep connectRef pointing to latest connect function
  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  // Connect on mount/appId change; abort and cancel timer on cleanup
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void connect();
    return () => {
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [connect]);

  // Abort stream when tab is hidden; reconnect when visible again
  useEffect(() => {
    function onVisibility() {
      if (document.hidden) {
        if (reconnectTimerRef.current !== null) {
          clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
        abortRef.current?.abort();
        abortRef.current = null;
        setStatus("idle");
      } else {
        void connect();
      }
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [connect]);

  // Instant scroll to bottom when lines arrive — only when already at bottom; never smooth
  useEffect(() => {
    if (paused) return;
    const el = containerRef.current;
    if (!el) return;
    if (atBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines, paused]);

  function handleScroll(): void {
    const el = containerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
    atBottomRef.current = nearBottom;
    if (nearBottom) setNewLinesCount(0);
  }

  function jumpToBottom(): void {
    const el = containerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setNewLinesCount(0);
  }

  function handlePauseResume() {
    if (paused) {
      const pending = pendingRef.current;
      pendingRef.current = [];
      setPendingCount(0);
      setLines((prev) => {
        const next = [...prev, ...pending].sort((a, b) => {
          const td = new Date(a.ts).getTime() - new Date(b.ts).getTime();
          return td !== 0 ? td : parseInt(a.id, 10) - parseInt(b.id, 10);
        });
        return next.length > 2000 ? next.slice(next.length - 2000) : next;
      });
      setPaused(false);
    } else {
      setPaused(true);
    }
  }

  async function handleLoadOlder() {
    const cursor = nextBefore ?? (lines.length > 0 ? lines[0]?.id : null);
    if (!cursor) return;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const token = await getToken();
      if (!token) { setOlderError("Not authenticated."); return; }
      const platformQs = showPlatformRef.current ? "&include_platform=1" : "";
      const res = await fetch(
        `${API_URL}/v1/apps/${appId}/runtime-logs?before=${cursor}&limit=200${platformQs}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!res.ok) { setOlderError("Could not load older logs."); return; }
      const data = await res.json() as { logs?: RuntimeLogEntry[]; next_before?: string | null };
      if (!Array.isArray(data.logs)) { setOlderError("Unexpected response."); return; }
      setNextBefore(data.next_before ?? null);
      // API returns newest first; reverse to oldest first, then prepend to current list
      const older = (data.logs ?? []).slice().reverse();
      setLines((prev) => {
        const next = [...older, ...prev].sort((a, b) => {
          const td = new Date(a.ts).getTime() - new Date(b.ts).getTime();
          return td !== 0 ? td : parseInt(a.id, 10) - parseInt(b.id, 10);
        });
        return next.length > 2000 ? next.slice(next.length - 2000) : next;
      });
    } catch {
      setOlderError("Could not load older logs.");
    } finally {
      setLoadingOlder(false);
    }
  }

  const statusLabel = status === "live" ? "Live" : status === "reconnecting" ? "Reconnecting…" : "Connecting…";
  const statusColor = status === "live" ? "var(--green, #22c55e)" : "var(--fg-3)";

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "360px" }}>
      {/* Toolbar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "8px",
          padding: "8px 16px",
          borderBottom: "1px solid var(--line)",
          flexShrink: 0,
        }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "5px",
            fontSize: "12px",
            color: statusColor,
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: "7px",
              height: "7px",
              borderRadius: "50%",
              background: statusColor,
              display: "inline-block",
            }}
          />
          {statusLabel}
        </span>
        <div style={{ flex: 1 }} />
        {lines.length > 0 && (
          <button
            type="button"
            onClick={() => void handleLoadOlder()}
            disabled={loadingOlder}
            style={{
              height: "26px",
              padding: "0 10px",
              borderRadius: "6px",
              border: "1px solid var(--line-strong)",
              background: "transparent",
              color: "var(--fg-2)",
              fontSize: "12px",
              cursor: loadingOlder ? "wait" : "pointer",
            }}
          >
            {loadingOlder ? "Loading…" : "Load older"}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            highWaterRef.current = null;
            atBottomRef.current = true;
            setNewLinesCount(0);
            setLines([]);
            setNextBefore(null);
            setShowPlatform((v) => !v);
          }}
          style={{
            height: "26px",
            padding: "0 10px",
            borderRadius: "6px",
            border: "1px solid var(--line-strong)",
            background: showPlatform ? "var(--surface-2, var(--line))" : "transparent",
            color: showPlatform ? "var(--fg)" : "var(--fg-2)",
            fontSize: "12px",
            cursor: "pointer",
          }}
        >
          Fly events
        </button>
        <button
          type="button"
          onClick={handlePauseResume}
          style={{
            height: "26px",
            padding: "0 10px",
            borderRadius: "6px",
            border: "1px solid var(--line-strong)",
            background: "transparent",
            color: "var(--fg-2)",
            fontSize: "12px",
            cursor: "pointer",
          }}
        >
          {paused ? `Resume${pendingCount > 0 ? ` (${pendingCount})` : ""}` : "Pause"}
        </button>
      </div>

      {/* Log output */}
      <div
        ref={containerRef}
        data-testid="log-container"
        onScroll={handleScroll}
        style={{
          flex: 1,
          overflow: "auto",
          padding: "8px 16px",
          fontFamily: "var(--font-mono, monospace)",
          fontSize: "12px",
          lineHeight: "1.6",
          color: "var(--fg)",
          position: "relative",
        }}
      >
        {olderError && (
          <p role="alert" style={{ margin: "0 0 4px", color: "var(--red)", fontSize: "12px" }}>{olderError}</p>
        )}
        {errorMsg && (
          <p role="alert" style={{ margin: "0 0 4px", color: "var(--red)", fontSize: "12px" }}>{errorMsg}</p>
        )}
        {lines.length === 0 && status !== "reconnecting" && status !== "idle" && (
          <p style={{ margin: 0, color: "var(--fg-3)" }}>No runtime logs yet.</p>
        )}
        {newLinesCount > 0 && !paused && (
          <div style={{ position: "sticky", top: 0, display: "flex", justifyContent: "center", pointerEvents: "none", zIndex: 1 }}>
            <button
              type="button"
              data-testid="new-lines-btn"
              onClick={jumpToBottom}
              style={{
                pointerEvents: "auto",
                height: "24px",
                padding: "0 10px",
                borderRadius: "12px",
                border: "1px solid var(--line-strong)",
                background: "var(--surface-2, var(--line))",
                color: "var(--fg-2)",
                fontSize: "11px",
                cursor: "pointer",
              }}
            >
              ↓ {newLinesCount} new {newLinesCount === 1 ? "line" : "lines"}
            </button>
          </div>
        )}
        {lines.map((entry) => {
          const isPlatform = entry.source === "platform";
          return (
            <div
              key={entry.id}
              style={{
                display: "flex",
                gap: "8px",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                opacity: isPlatform ? 0.5 : 1,
              }}
            >
              <span style={{ color: "var(--fg-3)", flexShrink: 0, userSelect: "none" }}>
                {new Date(entry.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
              </span>
              {isPlatform && (
                <span
                  style={{
                    color: "var(--fg-3)",
                    flexShrink: 0,
                    userSelect: "none",
                    fontSize: "10px",
                    border: "1px solid var(--line)",
                    borderRadius: "3px",
                    padding: "0 3px",
                    lineHeight: "1.6",
                  }}
                >
                  Fly
                </span>
              )}
              {entry.region && (
                <span style={{ color: "var(--fg-3)", flexShrink: 0, userSelect: "none" }}>
                  [{entry.region}]
                </span>
              )}
              <span>{entry.line}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Build tab ────────────────────────────────────────────────────────────────

function BuildLogsTab({
  appId,
  deploymentId,
  version,
}: {
  appId: string;
  deploymentId: string | null;
  version: number | null;
}) {
  const { getToken } = useAuth();
  const [content, setContent] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!deploymentId) return;

    void (async () => {
      const token = await getToken().catch(() => null);
      if (!token) { setError("Not authenticated."); return; }
      try {
        const res = await fetch(
          `${API_URL}/v1/apps/${appId}/deployments/${deploymentId}/logs`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: string };
          setError(res.status === 404 ? "No build log available." : body.error === "app_not_found" ? "App not found." : "Could not load build log.");
          return;
        }
        const data = await res.json() as { content?: string; truncated?: boolean };
        if (typeof data.content !== "string") { setError("Unexpected response."); return; }
        setContent(data.content);
        setTruncated(data.truncated === true);
      } catch {
        setError("Could not load build log.");
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appId, deploymentId]);

  if (!deploymentId) {
    return (
      <div style={{ padding: "24px 16px" }}>
        <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-3)" }}>No deployments yet.</p>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", maxHeight: "360px" }}>
      <div style={{ padding: "8px 16px", borderBottom: "1px solid var(--line)", flexShrink: 0 }}>
        <span style={{ fontSize: "12px", color: "var(--fg-3)" }}>
          {version !== null ? `Build log — v${version}` : "Latest build log"}
        </span>
      </div>
      <div style={{ flex: 1, overflow: "auto", padding: "8px 16px" }}>
        {content === null && error === null && (
          <p style={{ margin: 0, fontSize: "13px", color: "var(--fg-3)" }}>Loading...</p>
        )}
        {error && <p role="alert" style={{ margin: 0, fontSize: "13px", color: "var(--red)" }}>{error}</p>}
        {content && (
          <>
            {truncated && (
              <p style={{ margin: "0 0 8px", fontSize: "12px", color: "var(--fg-3)" }}>
                Log was truncated (too large).
              </p>
            )}
            <pre
              style={{
                margin: 0,
                fontSize: "12px",
                lineHeight: "1.6",
                fontFamily: "var(--font-mono, monospace)",
                color: "var(--fg)",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              {content}
            </pre>
          </>
        )}
      </div>
    </div>
  );
}
