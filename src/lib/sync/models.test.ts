import { describe, expect, it } from "vitest";
import { userRecord } from "./chatStore";
import {
  agentKind,
  machineCatalog,
  claudeCatalog,
  codexCatalog,
  currentPermissionMode,
  listedCatalog,
  parseSelection,
  permissionModes,
  modelLabel,
  primeCatalog,
  resolvePick,
  selectionLabel,
  chipLabel,
  sendOptions,
  splitSelection,
  withEffort,
} from "./models";

describe("selection strings", () => {
  it("splits a terminal effort and keeps the context marker on the model", () => {
    expect(parseSelection("opus")).toEqual({ base: "opus" });
    expect(parseSelection("opus:high")).toEqual({ base: "opus", effort: "high" });
    expect(parseSelection("opus:high[1m]")).toEqual({ base: "opus[1m]", effort: "high" });
    expect(parseSelection("provider:model")).toEqual({ base: "provider:model" });
    expect(parseSelection("gpt-5.5:xhigh")).toEqual({ base: "gpt-5.5", effort: "xhigh" });
  });

  it("composes effort before the context marker", () => {
    expect(withEffort("opus", "high")).toBe("opus:high");
    expect(withEffort("opus[1m]", "max")).toBe("opus:max[1m]");
    expect(withEffort("opus:low", "high")).toBe("opus:high");
  });
});

describe("catalogs", () => {
  it("builds the Claude catalog: default first, ids, id:effort", () => {
    const c = claudeCatalog([
      { id: "default", name: "Default", efforts: [] },
      { id: "opus[1m]", name: "Opus (1M)", description: "Most capable", efforts: ["low", "high", "bogus", "high"] },
      { id: "haiku", name: "Haiku", efforts: [] },
      { name: "no id" },
      "junk",
    ]);
    expect(c.groups.map((g) => g.id)).toEqual(["default", "opus[1m]", "haiku"]);
    expect(c.groups[1]!.efforts).toEqual(["low", "high"]);
    expect(c.groups[1]!.description).toBe("Most capable");
    expect(selectionLabel(c, "opus:high[1m]")).toBe("Opus (1M) · High");
    expect(selectionLabel(c, "opus[1m]:xhigh")).toBe("Opus (1M) · Extra high");
    expect(selectionLabel(c, undefined)).toBe("Default");
    expect(selectionLabel(c, "claude-unknown")).toBe("claude-unknown");
  });

  it("keeps what the CLI's default resolves to as the Default hint", () => {
    const c = claudeCatalog([{ id: "default", name: "Default (recommended)", description: "Opus 5.5 · Best for everyday tasks", efforts: ["high"] }]);
    expect(c.groups[0]).toMatchObject({ id: "default", label: "Default", description: "Opus 5.5 · Best for everyday tasks" });
    // `default:<effort>` would pin a fixed model daemon-side.
    expect(c.groups[0]!.efforts).toEqual([]);
  });

  it("labels the chip with the model that answers when the selection does not say", () => {
    const c = claudeCatalog([{ id: "opus", name: "Opus", efforts: ["high"] }]);
    expect(chipLabel(c, "default", undefined)).toBe("Default");
    expect(chipLabel(c, "default", "claude-opus-5-5")).toBe("Opus 5.5");
    expect(chipLabel(c, "default", "<synthetic>")).toBe("Default");
    expect(chipLabel(c, "opus", "claude-opus-5-5")).toBe("Opus");
    // A stale guess recorded by an older daemon.
    expect(chipLabel(c, "claude-sonnet-5-5", "claude-opus-5-5")).toBe("Opus 5.5");
    expect(chipLabel(c, "claude-sonnet-5-5", undefined)).toBe("claude-sonnet-5-5");
  });

  it("falls back to the built-in Claude tiers", () => {
    expect(claudeCatalog(undefined).groups.map((g) => g.id)).toEqual(["default", "opus", "sonnet", "haiku", "fable"]);
  });

  it("builds the Codex catalog and drops hidden models", () => {
    const c = codexCatalog({
      success: true,
      error: "using cached catalog",
      models: [
        { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], default_reasoning_level: "high" },
        { slug: "mini", displayName: "Mini", supportedReasoningEfforts: ["medium"], defaultReasoningEffort: "medium" },
        { slug: "a", visibility: "hide" },
        { slug: "b", visibility: "none" },
        { slug: "c", hidden: true },
        { slug: "d", showInPicker: false },
      ],
    });
    expect(c?.groups.map((g) => g.id)).toEqual(["default", "gpt-5.5", "mini"]);
    expect(c?.groups[1]!.efforts).toEqual(["low", "high"]);
    expect(c?.groups[1]!.description).toBe("Default effort: High");
    expect(c?.groups[2]!.efforts).toEqual(["medium"]);
    expect(c?.notice).toBe("using cached catalog");
    expect(codexCatalog({ success: false, error: "codex missing" })).toBeNull();
  });

  it("builds Prime Agent, OpenCode and Antigravity catalogs", () => {
    const p = primeCatalog([{ id: "anthropic/opus", name: "Opus" }, { id: "anthropic/opus" }, { bad: 1 }], [{ id: "high", name: "High" }]);
    expect(p.groups.map((g) => g.id)).toEqual(["anthropic/opus"]);
    expect(p.efforts).toEqual([{ value: "high", label: "High" }]);
    expect(listedCatalog([{ id: "x/y" }]).groups[0]!.label).toBe("x/y");

    const agy = machineCatalog({
      success: true,
      error: "cached",
      models: [
        { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
        { id: "gemini-4-neon-high", name: "Duplicate" },
      ],
    });
    expect(agy?.groups.map((g) => g.id)).toEqual(["gemini-4-neon-high", "claude-opus-5-5-high"]);
    expect(agy?.groups[0]!.label).toBe("Gemini 4 Neon (High)");
    expect(agy?.notice).toBe("cached");
    expect(chipLabel(agy!, "default", "gemini-4-neon-high")).toBe("Gemini 4 Neon (High)");
    expect(machineCatalog({ success: false, error: "not signed in" })).toBeNull();
  });
});

describe("sending a switch", () => {
  const claude = claudeCatalog([
    { id: "default", name: "Default", efforts: ["high"] },
    { id: "opus", name: "Opus", efforts: ["max", "low", "high"] },
    { id: "haiku", name: "Haiku", efforts: [] },
  ]);
  const on = (activeModel: string) => ({ activeModel, permissionMode: "plan" });

  it("sends Perplexity model ids unchanged and only when listed", () => {
    const catalog = listedCatalog([{ id: "mode:high" }]);
    const current = { activeModel: "auto", permissionMode: "bypassPermissions" };
    expect(sendOptions("perplexity", catalog, { ...current, model: "mode:high" })).toEqual({ model: "mode:high", permissionMode: "bypassPermissions" });
    expect(sendOptions("perplexity", catalog, { ...current, model: "missing" }).model).toBeNull();
  });

  it("round-trips Persistent on Astra and drops it on models without support", () => {
    const model = "gpt-6.3-astra";
    const catalog = codexCatalog({
      success: true,
      models: [
        { slug: model, display_name: "GPT-6.3-Astra", supported_reasoning_levels: [{ effort: "persistent" }, { effort: "max" }, { effort: "ultra" }] },
        { slug: "gpt-6.2-sol", supportedReasoningEfforts: ["max", "ultra"] },
      ],
    })!;
    const selected = model + ":persistent";
    expect(catalog.groups[1]?.efforts).toEqual(["max", "ultra", "persistent"]);
    expect(selectionLabel(catalog, selected)).toBe("GPT-6.3-Astra · Persistent");
    expect(sendOptions("codex", catalog, { ...on("default"), model, effort: "persistent" }).model).toBe(selected);
    expect(resolvePick("codex", catalog, on(selected)).effort).toBe("persistent");
    expect(resolvePick("codex", catalog, { ...on(selected), model: "gpt-6.2-sol" })).toMatchObject({ effort: undefined, droppedEffort: "persistent" });
    expect(sendOptions("codex", catalog, { ...on(selected), model: "gpt-6.2-sol" }).model).toBe("gpt-6.2-sol");
    expect(splitSelection("claude", "provider:persistent")).toEqual({ base: "provider:persistent" });
  });

  it("sends nothing until something is picked; default as null", () => {
    expect(sendOptions("claude", claude, on("opus:high"))).toEqual({ model: null, permissionMode: "plan" });
    expect(sendOptions("claude", claude, { ...on("default"), model: "default" }).model).toBeNull();
    expect(sendOptions("codex", { groups: [] }, on("default"))).toEqual({ model: null, permissionMode: "plan" });
  });

  it("composes model and effort, keeping the effort across models that take it", () => {
    expect(sendOptions("claude", claude, { ...on("default"), model: "opus", effort: "max" }).model).toBe("opus:max");
    expect(sendOptions("claude", claude, { ...on("opus:high"), effort: "low" }).model).toBe("opus:low");
    expect(sendOptions("claude", claude, { ...on("opus:high"), effort: "" }).model).toBe("opus");
    expect(sendOptions("claude", claude, { ...on("opus:high"), effort: "high" }).model).toBeNull();
    expect(sendOptions("claude", claude, { ...on("sonnet"), model: "opus" }).model).toBe("opus");
    expect(sendOptions("claude", claude, { ...on("opus:high"), model: "haiku" }).model).toBe("haiku");
    expect(sendOptions("claude", claude, { ...on("opus:high[1m]"), effort: "max" }).model).toBe("opus:max[1m]");
    // Typed-in ids keep their effort; unknown ones get every step.
    expect(sendOptions("claude", claude, { ...on("opus"), model: "claude-x", effort: "xhigh" }).model).toBe("claude-x:xhigh");
    expect(resolvePick("claude", claude, { ...on("opus"), model: "claude-x" }).efforts.map((e) => e.value)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    // A picked effort the new model lacks is dropped, not sent.
    expect(sendOptions("claude", claude, { ...on("opus"), effort: "max", model: "haiku" }).model).toBe("haiku");
    // An unlisted active id (maybe a stale guess) offers no effort switch.
    expect(resolvePick("claude", claude, on("claude-sonnet-5-5")).efforts).toEqual([]);
    expect(sendOptions("codex", { groups: [] }, { ...on("gpt-5:high"), model: "gpt-6" }).model).toBe("gpt-6:high");
    // Default never takes an effort (happy-cli-go would pin a fixed model).
    expect(sendOptions("claude", claude, { ...on("default"), effort: "high" }).model).toBeNull();
  });

  it("resolves what the pickers show", () => {
    expect(resolvePick("claude", claude, on("opus:high"))).toEqual({ model: "opus", effort: "high", efforts: ["low", "high", "max"].map((e) => ({ value: e, label: e[0]!.toUpperCase() + e.slice(1) })) });
    expect(resolvePick("claude", claude, { ...on("opus:high"), model: "haiku" })).toMatchObject({ model: "haiku", effort: undefined, efforts: [] });
    expect(resolvePick("claude", claude, { ...on("opus:high"), effort: "" }).effort).toBeUndefined();
    const p = primeCatalog([{ id: "p:m" }], [{ id: "low" }, { id: "high" }]);
    expect(resolvePick("prime", p, { ...on("p:m"), activeEffort: "low" })).toMatchObject({ model: "p:m", effort: "low" });
  });

  it("sends OpenCode and Prime models only when listed, Prime effort separately", () => {
    const oc = listedCatalog([{ id: "a/b" }]);
    expect(sendOptions("opencode", oc, { ...on("default"), model: "a/b" }).model).toBe("a/b");
    expect(sendOptions("opencode", oc, { ...on("default"), model: "c/d" }).model).toBeNull();
    const agy = listedCatalog([{ id: "gemini-3-pro", name: "Gemini 3 Pro" }]);
    expect(sendOptions("agy", agy, { ...on("default"), model: "gemini-3-pro" }).model).toBe("gemini-3-pro");
    expect(sendOptions("agy", agy, { ...on("default"), model: "opus" }).model).toBeNull();
    const p = primeCatalog([{ id: "p:m" }], [{ id: "high" }]);
    expect(sendOptions("prime", p, { ...on("default"), model: "p:m", effort: "high" })).toEqual({ model: "p:m", reasoningEffort: "high", permissionMode: "plan" });
    expect(sendOptions("prime", p, { ...on("default"), effort: "ultra" }).reasoningEffort).toBeUndefined();
  });

  it("writes the full user message meta", () => {
    expect(userRecord("hi")).toEqual({ role: "user", content: { type: "text", text: "hi" }, meta: { sentFrom: "web" } });
    expect(userRecord("hi", { model: "opus:high", permissionMode: "acceptEdits" }).meta).toEqual({
      sentFrom: "web",
      permissionMode: "acceptEdits",
      model: "opus:high",
      fallbackModel: null,
    });
    expect(userRecord("hi", { model: "p", permissionMode: "default", reasoningEffort: "high" }).meta).toMatchObject({ reasoning_effort: "high" });
    expect(userRecord("see", undefined, [{ mime: "image/png", data: "AAAA" }]).content).toEqual([
      { type: "text", text: "see" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
  });
});

describe("permission modes", () => {
  it("keeps the per-agent catalogs and bypass as the default for every agent", () => {
    expect(agentKind("codex")).toBe("codex");
    expect(agentKind("prime-agent")).toBe("prime");
    expect(agentKind("agy")).toBe("agy");
    expect(agentKind(undefined)).toBe("claude");
    expect(permissionModes("codex").map((m) => m.value)).toEqual(["default", "read-only", "safe-yolo", "yolo"]);
    expect(permissionModes("perplexity").map((m) => m.value)).toEqual(["bypassPermissions"]);
    expect(permissionModes("claude").map((m) => m.value)).toEqual(["default", "acceptEdits", "plan", "bypassPermissions"]);
    expect(currentPermissionMode("codex", "yolo")).toBe("yolo");
    expect(currentPermissionMode("codex", "bypassPermissions")).toBe("yolo");
    expect(currentPermissionMode("claude", undefined)).toBe("bypassPermissions");
    expect(currentPermissionMode("codex", undefined)).toBe("yolo");
    expect(currentPermissionMode("opencode", undefined)).toBe("bypassPermissions");
  });
});

describe("modelLabel", () => {
  it("shortens Claude ids and leaves others alone", () => {
    expect(modelLabel("claude-opus-4-8")).toBe("Opus 4.8");
    expect(modelLabel("claude-opus-5-5[1m]")).toBe("Opus 5.5");
    expect(modelLabel("claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(modelLabel("claude-opus-4-20250514")).toBe("Opus 4");
    expect(modelLabel("claude-3-5-haiku-20241022")).toBe("Haiku 3.5");
    expect(modelLabel("gpt-5.1-codex")).toBe("gpt-5.1-codex");
  });
});
