import type { Metadata } from "next";
import { getCountries, getCountryCallingCode } from "libphonenumber-js/min";
import { BLOCKED_COUNTRIES } from "../../../lib/beta-countries";
import { RequestAccessClient } from "./RequestAccessClient";

export const metadata: Metadata = { title: "Request beta access | Utir" };

const FIRST = ["IN", "US"];

export default function RequestAccessPage() {
  // Named on the server only: browsers can spell some countries differently.
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const rank = (code: string) => (FIRST.includes(code) ? FIRST.indexOf(code) : FIRST.length);
  const countries = getCountries()
    .filter((code) => !BLOCKED_COUNTRIES.has(code))
    .map((code) => ({ code: code as string, label: `${names.of(code) ?? code} (+${getCountryCallingCode(code)})` }))
    .sort((a, b) => rank(a.code) - rank(b.code) || a.label.localeCompare(b.label, "en"));
  return <RequestAccessClient countries={countries} />;
}
