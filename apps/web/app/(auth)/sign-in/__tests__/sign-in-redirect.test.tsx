/**
 * sign-in/page.tsx — redirect_url preservation in the sign-up link.
 *
 * When a signed-out user is redirected to /sign-in?redirect_url=/invitations,
 * the "Create an account" link on the sign-in page must carry the same
 * redirect_url so the new-account flow lands on /invitations too.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import React from "react";
import SignInPage from "../page";

// ── Module mocks ───────────────────────────────────────────────────────────────

const { mockSearchParams } = vi.hoisted(() => ({
  mockSearchParams: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: mockSearchParams,
}));

vi.mock("@clerk/nextjs", () => ({
  useSignIn: () => ({ signIn: { emailCode: { sendCode: vi.fn() }, sso: vi.fn() }, fetchStatus: "idle" }),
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

describe("sign-in sign-up link preserves redirect_url", () => {
  it("sign-up link includes redirect_url when present in query string", () => {
    const params = new URLSearchParams("redirect_url=%2Finvitations");
    mockSearchParams.mockReturnValue(params);
    render(<SignInPage />);
    const link = screen.getByRole("link", { name: /create an account/i });
    expect(link.getAttribute("href")).toBe("/sign-up?redirect_url=%2Finvitations");
  });

  it("sign-up link is plain /sign-up when no redirect_url", () => {
    mockSearchParams.mockReturnValue(new URLSearchParams(""));
    render(<SignInPage />);
    const link = screen.getByRole("link", { name: /create an account/i });
    expect(link.getAttribute("href")).toBe("/sign-up");
  });
});
