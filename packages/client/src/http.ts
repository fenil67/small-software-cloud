import axios, { AxiosInstance } from "axios";
import type { SscConfig } from "./config";

/**
 * Thrown when the API returns 403 { error: "insufficient_scope", required: "<scope>" }.
 * The message is ready to show; the CLI env commands catch it to add detail.
 */
export class InsufficientScopeError extends Error {
  constructor(public readonly requiredScope: string) {
    super(
      `This API key needs the '${requiredScope}' scope for this. ` +
      "Create a key with that scope in the Utir dashboard, under API keys.",
    );
    this.name = "InsufficientScopeError";
  }
}

export function makeAxios(config: SscConfig): AxiosInstance {
  return axios.create({
    baseURL: config.apiUrl,
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    timeout: 30_000,
  });
}

/**
 * Like extractErrorMessage but maps sharing-endpoint status codes to canonical
 * CLI-facing strings before falling back to the generic message.
 */
export function extractSharingError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const body = err.response?.data as Record<string, unknown> | undefined;
    if (status === 404) return "App not found";
    if (status === 403) return "Not allowed: org admin or an API key of the app's org is required";
    if (status === 400) {
      const msg = typeof body?.message === "string" ? body.message : null;
      if (msg) return msg;
    }
  }
  return extractErrorMessage(err);
}

/**
 * Like extractErrorMessage but maps app-endpoint status codes to canonical
 * CLI-facing strings before falling back to the generic message.
 */
export function extractAppError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    if (status === 404) return "App not found";
    if (status === 403) return "Not allowed";
  }
  return extractErrorMessage(err);
}

/**
 * Throws InsufficientScopeError when the API returns 403 insufficient_scope.
 * Call at the top of every catch block before extractErrorMessage.
 */
export function throwIfInsufficientScope(err: unknown): void {
  if (axios.isAxiosError(err) && err.response?.status === 403) {
    const body = err.response?.data as Record<string, unknown> | undefined;
    if (body?.error === "insufficient_scope") {
      const scope = typeof body?.required === "string" ? body.required : "manage";
      throw new InsufficientScopeError(scope);
    }
  }
}

/** Extracts a user-facing message from an Axios error, including the server error code. */
export function extractErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const body = err.response?.data as Record<string, unknown> | undefined;
    const code = typeof body?.error === "string" ? body.error : null;
    const msg = typeof body?.message === "string" ? body.message : null;
    // Surface both code and message when available, e.g.:
    //   "An app named 'foo' already exists. (name_taken)"
    if (code && msg) return `${msg} (${code})`;
    if (msg) return msg;
    if (code) return code;
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}
