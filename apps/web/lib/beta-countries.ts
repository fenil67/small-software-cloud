/**
 * Where the beta is offered. The API allows the same ones (ALLOWED_COUNTRIES in
 * apps/api/src/lib/betaAccess.ts); its suite compares both.
 */
export const ALLOWED_COUNTRIES = [
  { code: "US", name: "United States", prefix: "+1", placeholder: "(201) 555-0123" },
  { code: "IN", name: "India", prefix: "+91", placeholder: "98765 43210" },
] as const;
