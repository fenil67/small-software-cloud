/** The story has a start, six steps and an end. Kept apart from the 3D scene, so the page can load without it. */
export const LAST = 7;
export const PEOPLE = ["Maya", "Sam", "Lee"] as const;

export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
export const mix = (a: number, b: number, k: number) => a + (b - a) * k;
export const ease = (x: number) => x * x * x * (x * (6 * x - 15) + 10);

/** How visible the text of step `i` is when the page is scrolled to `p`. It stands still first, then makes room for the next. */
export const textOpacity = (p: number, i: number) => clamp(1 - (Math.abs(p - i) - 0.3) / 0.14);

export type Key = readonly [at: number, ...values: number[]];

/** The values at scroll position `p` on a line of keys, with a soft start and stop between two keys. */
export function track(p: number, keys: readonly Key[]): number[] {
  const next = keys.findIndex(([at]) => p <= at);
  if (next === 0) return keys[0].slice(1);
  if (next === -1) return keys[keys.length - 1].slice(1);
  const [from, ...a] = keys[next - 1];
  const [to, ...b] = keys[next];
  const k = ease((p - from) / (to - from));
  return a.map((v, i) => mix(v, b[i], k));
}
