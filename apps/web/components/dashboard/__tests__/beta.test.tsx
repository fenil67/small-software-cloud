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
    phone_verified: false, building: "Llamas", ai_tool: "Claude", company: "Quux Inc", status: "pending",
    age_confirmed_at: "2026-12-28T09:58:00Z", terms_accepted_at: "2026-12-28T09:59:00Z", policy_version: "2026-12-29", contact_consent_at: null,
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

  const show = (items = [row]) => render(<AdminBetaClient initial={list(items)} error={null} />);
  const open = () => {
    const name = screen.getByRole("button", { name: "Zelda Quux" });
    name.focus();
    fireEvent.click(name);
    return within(screen.getByRole("dialog", { name: "Zelda Quux" }));
  };
  const value = (dialog: ReturnType<typeof open>, label: string | RegExp) => dialog.getByText(label).nextElementSibling!.textContent;

  it("the list has only name, email, status and date sent", () => {
    show();
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Name", "Email", "Status", "Date sent"]);
    expect(screen.getAllByRole("cell").map((c) => c.textContent)).toEqual(["Zelda Quux", "zelda@beta.test", "pending", "Dec 28, 2026"]);
    for (const hidden of [/13125550142/, /Llamas/, /Claude/, /Quux Inc/]) expect(screen.queryByText(hidden)).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Approve|Decline|Delete)$/ })).toBeNull();
  });

  it("the popup shows every field and the three agreements", () => {
    show();
    const dialog = open();
    expect(value(dialog, "Email")).toBe("zelda@beta.test");
    expect(value(dialog, "Company or role")).toBe("Quux Inc");
    expect(value(dialog, "Phone")).toBe("+13125550142 (US) Not verified");
    expect(value(dialog, "What they want to build")).toBe("Llamas");
    expect(value(dialog, "AI tool")).toBe("Claude");
    const at = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
    expect(value(dialog, "18 or older")).toBe(`Yes, ${at(row.age_confirmed_at!)}`);
    expect(value(dialog, "Terms and Privacy Policy (version 2026-12-29)")).toBe(`Yes, ${at(row.terms_accepted_at!)}`);
    expect(value(dialog, "Calls and texts")).toBe("No");
    expect(value(dialog, "Status")).toBe("pending");
    expect(value(dialog, "Date sent")).toBe(at(row.created_at));
    expect(value(dialog, "Date decided")).toBe("Not decided yet");
  });

  it.each([["Approve", "approve", "approved"], ["Decline", "decline", "declined"]])("%s works from the popup: new status, new list", async (button, path, status) => {
    show();
    const dialog = open();
    fireEvent.click(dialog.getByRole("button", { name: button }));
    await waitFor(() => expect(sent()).toEqual([`POST /v1/admin/beta/r1/${path}`, "GET /v1/admin/beta?limit=50&page=1&status=pending"]));
    expect(await screen.findByText("No requests here.")).toBeInTheDocument();
    expect(value(dialog, "Status")).toBe(status);
    expect(value(dialog, "Date decided")).not.toBe("Not decided yet");
    expect(dialog.queryByRole("button", { name: button })).toBeNull();
    // Its name is no longer in the list, so the heading gets the focus.
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("heading", { name: "Beta requests" })).toHaveFocus();
  });

  it("an approved request can only be deleted, a declined one also approved", () => {
    show([{ ...row, status: "approved" }]);
    const names = (d: ReturnType<typeof open>) => d.getAllByRole("button").map((b) => b.textContent);
    expect(names(open())).toEqual(["×", "Delete"]);
    cleanup();
    show([{ ...row, status: "declined" }]);
    expect(names(open())).toEqual(["×", "Delete", "Approve"]);
  });

  it("someone else approved it first: says so and shows the status", async () => {
    fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 409 }));
    show();
    const dialog = open();
    fireEvent.click(dialog.getByRole("button", { name: "Decline" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("This request is already approved.");
    expect(value(dialog, "Status")).toBe("approved");
  });

  it("deletes only after the confirmation, then closes", async () => {
    show();
    const dialog = open();
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    expect(dialog.getByText(/cannot be undone/)).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(sent()).toEqual([]);
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    fireEvent.click(dialog.getByRole("button", { name: "Delete request" }));
    await waitFor(() => expect(sent()[0]).toBe("DELETE /v1/admin/beta/r1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it.each([
    ["Escape", () => fireEvent.keyDown(document.activeElement!, { key: "Escape" })],
    ["the close button", () => fireEvent.click(screen.getByRole("button", { name: "Close" }))],
    ["a click outside", () => fireEvent.click(screen.getByRole("dialog"))],
  ])("%s closes the popup and the name gets the focus back", (_how, close) => {
    show();
    const dialog = open();
    fireEvent.click(dialog.getByText("Llamas"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    close();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Zelda Quux" })).toHaveFocus();
  });

  it("Tab stays inside the popup", () => {
    show();
    const dialog = open();
    const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey });
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    tab(true);
    expect(dialog.getByRole("button", { name: "Approve" })).toHaveFocus();
    tab();
    expect(dialog.getByRole("button", { name: "Close" })).toHaveFocus();
    tab(true);
    expect(dialog.getByRole("button", { name: "Approve" })).toHaveFocus();
    expect(dialog.getByRole("group", { name: "Details" })).toHaveAttribute("tabindex", "0"); // scrolls with the keyboard
  });
});
