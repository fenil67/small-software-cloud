/**
 * The server runs in UTC and knows its own clock; the browser is in Chicago and
 * loads the page later. The first browser render must still match the server's
 * HTML (React error #418), and afterwards the user sees local dates.
 */
import { act } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@clerk/nextjs", () => ({ useAuth: () => ({ getToken: async () => null }) }));
vi.mock("../../../app/(dashboard)/apps/actions", () => ({}));
vi.mock("../../../app/(dashboard)/keys/actions", () => ({}));

import type { AdminStats } from "../../../lib/api-types";
import { AppsTable } from "../AppsTable";
import { KeysClient } from "../../../app/(dashboard)/keys/KeysClient";
import { SharedAppsSection } from "../../../app/(dashboard)/apps/SharedAppsSection";
import { EnvSection } from "../../../app/(dashboard)/apps/[id]/EnvSection";
import { DeploymentRow } from "../../../app/(dashboard)/apps/[id]/DeploymentRow";
import { AdminOverviewClient } from "../../../app/(dashboard)/admin/AdminOverviewClient";
import { AdminUsersClient } from "../../../app/(dashboard)/admin/users/UsersClient";
import { AdminWorkspacesClient } from "../../../app/(dashboard)/admin/workspaces/WorkspacesClient";

const NIGHT = "2026-01-15T03:30:00.000Z"; // still January 14 in Chicago
const SERVER_NOW = new Date("2026-03-01T12:00:00.000Z");
const RECENT = "2026-03-01T11:30:30.000Z"; // 29 min ago on the server, 30 min ago in the browser
const BROWSER_NOW = new Date("2026-03-01T12:00:45.000Z");

const env = (updated_at: string) => ({ name: "A", updated_at, updated_by_email: null });
const deployment = { id: "d", status: "success", finished_at: NIGHT, created_at: NIGHT } as any;
const page = (item: object) => ({ items: [item], total: 1, page: 1, page_size: 20 }) as any;
const stats: AdminStats = {
  people: 1, people_joined_this_week: 0, workspaces: 1, workspaces_with_teammates: 0, apps: { total: 1, live: 1, suspended: 0 },
  deploys_today: { total: 0, failed: 0 }, visits_today: 0, refused_today: 0, discord_configured: false, email_sending_configured: false,
  watchdog: { apps_checked: 1, last_checked_at: RECENT }, deploy_series: [{ date: "2026-02-28", succeeded: 1, failed: 0 }],
  open_alerts: [{ id: "a", kind: "crash_loop", app_id: null, app_name: "x", owner_email: null, detail: {}, created_at: RECENT }],
};

const cases: Array<[string, React.ReactElement, string]> = [
  ["AppsTable", <AppsTable key="1" apps={[{ id: "a", name: "x", slug: "x", created_at: NIGHT, last_deployed_at: null } as any]} />, "Jan 14, 2026"],
  ["KeysClient", <KeysClient key="2" isAdmin keys={[{ id: "k", name: "x", key_prefix: "p", scopes: [], created_at: NIGHT, last_used_at: null, revoked_at: null } as any]} />, "Jan 14, 2026"],
  ["SharedAppsSection", <SharedAppsSection key="3" apps={[{ app_id: "a", app_name: "x", url: null, org_name: "o", granted_at: NIGHT, status: "active" } as any]} />, "Jan 14, 2026"],
  ["EnvSection, old", <EnvSection key="4" appId="a" isAdmin initialVars={[env(NIGHT)]} isSuspended={false} />, "Jan 14, 2026"],
  ["EnvSection, recent", <EnvSection key="5" appId="a" isAdmin initialVars={[env(RECENT)]} isSuspended={false} />, "30m ago"],
  ["DeploymentRow", <DeploymentRow key="6" appId="a" deployment={deployment} isLatest />, "Jan 14"],
  ["AdminOverviewClient", <AdminOverviewClient key="7" stats={stats} apps={[]} statsError={null} appsError={null} />, "30m ago"],
  ["AdminUsersClient", <AdminUsersClient key="8" error={null} initial={page({ id: "u", email: "e", display_name: "n", created_at: "2026-03-01T10:00:30.000Z" })} />, "2h ago"],
  ["AdminWorkspacesClient", <AdminWorkspacesClient key="9" error={null} initial={page({ id: "w", name: "n", slug: "s", created_at: "2026-03-01T10:00:30.000Z" })} />, "2h ago"],
];

const zone = process.env.TZ;
let root: Root | undefined;
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
afterEach(() => { act(() => root?.unmount()); vi.useRealTimers(); process.env.TZ = zone; document.body.innerHTML = ""; });

it.each(cases)("%s: UTC server, Chicago browser", (_name, element, local) => {
  process.env.TZ = "UTC";
  vi.setSystemTime(SERVER_NOW);
  const container = document.createElement("div");
  document.body.append(container);
  container.innerHTML = renderToString(element);
  expect(new Date(NIGHT).getDate()).toBe(15); // the zone change works in this process

  process.env.TZ = "America/Chicago";
  vi.setSystemTime(BROWSER_NOW);
  expect(new Date(NIGHT).getDate()).toBe(14);
  const errors: string[] = [];
  act(() => { root = hydrateRoot(container, element, { onRecoverableError: (e) => errors.push(String(e).slice(0, 90)) }); });
  expect(errors).toEqual([]);
  expect(container.textContent).toContain(local);
});
