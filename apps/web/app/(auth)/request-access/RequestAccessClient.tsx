"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CountryCode } from "libphonenumber-js";
import { AuthCard } from "../../../components/auth/AuthCard";
import { CodeStep } from "../../../components/auth/CodeStep";
import { AgreeLabel } from "../../../components/auth/LegalLinks";
import { ALLOWED_COUNTRIES } from "../../../lib/beta-countries";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "";

const EMPTY = {
  first_name: "", last_name: "", email: "", phone_country: "US", phone: "", building: "", ai_tool: "", company: "",
  age_confirmed: false, terms_accepted: false, contact_consent: false,
  contact_url: "", // hidden; only bots fill it
};
type Form = typeof EMPTY;
type Field = keyof Form;
type Step = "form" | "code" | "received" | "approved";

const ERRORS: Partial<Record<Field, string>> = {
  first_name: "Enter your first name.",
  last_name: "Enter your last name.",
  email: "Enter a valid email address.",
  phone: "Enter a valid mobile number for this country.",
  building: "Tell us what you want to build.",
  ai_tool: "Tell us which AI tool you use.",
  company: "Use 200 characters or fewer.",
  age_confirmed: "You must be 18 or older to use Utir.",
  terms_accepted: "Agree to the Terms and Privacy Policy to continue.",
};
const NOT_AVAILABLE = "The beta is not available in this country yet.";
const TOO_MANY = "Too many attempts. Wait a while, then try again.";
const FAILED = "Something went wrong. Please try again.";

const LABEL = "block text-sm font-medium text-fg-2 mb-1.5";
const LINK = "font-medium text-fg underline underline-offset-3";
const inputClass = (invalid: boolean) => [
  "w-full rounded-xl border bg-surface-2 px-4 py-2.5 text-sm text-fg placeholder:text-fg-3",
  "outline-none focus:ring-2 focus:ring-line-strong transition-shadow disabled:opacity-50",
  invalid ? "border-red" : "border-line focus:border-line-strong",
].join(" ");

const countryOf = (f: Form) => ALLOWED_COUNTRIES.find((c) => c.code === f.phone_country)!;

/**
 * The number without a typed or autofilled country code, which the form already shows.
 * Without a plus, it is only a code when a full number (10 digits in both countries) follows.
 */
function withoutPrefix(f: Form): Form {
  const code = countryOf(f).prefix.slice(1);
  const typed = new RegExp(`^\\s*(?:\\+${code}|${code}(?=(?:\\D*\\d){10}\\D*$))[\\s.-]*`);
  return { ...f, phone: f.phone.replace(typed, "") };
}

/** The same rules as the API, which has the last word. */
async function findErrors(f: Form): Promise<{ bad: Field[]; blocked: boolean }> {
  // Loaded on submit, so the page itself stays small.
  const { parsePhoneNumberFromString } = await import("libphonenumber-js/max");
  const bad: Field[] = [];
  for (const k of ["first_name", "last_name", "building", "ai_tool"] as const) if (!f[k].trim()) bad.push(k);
  if (!/^[\x21-\x7E]{1,64}@[^\s@]+\.[^\s@]+$/.test(f.email.trim())) bad.push("email");
  const phone = parsePhoneNumberFromString(f.phone, f.phone_country as CountryCode);
  const blocked = !!phone?.isValid() && !!phone.country && !ALLOWED_COUNTRIES.some((c) => c.code === phone.country);
  if (blocked || !phone?.isValid() || !phone.country) bad.push("phone");
  if (!f.age_confirmed) bad.push("age_confirmed");
  if (!f.terms_accepted) bad.push("terms_accepted");
  return { bad, blocked };
}

async function post(path: string, body: object): Promise<{ status: number; data: { error?: string; status?: string; fields?: string[] } }> {
  const res = await fetch(`${API_URL}/v1/beta/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

export function RequestAccessClient() {
  const [form, setForm] = useState<Form>(EMPTY);
  const [invalid, setInvalid] = useState<Field[]>([]);
  const [countryBlocked, setCountryBlocked] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [step, setStep] = useState<Step>("form");
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const focusNext = useRef<Field | null>(null);

  // Fields are disabled while loading, so the first wrong one gets the focus afterwards.
  useEffect(() => {
    if (loading || !focusNext.current) return;
    document.getElementById(focusNext.current)?.focus();
    focusNext.current = null;
  }, [loading]);

  function set<K extends Field>(key: K, value: Form[K]) {
    setForm((f) => withoutPrefix({ ...f, [key]: value }));
    const shown: Field = key === "phone_country" ? "phone" : key;
    setInvalid((list) => list.filter((k) => k !== shown));
  }

  function showInvalid(fields: Field[], blocked = false) {
    setInvalid(fields);
    setCountryBlocked(blocked);
    setStep("form");
    focusNext.current = fields[0];
  }

  async function run(action: () => Promise<void>) {
    setFormError(undefined);
    setCodeError(undefined);
    setLoading(true);
    try {
      await action();
    } catch {
      setFormError("Could not reach Utir. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  const sendCode = async () => {
    const r = await post("code", { email: form.email, contact_url: form.contact_url });
    if (r.status === 200) setStep("code");
    else if (r.status === 400) showInvalid(["email"]);
    else setFormError(r.status === 429 ? TOO_MANY : FAILED);
  };

  const submitForm = () => run(async () => {
    const { bad, blocked } = await findErrors(form);
    if (bad.length > 0) {
      showInvalid((Object.keys(EMPTY) as Field[]).filter((k) => bad.includes(k)), blocked);
      return;
    }
    setInvalid([]);
    setCode("");
    await sendCode();
  });

  const submitCode = () => run(async () => {
    const { status, data } = await post("requests", { ...form, code });
    if (status === 200) setStep(data.status === "approved" ? "approved" : "received");
    else if (data.error === "invalid_code") setCodeError("That code is not right. Check it and try again.");
    else if (data.error === "code_expired") setCodeError("This code no longer works. Request a new one.");
    else if (data.error === "country_not_available") showInvalid(["phone"], true);
    else if (data.error === "validation_error") {
      const known = (data.fields ?? []).filter((k): k is Field => k in ERRORS);
      if (known.length > 0) showInvalid(known);
      else setFormError(FAILED);
    } else setFormError(status === 429 ? TOO_MANY : FAILED);
  });

  if (step === "received") {
    return (
      <AuthCard title="Request received">
        <p role="status" className="text-center text-sm text-fg-2">
          Thanks. We read every request and will email you at <span className="font-medium text-fg">{form.email.trim()}</span> when
          your access is ready.
        </p>
      </AuthCard>
    );
  }

  if (step === "approved") {
    return (
      <AuthCard title="You already have access">
        <p role="status" className="mb-4 text-center text-sm text-fg-2">
          Your request is approved. Use <span className="font-medium text-fg">{form.email.trim()}</span> to sign in.
        </p>
        <a href="/sign-in" className="block w-full rounded-xl bg-btn-bg px-4 py-2.5 text-center text-sm font-semibold text-btn-fg transition-opacity hover:opacity-90">
          Sign in
        </a>
        <p className="mt-4 text-center text-xs text-fg-3">
          No account yet? <a href="/sign-up" className={LINK}>Create one</a>
        </p>
      </AuthCard>
    );
  }

  if (step === "code") {
    return (
      <AuthCard title="Check your email">
        <CodeStep
          email={form.email.trim()}
          code={code}
          onChange={setCode}
          onSubmit={submitCode}
          onResend={() => void run(sendCode)}
          error={codeError}
          formError={formError}
          loading={loading}
        />
        <button
          type="button"
          onClick={() => { setStep("form"); setCodeError(undefined); setFormError(undefined); }}
          className="mt-3 w-full text-center text-xs text-fg-3 hover:text-fg"
        >
          ← Back
        </button>
      </AuthCard>
    );
  }

  const country = countryOf(form);
  const isBad = (k: Field) => invalid.includes(k);
  const errorProps = (k: Field) => ({ id: k, "aria-invalid": isBad(k), "aria-describedby": isBad(k) ? `${k}-error` : undefined, disabled: loading });
  const error = (k: Field) => isBad(k) && <p id={`${k}-error`} role="alert" className="mt-1.5 text-xs text-red">{k === "phone" && countryBlocked ? NOT_AVAILABLE : ERRORS[k]}</p>;

  const text = (k: "first_name" | "last_name" | "email" | "ai_tool" | "company", label: ReactNode, maxLength: number, autoComplete: string, placeholder?: string) => (
    <div className="min-w-0 flex-1">
      <label className={LABEL} htmlFor={k}>{label}</label>
      <input
        {...errorProps(k)}
        type={k === "email" ? "email" : "text"}
        value={form[k]}
        onChange={(e) => set(k, e.target.value)}
        maxLength={maxLength}
        autoComplete={autoComplete}
        placeholder={placeholder}
        required={k !== "company"}
        className={inputClass(isBad(k))}
      />
      {error(k)}
    </div>
  );

  const checkbox = (k: "age_confirmed" | "terms_accepted" | "contact_consent", label: ReactNode, required: boolean) => (
    <div>
      <label className="flex items-start gap-2.5 text-sm text-fg-2" htmlFor={k}>
        <input {...errorProps(k)} type="checkbox" checked={form[k]} onChange={(e) => set(k, e.target.checked)} required={required} className="mt-0.5 size-4 flex-none" />
        <span>{label}</span>
      </label>
      {error(k)}
    </div>
  );

  return (
    <AuthCard title="Request beta access" subtitle="Utir is in private beta. Tell us about you and what you want to build.">
      <form onSubmit={(e) => { e.preventDefault(); void submitForm(); }} noValidate className="flex flex-col gap-4">
        <div className="flex gap-3">
          {text("first_name", "First name", 100, "given-name")}
          {text("last_name", "Last name", 100, "family-name")}
        </div>
        {text("email", "Email", 254, "email", "you@company.com")}
        <div>
          <label className={LABEL} htmlFor="phone">Mobile number</label>
          <div className="flex flex-col gap-2">
            <select
              aria-label="Country code"
              value={form.phone_country}
              onChange={(e) => set("phone_country", e.target.value)}
              disabled={loading}
              autoComplete="country"
              className={inputClass(isBad("phone"))}
            >
              {ALLOWED_COUNTRIES.map((c) => <option key={c.code} value={c.code}>{c.name} ({c.prefix})</option>)}
            </select>
            <div className="relative">
              <span id="phone-prefix" className="pointer-events-none absolute inset-y-0 left-4 flex items-center text-sm text-fg-2">
                {country.prefix}
              </span>
              <input
                {...errorProps("phone")}
                aria-describedby={`phone-prefix phone-hint${isBad("phone") ? " phone-error" : ""}`}
                type="tel"
                value={form.phone}
                onChange={(e) => set("phone", e.target.value)}
                maxLength={32}
                autoComplete="tel-national"
                placeholder={country.placeholder}
                required
                className={`${inputClass(isBad("phone"))} pl-13`}
              />
            </div>
          </div>
          <p id="phone-hint" className="mt-1.5 text-xs text-fg-3">The beta is available in the United States and India.</p>
          {error("phone")}
        </div>
        <div>
          <label className={LABEL} htmlFor="building">What do you want to build?</label>
          <textarea
            {...errorProps("building")}
            value={form.building}
            onChange={(e) => set("building", e.target.value)}
            maxLength={2000}
            rows={3}
            required
            className={`${inputClass(isBad("building"))} resize-y`}
          />
          {error("building")}
        </div>
        {text("ai_tool", "Which AI tool do you use?", 200, "off", "Claude, Cursor, ChatGPT…")}
        {text("company", <>Company or role <span className="font-normal text-fg-3">(optional)</span></>, 200, "organization")}

        {/* Off screen, and skipped by keyboard and screen readers. */}
        <div aria-hidden="true" className="absolute -left-[9999px]">
          <label htmlFor="contact_url">Leave this empty</label>
          <input id="contact_url" tabIndex={-1} autoComplete="off" value={form.contact_url} onChange={(e) => set("contact_url", e.target.value)} />
        </div>

        <div className="flex flex-col gap-3">
          {checkbox("age_confirmed", "I'm 18 or older", true)}
          {checkbox("terms_accepted", <AgreeLabel />, true)}
          {checkbox("contact_consent", <>Utir can call or text me about the beta <span className="text-fg-3">(optional)</span></>, false)}
        </div>

        {formError && <p role="alert" className="rounded-lg bg-red/10 px-3 py-2 text-xs text-red">{formError}</p>}
        <button
          type="submit"
          disabled={loading}
          className="w-full rounded-xl bg-btn-bg px-4 py-2.5 text-sm font-semibold text-btn-fg transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {loading ? "Sending…" : "Continue"}
        </button>
      </form>
      <p className="mt-4 text-center text-xs text-fg-3">
        Already have access? <a href="/sign-in" className={LINK}>Sign in</a>
      </p>
    </AuthCard>
  );
}
