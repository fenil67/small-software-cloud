/**
 * The last step before anything is sent: only the events and properties listed
 * here, with values that look as expected, leave the browser. posthog-js adds
 * full URLs, referrers, the page title and the user agent on its own; none of
 * them is on the list. See `before_send`:
 * https://posthog.com/docs/privacy/data-collection#overriding-captured-events
 */

import type { CaptureResult } from "posthog-js/dist/module.slim.no-external";
import { UUID_RE, type Environment } from "./cookies";

/** What one site (dashboard or marketing site) may send. */
export interface Surface {
  events: readonly string[];
  /** The only values $pathname can have. */
  paths: readonly string[];
  /** Also keep the referring domain and utm_* values. */
  campaign: boolean;
}

type Check = (value: unknown) => boolean;
const isUuid: Check = (v) => typeof v === "string" && UUID_RE.test(v);
const isBoolean: Check = (v) => typeof v === "boolean";
const isShort: Check = (v) => typeof v === "string" && /^[\w.-]{1,60}$/.test(v);
const isDomain: Check = (v) => v === "$direct" || (typeof v === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)*(:\d+)?$/i.test(v));
// No "@", "/" or ":", so an email or a URL in a campaign link is dropped.
const isCampaign: Check = (v) => typeof v === "string" && /^[\w .+|-]{1,100}$/.test(v);

const COMMON: Record<string, Check> = {
  token: isShort, // the public project key; ingestion needs it
  distinct_id: isUuid,
  $device_id: isUuid,
  $session_id: isUuid,
  $process_person_profile: isBoolean,
  $lib: isShort,
  $lib_version: isShort,
};
const CAMPAIGN: Record<string, Check> = {
  $referring_domain: isDomain,
  utm_source: isCampaign,
  utm_medium: isCampaign,
  utm_campaign: isCampaign,
  utm_content: isCampaign,
  utm_term: isCampaign,
};

export function cleanEvent(event: CaptureResult | null, surface: Surface, environment: Environment): CaptureResult | null {
  if (!event || !surface.events.includes(event.event)) return null;
  const allowed: Record<string, Check> = {
    ...COMMON,
    ...(surface.campaign ? CAMPAIGN : {}),
    ...(event.event === "$identify" ? { $anon_distinct_id: isUuid } : { $pathname: (v) => surface.paths.includes(v as string) }),
  };
  const properties: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(event.properties)) {
    if (Object.hasOwn(allowed, name) && allowed[name](value)) properties[name] = value;
  }
  // An event without a known page is worthless, and its path may hold an id.
  if (event.event !== "$identify" && !("$pathname" in properties)) return null;
  return {
    uuid: event.uuid,
    event: event.event,
    timestamp: event.timestamp,
    // $geoip_disable: no location lookup from the visitor's IP address
    // https://posthog.com/docs/privacy/data-collection#location-data-when-ips-are-discarded
    properties: { ...properties, environment, $geoip_disable: true },
  };
}
