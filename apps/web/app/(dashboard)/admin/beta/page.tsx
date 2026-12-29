import { notFound } from "next/navigation";
import { apiFetch } from "../../../../lib/api";
import type { MeResponse, BetaRequest, AdminListResponse } from "../../../../lib/api-types";
import { AdminBetaClient } from "./BetaClient";

export const dynamic = "force-dynamic";

export default async function AdminBetaPage() {
  let isAdmin = false;
  try {
    const me = await apiFetch<MeResponse>("/v1/me");
    isAdmin = me.is_admin;
  } catch { /* treat as non-admin */ }
  if (!isAdmin) notFound();

  let result: AdminListResponse<BetaRequest> | null = null;
  let error: string | null = null;

  try {
    result = await apiFetch<AdminListResponse<BetaRequest>>("/v1/admin/beta?status=pending&limit=50&page=1");
  } catch {
    error = "Could not load beta requests.";
  }

  return <AdminBetaClient initial={result} error={error} />;
}
