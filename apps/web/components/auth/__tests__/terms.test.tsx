/** The 18+ and Terms screen: who sees it, what it sends, and that it never redirects. */
import "@testing-library/jest-dom/vitest";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({ auth: vi.fn(), api: vi.fn(), redirect: vi.fn(), refresh: vi.fn(), signOut: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/apps",
  useSearchParams: () => new URLSearchParams(),
  redirect: (url: string) => { h.redirect(url); throw new Error("NEXT_REDIRECT"); },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@clerk/nextjs/server", () => ({ auth: h.auth }));
vi.mock("@clerk/nextjs", () => ({ useClerk: () => ({ signOut: h.signOut }) }));
vi.mock("../../../lib/api", () => ({ apiFetch: h.api }));
vi.mock("../../analytics/PageViews", () => ({ PageViews: () => null }));
vi.mock("../../dashboard/DashboardShell", () => ({ DashboardShell: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

import DashboardLayout from "../../../app/(dashboard)/layout";
import OnboardingLayout from "../../../app/(onboarding)/layout";

const ME = { is_admin: false, open_alert_count: 0, pending_invitations_count: 0, user_id: "u" };
const page = <div data-testid="page" />;
const layouts = { dashboard: DashboardLayout, "onboarding and pending invitations": OnboardingLayout };

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ userId: "user_1", orgId: "org_1" });
  h.api.mockResolvedValue({ ...ME, terms_required: true });
});

describe.each(Object.entries(layouts))("%s", (_name, Layout) => {
  // By email, Google or GitHub: no workspace yet. Invited: no workspace, an open invitation. Existing: a workspace.
  it.each([
    ["a new user", null, 0],
    ["an invited teammate", null, 2],
    ["an existing user", "org_1", 0],
  ])("%s who has not accepted sees the screen at the same address, without a redirect", async (_who, orgId, invitations) => {
    h.auth.mockResolvedValue({ userId: "user_1", orgId });
    h.api.mockResolvedValue({ ...ME, pending_invitations_count: invitations, terms_required: true });
    render(await Layout({ children: page }));
    expect(screen.getByRole("heading", { name: "Before you continue" })).toBeInTheDocument();
    expect(screen.queryByTestId("page")).toBeNull();
    expect(h.redirect).not.toHaveBeenCalled();
  });

  it.each([
    ["has accepted", () => h.api.mockResolvedValue({ ...ME, terms_required: false })],
    ["meets an older API without the flag", () => h.api.mockResolvedValue(ME)],
    ["meets an API that does not answer", () => h.api.mockRejectedValue(new Error("down"))],
  ])("someone who %s sees the page", async (_who, arrange) => {
    arrange();
    render(await Layout({ children: page }));
    expect(screen.getByTestId("page")).toBeInTheDocument();
    expect(screen.queryByText("Before you continue")).toBeNull();
  });
});

describe("the screen", () => {
  const show = async () => render(await DashboardLayout({ children: page }));
  const tick = (label: string | RegExp) => fireEvent.click(screen.getByLabelText(label));
  const next = () => fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  const accepted = () => h.api.mock.calls.filter(([path]) => path === "/v1/me/terms");

  it("has two required, unticked boxes and links to both texts", async () => {
    await show();
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    for (const box of boxes) { expect(box).not.toBeChecked(); expect(box).toBeRequired(); }
    expect(screen.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "https://utir.dev/terms");
    expect(screen.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "https://utir.dev/privacy");
  });

  it("sends nothing until both are ticked", async () => {
    await show();
    next();
    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(screen.getByLabelText("I'm 18 or older")).toHaveFocus();
    tick("I'm 18 or older");
    next();
    expect(screen.getByRole("alert")).toHaveTextContent("Agree to the Terms and Privacy Policy to continue.");
    expect(accepted()).toEqual([]);
  });

  it("saves both and reloads the same page", async () => {
    await show();
    tick("I'm 18 or older");
    tick(/^I agree/);
    h.api.mockResolvedValue({ ok: true });
    next();
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1));
    expect(accepted()).toEqual([["/v1/me/terms", { method: "POST", body: { age_confirmed: true, terms_accepted: true } }]]);
    expect(h.redirect).not.toHaveBeenCalled();
  });

  it("shows a plain error when saving fails, and can try again", async () => {
    await show();
    tick("I'm 18 or older");
    tick(/^I agree/);
    h.api.mockRejectedValue(new Error("RAW"));
    next();
    expect(await screen.findByText("Something went wrong. Please try again.")).toBeInTheDocument();
    expect(screen.queryByText(/RAW/)).toBeNull();
    expect(h.refresh).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
  });

  it("can sign out instead", async () => {
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(h.signOut).toHaveBeenCalledWith({ redirectUrl: "/sign-in" });
  });
});
