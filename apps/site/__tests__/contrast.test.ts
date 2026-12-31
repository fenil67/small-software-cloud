/** Text contrast (WCAG AA, 4.5) calculated from the CSS variables, dark and light. */
import fs from "fs";
import path from "path";
import { expect, it } from "vitest";

const css = fs.readFileSync(path.join(__dirname, "../app/globals.css"), "utf8");
const themes = [...css.matchAll(/:root \{([^}]*)\}/g)].map(
  (m) => Object.fromEntries([...m[1].matchAll(/--([\w-]+): (#[0-9a-f]{6});/gi)].map((v) => [v[1], v[2]])) as Record<string, string>,
);

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

it.each([["dark", 0], ["light", 1]] as const)("%s: every text color is at least 4.5 on every background", (_name, i) => {
  expect(themes).toHaveLength(2);
  const vars = themes[i];
  const weak = ["fg", "fg-2", "fg-3", "green"]
    .flatMap((text) => ["bg", "surface", "surface-2"].map((bg) => [text, bg]))
    .concat([["accent-fg", "accent"]])
    .map(([text, bg]) => ({ pair: `--${text} on --${bg}`, ratio: contrast(vars[text], vars[bg]) }))
    .filter(({ ratio }) => !(ratio >= 4.5));
  expect(weak).toEqual([]);
});

it("the home page is always dark, with the values of the dark theme", () => {
  const vars = (selector: string) => css.slice(css.indexOf(`${selector} {`)).match(/\{([^}]*)\}/)![1].replace(/\s+/g, " ").trim();
  expect(vars(":root:has(.always-dark)")).toBe(vars(":root"));
});
