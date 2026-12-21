import { describe, it, expect, vi } from "vitest";
import { resolveCspHeaderName } from "../cspConfig";

const REPORT_ONLY = "Content-Security-Policy-Report-Only";
const ENFORCE = "Content-Security-Policy";

describe("resolveCspHeaderName", () => {
  it('undefined → report-only (default)', () => {
    expect(resolveCspHeaderName(undefined)).toBe(REPORT_ONLY);
  });

  it('"report" → report-only', () => {
    expect(resolveCspHeaderName("report")).toBe(REPORT_ONLY);
  });

  it('"enforce" → enforce', () => {
    expect(resolveCspHeaderName("enforce")).toBe(ENFORCE);
  });

  it('unknown value → report-only + build warning', () => {
    const warn = vi.fn();
    const result = resolveCspHeaderName("strict", warn);
    expect(result).toBe(REPORT_ONLY);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain("CSP_MODE");
    expect(warn.mock.calls[0][0]).toContain("strict");
  });

  it('empty string → report-only (treated as unset)', () => {
    expect(resolveCspHeaderName("")).toBe(REPORT_ONLY);
  });
});
