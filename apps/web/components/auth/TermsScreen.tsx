"use client";

import { useState, useTransition, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useClerk } from "@clerk/nextjs";
import { Logo } from "../brand/Logo";
import { ThemeSwitch } from "../theme/ThemeSwitch";
import { acceptTerms } from "../../lib/terms-actions";
import type { Theme } from "../../lib/theme";
import { AuthCard } from "./AuthCard";
import { AgreeLabel } from "./LegalLinks";

const ERRORS = {
  age_confirmed: "You must be 18 or older to use Utir.",
  terms_accepted: "Agree to the Terms and Privacy Policy to continue.",
};
type Field = keyof typeof ERRORS;

/**
 * Shown by the dashboard and onboarding layouts instead of the page, at the same
 * address. There is no redirect, so nothing can loop, and a refresh shows the page.
 */
export function TermsScreen({ initialTheme }: { initialTheme: Theme }) {
  const router = useRouter();
  const { signOut } = useClerk();
  const [form, setForm] = useState<Record<Field, boolean>>({ age_confirmed: false, terms_accepted: false });
  const [invalid, setInvalid] = useState<Field[]>([]);
  const [failed, setFailed] = useState(false);
  const [loading, startTransition] = useTransition();

  function submit(e: FormEvent) {
    e.preventDefault();
    setFailed(false);
    const missing = (Object.keys(ERRORS) as Field[]).filter((f) => !form[f]);
    setInvalid(missing);
    if (missing.length > 0) {
      document.getElementById(missing[0])?.focus();
      return;
    }
    startTransition(async () => {
      const { error } = await acceptTerms(form).catch(() => ({ error: "failed" }));
      startTransition(() => {
        if (error) setFailed(true);
        else router.refresh();
      });
    });
  }

  const checkbox = (field: Field, label: ReactNode) => (
    <div>
      <label className="flex items-start gap-2.5 text-sm text-fg-2" htmlFor={field}>
        <input
          id={field}
          type="checkbox"
          checked={form[field]}
          onChange={(e) => {
            const checked = e.target.checked;
            setForm((f) => ({ ...f, [field]: checked }));
            setInvalid((list) => list.filter((k) => k !== field));
          }}
          aria-invalid={invalid.includes(field)}
          aria-describedby={invalid.includes(field) ? `${field}-error` : undefined}
          disabled={loading}
          required
          className="mt-0.5 size-4 flex-none"
        />
        <span>{label}</span>
      </label>
      {invalid.includes(field) && <p id={`${field}-error`} role="alert" className="mt-1.5 text-xs text-red">{ERRORS[field]}</p>}
    </div>
  );

  // Same frame as the (auth) layout.
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-8 px-4 py-12 bg-bg">
      <Logo />
      <main className="w-full max-w-sm">
        <AuthCard title="Before you continue" subtitle="Please confirm two things to use Utir.">
          <form onSubmit={submit} noValidate className="flex flex-col gap-4">
            <div className="flex flex-col gap-3">
              {checkbox("age_confirmed", "I'm 18 or older")}
              {checkbox("terms_accepted", <AgreeLabel />)}
            </div>
            {failed && (
              <p role="alert" className="rounded-lg bg-red/10 px-3 py-2 text-xs text-red">Something went wrong. Please try again.</p>
            )}
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl bg-btn-bg px-4 py-2.5 text-sm font-semibold text-btn-fg transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {loading ? "Saving…" : "Continue"}
            </button>
          </form>
          <button
            type="button"
            onClick={() => void signOut({ redirectUrl: "/sign-in" })}
            className="mt-3 w-full text-center text-xs text-fg-3 hover:text-fg"
          >
            Sign out
          </button>
        </AuthCard>
      </main>
      <ThemeSwitch initialTheme={initialTheme} />
    </div>
  );
}
