import { describe, expect, it } from "vitest";
import { authStatusLine, isFlowOver, parseAuthBegin, parseAuthStatus } from "./agentAuth";

describe("agent sign-ins", () => {
  it("parses status replies leniently", () => {
    expect(parseAuthStatus({ flowId: "", status: "authenticated", success: true, authenticated: true, error: "" })).toEqual({
      flowId: "",
      status: "authenticated",
      authenticated: true,
      error: "",
      email: "",
      planType: "",
    });
    expect(parseAuthStatus({ status: "unsupported", error: "needs Kubernetes" })).toMatchObject({ status: "unsupported", authenticated: false, error: "needs Kubernetes" });
    // Codex: plain JSON, account details, no `authenticated` on flow replies.
    expect(parseAuthStatus({ flowId: "f", status: "authenticated", email: "a@b.c", planType: "pro" })).toMatchObject({ authenticated: true, email: "a@b.c", planType: "pro" });
    expect(() => parseAuthStatus("nope")).toThrow(/unexpected reply/);
  });

  it("opens only each provider's own sign-in page", () => {
    const google = "https://accounts.google.com/o/oauth2/auth?client_id=x&state=s";
    expect(parseAuthBegin("agy", { flowId: "f", authorizationUrl: google, expiresAt: "1795650000", status: "waiting_for_response" })).toEqual({ flowId: "f", url: google });
    expect(() => parseAuthBegin("agy", { flowId: "f", authorizationUrl: "https://accounts.google.com.evil.test/x" })).toThrow(/not Google/);
    expect(() => parseAuthBegin("agy", { flowId: "f", authorizationUrl: "javascript:alert(1)" })).toThrow(/not Google/);
    expect(() => parseAuthBegin("agy", { flowId: "", authorizationUrl: google })).toThrow(/unexpected reply/);
    expect(parseAuthBegin("claude", { flowId: "f", authorizationUrl: "https://claude.com/cai/oauth/authorize?x=1" }).url).toMatch(/^https:\/\/claude\.com\//);
    expect(() => parseAuthBegin("claude", { flowId: "f", authorizationUrl: google })).toThrow(/not Claude/);
  });

  it("reads Codex's device code", () => {
    const reply = { flowId: "f", status: "waiting_for_user", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234", expiresAt: 1 };
    expect(parseAuthBegin("codex", reply)).toEqual({ flowId: "f", url: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" });
    expect(() => parseAuthBegin("codex", { ...reply, verificationUrl: "https://evil.test/device" })).toThrow(/not OpenAI/);
    expect(() => parseAuthBegin("codex", { ...reply, userCode: "" })).toThrow(/unexpected reply/);
  });

  it("reads the code Perplexity's page shows", () => {
    const url = "https://www.perplexity.ai/api/oauth2/authorize?state=s#cli_intent=device_access";
    const reply = { flowId: "f", status: "waiting_for_user", verificationUrl: url, userCode: "ABCD-1234", expiresAt: 1 };
    expect(parseAuthBegin("perplexity", reply)).toEqual({ flowId: "f", url, userCode: "ABCD-1234" });
    expect(() => parseAuthBegin("perplexity", { ...reply, verificationUrl: "https://perplexity.ai.evil.test/x" })).toThrow(/not Perplexity/);
  });

  it("describes the stored login, and hides it where sign-in is unsupported", () => {
    const s = (status: string, extra = {}) => ({ flowId: "", status, authenticated: status === "authenticated", error: "", email: "", planType: "", ...extra });
    expect(authStatusLine("agy", s("authenticated"))).toBe("Signed in · shared by every Antigravity session");
    expect(authStatusLine("codex", s("authenticated", { email: "a@b.c", planType: "pro" }))).toBe("Signed in · a@b.c · pro");
    expect(authStatusLine("claude", s("signed_out"))).toBe("Not signed in");
    expect(authStatusLine("codex", s("invalid"))).toMatch(/sign in again/);
    expect(authStatusLine("agy", s("unsupported"))).toBeNull();
    expect(isFlowOver(s("completing"))).toBe(false);
    expect(isFlowOver(s("waiting_for_user"))).toBe(false);
    expect(isFlowOver(s("expired"))).toBe(true);
  });
});
