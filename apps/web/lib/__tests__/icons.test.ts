/** The browser icons are our own logo, not the starter kit's. */
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { expect, it } from "vitest";

const app = path.join(__dirname, "../..");
const read = (file: string) => fs.readFileSync(path.join(app, file));

it("favicon.ico is not the Vercel one and has 16, 32 and 48 pixel images", () => {
  const ico = read("app/favicon.ico");
  expect(createHash("sha256").update(ico).digest("hex")).not.toBe("2b8ad2d33455a8f736fc3a8ebf8f0bdea8848ad4c0db48a2833bd0f9cd775932");
  expect(Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + 16 * i])).toEqual([16, 32, 48]);
});

it("icon.svg is the symbol from the brand file, with the brand's colors for dark themes", () => {
  const symbol = (theme: string) => read(`public/brand/utir-horizontal-color-on-${theme}.svg`).toString().match(/<g id="symbol">.*?<\/g>/)![0];
  const icon = read("app/icon.svg").toString();
  expect(icon).toContain(symbol("light"));
  const dark = icon.slice(icon.indexOf("prefers-color-scheme: dark"), icon.indexOf("</style>"));
  for (const [, color] of symbol("dark").matchAll(/fill="(#\w+)"/g)) expect(dark).toContain(color);
});

it("apple-icon.png is 180x180 without transparency", () => {
  const png = read("app/apple-icon.png");
  expect([png.readUInt32BE(16), png.readUInt32BE(20), png[25]]).toEqual([180, 180, 2]); // color type 2: no alpha
});
