import type { Metadata } from "next";
import { getCountries, getCountryCallingCode } from "libphonenumber-js/min";
import { RequestAccessClient } from "./RequestAccessClient";

export const metadata: Metadata = { title: "Request beta access | Utir" };

export default function RequestAccessPage() {
  // Named on the server only: browsers can spell some countries differently.
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const countries = getCountries()
    .map((code) => ({ code: code as string, label: `${names.of(code) ?? code} (+${getCountryCallingCode(code)})` }))
    .sort((a, b) => a.label.localeCompare(b.label, "en"));
  return <RequestAccessClient countries={countries} />;
}
