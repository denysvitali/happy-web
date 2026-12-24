import { expect, test } from "@playwright/test";
import { createMock, linkAndOpen, watchCsp } from "./mock";

test("Antigravity session shows plan quota and context meter without unknown rows", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  const now = Date.now();
  mock.sessions.unshift({
    id: "s-agy-usage",
    seq: 1,
    metadata: mock.enc({
      path: "/workspace/happy-web",
      host: "happy-daemon",
      machineId: "m-k8s",
      flavor: "agy",
      model: "gemini-4-neon-high",
      runtimeType: "kubernetes",
      repoUrl: "https://github.com/acme/happy-web",
      summary: { text: "Antigravity usage session" },
    }),
    metadataVersion: 1,
    agentState: null,
    agentStateVersion: 0,
    dataEncryptionKey: null,
    active: true,
    archived: false,
    lifecycleStateCleartext: "running",
    activeAt: now,
    createdAt: now - 60_000,
    updatedAt: now,
    lastSeq: 3,
  });
  mock.messages["s-agy-usage"] = [
    { id: "u1", seq: 1, localId: null, createdAt: now - 30_000, content: JSON.stringify({ t: "encrypted", c: mock.enc({ role: "user", content: { type: "text", text: "Check usage" } }) }) },
    { id: "u2", seq: 2, localId: null, createdAt: now - 20_000, content: JSON.stringify({ t: "encrypted", c: mock.enc({ role: "agent", content: { type: "acp", data: { type: "usage", usage: { context_size: 140_000, context_window: 1_000_000, model: "gemini-4-neon-high" } } } }) }) },
    { id: "u3", seq: 3, localId: null, createdAt: now - 10_000, content: JSON.stringify({ t: "encrypted", c: mock.enc({ role: "agent", content: { type: "acp", data: { type: "message", message: "Usage looks healthy." } } }) }) },
  ];

  await mock.install(page);
  await linkAndOpen(page, mock);

  await page.getByText("Antigravity usage session").first().click();
  await expect(page.getByRole("region", { name: "Conversation" }).getByText("Usage looks healthy.")).toBeVisible();
  // ACP usage record must not render an unknown block.
  await expect(page.getByText(/unknown/i)).toHaveCount(0);

  // Context meter reflects the ACP usage_update record (140k / 1M = 14%).
  const ctxBtn = page.getByRole("button", { name: /^Context 14% used/ });
  await expect(ctxBtn).toBeVisible();

  // Plan quota meter comes from get-agy-usage RPC (5-Hour Gemini 33% used leads over 26%, 8%, and 22%).
  const usageBtn = page.getByRole("button", { name: /Antigravity 5-Hour Gemini usage 33%/ });
  await expect(usageBtn).toBeVisible();
  await usageBtn.click();
  await expect(page.getByText("Antigravity plan usage")).toBeVisible();
  await expect(page.getByText("5-Hour Gemini")).toBeVisible();
  await expect(page.getByText("Weekly Gemini")).toBeVisible();
  await expect(page.getByText("5-Hour Claude & GPT")).toBeVisible();
  await expect(page.getByText("Weekly Claude & GPT")).toBeVisible();
  await expect(page.getByText("Google AI Pro", { exact: true })).toBeVisible();
  expect(violations).toEqual([]);
});

test("Usage sheet shows Claude Code, Codex, and Antigravity plan limits plus server token/cost usage", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);

  await page.getByRole("button", { name: "Account and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.getByRole("button", { name: /^Usage/ }).click();

  const dialog = page.getByRole("dialog", { name: "Usage", exact: true });
  await expect(dialog).toBeVisible();

  // All three providers' plan limits render in one place.
  await expect(dialog.getByText("Claude Code", { exact: true })).toBeVisible();
  await expect(dialog.getByText("$12.50 of $50.00")).toBeVisible();
  await expect(dialog.getByText("Codex", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Pro Lite", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Antigravity", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Google AI Pro", { exact: true })).toBeVisible();

  // Server usage reports (7 days default: 1.62M tokens, $12.60, 19 reports).
  await expect(dialog.getByText("1.62M")).toBeVisible();
  await expect(dialog.getByText("$12.60")).toBeVisible();

  // Switching to 24h queries hourly buckets (203k tokens, $1.82).
  await dialog.getByText("24h", { exact: true }).click();
  await expect(dialog.getByText("203k")).toBeVisible();
  await expect(dialog.getByText("$1.82")).toBeVisible();
  await dialog.getByText("30 days", { exact: true }).click();
  const bars = dialog.getByRole("group", { name: "Tokens by reporting period" }).getByRole("button");
  await expect(bars).toHaveCount(31);
  await bars.first().click();
  await expect(dialog.getByText("No reports")).toBeVisible();
  await bars.first().press("ArrowRight");
  await expect(bars.nth(1)).toBeFocused();
  await dialog.getByRole("button", { name: "Previous period" }).click();
  await expect(bars.first()).toHaveAttribute("aria-pressed", "true");
  await bars.last().click();
  await expect(dialog.getByText(/512k tokens/)).toBeVisible();
  expect(violations).toEqual([]);
});

test("Codex usage shows a readable credit balance on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "dark" });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: /Codex 7-Day usage/ }).click();
  const card = page.getByRole("dialog");
  await expect(card.getByText("Pro Lite")).toBeVisible();
  await expect(card.getByText("Available credits")).toBeVisible();
  await expect(card.getByText("61,149.30", { exact: true })).toBeVisible();
  await expect(card.getByText("Weekly")).toBeVisible();
  await card.getByRole("button", { name: "Details" }).click();
  const sheet = page.getByRole("dialog", { name: "Usage", exact: true });
  await expect(sheet.getByText("Reports", { exact: true })).toBeVisible();
});

test("failed refresh keeps the last reading and offers recovery", async ({ page }) => {
  let calls = 0;
  const mock = createMock();
  await mock.install(page, { rpc: { "get-codex-usage": () => {
    calls++;
    if (calls === 2) return { success: false, code: "auth_required" };
    return { success: true, data: { rate_limit: { primary_window: { used_percent: calls, limit_window_seconds: 604800 } } } };
  } } });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: /Codex 7-Day usage 1%/ }).click();
  const card = page.getByRole("dialog");
  await card.getByRole("button", { name: "Refresh Codex usage" }).click();
  await expect(card.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(card.getByText("1% used")).toBeVisible();
  await card.getByRole("button", { name: "Refresh Codex usage" }).click();
  await expect(card.getByText("3% used")).toBeVisible();
  await expect(card.getByRole("button", { name: "Sign in" })).toHaveCount(0);
});

test("usage sign-in opens the device flow and refreshes the affected machine", async ({ page }) => {
  const mock = createMock();
  let calls = 0;
  await mock.install(page, { rpc: {
    "get-codex-usage": () => ++calls === 1
      ? { success: false, code: "auth_required" }
      : { success: true, data: { rate_limit: { primary_window: { used_percent: 7, limit_window_seconds: 604800 } } } },
  } });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: /Codex plan usage/ }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Codex" });
  await expect(dialog.getByText("ABCD-1234")).toBeVisible();
  await expect(page.getByRole("button", { name: /Codex 7-Day usage 7%/ })).toBeVisible({ timeout: 10000 });
});

test("narrow usage sheet keeps long machine names inside the row and separates empty session reports", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.emulateMedia({ colorScheme: "dark" });
  const mock = createMock();
  const other = mock.machines[0]!;
  other.metadata = mock.enc({ ...mock.dec(other.metadata) as object, displayName: "root@" + "long-machine-name-".repeat(6) });
  await mock.install(page);
  await page.route("**/v1/usage/query", (route) => route.fulfill({ json: { usage: [], totalReports: 0, groupBy: "day" } }));
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: /Codex 7-Day usage/ }).click();
  await page.getByRole("button", { name: "Details" }).click();
  const sheet = page.getByRole("dialog", { name: "Usage", exact: true });
  const machine = sheet.getByRole("combobox", { name: "Machine" });
  await expect(machine).toHaveValue("m-k8s");
  await machine.selectOption(other.id);
  await expect(sheet.getByText("Pro Lite")).toBeVisible();
  await expect(sheet.getByText(/No sessions reported token usage/)).toBeVisible();
  await expect(sheet.getByText(/Select a bar/)).toHaveCount(0);
  await expect.poll(() => machine.evaluate((el) => {
    if (!(el instanceof HTMLSelectElement)) return false;
    const box = el.getBoundingClientRect();
    const label = el.labels![0]!.getBoundingClientRect();
    const group = el.closest("section")!.getBoundingClientRect();
    return box.left >= group.left && box.right <= group.right && label.bottom <= box.top;
  })).toBe(true);
});

test("Codex warns before a reset expires and removes it even without a refresh", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "dark" });
  const mock = createMock();
  await page.clock.install();
  const now = Date.now();
  const reset = (ms: number) => ({ reset_type: "codex_rate_limits", status: "available", expires_at: new Date(now + ms).toISOString() });
  await mock.install(page, { rpc: { "get-codex-usage": () => ({
    success: true,
    data: {
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 604800, reset_after_seconds: 580000 } },
      credits: { balance: "61149.30" },
      rate_limit_reset_credits: { available_count: 2, credits: [reset(14 * 86400000), reset(45_000)] },
    },
  }) } });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const meter = page.getByRole("button", { name: /Codex 7-Day usage 3%/ });
  const icon = meter.locator("svg");
  await expect(meter).toHaveAccessibleName(/2 resets available · Next expires in <1m/);
  await expect(icon).toHaveAttribute("data-reset", "critical");
  await expect(icon.locator("circle")).toBeVisible();
  await expect(page.getByRole("link", { name: /Codex reset/ })).toHaveCount(0);
  await meter.click();
  const card = page.getByRole("dialog");
  await expect(card.getByRole("link", { name: "Manage in ChatGPT" })).toHaveAttribute("href", "https://chatgpt.com/settings/usage");
  await expect(card.getByText("Full reset")).toHaveCount(2);
  await expect(card.locator("time").first()).toHaveAttribute("datetime", reset(45_000).expires_at);
  await page.clock.fastForward(50_000);
  await expect(meter).toHaveAccessibleName(/1 reset available · Expires in 13d/);
  await expect(icon).toHaveAttribute("data-reset", "available");
  await expect(card.getByText("1 reset available")).toBeVisible();
  await expect(card.getByText("Full reset")).toHaveCount(1);
  await page.clock.fastForward(14 * 86400000);
  await expect(icon).not.toHaveAttribute("data-reset");
  await expect(icon.locator("circle")).toHaveCount(0);
  await expect(meter).not.toHaveAttribute("title");
});

test("Codex shows a count without deadlines and highlights same-day expiries after refresh", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const mock = createMock();
  let calls = 0;
  await mock.install(page, { rpc: { "get-codex-usage": () => ({
    success: true,
    data: {
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 604800 } },
      rate_limit_reset_credits: {
        available_count: 1,
        credits: ++calls === 1 ? undefined : [{ status: "available", expires_at: new Date(Date.now() + 30_000_000).toISOString() }],
      },
    },
  }) } });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const meter = page.getByRole("button", { name: /Codex 7-Day usage/ });
  const icon = meter.locator("svg");
  await expect(meter).toHaveAttribute("title", "1 reset available");
  await expect(icon).toHaveAttribute("data-reset", "available");
  await meter.click();
  await expect(page.getByText("Check ChatGPT for expiry dates.")).toBeVisible();
  await page.getByRole("button", { name: "Refresh Codex usage" }).click();
  await expect(icon).toHaveAttribute("data-reset", "warn");
  await expect(meter).toHaveAccessibleName(/Expires in 8h/);
  await page.getByRole("button", { name: "Details" }).click();
  const sheet = page.getByRole("dialog", { name: "Usage", exact: true });
  await expect(sheet.getByText("1 reset available")).toBeVisible();
});

test("Claude counts down to a limit reset about to be lost, on the chip and in the popup", async ({ page }) => {
  const violations = watchCsp(page);
  await page.setViewportSize({ width: 320, height: 740 });
  const mock = createMock();
  await page.clock.install();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1");
  const meter = page.getByRole("button", { name: /^Claude .*usage \d+%/ });
  await expect(meter).toHaveAccessibleName(/4 resets available · Next expires in 1d 2h/);
  await expect(meter.getByText("26h", { exact: true })).toBeVisible();
  // It must not push the chip onto a row of its own.
  const model = page.getByRole("button", { name: /^Model/ }).first();
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 740 });
    const [a, b] = [await meter.boundingBox(), await model.boundingBox()];
    expect(Math.abs(a!.y - b!.y), `one row at ${width}px`).toBeLessThan(10);
  }
  await page.setViewportSize({ width: 1280, height: 740 });
  await expect(meter.getByText("Reset ends 1d 2h")).toBeVisible();
  await page.setViewportSize({ width: 320, height: 740 });
  await expect(meter).toBeInViewport({ ratio: 1 });
  await meter.click();
  const card = page.getByRole("dialog");
  await expect(card.getByText("Weekly reset")).toBeVisible();
  await expect(card.getByText("Fable reset · 3")).toBeVisible();
  // Shown, never spent: the only way out is Claude's own page.
  await expect(card.getByRole("link", { name: "Manage in Claude" })).toHaveAttribute("href", "https://claude.ai/new#settings/usage");
  await expect(card.getByRole("button", { name: /reset/i })).toHaveCount(0);
  await page.clock.fastForward(27 * 3_600_000);
  await expect(meter).toHaveAccessibleName(/3 resets available/);
  await expect(meter.getByText(/Reset ends|^\d+h$/)).toHaveCount(0);
  expect(violations).toEqual([]);
});
