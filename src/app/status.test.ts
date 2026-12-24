import { expect, it } from "vitest";
import type { SessionItem } from "@/lib/sync/account";
import { isHalted, statusOf, THINKING_TTL_MS } from "./status";

it("a session between turns is not done while its background tasks run", () => {
  const now = 1_000_000_000;
  const s = { id: "s", active: true, activeAt: now, archived: false } as SessionItem;
  const at = (thinking: boolean, background: number, activeAt = now) => new Map([["s", { thinking, background, activeAt }]]);
  expect(statusOf(s, at(false, 5), now)).toBe("background");
  expect(statusOf(s, at(true, 5), now)).toBe("thinking");
  expect(statusOf(s, at(false, 0), now)).toBe("active");
  expect(statusOf(s, at(false, 5, now - THINKING_TTL_MS), now)).toBe("active");
  expect(statusOf({ ...s, archived: true }, at(false, 5), now)).toBe("archived");
  // The turn itself is over: its open foreground calls are closed.
  expect(isHalted(s, at(false, 5), now)).toBe(true);
  expect(isHalted(s, at(true, 5), now)).toBe(false);
});
