/**
 * Where the beta is not offered: EU, EEA, UK, Switzerland and territories. The API refuses
 * the same ones (BLOCKED_COUNTRIES in apps/api/src/lib/betaAccess.ts); its suite compares both.
 */
export const BLOCKED_COUNTRIES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO", "GB", "CH",
  "AX", "GF", "GP", "MQ", "RE", "YT", "MF", "GI", "GG", "JE", "IM",
]);
