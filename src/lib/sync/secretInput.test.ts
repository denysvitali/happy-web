import { describe, expect, it } from "vitest";
import { parseSecretResponse, secretRequestOf } from "./secretInput";

const input = (extra: object = {}) => ({
  command: "wanderlog login --stdin",
  cwd: "/w",
  tty: false,
  reason: "Log in",
  method: "secret-input-respond",
  fields: [{ name: "email", label: "Email", visible: true }, { name: "password", label: "" }],
  ...extra,
});

describe("secretRequestOf", () => {
  it("reads a request; fields are masked unless marked visible", () => {
    expect(secretRequestOf(input())).toEqual({
      command: "wanderlog login --stdin",
      cwd: "/w",
      tty: false,
      reason: "Log in",
      fields: [{ name: "email", label: "Email", visible: true }, { name: "password", label: "password", visible: false }],
    });
  });

  it("refuses what it cannot show or answer in full", () => {
    for (const bad of [undefined, input({ method: "bash" }), input({ command: " " }), input({ fields: [] }), input({ fields: [{ name: "a" }, {}] })]) {
      expect(secretRequestOf(bad)).toBeUndefined();
    }
  });
});

describe("parseSecretResponse", () => {
  it("reports whether the agent is waiting, and surfaces refusals", () => {
    expect(parseSecretResponse({ success: true, waiting: true })).toEqual({ waiting: true });
    expect(parseSecretResponse({ success: true })).toEqual({ waiting: false });
    expect(() => parseSecretResponse({ success: false, error: "Fill in every field" })).toThrow("Fill in every field");
    expect(() => parseSecretResponse(null)).toThrow();
  });
});
