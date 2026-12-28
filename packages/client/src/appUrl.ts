/** The API's app URL as one https:// link. Older rows hold only the host, or https:// twice. */
export function normalizeAppUrl(subdomain: string | null | undefined): string | null {
  const host = (subdomain ?? "").trim().replace(/^(?:https:\/\/)+/, "");
  return /^[a-z0-9][a-z0-9.-]*\.fly\.dev$/i.test(host) ? `https://${host}` : null;
}
