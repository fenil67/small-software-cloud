import { auth, currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { apiFetch } from "../../../lib/api";
import type { MeResponse } from "../../../lib/api-types";
import { OnboardingClient } from "./OnboardingClient";

export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<{ new?: string }>;
}) {
  const [{ orgId }, user, params] = await Promise.all([auth(), currentUser(), searchParams]);
  const forceNew = params.new === "1";

  // If the user already has an org and is not explicitly creating a new one, skip onboarding
  if (orgId && !forceNew) redirect("/apps");

  const firstName = user?.firstName ?? null;

  // If the API does not answer, show the form: the API is the real lock.
  const me = await apiFetch<MeResponse>("/v1/me").catch(() => null);

  return (
    <OnboardingClient
      firstName={firstName}
      forceNew={forceNew}
      canCreate={me?.can_create_workspace ?? true}
      pendingInvitations={me?.pending_invitations_count ?? 0}
    />
  );
}
