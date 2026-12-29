import "@testing-library/jest-dom/vitest";
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

import HomePage from "@/app/page";
import PrivacyPage from "@/app/privacy/page";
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
  // policy_version in the API is this date; the API suite compares them.
  for (const page of [privacy, terms]) expect(page).toHaveTextContent("Last updated: December 28, 2026");
});
