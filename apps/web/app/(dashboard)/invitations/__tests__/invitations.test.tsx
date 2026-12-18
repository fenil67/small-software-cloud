/**
 * InvitationsClient — accept navigation tests.
 *
 * WI-INV-1: Accept with orgId → awaits setActive, then navigates to /apps?org=<id>.
 * WI-INV-2: Accept with idempotent orgId (double-click) → setActive then navigate.
 * WI-INV-3: setActive rejection does not prevent navigation (non-fatal).
 * WI-INV-4: Accept failure (error response) → error shown, no navigation.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import React from "react";
import { InvitationsClient } from "../InvitationsClient";

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mockNavigateHard = vi.hoisted(() => vi.fn());
vi.mock("../../../../lib/navigate", () => ({ navigateHard: mockNavigateHard }));

// callOrder tracks the sequence: "setActive" and "navigate" entries in order
const callOrder: string[] = [];

const mockSetActive = vi.fn();
vi.mock("@clerk/nextjs", () => ({
  useClerk: () => ({ setActive: mockSetActive }),
}));

const mockFetchMyInvitations = vi.hoisted(() => vi.fn());
const mockAcceptInvitation   = vi.hoisted(() => vi.fn());
const mockDeclineInvitation  = vi.hoisted(() => vi.fn());
vi.mock("../actions", () => ({
  fetchMyInvitations: mockFetchMyInvitations,
  acceptInvitation:   mockAcceptInvitation,
  declineInvitation:  mockDeclineInvitation,
}));

const FAKE_INVITATION = {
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
  callOrder.length = 0;

  mockFetchMyInvitations.mockResolvedValue({ invitations: [FAKE_INVITATION] });

  // Instrument setActive and navigateHard to record call order
  mockSetActive.mockImplementation(() => {
    callOrder.push("setActive");
    return Promise.resolve();
  });
  mockNavigateHard.mockImplementation(() => {
    callOrder.push("navigate");
  });

  mockAcceptInvitation.mockResolvedValue({ orgId: FAKE_INVITATION.orgId });
});

async function renderAndLoad() {
  await act(async () => {
    render(<InvitationsClient />);
  });
  await waitFor(() => screen.getByText("Acme Corp"));
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("InvitationsClient — accept navigation", () => {
  // WI-INV-1: Accept navigates directly to /apps?org=<id>; no setActive here
  // (setActive is called by DashboardShell's ?org= handler on the destination
  // page, avoiding ClerkProvider router.refresh() on /invitations).
  it("WI-INV-1: accept navigates to /apps?org=<id> without calling setActive", async () => {
    await renderAndLoad();

    await act(async () => {
      fireEvent.click(screen.getByText("Accept"));
    });

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalled());
    expect(mockSetActive).not.toHaveBeenCalled();

    const dest = mockNavigateHard.mock.calls[0][0] as string;
    expect(dest).toBe(`/apps?org=${encodeURIComponent(FAKE_INVITATION.orgId)}`);
  });

  it("WI-INV-2: idempotent accept (orgId returned) → navigates without setActive", async () => {
    mockAcceptInvitation.mockResolvedValue({ orgId: FAKE_INVITATION.orgId });
    await renderAndLoad();

    await act(async () => {
      fireEvent.click(screen.getByText("Accept"));
    });

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalled());
    expect(mockSetActive).not.toHaveBeenCalled();
    expect(mockNavigateHard).toHaveBeenCalledWith(
      `/apps?org=${encodeURIComponent(FAKE_INVITATION.orgId)}`,
    );
  });

  it("WI-INV-3: accept with no orgId falls back to /apps", async () => {
    mockAcceptInvitation.mockResolvedValue({ orgId: null });
    await renderAndLoad();

    await act(async () => {
      fireEvent.click(screen.getByText("Accept"));
    });

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalled());
    expect(mockNavigateHard).toHaveBeenCalledWith("/apps");
    expect(mockSetActive).not.toHaveBeenCalled();
  });

  it("WI-INV-4: accept failure shows error, does not navigate or call setActive", async () => {
    mockAcceptInvitation.mockResolvedValue({ error: "invitation_expired" });
    await renderAndLoad();

    await act(async () => {
      fireEvent.click(screen.getByText("Accept"));
    });

    await waitFor(() => screen.getByText("This invitation has expired."));
    expect(mockNavigateHard).not.toHaveBeenCalled();
    expect(mockSetActive).not.toHaveBeenCalled();
  });
});
