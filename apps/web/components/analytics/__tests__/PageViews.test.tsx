import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

const { state, calls } = vi.hoisted(() => ({
  state: { pathname: "/apps", isLoaded: true, isSignedIn: true },
  calls: [] as unknown[][],
}));
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname }));
vi.mock("@clerk/nextjs", () => ({ useAuth: () => ({ isLoaded: state.isLoaded, isSignedIn: state.isSignedIn }) }));
vi.mock("@ssc/analytics", () => ({
  createAnalytics: () => ({
    setUser: async (who: unknown) => { calls.push(["user", who]); },
    capture: async (...a: unknown[]) => { calls.push(a); },
  }),
}));

import { PageViews } from "../PageViews";
import { ROUTES, routePattern } from "../../../lib/analytics";

const ID = "0b6f0c52-7a70-4a3c-9f0f-2f9f3c1d2e4f";
beforeEach(() => { calls.length = 0; Object.assign(state, { pathname: "/apps", isLoaded: true, isSignedIn: true }); });

describe("PageViews", () => {
  it("sets the user before the page view and sends the route pattern, never the id", () => {
    state.pathname = `/apps/${ID}`;
    render(<PageViews userId="user-1" />);
    expect(calls).toEqual([["user", "user-1"], ["$pageview", "/apps/[id]"]]);
  });

  it("sends one view per page, not per render", () => {
    const { rerender } = render(<PageViews userId="user-1" />);
    rerender(<PageViews userId="user-1" />);
    state.pathname = "/keys";
    rerender(<PageViews userId="user-1" />);
    expect(calls.filter((c) => c[0] === "$pageview")).toEqual([["$pageview", "/apps"], ["$pageview", "/keys"]]);
  });

  it("resets on sign-out", () => {
    const { rerender } = render(<PageViews userId="user-1" />);
    state.isSignedIn = false;
    rerender(<PageViews userId="user-1" />);
    expect(calls.at(-1)).toEqual(["user", null]);
  });

  it("an unknown user id is not a sign-out, and nothing happens before Clerk has loaded", () => {
    state.isLoaded = false;
    const { rerender } = render(<PageViews />);
    expect(calls).toEqual([]);
    state.isLoaded = true;
    rerender(<PageViews />);
    expect(calls[0]).toEqual(["user", undefined]);
  });
});

describe("routePattern", () => {
  it("knows every page of the app", () => {
    const app = path.join(__dirname, "../../../app");
    const redirects = ["/", "/dashboard"]; // these pages only redirect
    const pages = fs.readdirSync(app, { recursive: true }).map(String).filter((f) => path.basename(f) === "page.tsx")
      .map((f) => `/${path.dirname(f).split(path.sep).filter((s) => !/^(\(.*\)|\.)$/.test(s)).join("/")}`);
    expect([...new Set(pages)].filter((p) => !redirects.includes(p)).sort()).toEqual([...ROUTES].sort());
  });

  it("returns nothing for a path it does not know", () => {
    for (const p of ["/", "/apps/a/b", "/reset/ann@example.com", "/keys/secret"]) expect(routePattern(p)).toBeNull();
  });
});
