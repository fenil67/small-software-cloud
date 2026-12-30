import "@testing-library/jest-dom/vitest";
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

import HomePage from "@/app/page";
import PrivacyPage from "@/app/privacy/page";
import SecurityPage from "@/app/security/page";
import TermsPage from "@/app/terms/page";

it("both main buttons lead to the beta request form", () => {
  render(<HomePage />);
  const links = screen.getAllByRole("link", { name: "Request beta access" });
  expect(links).toHaveLength(2);
  for (const l of links) expect(l.getAttribute("href")).toMatch(/^https?:\/\/[^/]+\/request-access$/);
  expect(screen.queryByText(/get started/i)).toBeNull();
});

it("privacy and terms cover the beta and share one date", () => {
  const { container: privacy } = render(<PrivacyPage />);
  const { container: terms } = render(<TermsPage />);
  expect(privacy).toHaveTextContent("Beta access requests");
  expect(privacy).toHaveTextContent("We call or text you only if you agreed to it on the form.");
  expect(terms).toHaveTextContent("at least 18 years old");
  expect(terms).toHaveTextContent("The service is a private beta");
  expect(terms).toHaveTextContent("The beta is free.");
  for (const page of [privacy, terms]) expect(page).toHaveTextContent(/not offered to people living in the European Union/);
  for (const page of [privacy, terms]) expect(page).toHaveTextContent("Beta access is offered only to people living in the United States or India.");
  // policy_version in the API is this date; the API suite compares them.
  for (const page of [privacy, terms]) expect(page).toHaveTextContent("Last updated: December 29, 2026");
});

it("the legal pages make none of the claims that were false", () => {
  const { container: all } = render(<><PrivacyPage /><TermsPage /><SecurityPage /></>);
  for (const gone of [/draft/i, /legal review/i, /billing receipts/i, /subscribe/i, /supervisory authority/i, /HTTPS only/i, /workspace membership/i, /two business days/i, /\b(Inc|LLC|GDPR|SOC 2)\b/]) {
    expect(all).not.toHaveTextContent(gone);
  }
  for (const name of ["Sentry", "Cloudflare", "Discord", "__ssc_session", "5432, 6543, 3306, 27017 and 6379", "Report abuse"]) expect(all).toHaveTextContent(name);
  const mails = [...all.querySelectorAll("a[href^=mailto]")].map((a) => a.getAttribute("href"));
  expect([...new Set(mails)].sort()).toEqual(["hello", "privacy", "security", "support"].map((m) => `mailto:${m}@utir.dev`));
});
