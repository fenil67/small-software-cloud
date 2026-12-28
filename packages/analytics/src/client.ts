/**
 * posthog-js behind our own consent check and allowlist.
 *
 * posthog-js always runs with memory persistence. Its cookie mode writes the
 * full landing URL and referrer into the cookie, and a dashboard URL can hold a
 * Clerk ticket or an email. After Accept we store the ids ourselves and hand
 * them back through `bootstrap`:
 * https://posthog.com/docs/libraries/js/persistence
 */

import type { PostHog } from "posthog-js/dist/module.slim.no-external";
import { cleanEvent, type Surface } from "./allowlist";
import { currentEnvironment, deleteIdentity, readConsent, readIdentity, writeIdentity, UUID_RE } from "./cookies";

export const POSTHOG_HOST = "https://us.i.posthog.com";

/** users.id, null when signed out, undefined when not known. */
export type Who = string | null | undefined;

export interface Analytics {
  /** Records one event on a page. `path` must be one of the surface's paths. */
  capture(event: string, path: string, options?: { leavingPage?: boolean }): Promise<void>;
  setUser(who: Who): Promise<void>;
  /** Applies a new consent choice; after a withdrawal this deletes the ids. */
  consentChanged(): Promise<void>;
}

interface Options {
  key: string | undefined;
  surface: Surface;
  /** true: nothing before Accept. false: without a choice, run in memory only. */
  needsAccept: boolean;
}

export function createAnalytics({ key, surface, needsAccept }: Options): Analytics {
  let posthog: PostHog | null = null;
  let identified = false;
  let who: Who;
  let queue: Promise<void> = Promise.resolve();

  const allowed = () => {
    if (!key) return false;
    const consent = readConsent();
    return needsAccept ? consent === "accepted" : consent !== "declined";
  };

  async function start(): Promise<PostHog> {
    if (posthog) return posthog;
    // Loaded only when needed. Slim, no-external: replay, autocapture, heatmaps,
    // surveys and flags are not in this bundle, and it cannot load scripts.
    const lib = (await import("posthog-js/dist/module.slim.no-external")).default;
    if (!allowed()) return lib; // declined while the file was loading: never started
    const saved = readConsent() === "accepted" ? readIdentity() : null;
    const first = saved ?? { id: who ?? crypto.randomUUID(), identified: !!who };
    identified = first.identified;
    posthog = lib.init(key!, {
      api_host: POSTHOG_HOST,
      persistence: "memory",
      bootstrap: { distinctID: first.id, isIdentifiedID: first.identified, sessionID: saved?.sessionId },
      before_send: (event) => (allowed() ? cleanEvent(event, surface, currentEnvironment()) : null),
      save_campaign_params: surface.campaign,
      save_referrer: surface.campaign,
      capture_pageview: false,
      capture_pageleave: false,
      autocapture: false,
      rageclick: false,
      capture_dead_clicks: false,
      capture_heatmaps: false,
      capture_performance: false,
      capture_exceptions: false,
      disable_session_recording: true,
      disable_surveys: true,
      disable_conversations: true,
      disable_web_experiments: true,
      disable_external_dependency_loading: true,
      advanced_disable_flags: true, // no /flags or remote config request either
      request_batching: false, // nothing waits in a queue when consent is withdrawn
    });
    return posthog;
  }

  function reset(ph: PostHog) {
    ph.reset({ resetDeviceID: true });
    identified = false;
  }

  /** Follows a sign-in or sign-out in another tab, then applies the known user. */
  function applyIdentity(ph: PostHog) {
    const saved = readConsent() === "accepted" ? readIdentity() : null;
    if (saved && saved.id !== ph.get_distinct_id()) {
      ph.reset({ bootstrap: { distinctID: saved.id, isIdentifiedID: saved.identified, sessionID: saved.sessionId } });
      identified = saved.identified;
    }
    if (identified && who !== undefined && who !== ph.get_distinct_id()) reset(ph);
    if (who && who !== ph.get_distinct_id()) {
      ph.identify(who);
      identified = true;
    }
  }

  function save(ph: PostHog) {
    if (readConsent() !== "accepted") return;
    const id = ph.get_distinct_id();
    const sessionId = ph.get_session_id();
    if (UUID_RE.test(id) && UUID_RE.test(sessionId)) writeIdentity({ id, identified, sessionId });
  }

  function stop() {
    deleteIdentity();
    if (posthog) reset(posthog);
  }

  /** One step at a time and in order; analytics must never break the page. */
  function run(step: () => Promise<void>): Promise<void> {
    queue = queue.then(step).catch(() => {});
    return queue;
  }

  return {
    capture: (event, path, options) =>
      run(async () => {
        if (!allowed()) return;
        const ph = await start();
        if (!posthog) return;
        applyIdentity(ph);
        ph.capture(event, { $pathname: path }, options?.leavingPage ? { transport: "sendBeacon" } : undefined);
        save(ph);
      }),
    setUser: (next) =>
      run(async () => {
        who = next;
        if (!allowed()) return;
        if (posthog) {
          applyIdentity(posthog);
          save(posthog);
        } else if (next === null && readIdentity()?.identified) {
          deleteIdentity(); // signed out: the next visitor of this browser is someone new
        }
      }),
    consentChanged: () =>
      run(async () => {
        if (key && readConsent() === "declined") stop();
      }),
  };
}
