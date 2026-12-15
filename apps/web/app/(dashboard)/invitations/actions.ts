"use server";

import { auth } from "@clerk/nextjs/server";
import { apiFetch } from "../../../lib/api";
import type { MyInvitationsResponse } from "../../../lib/api-types";

export async function fetchMyInvitations(): Promise<MyInvitationsResponse | { error: string }> {
  const { getToken } = await auth();
  const token = await getToken();
  if (!token) return { error: "not_authenticated" };
  try {
    return await apiFetch<MyInvitationsResponse>("/v1/workspace/my-invitations", { token });
  } catch (e: unknown) {
    return { error: (e as { code?: string }).code ?? "fetch_failed" };
  }
}

export async function acceptInvitation(
  invitationId: string,
): Promise<{ orgId?: string; error?: string }> {
  const { getToken } = await auth();
  const token = await getToken();
  if (!token) return { error: "not_authenticated" };
  try {
    const r = await apiFetch<{ accepted: boolean; orgId?: string }>(
      `/v1/workspace/invitations/${invitationId}/accept`,
      { method: "POST", token },
    );
    return { orgId: r.orgId };
  } catch (e: unknown) {
    return { error: (e as { code?: string }).code ?? "accept_failed" };
  }
}

export async function declineInvitation(
  invitationId: string,
): Promise<{ error?: string }> {
  const { getToken } = await auth();
  const token = await getToken();
  if (!token) return { error: "not_authenticated" };
  try {
    await apiFetch(`/v1/workspace/invitations/${invitationId}/decline`, {
      method: "POST",
      token,
    });
    return {};
  } catch (e: unknown) {
    return { error: (e as { code?: string }).code ?? "decline_failed" };
  }
}
