/**
 * accept-invite/page.tsx — redirect-shim tests.
 *
 * The page no longer handles Clerk ticket redemption.  It just redirects:
 *   - signed in  → /invitations
 *   - signed out → /sign-in?redirect_url=%2Finvitations
 *
 * While redirecting (or while isLoaded=false) the page shows:
 *   - Primary:   "Sign in" link
 *   - Secondary: "New to Utir? Create an account" link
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
  AuthCard: ({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) => (
    <div data-testid="auth-card">
      <h1>{title}</h1>
      {subtitle && <p>{subtitle}</p>}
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

// ── Copy and structure ─────────────────────────────────────────────────────────

describe("copy and structure (loading state)", () => {
  it("shows 'Sign in' as primary link", () => {
    mockUseUser.mockReturnValue({ isLoaded: false, isSignedIn: false });
    render(<AcceptInvitePage />);
    const signInLink = screen.getByRole("link", { name: "Sign in" });
    expect(signInLink).toBeTruthy();
    expect((signInLink as HTMLAnchorElement).href).toContain("/sign-in");
    expect((signInLink as HTMLAnchorElement).href).toContain("redirect_url");
  });

  it("shows 'Create an account' as secondary link after Sign in", () => {
    mockUseUser.mockReturnValue({ isLoaded: false, isSignedIn: false });
    render(<AcceptInvitePage />);
    const signInLink   = screen.getByRole("link", { name: "Sign in" });
    const createLink   = screen.getByRole("link", { name: "Create an account" });
    expect(createLink).toBeTruthy();
    expect((createLink as HTMLAnchorElement).href).toContain("/sign-up");
    // Sign in link must appear before create link in DOM order
    expect(
      signInLink.compareDocumentPosition(createLink) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows 'New to Utir?' label preceding the create-account link", () => {
    mockUseUser.mockReturnValue({ isLoaded: false, isSignedIn: false });
    render(<AcceptInvitePage />);
    expect(screen.getByText(/New to Utir\?/)).toBeTruthy();
  });

  it("does not redirect while isLoaded=false", () => {
    mockUseUser.mockReturnValue({ isLoaded: false, isSignedIn: false });
    render(<AcceptInvitePage />);
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

// ── Redirect behaviour (unchanged) ────────────────────────────────────────────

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
