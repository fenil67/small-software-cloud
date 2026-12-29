import { auth } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { PageViews } from "../../components/analytics/PageViews";
import { TermsScreen } from "../../components/auth/TermsScreen";
import { apiFetch } from "../../lib/api";
import type { MeResponse } from "../../lib/api-types";
import { parseTheme, THEME_COOKIE } from "../../lib/theme";

export default async function OnboardingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  // The pages work without it, so a failure locks nobody out.
  const me = await apiFetch<MeResponse>("/v1/me").catch(() => null);
  if (me?.terms_required) return <TermsScreen initialTheme={parseTheme((await cookies()).get(THEME_COOKIE)?.value)} />;

  return (
    <>
      <PageViews userId={me?.user_id} />
      {children}
    </>
  );
}
