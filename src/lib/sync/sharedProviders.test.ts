import { describe, expect, it, vi } from "vitest";
import type { Account } from "./account";
import { decodeProfile, EMPTY_SETTINGS } from "./profiles";
import { parseSharedProviders, providerCopy, refreshCopies } from "./sharedProviders";

const proxy = (over: Record<string, unknown> = {}) =>
  decodeProfile({
    id: "p1",
    name: "llm-proxy",
    environmentVariables: [
      { name: "ANTHROPIC_BASE_URL", value: "https://proxy.example" },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "sk" },
    ],
    defaultModelMode: "glm-5",
    models: ["deepseek/deepseek-flash@128000", "glm-5", "claude-opus-4-6"],
    compatibility: { claude: true, codex: false },
    ...over,
  })!;

describe("providerCopy", () => {
  it("binds the env of every model the provider can serve", async () => {
    const claude = (await providerCopy(proxy()))!.agents.claude!;
    expect(claude.defaultModel).toBe("glm-5");
    // A Claude model on a gateway is refused by the daemon, so it is not offered.
    expect(claude.models.map((m) => m.id)).toEqual(["glm-5", "deepseek/deepseek-flash"]);
    expect(claude.models[1]!.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://proxy.example",
      ANTHROPIC_AUTH_TOKEN: "sk",
      ANTHROPIC_MODEL: "deepseek/deepseek-flash",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek/deepseek-flash",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000",
    });
  });

  it("covers only the agents the profile supports", async () => {
    expect(Object.keys((await providerCopy(proxy({ compatibility: { claude: true, codex: true } })))!.agents)).toEqual(["claude", "codex"]);
    expect(await providerCopy(proxy({ compatibility: { claude: false, codex: false } }))).toBeNull();
  });

  it("falls back to the provider's own default model", async () => {
    const c = await providerCopy(proxy({ defaultModelMode: "default", models: [] }));
    expect(c!.agents.claude).toMatchObject({ defaultModel: "default", models: [{ id: "default" }] });
  });

  it("changes its revision with the profile", async () => {
    const a = await providerCopy(proxy());
    expect((await providerCopy(proxy()))!.revision).toBe(a!.revision);
    expect((await providerCopy(proxy({ name: "other" })))!.revision).not.toBe(a!.revision);
  });
});

describe("refreshCopies", () => {
  const account = (held: Record<string, string>) => {
    const share = vi.fn(async () => {});
    const unshare = vi.fn(async () => {});
    const a = {
      sharedProviders: async (m: string) => {
        if (m === "old-daemon") throw new Error("method_unsupported");
        return { supported: true, providers: m in held ? [{ id: "p1", name: "llm-proxy", revision: held[m]! }] : [] };
      },
      shareProvider: share,
      unshareProvider: unshare,
    };
    return { a: a as unknown as Account, share, unshare };
  };

  it("updates only stale copies and never shares a profile anew", async () => {
    const copy = (await providerCopy(proxy()))!;
    const { a, share, unshare } = account({ stale: "x", current: copy.revision });
    await refreshCopies(a, ["stale", "current", "without", "old-daemon"], { ...EMPTY_SETTINGS, profiles: [proxy()] }, "p1");
    expect(share.mock.calls).toEqual([["stale", copy]]);
    expect(unshare).not.toHaveBeenCalled();
  });

  it("drops the copies of a deleted profile", async () => {
    const { a, unshare } = account({ m: "x" });
    await refreshCopies(a, ["m", "without"], EMPTY_SETTINGS, "p1");
    expect(unshare.mock.calls).toEqual([["m", "p1"]]);
  });
});

it("parseSharedProviders reports the daemon's error", () => {
  expect(() => parseSharedProviders({ success: false, error: "too big" })).toThrow("too big");
  expect(parseSharedProviders({ success: true, supported: false, providers: [] })).toEqual({ supported: false, providers: [] });
});
