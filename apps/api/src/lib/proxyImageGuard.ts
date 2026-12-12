/**
 * Pure function: checks that PROXY_IMAGE's repo matches the Fly org the API deploys into.
 *
 * Known orgs:
 *   "personal"     → repo must contain "ssc-proxy-image" but NOT "ssc-proxy-image-staging"
 *   "utir-staging" → repo must contain "ssc-proxy-image-staging"
 *   anything else  → warn and skip (don't crash)
 *
 * The format check (digest-pinned registry.fly.io image) is a separate startup guard.
 * This function is only about the repo-to-org mapping.
 */
export type ProxyImageOrgResult =
  | { ok: true; warning?: undefined }
  | { ok: true; warning: string }
  | { ok: false; message: string };

export function checkProxyImageOrg(proxyImage: string, flyOrgSlug: string): ProxyImageOrgResult {
  // Extract the repo name from registry.fly.io/REPO@sha256:...
  const repoMatch = proxyImage.match(/^registry\.fly\.io\/([a-z0-9-]+)@/);
  if (!repoMatch) {
    // Format is enforced separately; nothing to check here.
    return { ok: true };
  }
  const repo = repoMatch[1];

  if (flyOrgSlug === "utir-staging") {
    if (!repo.includes("ssc-proxy-image-staging")) {
      return {
        ok: false,
        message:
          `[startup] FATAL: PROXY_IMAGE points at registry.fly.io/${repo} ` +
          `but this API deploys into org utir-staging; ` +
          `use registry.fly.io/ssc-proxy-image-staging@sha256:<digest>`,
      };
    }
    return { ok: true };
  }

  if (flyOrgSlug === "personal") {
    if (repo.includes("ssc-proxy-image-staging")) {
      return {
        ok: false,
        message:
          `[startup] FATAL: PROXY_IMAGE points at registry.fly.io/${repo} ` +
          `but this API deploys into org personal; ` +
          `use registry.fly.io/ssc-proxy-image@sha256:<digest>`,
      };
    }
    return { ok: true };
  }

  // Unknown org — log a warning but don't crash.
  return {
    ok: true,
    warning:
      `[startup] WARNING: FLY_ORG_SLUG="${flyOrgSlug}" is not a known org ` +
      `(expected "personal" or "utir-staging"); skipping PROXY_IMAGE repo check.`,
  };
}
