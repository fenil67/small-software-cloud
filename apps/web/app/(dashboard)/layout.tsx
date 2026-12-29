import { auth } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { PageViews } from "../../components/analytics/PageViews";
import { TermsScreen } from "../../components/auth/TermsScreen";
import { DashboardShell } from "../../components/dashboard/DashboardShell";
import { apiFetch } from "../../lib/api";
import type { MeResponse } from "../../lib/api-types";
import { parseTheme, THEME_COOKIE } from "../../lib/theme";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const { userId, orgId } = await auth();
  if (!userId) redirect("/sign-in");

  let isAdmin = false;
  let openAlertCount = 0;
  let pendingInvitationsCount = 0;
  let internalUserId: string | null | undefined;
  let termsRequired = false; // stays false when the API does not answer: nobody is locked out
  try {
    const me = await apiFetch<MeResponse>("/v1/me");
    isAdmin = me.is_admin;
    openAlertCount = me.open_alert_count ?? 0;
    pendingInvitationsCount = me.pending_invitations_count ?? 0;
    internalUserId = me.user_id;
    termsRequired = me.terms_required === true;
  } catch {
    // Non-fatal: treat as non-admin
  }

  if (termsRequired) return <TermsScreen initialTheme={parseTheme((await cookies()).get(THEME_COOKIE)?.value)} />;

  if (!orgId) {
    // Show pending invitations before forcing workspace creation.
    if (pendingInvitationsCount > 0) redirect("/pending-invitations");
    redirect("/onboarding");
  }

  return (
    <DashboardShell isAdmin={isAdmin} openAlertCount={openAlertCount} pendingInvitationsCount={pendingInvitationsCount}>
      <PageViews userId={internalUserId} />
      {children}
    </DashboardShell>
  );
}
