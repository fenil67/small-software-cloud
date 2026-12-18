/**
 * PendingInvitationsClient — pre-workspace invite acceptance tests.
 *
 * PI-a: new user with pending invite → shows invitation list (not onboarding redirect)
 * PI-b: empty invitation list → navigateHard('/onboarding')
 * PI-c: "Create my own workspace instead" link → href="/onboarding"
 * PI-d: Accept → awaits setActive (JWT refresh for new user), then navigateHard('/apps?org=<id>')
 * PI-e: Decline last invite → navigateHard('/onboarding')
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import React from "react";
import { PendingInvitationsClient } from "../PendingInvitationsClient";

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mockNavigateHard = vi.hoisted(() => vi.fn());
vi.mock("../../../../lib/navigate", () => ({ navigateHard: mockNavigateHard }));

const mockSetActive = vi.fn();
vi.mock("@clerk/nextjs", () => ({
  useClerk: () => ({ setActive: mockSetActive }),
}));

const mockFetchMyInvitations = vi.hoisted(() => vi.fn());
const mockAcceptInvitation   = vi.hoisted(() => vi.fn());
const mockDeclineInvitation  = vi.hoisted(() => vi.fn());
vi.mock("../../../(dashboard)/invitations/actions", () => ({
  fetchMyInvitations: mockFetchMyInvitations,
  acceptInvitation:   mockAcceptInvitation,
  declineInvitation:  mockDeclineInvitation,
}));

vi.mock("../../../../components/brand/Logo", () => ({
  Logo: () => React.createElement("div", { "data-testid": "logo" }),
}));

const FAKE_INV = {
  id:            "FAKE000-0000-0000-0000-000000000001",
  orgId:         "org_FAKE000abc",
  workspaceName: "Acme Corp",
  email:         "user@test.local",
  role:          "org:member",
  inviterName:   "Alice Admin",
  inviterEmail:  "alice@test.local",
  createdAt:     "2026-01-01T00:00:00Z",
  expiresAt:     "2026-12-31T00:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  mockSetActive.mockResolvedValue(undefined);
  mockFetchMyInvitations.mockResolvedValue({ invitations: [FAKE_INV] });
  mockAcceptInvitation.mockResolvedValue({ orgId: FAKE_INV.orgId });
  mockDeclineInvitation.mockResolvedValue({});
});

async function renderAndLoad() {
  await act(async () => {
    render(<PendingInvitationsClient />);
  });
  await waitFor(() => screen.getByText("Acme Corp"));
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("PendingInvitationsClient", () => {
  it("PI-a: shows invitation list when pending invites exist", async () => {
    await renderAndLoad();
    expect(screen.getByText("Acme Corp")).toBeDefined();
    expect(screen.getByText("From Alice Admin")).toBeDefined();
    expect(screen.getByRole("button", { name: "Accept" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Decline" })).toBeDefined();
    // Does NOT immediately navigate to /onboarding
    expect(mockNavigateHard).not.toHaveBeenCalled();
  });

  it("PI-b: empty invitation list → navigates to /onboarding immediately", async () => {
    mockFetchMyInvitations.mockResolvedValue({ invitations: [] });

    await act(async () => {
      render(<PendingInvitationsClient />);
    });

    await waitFor(() =>
      expect(mockNavigateHard).toHaveBeenCalledWith("/onboarding"),
    );
  });

  it("PI-c: 'Create my own workspace instead' link points to /onboarding", async () => {
    await renderAndLoad();

    const link = screen.getByRole("link", { name: /create my own workspace instead/i });
    expect(link.getAttribute("href")).toBe("/onboarding");
  });

  it("PI-d: Accept → setActive (JWT refresh) then navigateHard('/apps?org=<id>')", async () => {
    const callOrder: string[] = [];
    mockSetActive.mockImplementation(() => {
      callOrder.push("setActive");
      return Promise.resolve();
    });
    mockNavigateHard.mockImplementation(() => {
      callOrder.push("navigate");
    });

    await renderAndLoad();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    });

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalled());

    // setActive must fire before navigate (JWT refresh needed for new users)
    expect(callOrder).toEqual(["setActive", "navigate"]);
    expect(mockNavigateHard).toHaveBeenCalledWith(
      `/apps?org=${encodeURIComponent(FAKE_INV.orgId)}`,
    );
  });

  it("PI-d2: setActive rejection is non-fatal — still navigates", async () => {
    mockSetActive.mockRejectedValueOnce(new Error("clerk error"));

    await renderAndLoad();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    });

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalled());
    expect(mockNavigateHard).toHaveBeenCalledWith(
      `/apps?org=${encodeURIComponent(FAKE_INV.orgId)}`,
    );
  });

  it("PI-e: declining the last invite → navigates to /onboarding", async () => {
    await renderAndLoad();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    });

    await waitFor(() =>
      expect(mockNavigateHard).toHaveBeenCalledWith("/onboarding"),
    );
  });
});
