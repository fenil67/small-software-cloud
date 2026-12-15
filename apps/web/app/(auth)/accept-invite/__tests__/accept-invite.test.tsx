/**
 * accept-invite/page.tsx — button-driven state machine tests.
 *
 * Key states:
 *   not signed in → shows "ready" state with Accept button
 *   signed in → auto-detects and processes (auto-fire)
 *
 * Root cause tests:
 *   - setActive called with both session + org (KEY FIX)
 *   - signed-in already-member navigates without accept()
 *   - detection runs at most once even with unstable object identities (loop fix)
 *   - wrong-account renders and stays (loop fix)
 *   - 15s timeout shows error state
 *
 * Mutation targets:
 *   M1: skip membership check in finishSignIn → M-not-member test fails
 *   M2: remove org-match filter in detectSignedInState → wrong invitation accepted
 *   M3 (loop): remove hasRun ref → detection runs multiple times
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import React from "react";
import AcceptInvitePage from "../page";
import { useSearchParams } from "next/navigation";

// ── Global fetch mock ──────────────────────────────────────────────────────────
// Default: invitation-check returns existingAccount=false (new user path).
// Individual tests override this for their specific scenarios.

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function fetchReturns(body: Record<string, unknown>, ok = true) {
  mockFetch.mockResolvedValue({ ok, json: async () => body });
}

// ── Module mocks ──────────────────────────────────────────────────────────────

const mockNavigateHard = vi.hoisted(() => vi.fn());
vi.mock("../../../../lib/navigate", () => ({ navigateHard: mockNavigateHard }));

// URL params: ticket present, org = "org_xyz"
vi.mock("next/navigation", () => ({
  useSearchParams: vi.fn(() => ({
    get: (k: string) => {
      if (k === "__clerk_ticket") return "ticket_abc";
      if (k === "org") return "org_xyz";
      return null;
    },
  })),
}));

// vi.hoisted is required for variables referenced inside vi.mock factories
const {
  mockSetActive,
  mockSignOut,
  mockTicket,
  mockFinalize,
  mockSignUpTicket,
  mockSignUpFinalize,
  mockGetOrganizationInvitations,
  mockGetOrganizationMemberships,
  mockUserReload,
  mockAccept,
  mockUseUser,
  mockUseSession,
  mockUseClerk,
} = vi.hoisted(() => ({
  mockSetActive: vi.fn(),
  mockSignOut: vi.fn(),
  mockTicket: vi.fn(),
  mockFinalize: vi.fn(),
  mockSignUpTicket: vi.fn(),
  mockSignUpFinalize: vi.fn(),
  mockGetOrganizationInvitations: vi.fn(),
  mockGetOrganizationMemberships: vi.fn(),
  mockUserReload: vi.fn(),
  mockAccept: vi.fn(),
  mockUseUser: vi.fn(),
  mockUseSession: vi.fn(),
  mockUseClerk: vi.fn(),
}));

vi.mock("@clerk/nextjs", () => ({
  useSignIn: vi.fn(() => ({
    isLoaded: true,
    signIn: {
      ticket: mockTicket,
      finalize: mockFinalize,
      status: "complete",
      createdSessionId: "session_123",
    },
  })),
  useSignUp: vi.fn(() => ({
    signUp: {
      ticket: mockSignUpTicket,
      finalize: mockSignUpFinalize,
      status: null,
      createdSessionId: null,
    },
  })),
  useClerk: mockUseClerk,
  useUser: mockUseUser,
  useSession: mockUseSession,
}));

vi.mock("../../../../components/auth/AuthCard", () => ({
  AuthCard: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <div data-testid="auth-card">
      <h1>{title}</h1>
      {children}
    </div>
  ),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function clerkError(code: string) {
  return { errors: [{ code, message: code }] };
}

function mockNotSignedIn() {
  mockUseUser.mockReturnValue({ user: null, isLoaded: true, isSignedIn: false });
}

function mockSignedIn(overrides: Record<string, unknown> = {}) {
  mockUseUser.mockReturnValue({
    isLoaded: true,
    isSignedIn: true,
    user: {
      id: "user_test_id",
      reload: mockUserReload,
      getOrganizationMemberships: mockGetOrganizationMemberships,
      getOrganizationInvitations: mockGetOrganizationInvitations,
      primaryEmailAddress: { emailAddress: "user@test.com" },
      ...overrides,
    },
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  mockSetActive.mockResolvedValue(undefined);
  mockSignOut.mockResolvedValue(undefined);
  mockUserReload.mockResolvedValue(undefined);
  mockTicket.mockResolvedValue({ error: null });
  mockFinalize.mockResolvedValue({ error: null });
  mockSignUpTicket.mockResolvedValue({ error: null });
  mockSignUpFinalize.mockResolvedValue({ error: null });
  mockAccept.mockResolvedValue({});
  mockGetOrganizationInvitations.mockResolvedValue({ data: [] });
  mockGetOrganizationMemberships.mockResolvedValue({ data: [] });
  // Default useClerk: no signed-in sessions on the client
  mockUseClerk.mockReturnValue({
    setActive: mockSetActive,
    signOut: mockSignOut,
    client: { signedInSessions: [] },
  });
  // Default useSession: session with a known id
  mockUseSession.mockReturnValue({ isLoaded: true, isSignedIn: true, session: { id: "session_xyz" } });
  // Default fetch: invitation-check returns status:new (new user path)
  fetchReturns({ status: "new" });
  // Clear sessionStorage between tests so the storage guard doesn't interfere
  if (typeof sessionStorage !== "undefined") sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

// ── 1. Not signed in → shows Accept button ────────────────────────────────────

describe("not signed in → shows Accept button", () => {
  it("shows Accept invitation button when user is null and isLoaded is true", async () => {
    mockNotSignedIn();
    render(<AcceptInvitePage />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /accept invitation/i })).toBeInTheDocument(),
    );
  });
});

// ── 2. Click Accept → existing account → pre-check redirects to sign-in, ticket NEVER redeemed ──
// Security: the invitation-check endpoint determines the ticket belongs to an
// existing Clerk account BEFORE signIn.ticket() is ever called.
// Fix: redirect to /sign-in without redeeming the ticket.
// Mutation IS-M1 (page.tsx): remove the `checkStatus !== "new"` guard →
// signIn.ticket IS called → this test fails (mockTicket.not.toHaveBeenCalled() fires).

describe("click Accept → existing account → pre-check redirects to sign-in, signIn.ticket NEVER called (IS-M1 guard)", () => {
  it("navigates to /sign-in with return path and does NOT call signIn.ticket()", async () => {
    mockNotSignedIn();
    // Pre-check returns status:existing
    fetchReturns({ status: "existing", orgName: "Acme Workspace" });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() =>
      expect(mockNavigateHard).toHaveBeenCalledWith(
        expect.stringContaining("/sign-in?redirect_url="),
      ),
    );
    // The return URL must include org= and NOT include the ticket
    const dest = mockNavigateHard.mock.calls[0][0] as string;
    const redirectUrl = decodeURIComponent(dest.split("redirect_url=")[1]);
    expect(redirectUrl).toContain("org=org_xyz");
    expect(redirectUrl).not.toContain("__clerk_ticket");
    expect(redirectUrl).not.toContain("__clerk_invitation_token");

    // signIn.ticket must NEVER be called — the ticket was not redeemed
    expect(mockTicket).not.toHaveBeenCalled();
    // No session must have been activated
    expect(mockSetActive).not.toHaveBeenCalled();
    expect(mockFinalize).not.toHaveBeenCalled();
  });
});

// ── 2b. Click Accept → unknown status → redirects to sign-in, ticket NEVER redeemed ───
// "unknown" (network error, Clerk API down, decode failed) must also redirect to
// sign-in rather than redeeming the ticket.  Fail-closed: when in doubt, don't redeem.

describe("click Accept → unknown status → pre-check redirects to sign-in, signIn.ticket NEVER called (IS-unknown)", () => {
  it("navigates to /sign-in and does NOT call signIn.ticket() when status is unknown", async () => {
    mockNotSignedIn();
    fetchReturns({ status: "unknown" });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() =>
      expect(mockNavigateHard).toHaveBeenCalledWith(
        expect.stringContaining("/sign-in?redirect_url="),
      ),
    );
    expect(mockTicket).not.toHaveBeenCalled();
    expect(mockSetActive).not.toHaveBeenCalled();
  });
});

// ── 2c. Click Accept → new status → signIn.ticket complete unexpectedly → signOut + sign-in ──
// Defensive path: pre-check said "new" but signIn.ticket() returned "complete" (race).
// Must sign out the auto-activated session before redirecting so the sign-in page
// does NOT show "Continue as…" for a session the user didn't intentionally create.

describe("click Accept → new → signIn.ticket complete unexpectedly → signOut called + navigate sign-in (IS-defense)", () => {
  it("calls signOut with the session ID before navigating to sign-in", async () => {
    mockNotSignedIn();
    // fetchReturns({ status: "new" }) — default
    // mockTicket returns { error: null } by default; signIn.status = "complete" by default

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    // signOut must be called with the auto-created session ID
    await waitFor(() =>
      expect(mockSignOut).toHaveBeenCalledWith({ sessionId: "session_123" }),
    );
    // navigateHard must redirect to sign-in (not activate the session)
    await waitFor(() =>
      expect(mockNavigateHard).toHaveBeenCalledWith(
        expect.stringContaining("/sign-in?redirect_url="),
      ),
    );
    // signIn.ticket was called (we tried), but the session was not activated
    expect(mockTicket).toHaveBeenCalled();
    expect(mockSetActive).not.toHaveBeenCalled();
  });
});

// ── 2d. Click Accept → new user, signIn returns organization_invitation_identification_not_exist
//        → falls through to signUp.ticket() ────────────────────────────────────────────────────
// Bug 2 fix: Clerk returns "organization_invitation_identification_not_exist" for a fresh email
// (not "external_account_not_found").  The old code showed an error; the fix passes through to
// signUp.ticket() so new users can complete sign-up.

describe("new user: signIn returns organization_invitation_identification_not_exist → falls through to signUp.ticket (IS-new-user)", () => {
  it("calls signUp.ticket() when signIn returns organization_invitation_identification_not_exist", async () => {
    mockNotSignedIn();
    // fetchReturns({ status: "new" }) — default
    mockTicket.mockResolvedValue({ error: clerkError("organization_invitation_identification_not_exist") });
    // signUp.ticket returns a recognisable error so we can tell it was reached
    mockSignUpTicket.mockResolvedValue({ error: clerkError("some_signup_error") });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    // signUp.ticket() MUST have been called — the new-user fall-through works
    await waitFor(() => expect(mockSignUpTicket).toHaveBeenCalled());
    expect(mockTicket).toHaveBeenCalled();
  });
});

// ── 3. Signed in, valid ticket, no matching invite → wrong_account ────────────
// With a valid __clerk_ticket present, no matching pending invitation means the
// invitation belongs to a different account — show wrong_account regardless of
// whether the signed-in user is already a member.

describe("valid ticket, signed in, no matching invite → wrong_account (Fix3)", () => {
  it("shows wrong_account card when no pending invitation matches the org", async () => {
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({ data: [] });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(screen.getByText(/signed in as/i)).toBeInTheDocument());
    expect(mockNavigateHard).not.toHaveBeenCalled();
    expect(mockSetActive).not.toHaveBeenCalled();
  });
});

// ── 4. Return from sign-in: pending invitation → accept and navigate ─────────
// After handleAccept redirected the visitor to /sign-in and they authenticated,
// they land on /accept-invite?org=org_xyz (no ticket, no __clerk_status).
// The detection effect must call detectSignedInState() and accept the invitation.

describe("return from sign-in: signed in, org present, pending invitation → accepted (IS-1)", () => {
  it("accepts matching invitation and navigates when returning from sign-in", async () => {
    vi.mocked(useSearchParams).mockReturnValueOnce({
      get: (k: string) => {
        if (k === "org") return "org_xyz";
        return null; // no ticket, no __clerk_status
      },
    } as ReturnType<typeof useSearchParams>);

    const mockAcceptInv = vi.fn().mockResolvedValue({});
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({
      data: [{ accept: mockAcceptInv, publicOrganizationData: { id: "org_xyz" } }],
      total_count: 1,
    });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalledWith("/apps"));
    expect(mockAcceptInv).toHaveBeenCalled();
    expect(mockSetActive).toHaveBeenCalledWith({ organization: "org_xyz" });
    // No ticket was consumed
    expect(mockTicket).not.toHaveBeenCalled();
  });
});

// ── 4b. Return from sign-in: no pending invitation → wrong_account ────────────

describe("return from sign-in: signed in, org present, no pending invitation → wrong_account (IS-2)", () => {
  it("shows wrong_account when signed-in user has no matching pending invitation", async () => {
    vi.mocked(useSearchParams).mockReturnValueOnce({
      get: (k: string) => {
        if (k === "org") return "org_xyz";
        return null; // no ticket, no __clerk_status
      },
    } as ReturnType<typeof useSearchParams>);

    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({ data: [], total_count: 0 });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(screen.getByText(/signed in as/i)).toBeInTheDocument());
    expect(mockNavigateHard).not.toHaveBeenCalled();
    expect(mockAccept).not.toHaveBeenCalled();
    expect(mockTicket).not.toHaveBeenCalled();
  });
});

// ── 5. Revoked ticket → shows "cancelled" message ────────────────────────────
// Tests the real Clerk error code (organization_invitation_revoked_code) that
// was shown as the generic fallback before this fix.

describe("revoked ticket → shows cancelled message (real Clerk error code)", () => {
  it("shows 'cancelled' message for organization_invitation_revoked_code", async () => {
    mockNotSignedIn();
    mockTicket.mockResolvedValue({ error: clerkError("organization_invitation_revoked_code") });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("cancelled");
    expect(screen.getByText(/organization_invitation_revoked_code/)).toBeInTheDocument();
  });
});

// ── 6. Signed in as right user → auto-accepts invitation (M-match-inv) ────────

describe("signed in → auto-accepts matching invitation", () => {
  it("calls accept() on matching invitation and navigates", async () => {
    const mockAcceptOrg = vi.fn().mockResolvedValue({});
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({
      data: [{ accept: mockAcceptOrg, publicOrganizationData: { id: "org_xyz" } }],
    });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalledWith("/apps"));
    expect(mockAcceptOrg).toHaveBeenCalled();
    expect(mockSetActive).toHaveBeenCalledWith({ organization: "org_xyz" });
  });
});

// ── 7. Signed in with two pending invitations → only matching one accepted ────

describe("signed in with two pending invitations → only matching one accepted", () => {
  it("only the org_xyz invitation is accepted, not org_other", async () => {
    const mockAcceptOther = vi.fn().mockResolvedValue({});
    const mockAcceptXyz = vi.fn().mockResolvedValue({});
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({
      data: [
        { accept: mockAcceptOther, publicOrganizationData: { id: "org_other" } },
        { accept: mockAcceptXyz, publicOrganizationData: { id: "org_xyz" } },
      ],
    });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalledWith("/apps"));
    expect(mockAcceptXyz).toHaveBeenCalled();
    expect(mockAcceptOther).not.toHaveBeenCalled();
  });
});

// ── 8. Valid ticket, signed in, member, no matching invite → wrong_account ────
// Regression test for the fix: even when the user IS a member of the org,
// a valid ticket with no matching pending invitation = wrong account.

describe("valid ticket, signed in, IS member, no matching invite → wrong_account", () => {
  it("shows wrong_account when already a member but no pending invitation matches", async () => {
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({ data: [] });
    // IS a member — but this should NOT trigger navigation any more
    mockGetOrganizationMemberships.mockResolvedValue({
      data: [{ organization: { id: "org_xyz" } }],
    });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(screen.getByText(/signed in as/i)).toBeInTheDocument());
    expect(mockNavigateHard).not.toHaveBeenCalled();
    expect(mockSetActive).not.toHaveBeenCalled();
  });
});

// ── 8b. Matching invite on page 2 → accept called, navigate ──────────────────
// Verifies findMatchingInvitationPaged fetches beyond page 1.

describe("matching invite on page 2 → accept called, navigate (Fix3-page2)", () => {
  it("accepts invitation found on the second page", async () => {
    const mockAcceptOrg = vi.fn().mockResolvedValue({});
    mockSignedIn();

    // Page 1: 50 items (no match), total_count = 51 → triggers page 2
    const page1Items = Array.from({ length: 50 }, (_, i) => ({
      accept: vi.fn(),
      publicOrganizationData: { id: `org_other_${i}` },
    }));
    mockGetOrganizationInvitations
      .mockResolvedValueOnce({ data: page1Items, total_count: 51 })
      .mockResolvedValueOnce({
        data: [{ accept: mockAcceptOrg, publicOrganizationData: { id: "org_xyz" } }],
        total_count: 51,
      });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalledWith("/apps"));
    expect(mockAcceptOrg).toHaveBeenCalled();
    expect(mockSetActive).toHaveBeenCalledWith({ organization: "org_xyz" });
  });
});

// ── 9. Signed in as wrong account → shows wrong_account card ─────────────────

describe("signed in as wrong account → shows wrong_account state", () => {
  it("shows 'signed in as' message and two action buttons", async () => {
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({ data: [] });
    mockGetOrganizationMemberships.mockResolvedValue({ data: [] });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(screen.getByText(/signed in as/i)).toBeInTheDocument());
    expect(mockNavigateHard).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /sign out and continue/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /go to my apps/i })).toBeInTheDocument();
  });
});

// ── 10. Wrong account: sign out button calls signOut ──────────────────────────

describe("wrong account: sign out button calls signOut", () => {
  it("calls signOut when 'Sign out and continue' is clicked", async () => {
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({ data: [] });
    mockGetOrganizationMemberships.mockResolvedValue({ data: [] });

    render(<AcceptInvitePage />);

    const signOutBtn = await screen.findByRole("button", { name: /sign out and continue/i });
    fireEvent.click(signOutBtn);
    expect(mockSignOut).toHaveBeenCalled();
  });
});

// ── 11. Loop fix: detection runs once even when isLoaded toggles ─────────────
// Root cause: when setActive fires after detecting signed-in state, Clerk
// briefly sets isLoaded false→true, re-triggering the effect and re-running
// detection. The hasRun ref prevents re-entry.
// Mutation M3 (remove the hasRun check): this test must fail.

describe("loop fix: detection runs once even when isLoaded toggles false→true again", () => {
  it("getOrganizationInvitations called exactly once after isLoaded toggles", async () => {
    const mockAcceptInv = vi.fn().mockResolvedValue({});

    // Start: not loaded
    mockUseUser.mockReturnValue({ isLoaded: false, isSignedIn: false, user: null });
    mockGetOrganizationInvitations.mockResolvedValue({
      data: [{ accept: mockAcceptInv, publicOrganizationData: { id: "org_xyz" } }],
    });

    const { rerender } = render(<AcceptInvitePage />);

    // Clerk loads: signed in with matching invitation
    mockSignedIn();
    rerender(<AcceptInvitePage />);
    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalledWith("/apps"));

    // Simulate Clerk toggling isLoaded false→true (happens after setActive)
    mockUseUser.mockReturnValue({ isLoaded: false, isSignedIn: false, user: null });
    rerender(<AcceptInvitePage />);

    mockSignedIn(); // back to signed-in
    rerender(<AcceptInvitePage />); // isLoaded true again — without guard would re-run detection

    // Detection must have run exactly once despite the isLoaded toggle
    expect(mockGetOrganizationInvitations).toHaveBeenCalledTimes(1);
    expect(mockNavigateHard).toHaveBeenCalledTimes(1);
  });
});

// ── 12. Loop fix: wrong-account renders immediately and stays ─────────────────

describe("loop fix: wrong-account renders and does not loop", () => {
  it("shows wrong_account card and stays there (navigateHard not called)", async () => {
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({ data: [] });
    mockGetOrganizationMemberships.mockResolvedValue({ data: [] });

    render(<AcceptInvitePage />);

    await waitFor(() => expect(screen.getByText(/signed in as/i)).toBeInTheDocument());

    // Detection should run exactly once — wrong-account does not trigger a loop
    expect(mockGetOrganizationInvitations).toHaveBeenCalledTimes(1);
    expect(mockNavigateHard).not.toHaveBeenCalled();
  });
});

// ── 13. 15-second timeout shows error state ───────────────────────────────────

describe("15-second timeout shows error state with code timeout", () => {
  it("shows error with code 'timeout' after 15 seconds in init state", async () => {
    // Signed in, but detection hangs indefinitely (promise never resolves)
    mockUseUser.mockReturnValue({ isLoaded: true, isSignedIn: true, user: {
      id: "u1",
      reload: mockUserReload,
      getOrganizationMemberships: mockGetOrganizationMemberships,
      getOrganizationInvitations: vi.fn(() => new Promise(() => { /* never resolves */ })),
      primaryEmailAddress: { emailAddress: "user@test.com" },
    }});

    vi.useFakeTimers();

    render(<AcceptInvitePage />);

    // Advance past the 15s timeout
    await act(async () => {
      vi.advanceTimersByTime(15001);
    });

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/timeout/i)).toBeInTheDocument();
    expect(mockNavigateHard).not.toHaveBeenCalled();
  });
});

// ── 14. URL-strip: history.replaceState strips ticket params on mount ──────────
// Root cause fix: without this, Clerk's router.refresh() after setActive
// re-fetches the current URL with the ticket, triggering the Clerk handshake
// redirect which breaks the RSC fetch (Safari loop).
// Mutation: comment out the history.replaceState useEffect → replaceState not called → test fails.

describe("URL-strip: ticket params removed from address bar on mount", () => {
  it("calls history.replaceState and the resulting path has no ticket params", async () => {
    // Spy before render so we capture the call
    const replaceState = vi.spyOn(history, "replaceState");
    mockNotSignedIn();

    render(<AcceptInvitePage />);

    // The mount effect must call replaceState (ticket is non-empty per useSearchParams mock)
    await waitFor(() => expect(replaceState).toHaveBeenCalled());

    // Every call must NOT include the sensitive params in the URL argument (3rd arg)
    for (const call of replaceState.mock.calls) {
      const url = String(call[2] ?? "");
      expect(url).not.toContain("__clerk_ticket");
      expect(url).not.toContain("__clerk_invitation_token");
      expect(url).not.toContain("__clerk_status");
    }

    replaceState.mockRestore();
  });
});

// ── 14b. URL-strip: __clerk_status and org stripped even without a ticket ─────
// Root cause fix (staging loop): when there is no ticket but __clerk_status/org
// are present, the strip effect must still run so router.refresh() (triggered
// by setActive elsewhere) sees a clean URL and cannot re-trigger the branch.
// Mutation: add `if (!ticket && !clerkStatus) return;` back to the strip effect →
// replaceState is not called on the __clerk_status-only path → this test fails.

describe("URL-strip: __clerk_status and org stripped on mount without a ticket", () => {
  it("calls history.replaceState and resulting path has no __clerk_status or org when only those params are present", async () => {
    vi.mocked(useSearchParams).mockReturnValueOnce({
      get: (k: string) => {
        if (k === "__clerk_status") return "sign_in";
        if (k === "org") return "org_xyz";
        return null;
      },
    } as ReturnType<typeof useSearchParams>);
    mockNotSignedIn();

    const replaceState = vi.spyOn(history, "replaceState");
    render(<AcceptInvitePage />);

    await waitFor(() => expect(replaceState).toHaveBeenCalled());

    for (const call of replaceState.mock.calls) {
      const url = String(call[2] ?? "");
      expect(url).not.toContain("__clerk_status");
      expect(url).not.toContain("org=");
    }

    replaceState.mockRestore();
  });
});

// ── 15. sessionStorage "done": reload → navigate without calling Clerk ─────────
// If the ticket was already processed successfully (e.g. from a prior load),
// the page should navigate directly to /apps without re-running any Clerk calls.
// Mutation: remove the ssGet "done" check in the detection effect → Clerk is called → test fails.

describe("sessionStorage done: reload navigates without calling Clerk", () => {
  it("navigates to /apps without calling any Clerk API when sessionStorage has 'done'", async () => {
    mockNotSignedIn();

    // Pre-seed sessionStorage as if this ticket was already successfully processed
    sessionStorage.setItem("accept-invite-v1:ticket_abc", "done");

    render(<AcceptInvitePage />);

    // Fix 2: stored-done path navigates to appsDestination() = /apps?org=org_xyz
    await waitFor(() => expect(mockNavigateHard).toHaveBeenCalledWith("/apps?org=org_xyz"));

    // No Clerk ticket or invitation calls should be made
    expect(mockTicket).not.toHaveBeenCalled();
    expect(mockGetOrganizationInvitations).not.toHaveBeenCalled();
  });
});

// ── 16. sessionStorage error: reload → shows error without calling Clerk ───────
// If this ticket previously failed, show the same error immediately on reload
// without re-attempting the Clerk API (prevents hammering an expired ticket).
// Mutation: remove the ssGet "error:" check in the detection effect → Clerk is called → test fails.

describe("sessionStorage error: reload shows error without calling Clerk", () => {
  it("shows error state without calling Clerk when sessionStorage has an error record", async () => {
    mockNotSignedIn();

    // Pre-seed sessionStorage with a prior failure for this ticket
    sessionStorage.setItem("accept-invite-v1:ticket_abc", "error:invitation_expired");

    render(<AcceptInvitePage />);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("expired");

    // No Clerk calls made
    expect(mockTicket).not.toHaveBeenCalled();
    expect(mockGetOrganizationInvitations).not.toHaveBeenCalled();
    expect(mockNavigateHard).not.toHaveBeenCalled();
  });
});

// ── 17. Expired ticket (ticket_expired_code) → shows "expired" message ────────

describe("expired ticket → shows expired message (ticket_expired_code)", () => {
  it("shows 'expired' message for ticket_expired_code", async () => {
    mockNotSignedIn();
    mockTicket.mockResolvedValue({ error: clerkError("ticket_expired_code") });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("expired");
    expect(screen.getByText(/ticket_expired_code/)).toBeInTheDocument();
  });
});

// ── 18. Already-used ticket → shows "already used" with sign-in link ──────────

describe("already-used ticket → shows already-used message", () => {
  it("shows 'already used' message for invitation_already_accepted", async () => {
    mockNotSignedIn();
    mockTicket.mockResolvedValue({ error: clerkError("invitation_already_accepted") });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("already used");
    // Sign-in link present in error state
    expect(screen.getByRole("link", { name: /sign-in/i })).toBeInTheDocument();
  });

  it("shows 'already used' message for already_a_member_in_organization", async () => {
    mockNotSignedIn();
    mockTicket.mockResolvedValue({ error: clerkError("already_a_member_in_organization") });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("already used");
  });
});

// ── 19. Invalid ticket (ticket_invalid_code) → shows "not valid" message ──────

describe("invalid ticket → shows not-valid message (ticket_invalid_code)", () => {
  it("shows 'not valid' message for ticket_invalid_code", async () => {
    mockNotSignedIn();
    mockTicket.mockResolvedValue({ error: clerkError("ticket_invalid_code") });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("not valid");
    expect(screen.getByText(/ticket_invalid_code/)).toBeInTheDocument();
  });
});

// ── 20. Unknown error code → shows generic message ────────────────────────────

describe("unknown error code → shows generic fallback message", () => {
  it("shows generic 'Could not accept' message for unknown codes", async () => {
    mockNotSignedIn();
    mockTicket.mockResolvedValue({ error: clerkError("some_unknown_clerk_code_xyz") });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("Could not accept the invitation");
  });
});

// ── 21. Mutation: map revoked to generic → test 5 fails ───────────────────────
// .bak mutation proof: if organization_invitation_revoked_code maps to the generic
// message instead of "cancelled", test 5 would fail (it checks for "cancelled").
// This test documents the guard by verifying the fix is in place.
// Run with the .bak method: copy page.tsx → page.tsx.bak, mutate line
//   "organization_invitation_revoked_code" ... → return generic message,
//   run suite (test 5 must fail), restore from .bak.

describe("code-mapping guard: organization_invitation_revoked_code maps to 'cancelled', not generic", () => {
  it("revoked code message contains 'cancelled' (would fail if mapped to generic)", async () => {
    mockNotSignedIn();
    mockTicket.mockResolvedValue({ error: clerkError("organization_invitation_revoked_code") });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    // This would fail if the mapping returned the generic message
    expect(screen.getByRole("alert").textContent).not.toContain("Could not accept");
    expect(screen.getByRole("alert").textContent).toContain("cancelled");
  });
});

// ── 22. Wrong account: sign-out calls signOut(sessionId only) + navigateHard ───
// ROOT CAUSE FIX: Clerk's redirectUrl after signOut does not fire reliably
// (same class as setActive navigation). Fix: await signOut({ sessionId }) with
// NO redirectUrl, then call navigateHard ourselves with the ticket in the URL.

describe("wrong account: sign-out calls signOut with sessionId only, then navigateHard with ticket URL", () => {
  it("calls signOut({ sessionId }) without redirectUrl, then navigateHard with ticket URL", async () => {
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({ data: [] });
    mockGetOrganizationMemberships.mockResolvedValue({ data: [] });

    render(<AcceptInvitePage />);
    const signOutBtn = await screen.findByRole("button", { name: /sign out and continue/i });
    fireEvent.click(signOutBtn);

    // signOut must be called with the active sessionId and no redirectUrl
    await waitFor(() =>
      expect(mockSignOut).toHaveBeenCalledWith({ sessionId: "session_xyz" }),
    );
    // navigateHard must carry the original ticket and org
    await waitFor(() =>
      expect(mockNavigateHard).toHaveBeenCalledWith(
        expect.stringContaining("__clerk_ticket=ticket_abc"),
      ),
    );
    expect(mockNavigateHard).toHaveBeenCalledWith(
      expect.stringContaining("org=org_xyz"),
    );
  });
});

// ── 25. signOut throws → error shown in wrong_account card, button re-enabled ──

describe("wrong account: signOut throws → error alert shown, button re-enabled", () => {
  it("shows error alert and re-enables button when signOut rejects", async () => {
    mockSignedIn();
    mockGetOrganizationInvitations.mockResolvedValue({ data: [] });
    mockGetOrganizationMemberships.mockResolvedValue({ data: [] });
    mockSignOut.mockRejectedValueOnce(new Error("network error"));

    render(<AcceptInvitePage />);
    const signOutBtn = await screen.findByRole("button", { name: /sign out and continue/i });
    fireEvent.click(signOutBtn);

    // Error alert must appear inside the wrong_account card
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("Could not sign out");

    // Button must be re-enabled (not disabled)
    const btn = screen.getByRole("button", { name: /sign out and continue/i });
    expect(btn).not.toBeDisabled();

    // navigateHard must NOT have been called
    expect(mockNavigateHard).not.toHaveBeenCalled();
  });
});

// ── 23. Missing ticket → shows friendly "open the link" message ───────────────
// When the page is opened without a ticket (e.g. user typed /accept-invite
// directly), the error should say "Open the link from your invitation email".

describe("missing ticket → shows friendly open-link message", () => {
  it("shows 'Open the link' message when no ticket in URL", async () => {
    // Override useSearchParams to return no ticket
    vi.mocked(useSearchParams).mockReturnValueOnce({
      get: (k: string) => {
        if (k === "org") return "org_xyz";
        return null;
      },
    } as ReturnType<typeof useSearchParams>);
    mockNotSignedIn();

    render(<AcceptInvitePage />);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert").textContent).toContain("Open the link from your invitation email");
  });
});

// ── Fix 1 tests: __clerk_status present, no ticket ───────────────────────────
// These cover the used-invitation link path: FAPI processes the ticket and
// redirects to /accept-invite?__clerk_status=sign_in&org=org_xyz (no __clerk_ticket).

// F1a: signed in + member of org → NO setActive, navigate to /apps?org= for DashboardShell
// Mutation guard: putting setActive back in the member branch → this test fails
// (mockSetActive assertion flips to .toHaveBeenCalled() which now passes, and
//  the navigateHard assertion expects no-setActive behaviour).
describe("Fix1-a: used-link, signed in and member → no setActive, navigate /apps?org= (loop fix)", () => {
  it("does NOT call setActive; navigates to /apps?org=org_xyz so DashboardShell switches org", async () => {
    vi.mocked(useSearchParams).mockReturnValueOnce({
      get: (k: string) => {
        if (k === "__clerk_status") return "sign_in";
        if (k === "org") return "org_xyz";
        return null;
      },
    } as ReturnType<typeof useSearchParams>);
    mockSignedIn();
    mockGetOrganizationMemberships.mockResolvedValue({
      data: [{ organization: { id: "org_xyz" } }],
      total_count: 1,
    });

    render(<AcceptInvitePage />);

    await waitFor(() =>
      expect(mockNavigateHard).toHaveBeenCalledWith("/apps?org=org_xyz"),
    );
    // setActive must NOT be called — calling it triggers Clerk router.refresh()
    // which unmounts/remounts this page and restarts the loop.
    expect(mockSetActive).not.toHaveBeenCalled();
  });
});

// F1b: signed in + NOT member → shows "Invitation already used" card
// Mutation (b): if the __clerk_status branch is removed and falls through to
// showError("Open the link..."), this test fails because "Invitation already
// used" would not appear.
describe("Fix1-b: used-link, signed in but not member → Invitation already used (mutation-b guard)", () => {
  it("shows 'Invitation already used' card when user is not a member", async () => {
    vi.mocked(useSearchParams).mockReturnValueOnce({
      get: (k: string) => {
        if (k === "__clerk_status") return "sign_in";
        if (k === "org") return "org_xyz";
        return null;
      },
    } as ReturnType<typeof useSearchParams>);
    mockSignedIn();
    mockGetOrganizationMemberships.mockResolvedValue({ data: [], total_count: 0 });

    render(<AcceptInvitePage />);

    await waitFor(() =>
      expect(screen.getByText(/invitation has already been used/i)).toBeInTheDocument(),
    );
    expect(mockNavigateHard).not.toHaveBeenCalled();
    // "Go to my apps" link shown for a signed-in user
    expect(screen.getByRole("link", { name: /go to my apps/i })).toBeInTheDocument();
  });
});

// F1c: not signed in → shows "Invitation already used" with Sign in link
describe("Fix1-c: used-link, not signed in → Invitation already used with Sign in link", () => {
  it("shows 'Invitation already used' with Sign in link for a signed-out visitor", async () => {
    vi.mocked(useSearchParams).mockReturnValueOnce({
      get: (k: string) => {
        if (k === "__clerk_status") return "sign_in";
        if (k === "org") return "org_xyz";
        return null;
      },
    } as ReturnType<typeof useSearchParams>);
    mockNotSignedIn();

    render(<AcceptInvitePage />);

    await waitFor(() =>
      expect(screen.getByText(/invitation has already been used/i)).toBeInTheDocument(),
    );
    expect(mockNavigateHard).not.toHaveBeenCalled();
    // "Sign in" link shown for a signed-out visitor
    expect(screen.getByRole("link", { name: /sign in/i })).toBeInTheDocument();
  });
});

// ── 24. Multi-session guard: signed-in sessions prevent ticket sign-in ─────────
// If clerkClient.signedInSessions is non-empty but no active user (e.g. during
// session switching), clicking Accept must show the Wrong account card, NOT call
// signIn.ticket(). Without this guard a ticket sign-in would silently add a
// second session.
// Mutation M-wa: comment out the guard → signIn.ticket() IS called → test fails.

describe("multi-session guard: existing sessions show wrong_account before ticket sign-in", () => {
  it("shows wrong_account card and does not call ticket() when signedInSessions exist", async () => {
    // No active user (Clerk shows user as null mid-session-switch)
    mockNotSignedIn();
    // But a signed-in session exists on the client
    mockUseClerk.mockReturnValue({
      setActive: mockSetActive,
      signOut: mockSignOut,
      client: {
        signedInSessions: [{ id: "session_other", publicUserData: { identifier: "other@test.com" } }],
      },
    });

    render(<AcceptInvitePage />);
    const btn = await screen.findByRole("button", { name: /accept invitation/i });
    fireEvent.click(btn);

    // Wrong account card must appear
    await waitFor(() => expect(screen.getByText(/signed in as/i)).toBeInTheDocument());
    // ticket() must NEVER be called — that would have silently added a session
    expect(mockTicket).not.toHaveBeenCalled();
  });
});
