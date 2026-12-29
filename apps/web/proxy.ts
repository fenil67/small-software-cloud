import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

const isPublicRoute = createRouteMatcher([
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/sso-callback(.*)",
  "/accept-invite(.*)",
  "/request-access(.*)",
]);

export default clerkMiddleware(async (auth, request) => {
  // Strip Clerk invitation tokens from sign-in/sign-up URLs.
  // All invite flows are now Utir-managed; Clerk's SDK would otherwise auto-redeem
  // any __clerk_ticket it finds in the URL, creating sessions unexpectedly.
  if (
    (request.nextUrl.pathname.startsWith("/sign-in") ||
      request.nextUrl.pathname.startsWith("/sign-up")) &&
    (request.nextUrl.searchParams.has("__clerk_ticket") ||
      request.nextUrl.searchParams.has("__clerk_invitation_token"))
  ) {
    const stripped = request.nextUrl.clone();
    stripped.searchParams.delete("__clerk_ticket");
    stripped.searchParams.delete("__clerk_invitation_token");
    return NextResponse.redirect(stripped);
  }
  if (!isPublicRoute(request)) {
    await auth.protect();
  }
});

export const config = {
  matcher: [
    // Skip Next.js internals and static files
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes
    "/(api|trpc)(.*)",
  ],
};
