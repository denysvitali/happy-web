import { describe, expect, it } from "vitest";
import type { SessionItem } from "./account";
import { continuesOnLimitReset, limitResetLabel, pendingLimitReset } from "./limitResume";
import { deriveViews } from "./sessionList";

const NOW = new Date(2026, 5, 15, 12).getTime();
const MIN = 60_000;
const RESET = NOW + 60 * MIN;

const limited = (o: Partial<SessionItem> = {}): SessionItem => ({
  id: "s",
  active: true,
  activeAt: NOW,
  archived: false,
  createdAt: 0,
  updatedAt: NOW,
  lifecycle: "running",
  meta: { lastTurn: { text: "You've hit your limit", updatedAt: NOW - 10 * MIN, limitResetsAt: RESET } },
  metadataVersion: 1,
  agentState: {},
  agentStateVersion: 0,
  undecryptable: false,
  ...o,
});

describe("pendingLimitReset", () => {
  it("lasts until the reset", () => {
    expect(pendingLimitReset(limited(), NOW)).toBe(RESET);
    expect(pendingLimitReset(limited(), RESET)).toBeUndefined();
    expect(pendingLimitReset(limited({ meta: {} }), NOW)).toBeUndefined();
    expect(pendingLimitReset(limited({ archived: true }), NOW)).toBeUndefined();
  });
  it("ends when the session moves on, not with the limited turn's own last rows", () => {
    expect(pendingLimitReset(limited({ lastMessage: { seq: 2, at: NOW - 9 * MIN } }), NOW)).toBe(RESET);
    expect(pendingLimitReset(limited({ lastMessage: { seq: 2, at: NOW - 5 * MIN } }), NOW)).toBeUndefined();
    expect(pendingLimitReset(limited({ latestText: { seq: 2, at: NOW - 9 * MIN, text: "go on", mine: true } }), NOW)).toBeUndefined();
  });
});

it("a child follows the session at the top of its fleet", () => {
  expect(continuesOnLimitReset({})).toBe(false);
  expect(continuesOnLimitReset({ continueOnLimitReset: true })).toBe(true);
  expect(continuesOnLimitReset({}, { continueOnLimitReset: true })).toBe(true);
});

it("names the day unless it is today", () => {
  expect(limitResetLabel(RESET, NOW)).not.toMatch(/Jun|16/);
  expect(limitResetLabel(NOW + 24 * 60 * MIN, NOW)).toMatch(/16/);
});

describe("the list's status line", () => {
  const line = (s: SessionItem, status: "active" | "thinking" = "active", now = NOW) => deriveViews([s], () => status, new Map(), now)[0]!.statusLine;
  it("shows the limit while it lasts", () => {
    expect(line(limited())).toBe(limitResetLabel(RESET, NOW));
    expect(line(limited(), "active", RESET)).toBe("You've hit your limit");
    expect(line(limited(), "thinking")).toBe("You've hit your limit");
  });
  it("yields to what the user must act on", () => {
    expect(line(limited({ agentState: { requests: { r: { tool: "Bash", arguments: { command: "ls" } } } } }))).toBe("Needs OK: ls");
  });
});
