"use server";

import { apiFetch } from "./api";

/** The API checks both values again and sets the times itself. */
export async function acceptTerms(input: { age_confirmed: boolean; terms_accepted: boolean }): Promise<{ error?: "failed" }> {
  try {
    await apiFetch("/v1/me/terms", { method: "POST", body: input });
    return {};
  } catch {
    return { error: "failed" };
  }
}
