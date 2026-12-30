/** Text contrast (WCAG AA, 4.5) calculated from the CSS variables, and the keyboard focus ring. */
import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

const root = path.join(__dirname, "../..");
const css = fs.readFileSync(path.join(root, "app/globals.css"), "utf8");

type Theme = Record<string, string>;
const themes = [...css.matchAll(/(\.t-(?:dark|system|light)) \{([^}]*--bg:[^}]*)\}/g)].map((m) => ({
  selector: m[1],
  vars: Object.fromEntries([...m[2].matchAll(/--([\w-]+): (#[0-9a-f]{6});/gi)].map((v) => [v[1], v[2]])) as Theme,
}));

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

/** Text on background, as used in the dashboard. --fg-3 and --green are too weak on --surface-3 in light: never pair them. */
const PAIRS: [string[], string[]][] = [
  [["fg", "fg-2"], ["bg", "surface", "surface-2", "surface-3", "surface-4"]],
  [["fg-3", "green"], ["bg", "surface", "surface-2"]],
  [["red", "orange", "blue"], ["bg", "surface", "surface-2", "surface-3"]],
  [["btn-fg"], ["btn-bg", "red", "green", "blue"]],
];

describe("contrast of the theme colors", () => {
  it("reads dark, system (dark), light and system (light)", () => {
    expect(themes.map((t) => t.selector)).toEqual([".t-dark", ".t-system", ".t-light", ".t-system"]);
    expect(contrast("#ffffff", "#000000")).toBeCloseTo(21);
  });

  it.each(themes.map((t, i) => [`${t.selector} (block ${i + 1})`, t.vars] as const))("%s: every pair is at least 4.5", (_name, vars) => {
    const weak = PAIRS.flatMap(([texts, backgrounds]) => texts.flatMap((text) => backgrounds.map((bg) => ({ text, bg }))))
      .map(({ text, bg }) => ({ pair: `--${text} on --${bg}`, ratio: contrast(vars[text], vars[bg]) }))
      .filter(({ ratio }) => !(ratio >= 4.5));
    expect(weak).toEqual([]);
  });

  it("placeholders use --fg-3, not Tailwind's half-transparent text color", () => {
    expect(css).toMatch(/\n::placeholder \{\s*color: var\(--fg-3\);\s*\}/);
  });
});

const files = ["app", "components"].flatMap((dir) =>
  (fs.readdirSync(path.join(root, dir), { recursive: true }) as string[])
    .filter((f) => f.endsWith(".tsx") && !f.includes("__tests__"))
    .map((f) => ({ file: path.join(dir, f), source: fs.readFileSync(path.join(root, dir, f), "utf8") })),
);
/** Innermost {...} blocks, so one style object each. */
const styles = files.flatMap(({ file, source }) => (source.match(/\{[^{}]*\}/g) ?? []).map((style) => ({ file, style })));

describe("colors and focus in the components", () => {
  it("text on a filled red button or badge uses --btn-fg", () => {
    const filled = styles.filter(({ style }) => /background: [^,\n]*var\(--red\)/.test(style) && /\bcolor: /.test(style));
    expect(filled.length).toBeGreaterThanOrEqual(7);
    expect(filled.filter(({ style }) => !/\bcolor: [^,\n]*"var\(--btn-fg\)"/.test(style))).toEqual([]);
  });

  it("no fixed white text", () => {
    const white = /"(white|#fff|#ffffff)"|\btext-white\b/i;
    expect(files.filter(({ source }) => white.test(source)).map(({ file }) => file)).toEqual([]);
  });

  it("--fg-3 and --green text is never put on --surface-3 or --surface-4", () => {
    const weak = styles.filter(({ style }) => /background: [^,\n]*var\(--surface-[34]\)/.test(style) && /\bcolor: [^,\n]*var\(--(fg-3|green)\)/.test(style));
    expect(weak).toEqual([]);
  });

  it("only a panel and a heading focused from code hide the focus ring", () => {
    const hidden = files.flatMap(({ file, source }) => (source.match(/outline: *["'](none|0)["']/g) ?? []).map(() => path.basename(file)));
    expect(hidden.sort()).toEqual(["BetaClient.tsx", "RequestDialog.tsx"]);
  });
});
