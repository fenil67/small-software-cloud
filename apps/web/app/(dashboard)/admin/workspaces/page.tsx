import { notFound } from "next/navigation";
import { apiFetch } from "../../../../lib/api";
import type { MeResponse, AdminWorkspace, AdminListResponse } from "../../../../lib/api-types";
import { AdminWorkspacesClient } from "./WorkspacesClient";

export const dynamic = "force-dynamic";

export default async function AdminWorkspacesPage() {
  let isAdmin = false;
  try {
    const me = await apiFetch<MeResponse>("/v1/me");
    isAdmin = me.is_admin;
  } catch { /* treat as non-admin */ }
  if (!isAdmin) notFound();

  let result: AdminListResponse<AdminWorkspace> | null = null;
  let error: string | null = null;

  try {
    result = await apiFetch<AdminListResponse<AdminWorkspace>>("/v1/admin/workspaces?limit=50&page=1");
  } catch {
    error = "Could not load workspaces.";
  }

  return <AdminWorkspacesClient initial={result} error={error} />;
}
