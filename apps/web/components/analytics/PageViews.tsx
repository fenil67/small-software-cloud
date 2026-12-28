"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { useAuth } from "@clerk/nextjs";
import { analytics, routePattern } from "../../lib/analytics";

/** One page view per page. userId is our users.id; leave it out when it is not known. */
export function PageViews({ userId }: { userId?: string | null }) {
  const { isLoaded, isSignedIn } = useAuth();
  const route = routePattern(usePathname());
  const who = isSignedIn ? (userId ?? undefined) : null;

  // Before the page view, so it counts for the right person. Signing out resets.
  useEffect(() => {
    if (isLoaded) void analytics.setUser(who);
  }, [isLoaded, who]);

  useEffect(() => {
    if (isLoaded && route) void analytics.capture("$pageview", route);
  }, [isLoaded, route]);

  return null;
}
