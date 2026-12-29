/**
 * sign-up/page.tsx — redirect_url preservation in the sign-in link.
 *
 * When a user arrives at /sign-up?redirect_url=/invitations,
 * the "Sign in" link must carry the same redirect_url.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import React from "react";
import SignUpPage from "../page";

// ── Module mocks ───────────────────────────────────────────────────────────────

const { mockSearchParams } = vi.hoisted(() => ({
  mockSearchParams: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: mockSearchParams,
}));

vi.mock("@clerk/nextjs", () => ({
  useSignUp: () => ({ signUp: { emailCode: { sendCode: vi.fn() }, sso: vi.fn() }, fetchStatus: "idle" }),
  useUser: () => ({ isLoaded: false, user: null }),
  useClerk: () => ({ signOut: vi.fn() }),
}));

vi.mock("../../../../components/auth/AuthCard", () => ({
  AuthCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../../../components/auth/OAuthButtons", () => ({
  OAuthButtons: () => null,
}));
vi.mock("../../../../components/auth/EmailStep", () => ({
  EmailStep: () => null,
}));
vi.mock("../../../../components/auth/CodeStep", () => ({
  CodeStep: () => null,
}));

beforeEach(() => {
  mockSearchParams.mockReset();
});

describe("sign-up sign-in link preserves redirect_url", () => {
  it("sign-in link includes redirect_url when present in query string", () => {
    const params = new URLSearchParams("redirect_url=%2Finvitations");
    mockSearchParams.mockReturnValue(params);
    render(<SignUpPage />);
    const link = screen.getByRole("link", { name: /sign in/i });
    expect(link.getAttribute("href")).toBe("/sign-in?redirect_url=%2Finvitations");
  });

  it("sign-in link is plain /sign-in when no redirect_url", () => {
    mockSearchParams.mockReturnValue(new URLSearchParams(""));
    render(<SignUpPage />);
    const link = screen.getByRole("link", { name: /sign in/i });
    expect(link.getAttribute("href")).toBe("/sign-in");
  });

  it("says Utir is in private beta, with a link to request access", () => {
    mockSearchParams.mockReturnValue(new URLSearchParams(""));
    render(<SignUpPage />);
    expect(screen.getByText(/private beta/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Request access" }).getAttribute("href")).toBe("/request-access");
  });
});
