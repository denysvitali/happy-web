import { describe, expect, it } from "vitest";
import { clampView, FIT, MAX_SCALE, zoomAt } from "./zoom";

describe("lightbox zoom", () => {
  it("keeps the point under the cursor still", () => {
    const v = zoomAt(FIT, 2, 50, -20, 400, 300);
    expect(v).toEqual({ s: 2, x: -50, y: 20 });
    // Image point under (50, -20): (p - x) / s is unchanged.
    expect((50 - v.x) / v.s).toBe(50);
  });

  it("clamps scale and keeps the image covering its box", () => {
    expect(zoomAt(FIT, 0.5, 10, 10, 400, 300).s).toBe(1);
    expect(zoomAt(FIT, 100, 0, 0, 400, 300).s).toBe(MAX_SCALE);
    expect(clampView({ s: 2, x: 999, y: -999 }, 400, 300)).toEqual({ s: 2, x: 200, y: -150 });
  });

  it("zooming back out to fit recentres", () => {
    const z = zoomAt(FIT, 3, 180, 120, 400, 300);
    const v = zoomAt(z, 1, -100, 40, 400, 300);
    expect([v.s, Math.abs(v.x), Math.abs(v.y)]).toEqual([1, 0, 0]);
  });
});
