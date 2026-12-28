import "@testing-library/jest-dom/vitest";
import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { fakePosthog, type Sent } from "@ssc/analytics/test/fakePosthog";

vi.mock("next/navigation", () => ({ usePathname: () => "/docs/" }));

let requests: Sent[];
let settle: () => Promise<void>;

async function renderSite(key: string) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", key);
  const { default: CookieConsent, SignUpLink } = await import("@/components/CookieConsent");
  const { default: Footer } = await import("@/components/Footer");
  render(<><SignUpLink href="#sign-up" className="">Get started</SignUpLink><Footer /><CookieConsent /></>);
}
const banner = () => screen.queryByRole("region", { name: "Cookie settings" });

beforeEach(() => {
  ({ sent: requests, settle } = fakePosthog());
  for (const n of ["utir-consent", "utir-analytics"]) document.cookie = `${n}=; Domain=.utir.dev; Path=/; Max-Age=0`;
});

describe("cookie consent", () => {
  it("without a key: no banner, no footer link, no request", async () => {
    await renderSite("");
    fireEvent.click(screen.getByText("Get started"));
    await settle();
    expect(banner()).toBeNull();
    expect(screen.queryByText("Cookie settings")).toBeNull();
    expect(requests).toEqual([]);
  });

  it("nothing is sent or stored before a choice", async () => {
    await renderSite("phc_test");
    expect(banner()).toBeInTheDocument();
    fireEvent.click(screen.getByText("Get started"));
    await settle();
    expect(requests).toEqual([]);
    expect(document.cookie).toBe("");
  });

  it("Accept and Decline look the same and are plain buttons", async () => {
    await renderSite("phc_test");
    const [decline, accept] = ["Decline", "Accept"].map((name) => screen.getByRole("button", { name }));
    expect(decline.className).toBe(accept.className);
    expect([decline.tagName, accept.tagName]).toEqual(["BUTTON", "BUTTON"]);
  });

  it("Accept: sends the page path and sign-up clicks", async () => {
    await renderSite("phc_test");
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(banner()).toBeNull();
    window.history.replaceState(null, "", "/docs/?email=ann%40example.com");
    fireEvent.click(screen.getByText("Get started"));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests.map((r) => [r.event, r.properties.$pathname])).toEqual([["$pageview", "/docs"], ["signup_link_clicked", "/docs"]]);
    expect(JSON.stringify(requests)).not.toContain("ann");
  });

  it("Decline is remembered and sends nothing", async () => {
    await renderSite("phc_test");
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await settle();
    expect(banner()).toBeNull();
    expect(document.cookie).toBe("utir-consent=declined");
    expect(requests).toEqual([]);
  });

  it("the footer link reopens the banner with focus; Decline then deletes the analytics cookie", async () => {
    await renderSite("phc_test");
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(document.cookie).toContain("utir-analytics="));
    const link = screen.getByRole("button", { name: "Cookie settings" });
    link.focus();
    fireEvent.click(link);
    expect(banner()).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(document.cookie).toBe("utir-consent=declined"));
    expect(link).toHaveFocus();
    const before = requests.length;
    fireEvent.click(screen.getByText("Get started"));
    await settle();
    expect(requests).toHaveLength(before);
  });

  it("the path list matches the pages of the site", async () => {
    const { SITE_PATHS } = await import("@/lib/analytics");
    const app = path.join(__dirname, "../app");
    const pages = fs.readdirSync(app, { recursive: true }).map(String).filter((f) => path.basename(f) === "page.tsx");
    expect(pages.map((f) => `/${path.dirname(f)}`.replace(/^\/\.$/, "/")).sort()).toEqual([...SITE_PATHS].sort());
  });
});
