import "@testing-library/jest-dom/vitest";
import fs from "fs";
import path from "path";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

import HomePage from "@/app/page";
import { LAST, textOpacity, track } from "@/components/home/steps";

const site = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(site, file), "utf8");
const css = read("components/home/home.css");

it("the whole story is text on the page, in order, without 3D", () => {
  render(<HomePage />);
  const story = screen.getByRole("region", { name: "How Utir works" });
  expect(within(story).getAllByRole("heading").map((h) => h.textContent)).toEqual([
    "You built the app. You pick who gets\u00a0in.",
    "It starts with an app you made.",
    "Ask your AI to put it online.",
    "Write your guest list.",
    "Lee isn’t on the list.",
    "Maya is.",
    "Change the list any time.",
  ]);
  expect(story.querySelector("canvas")).toHaveAttribute("aria-hidden", "true");
  expect(story).toHaveAttribute("data-mode", "loading");
});

it("the guest list can be changed", () => {
  render(<HomePage />);
  const row = (name: string) => screen.getByRole("button", { name: new RegExp(`(Add|Remove) ${name}`) }).closest("li")!;
  expect(row("Maya")).toHaveTextContent("On the list");
  expect(row("Lee")).toHaveTextContent("Gets the sign-in page");
  fireEvent.click(screen.getByRole("button", { name: "Remove Maya" }));
  fireEvent.click(screen.getByRole("button", { name: "Add Lee" }));
  expect(row("Maya")).toHaveTextContent("Gets the sign-in page");
  expect(row("Lee")).toHaveTextContent("On the list");
});

it("the page promises nothing we do not have", () => {
  const { container } = render(<HomePage />);
  for (const claim of [/[$€₹]\s?\d/, /uptime/i, /custom domain/i, /activity log/i, /trusted by/i, /\bcustomers\b/i, /\b(Inc|LLC|SOC 2|GDPR)\b/, /instantly/i]) {
    expect(container).not.toHaveTextContent(claim);
  }
});

it("every picture in the styles exists, one wide and one tall for each step", () => {
  const files = new Set([...css.matchAll(/url\("(\/home\/[^"]+)"\)/g)].map((m) => m[1]));
  for (const file of files) expect(fs.existsSync(path.join(site, "public", file)), file).toBe(true);
  for (let i = 0; i <= LAST; i++) for (const size of ["", "-tall"]) expect(files).toContain(`/home/door-${i}${size}.webp`);
});

it("the script and the styles agree on when the scene moves", () => {
  const query = read("components/home/DoorStory.tsx").match(/const PINNED = "([^"]+)"/)![1];
  expect(css).toContain(`@media ${query} {`);
});

it("track: holds before the first and after the last key, and hits every key", () => {
  const keys = [[1, 0, 10], [2, 4, 20], [4, 2, 20]] as const;
  expect(track(0, keys)).toEqual([0, 10]);
  expect(track(2, keys)).toEqual([4, 20]);
  expect(track(1.5, keys)).toEqual([2, 15]);
  expect(track(9, keys)).toEqual([2, 20]);
});

it("only one text of the story is readable at a time", () => {
  for (let p = 0; p <= LAST; p += 0.05) {
    const seen = Array.from({ length: LAST + 1 }, (_, i) => textOpacity(p, i)).filter((o) => o > 0);
    expect(seen.length).toBeLessThanOrEqual(1);
  }
  expect(textOpacity(3, 3)).toBe(1);
});
