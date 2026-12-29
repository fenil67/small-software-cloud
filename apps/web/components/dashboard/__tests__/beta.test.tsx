/** Private beta in the dashboard: /onboarding, /apps, the sidebar and /admin/beta. */
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const nav = vi.hoisted(() => ({ redirect: vi.fn(), signOut: vi.fn(), orgId: null as string | null }));
vi.mock("../../../lib/api", async (original) => ({ ...(await original<object>()), apiFetch: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/admin/beta",
  useSearchParams: () => new URLSearchParams(),
  redirect: (url: string) => { nav.redirect(url); throw new Error("NEXT_REDIRECT"); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: "u", orgId: nav.orgId, getToken: async () => "t" }),
  currentUser: async () => ({ firstName: "Zelda" }),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ getToken: async () => "t" }),
  useUser: () => ({ isLoaded: true, user: { primaryEmailAddress: { emailAddress: "zelda@beta.test" } } }),
  useClerk: () => ({ signOut: nav.signOut, setActive: vi.fn() }),
  useOrganization: () => ({ organization: { id: "o", name: "Acme" }, membership: null }),
  useOrganizationList: () => ({ isLoaded: true, createOrganization: vi.fn(), setActive: vi.fn(), userInvitations: { data: [] }, userMemberships: { data: [] } }),
}));

import { apiFetch } from "../../../lib/api";
import OnboardingPage from "../../../app/(onboarding)/onboarding/page";
import AppsPage from "../../../app/(dashboard)/apps/page";
import AdminBetaPage from "../../../app/(dashboard)/admin/beta/page";
import { AdminBetaClient } from "../../../app/(dashboard)/admin/beta/BetaClient";
import type { BetaRequest } from "../../../lib/api-types";

const api = vi.mocked(apiFetch);
beforeEach(() => { api.mockReset(); nav.redirect.mockClear(); });

describe("/onboarding", () => {
  const open = async (me: object | Error, search: Record<string, string> = {}) => {
    nav.orgId = search.new ? "o" : null; // the sidebar link is used from inside a workspace
    if (me instanceof Error) api.mockRejectedValue(me); else api.mockResolvedValue(me);
    render(await OnboardingPage({ searchParams: Promise.resolve(search) } as Parameters<typeof OnboardingPage>[0]));
  };
  const form = () => screen.queryByLabelText(/workspace name/i);

  it.each([[{}], [{ new: "1" }]])("without access: the beta message instead of the form (%o)", async (search) => {
    await open({ can_create_workspace: false, pending_invitations_count: 0 }, search);
    expect(screen.getByRole("heading", { name: "Utir is in private beta" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Request access" })).toHaveAttribute("href", "/request-access");
    expect(form()).toBeNull();
    expect(screen.queryByRole("link", { name: /invitation/ })).toBeNull();
  });

  it("without access: waiting invitations are linked", async () => {
    await open({ can_create_workspace: false, pending_invitations_count: 2 });
    expect(screen.getByRole("link", { name: "View your workspace invitations" })).toHaveAttribute("href", "/pending-invitations");
  });

  it("with access, or when the API does not answer: the form", async () => {
    await open({ can_create_workspace: true });
    expect(form()).toBeInTheDocument();
    cleanup();
    await open(new Error("down"));
    expect(form()).toBeInTheDocument();
  });
});

it("/apps sends someone whose new workspace was refused to the beta message", async () => {
  api.mockRejectedValue(Object.assign(new Error("beta_access_required"), { status: 403, code: "beta_access_required" }));
  await expect(AppsPage()).rejects.toThrow("NEXT_REDIRECT");
  expect(nav.redirect).toHaveBeenCalledWith("/onboarding?new=1");
});

describe("/admin/beta", () => {
  const row: BetaRequest = {
    id: "r1", first_name: "Zelda", last_name: "Quux", email: "zelda@beta.test", phone_e164: "+13125550142", phone_country: "US",
    phone_verified: false, building: "Llamas", ai_tool: "Claude", company: "Quux Inc", contact_consent: true, status: "pending",
    decided_at: null, created_at: "2026-12-28T10:00:00Z", updated_at: "2026-12-28T10:00:00Z",
  };
  const list = (items: BetaRequest[]) => ({ items, total: items.length, page: 1, limit: 50, pages: 1 });
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => new Response(JSON.stringify(list([])), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });
  const sent = () => fetchMock.mock.calls.map(([url, init]) => `${init.method} ${String(url).replace(/^.*\/v1/, "/v1")}`);

  it("is a 404 for anyone but an admin", async () => {
    api.mockResolvedValue({ is_admin: false });
    await expect(AdminBetaPage()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("shows the request, the unverified phone and the consent", () => {
    render(<AdminBetaClient initial={list([row])} error={null} />);
    for (const text of ["Zelda Quux", "zelda@beta.test", "+13125550142 (US)", "Not verified", "Calls and texts: agreed", "Llamas", "AI tool: Claude", "Quux Inc", "pending"]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
  });

  it("approve and decline call the API and reload the list", async () => {
    render(<AdminBetaClient initial={list([row])} error={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve zelda@beta.test" }));
    await waitFor(() => expect(sent()).toEqual(["POST /v1/admin/beta/r1/approve", "GET /v1/admin/beta?limit=50&page=1&status=pending"]));
    expect(await screen.findByText("No requests here.")).toBeInTheDocument();
  });

  it("an approved request has no approve or decline button", () => {
    render(<AdminBetaClient initial={list([{ ...row, status: "approved" }])} error={null} />);
    expect(screen.queryByRole("button", { name: /^(Approve|Decline) / })).toBeNull();
  });

  it("deletes only after the confirmation", async () => {
    render(<AdminBetaClient initial={list([row])} error={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete zelda@beta.test" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Delete zelda@beta.test" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete request" }));
    await waitFor(() => expect(sent()[0]).toBe("DELETE /v1/admin/beta/r1"));
  });
});
