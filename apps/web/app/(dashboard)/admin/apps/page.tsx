import { notFound } from "next/navigation";
import { apiFetch } from "../../../../lib/api";
import type { MeResponse, AdminApp, AdminAppsPagedResponse } from "../../../../lib/api-types";
import { AdminAppsClient } from "./AppsClient";

export const dynamic = "force-dynamic";

export default async function AdminAppsPage() {
  let isAdmin = false;
  try {
    const me = await apiFetch<MeResponse>("/v1/me");
    isAdmin = me.is_admin;
  } catch { /* treat as non-admin */ }
  if (!isAdmin) notFound();

  let apps: AdminApp[] = [];
  let total = 0;
  let error: string | null = null;

  try {
    const result = await apiFetch<AdminAppsPagedResponse>("/v1/admin/apps?page=1&limit=50");
    apps = result.apps;
    total = result.total;
  } catch {
    error = "Could not load apps.";
  }

  return <AdminAppsClient initialApps={apps} initialTotal={total} initialPages={Math.ceil(total / 50)} error={error} />;
}
