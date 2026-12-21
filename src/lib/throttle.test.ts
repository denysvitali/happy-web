import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Throttle } from "./throttle";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("runs a lone call at once and a storm once per window", () => {
  const run = vi.fn();
  const t = new Throttle(200, run);
  t.soon();
  expect(run).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 100; i++) t.soon();
  expect(run).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(200);
  expect(run).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1000);
  expect(run).toHaveBeenCalledTimes(2);
  t.soon();
  expect(run).toHaveBeenCalledTimes(3);
});

it("flush runs a waiting call now, and only then", () => {
  const run = vi.fn();
  const t = new Throttle(200, run);
  t.flush();
  expect(run).not.toHaveBeenCalled();
  t.soon();
  t.soon();
  t.flush();
  expect(run).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1000);
  expect(run).toHaveBeenCalledTimes(2);
});
