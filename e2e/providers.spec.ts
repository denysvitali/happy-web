import { expect, test } from "@playwright/test";
import { createMock, linkAndOpen, watchCsp } from "./mock";

type Doc = { profiles: Record<string, unknown>[]; customModelModes?: string[]; viewInline?: boolean };

test("providers: create, edit and delete a profile in the shared settings", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^Providers/ }).click();
  const list = page.getByRole("dialog", { name: "Providers" });
  await expect(list.getByText("Z.AI GLM (work)")).toBeVisible();

  // New, from a pasted export block.
  await list.getByRole("button", { name: "New profile" }).click();
  const editor = page.getByRole("dialog", { name: "New provider" });
  await editor.getByRole("button", { name: "Paste exports…" }).click();
  await editor.getByLabel("Paste exports").fill('export ANTHROPIC_BASE_URL=https://gw.example/anthropic\nexport ANTHROPIC_AUTH_TOKEN="sk-test"\nexport ANTHROPIC_MODEL=vendor/kimi-k3');
  await editor.getByRole("button", { name: "Import" }).click();
  await expect(editor.getByLabel("Name", { exact: true })).toHaveValue("kimi-k3");
  // The token is masked.
  await expect(editor.getByLabel("ANTHROPIC_AUTH_TOKEN value")).toHaveAttribute("type", "password");
  await editor.getByRole("button", { name: "Add model" }).click();
  await editor.getByLabel("Model 1", { exact: true }).fill("vendor/kimi-k3");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  await expect(list.getByText("kimi-k3")).toBeVisible();

  let doc = mock.settings.doc as Doc;
  const created = doc.profiles.find((p) => p.name === "kimi-k3")!;
  expect(created).toMatchObject({
    id: expect.stringMatching(/^custom_\d+$/),
    environmentVariables: [
      { name: "ANTHROPIC_BASE_URL", value: "https://gw.example/anthropic" },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-test" },
      { name: "ANTHROPIC_MODEL", value: "vendor/kimi-k3" },
    ],
    models: ["vendor/kimi-k3"],
    compatibility: { claude: true, codex: false, agy: false, pi: true },
    defaultModelMode: "vendor/kimi-k3",
    isBuiltIn: false,
    version: "1.0.0",
  });
  // Everything else in the blob survives.
  expect(doc.viewInline).toBe(true);
  expect(doc.profiles.some((p) => p.id === "zai-work")).toBe(true);

  // Customising a built-in stores it under its own id; Reset drops it again.
  await list.getByRole("button", { name: /^DeepSeek \(Chat\) api/ }).click();
  const custom = page.getByRole("dialog", { name: "Customize provider" });
  await custom.getByLabel("Description").fill("Mine");
  await custom.getByRole("button", { name: "Save" }).click();
  await expect(list.getByText(/^Customized/)).toBeVisible();
  doc = mock.settings.doc as Doc;
  expect(doc.profiles.find((p) => p.id === "deepseek")).toMatchObject({ isBuiltIn: true, description: "Mine", defaultModelMode: "deepseek-chat" });

  // Delete with Undo.
  await list.getByRole("button", { name: "kimi-k3 actions" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect(list.getByText("kimi-k3")).toHaveCount(0);
  expect((mock.settings.doc as Doc).profiles.some((p) => p.name === "kimi-k3")).toBe(false);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(list.getByText("kimi-k3")).toBeVisible();
  expect(violations).toEqual([]);
});

test("providers: a write that lost a race re-applies on the newer settings", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^Providers/ }).click();
  const list = page.getByRole("dialog", { name: "Providers" });
  await expect(list.getByText("Z.AI GLM (work)")).toBeVisible();
  // Another device saves meanwhile.
  mock.settings.doc = { ...mock.settings.doc, themeMode: "dark" };
  mock.settings.version++;
  await list.getByRole("button", { name: "Z.AI GLM (work) actions" }).click();
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(list.getByText("Z.AI GLM (work) (copy)")).toBeVisible();
  const doc = mock.settings.doc as Doc & { themeMode: string };
  expect(doc.themeMode).toBe("dark");
  expect(doc.profiles.map((p) => p.name)).toEqual(["Z.AI GLM (work)", "Z.AI GLM (work) (copy)"]);
});

test("custom model: typed id rides on the next message and is remembered", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1");
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByRole("option", { name: "Custom model…" }).click();
  const dialog = page.getByRole("dialog", { name: "Custom model" });
  await dialog.getByLabel("Model id").fill("claude-opus-5-5:high");
  await dialog.getByRole("button", { name: "Use model" }).click();
  await expect(page.getByRole("button", { name: "Model: claude-opus-5-5" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reasoning effort: High" })).toBeVisible();
  await expect.poll(() => (mock.settings.doc as Doc).customModelModes).toEqual(["claude-opus-5-5:high"]);

  await page.getByRole("textbox", { name: /message/i }).fill("hi");
  await page.keyboard.press("Enter");
  await expect.poll(() => mock.sent.length).toBe(1);
  expect(mock.sent[0]!.record).toMatchObject({ meta: { model: "claude-opus-5-5:high" } });

  // Offered again, checked, under "Custom".
  await page.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.getByRole("option", { name: "claude-opus-5-5:high" })).toBeVisible();
});

test("Codex refreshes the catalog and sends Astra with Persistent on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByRole("option", { name: "GPT-6.3-Astra" }).click();
  expect(mock.rpcCalls.find((call) => call.method.endsWith("get-codex-models"))?.params).toMatchObject({ refresh: false, directory: "/workspace/happy-web" });
  await page.getByRole("button", { name: /^Reasoning effort:/ }).click();
  const slider = page.getByRole("slider", { name: "Reasoning effort" });
  await expect(slider).toHaveAttribute("aria-valuetext", "Auto");
  await slider.press("ArrowRight");
  await expect(slider).toHaveAttribute("aria-valuetext", "Low");
  const thumb = (await slider.boundingBox())!;
  const y = thumb.y + thumb.height / 2;
  await page.mouse.move(thumb.x + thumb.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(374, y, { steps: 10 });
  await page.mouse.up();
  await expect(slider).toHaveAttribute("aria-valuetext", "Persistent");
  await expect(page.getByRole("button", { name: "Reasoning effort: Persistent" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("textbox", { name: /message/i }).fill("hi");
  await page.keyboard.press("Enter");
  await expect.poll(() => mock.sent.length).toBe(1);
  expect(mock.sent[0]!.record).toMatchObject({ meta: { model: "gpt-6.3-astra:persistent" } });
  await expect(page.getByText("Awaiting confirmation · GPT-6.3-Astra · Persistent")).toBeVisible();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(page.getByRole("button", { name: "Model: GPT-5.5", exact: true })).toBeVisible();
});

test("mobile model picker keeps drafts and exposes an incompatible effort before sending", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const mock = createMock();
  const session = mock.sessions.find((s) => s.id === "s2")!;
  session.metadata = mock.enc({ ...mock.dec(session.metadata) as object, model: "gpt-6.3-astra:persistent" });
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");

  const draft = page.getByRole("textbox", { name: /message/i });
  await draft.fill("keep this draft");
  const model = page.getByRole("button", { name: /^Model:/ });
  await model.click();
  await page.getByRole("option", { name: /^GPT-5.5 Persistent unavailable/ }).click();
  const slider = page.getByRole("slider", { name: "Reasoning effort" });
  await expect(slider).toHaveAttribute("aria-valuetext", "Auto");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByText("Persistent unavailable", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(model).toHaveAccessibleName("Model: GPT-6.3-Astra");
  await expect(page.getByRole("button", { name: "Reasoning effort: Persistent" })).toHaveText("Persistent");
  await expect(draft).toHaveValue("keep this draft");
  await page.getByRole("button", { name: "More session controls" }).click();
  await expect(page.getByRole("button", { name: /^Provider:/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Daybreak access:/ })).toBeVisible();
  expect(mock.sent).toHaveLength(0);
});

test("Codex loads the running Pod's models when the machine handler is offline", async ({ page }) => {
  const mock = createMock();
  await mock.install(page, {
    unregistered: ["get-codex-models"],
    rpc: {
      bash: () => ({ success: true, stdout: JSON.stringify([
        { slug: "pod-model", display_name: "Pod model", supported_reasoning_levels: [{ effort: "high" }] },
        { slug: "hidden-model", visibility: "hide" },
      ]) }),
    },
  });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.getByRole("option", { name: "Pod model" })).toBeVisible();
  await expect(page.getByText("hidden-model")).toHaveCount(0);
  expect(mock.rpcCalls.find((call) => call.method === "s2:bash")?.params)
    .toMatchObject({ command: expect.stringContaining("codex debug models") });
});

test("Codex model retries recover and a failed refresh keeps the last catalog", async ({ page }) => {
  const mock = createMock();
  let count = 0;
  await mock.install(page, { rpc: {
    "get-codex-models": () => ++count === 2 ? { success: true, models: [{ slug: "gpt-6.3-astra", display_name: "Astra" }] } : { success: false },
  } });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByRole("button", { name: "Retry loading models" }).click();
  const option = page.getByRole("option", { name: "Astra" });
  await expect(option).toBeVisible();
  await page.getByRole("button", { name: "Refresh models" }).click();
  await expect(page.getByText("Refresh failed. Showing saved models.")).toBeVisible();
  await expect(option).toBeVisible();
  expect(mock.rpcCalls.filter((call) => call.method.endsWith("get-codex-models")).map((call) => call.params))
    .toMatchObject([{ refresh: false }, { refresh: true }, { refresh: true }]);
});

test("providers: let a machine's agents use one, and keep its copy current", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  const calls = (name: string) => mock.rpcCalls.filter((c) => c.method === `m-k8s:${name}`).map((c) => c.params);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^happy-daemon \(k8s\)/ }).click();
  const sheet = page.getByRole("dialog", { name: "happy-daemon (k8s)" });
  const toggle = sheet.getByRole("switch", { name: "Z.AI GLM (work)" });
  await expect(toggle).not.toBeChecked();
  // The input itself is visually hidden; its label is the row's name.
  await sheet.getByText("Z.AI GLM (work)", { exact: true }).click();
  await expect(toggle).toBeChecked();
  expect(calls("session-provider-share")).toMatchObject([{ provider: { id: "zai-work", agents: { claude: { defaultModel: "glm-5.1" } } } }]);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^Providers/ }).click();
  await page.getByRole("dialog", { name: "Providers" }).getByText("Z.AI GLM (work)").click();
  const editor = page.getByRole("dialog", { name: "Edit provider" });
  await editor.getByRole("button", { name: "Add model" }).click();
  await editor.getByLabel("Model 4", { exact: true }).fill("deepseek/deepseek-flash");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => calls("session-provider-share").length).toBe(2);
  expect(JSON.stringify(calls("session-provider-share")[1])).toContain('"ANTHROPIC_MODEL":"deepseek/deepseek-flash"');
  expect(violations).toEqual([]);
});
