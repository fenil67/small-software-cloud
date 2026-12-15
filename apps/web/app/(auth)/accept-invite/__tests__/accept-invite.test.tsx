/**
 * accept-invite/page.tsx — simple redirect-shim tests.
 *
 * The page no longer handles Clerk ticket redemption.  It just redirects:
 *   - signed in  → /invitations
 *   - signed out → /sign-in?redirect_url=%2Finvitations
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import React from "react";
import AcceptInvitePage from "../page";

// ── Module mocks ───────────────────────────────────────────────────────────────

const { mockUseUser } = vi.hoisted(() => ({
  mockUseUser: vi.fn(),
}));

vi.mock("@clerk/nextjs", () => ({
  useUser: mockUseUser,
}));

// Stub AuthCard so we don't pull in the full component tree
vi.mock("../../../../components/auth/AuthCard", () => ({
  AuthCard: ({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) => (
    <div data-testid="auth-card">
      <h1>{title}</h1>
      <p>{subtitle}</p>
      {children}
    </div>
  ),
}));

// Capture window.location.replace calls
const mockReplace = vi.fn();
Object.defineProperty(window, "location", {
  value: { replace: mockReplace },
  writable: true,
});

beforeEach(() => {
  mockReplace.mockClear();
  mockUseUser.mockReset();
});

describe("loading state", () => {
  it("shows Redirecting… and does not redirect while isLoaded=false", () => {
    mockUseUser.mockReturnValue({ isLoaded: false, isSignedIn: false });
    render(<AcceptInvitePage />);
    expect(screen.getByText("Redirecting…")).toBeTruthy();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe("signed in", () => {
  it("redirects to /invitations when isLoaded=true and isSignedIn=true", async () => {
    mockUseUser.mockReturnValue({ isLoaded: true, isSignedIn: true });
    await act(async () => { render(<AcceptInvitePage />); });
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith("/invitations"));
  });
});

describe("signed out", () => {
  it("redirects to /sign-in?redirect_url=%2Finvitations when isLoaded=true and isSignedIn=false", async () => {
    mockUseUser.mockReturnValue({ isLoaded: true, isSignedIn: false });
    await act(async () => { render(<AcceptInvitePage />); });
    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith("/sign-in?redirect_url=%2Finvitations"),
    );
  });
});
