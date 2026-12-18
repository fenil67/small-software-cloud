import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { PendingInvitationsClient } from "./PendingInvitationsClient";

export default async function PendingInvitationsPage() {
  const { userId, orgId } = await auth();
  if (!userId) redirect("/sign-in");
  // If the user already has an active workspace, go straight to apps.
  if (orgId) redirect("/apps");
  return <PendingInvitationsClient />;
}
