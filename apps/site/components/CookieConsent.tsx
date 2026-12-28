"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import Link from "next/link";
import { bannerState, choose, consentState, openCookieSettings, subscribe, trackPage, trackSignUpClick, analyticsEnabled } from "@/lib/analytics";

const BUTTON =
  "flex-1 sm:flex-none px-5 py-2 rounded-md bg-accent text-accent-fg text-sm font-medium hover:opacity-90 transition-opacity";

/** The consent banner and, after Accept, one page view per page. */
export default function CookieConsent() {
  const banner = useSyncExternalStore(subscribe, bannerState, () => "closed");
  const consent = useSyncExternalStore(subscribe, consentState, () => null);
  const pathname = usePathname();
  const region = useRef<HTMLElement>(null);

  useEffect(() => {
    if (consent === "accepted") void trackPage(pathname);
  }, [consent, pathname]);

  // Reopened from the footer: move focus here, and back when it closes.
  useEffect(() => {
    if (banner !== "reopened") return;
    const opener = document.activeElement as HTMLElement | null;
    region.current?.focus();
    return () => opener?.focus();
  }, [banner]);

  if (banner === "closed") return null;
  return (
    <section
      ref={region}
      tabIndex={-1}
      aria-label="Cookie settings"
      className="fixed inset-x-0 bottom-0 z-50 border-t border-line bg-surface"
    >
      <div className="mx-auto max-w-5xl px-6 py-4 flex flex-col sm:flex-row sm:items-center gap-4 text-sm text-fg-2">
        <p className="flex-1">
          May we use cookies to see how people use Utir? They are only set if
          you accept.{" "}
          <Link href="/privacy" className="text-fg underline underline-offset-2">
            Privacy policy
          </Link>
        </p>
        <div className="flex gap-3">
          <button type="button" className={BUTTON} onClick={() => choose("declined")}>
            Decline
          </button>
          <button type="button" className={BUTTON} onClick={() => choose("accepted")}>
            Accept
          </button>
        </div>
      </div>
    </section>
  );
}

export function CookieSettingsItem() {
  if (!analyticsEnabled) return null;
  return (
    <li>
      <button type="button" onClick={openCookieSettings} className="cursor-pointer hover:text-fg transition-colors">
        Cookie settings
      </button>
    </li>
  );
}

export function SignUpLink({ href, className, children }: { href: string; className: string; children: React.ReactNode }) {
  return (
    <a href={href} className={className} onClick={() => void trackSignUpClick()}>
      {children}
    </a>
  );
}
