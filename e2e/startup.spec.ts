// The first moments of a page load: the static shell, what the first render
// already shows, and what a signed-out visit does not pay for.
import { expect, test, type Page } from "@playwright/test";
import { createMock, linkAndOpen, MOCK_SERVER, watchCsp } from "./mock";

/** Holds the app's own code back, so only the static shell can paint. */
async function holdApp(page: Page): Promise<() => Promise<void>> {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const pattern = /\/assets\/app-[^/]+\.js$/;
  await page.route(pattern, async (route) => {
    await gate;
    await route.fallback();
  });
  return async () => {
    release();
    await expect(page.locator(".boot")).toHaveCount(0);
  };
}

const background = (page: Page, selector: string) => page.locator(selector).evaluate((el) => getComputedStyle(el).backgroundColor);

for (const [scheme, sidebar, bg] of [["light", "rgb(245, 245, 247)", "rgb(255, 255, 255)"], ["dark", "rgb(28, 28, 30)", "rgb(22, 22, 24)"]] as const) {
  test(`a returning visit paints the shell before the app loads (${scheme})`, async ({ page }) => {
    const violations = watchCsp(page);
    const mock = createMock();
    await mock.install(page);
    await linkAndOpen(page, mock);
    await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
    // The other scheme picked in Settings wins over the system's.
    await page.emulateMedia({ colorScheme: scheme === "dark" ? "light" : "dark" });
    await page.evaluate((s) => localStorage.setItem("mantine-color-scheme-value", s), scheme);
    const release = await holdApp(page);
    await page.reload({ waitUntil: "commit" });
    await expect(page.locator(".boot-side")).toBeVisible();
    await expect(page.locator(".boot-splash")).toBeHidden();
    expect(await background(page, ".boot-side")).toBe(sidebar);
    expect(await background(page, "body")).toBe(bg);
    await page.screenshot({ path: `screenshots/startup-shell-${scheme}.png` });
    await release();
    await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
    expect(violations).toEqual([]);
  });
}

test("a chat link on a phone never flashes the session list", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
  await page.goto("/#/s/s1");
  const release = await holdApp(page);
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator("html")).toHaveAttribute("data-boot", "page");
  await expect(page.locator(".boot-side")).toBeHidden();
  await release();
  await expect(page.getByText("Can you find why the login test is flaky")).toBeVisible();
});

test("a reload shows the cached list in its first render, with the server silent", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
  await page.waitForTimeout(500); // the list is written to the cache behind it
  await page.route(`${MOCK_SERVER}/**`, () => new Promise(() => {}));
  // Any skeleton the sidebar's list ever renders leaves a mark.
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('[aria-label="Sessions"] [aria-busy="true"]')) document.documentElement.dataset.skeleton = "seen";
    }).observe(document, { childList: true, subtree: true });
  });
  await page.reload();
  await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-skeleton");
});

test("a signed-out visit shows the splash and loads nothing for the list", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await page.route(`${MOCK_SERVER}/**`, () => new Promise(() => {}));
  const urls: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  const release = await holdApp(page);
  await page.goto("/", { waitUntil: "commit" });
  await expect(page.locator(".boot-splash")).toBeVisible();
  await expect(page.locator(".boot-side")).toBeHidden();
  await release();
  await expect(page.getByLabel("QR code")).toBeVisible();
  expect(urls.filter((u) => /\/assets\/home-|\/v2\/sessions|\/v1\/(machines|kv|updates)/.test(u))).toEqual([]);
});

test("a row menu opened by keyboard hands the focus back to its button", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  const button = page.getByRole("button", { name: "Session actions" }).first();
  await button.focus();
  await page.keyboard.press("Enter");
  const items = page.getByRole("menuitem");
  await expect(items.first()).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(items).toHaveCount(0);
  await expect(button).toBeFocused();
});
