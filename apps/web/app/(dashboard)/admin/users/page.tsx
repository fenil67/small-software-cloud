import { notFound } from "next/navigation";
import { apiFetch } from "../../../../lib/api";
import type { MeResponse, AdminUser, AdminListResponse } from "../../../../lib/api-types";
import { AdminUsersClient } from "./UsersClient";

export const dynamic = "force-dynamic";

export default async function AdminUsersPage() {
  let isAdmin = false;
  try {
    const me = await apiFetch<MeResponse>("/v1/me");
    isAdmin = me.is_admin;
  } catch { /* treat as non-admin */ }
  if (!isAdmin) notFound();

  let result: AdminListResponse<AdminUser> | null = null;
  let error: string | null = null;

  try {
    result = await apiFetch<AdminListResponse<AdminUser>>("/v1/admin/users?limit=50&page=1");
  } catch {
    error = "Could not load users.";
  }

  return <AdminUsersClient initial={result} error={error} />;
}
