import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { PageViews } from "../../components/analytics/PageViews";
import { apiFetch } from "../../lib/api";
import type { MeResponse } from "../../lib/api-types";

export default async function OnboardingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  // Only for analytics; the pages work without it.
  const me = process.env.NEXT_PUBLIC_POSTHOG_KEY ? await apiFetch<MeResponse>("/v1/me").catch(() => null) : null;

  return (
    <>
      <PageViews userId={me?.user_id} />
      {children}
    </>
  );
}
