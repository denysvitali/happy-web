// The first moments of a page load: the static shell, what the first render
// already shows, and what a signed-out visit does not pay for.
import { expect, test, type Locator, type Page } from "@playwright/test";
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

/** Where the toolbar's parts and the first row sit. */
const layout = async (page: Page, row: string) => {
  const box = async (l: Locator) => {
    const b = (await l.boundingBox())!;
    return [b.x, b.y, b.width, b.height].map(Math.round);
  };
  return {
    search: await box(page.getByRole("searchbox", { name: "Search sessions" })),
    views: await box(page.getByRole("group", { name: "Session views" })),
    newFolder: await box(page.getByRole("button", { name: "New folder" })),
    top: (await box(page.locator(row).first()))[1],
  };
};

for (const vp of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`the toolbar works before the list, and the list moves nothing (${vp.width}px)`, async ({ page }) => {
    await page.setViewportSize(vp);
    const mock = createMock();
    await mock.install(page);
    await linkAndOpen(page, mock);
    await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "New folder" })).toBeEnabled();
    const loaded = await layout(page, "[data-index]");
    // A cache that takes forever to read, and a silent server.
    await page.route(`${MOCK_SERVER}/**`, () => new Promise(() => {}));
    await page.addInitScript(() => {
      IDBObjectStore.prototype.getAll = function () {
        return this.get("never-there"); // no rows: the list waits for the server
      };
    });
    await page.reload();
    const placeholder = page.getByRole("status", { name: "Loading" });
    await expect(placeholder).toBeVisible();
    expect(await layout(page, ".boot-row")).toEqual(loaded);
    await page.getByRole("searchbox", { name: "Search sessions" }).fill("flaky");
    await expect(page.getByRole("searchbox", { name: "Search sessions" })).toHaveValue("flaky");
    await page.getByRole("link", { name: /^Inbox/ }).click();
    await expect(page).toHaveURL(/#\/inbox$/);
  });
}

test("a reload lists the cached sessions in their folders, with the server silent", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  const folder = page.getByRole("button", { name: /^Web client,/ });
  await expect(folder).toBeVisible();
  await page.waitForTimeout(500); // the caches are written behind it
  await page.route(`${MOCK_SERVER}/**`, () => new Promise(() => {}));
  await page.reload();
  await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
  await expect(folder).toBeVisible();
  // Shown from the cache, so not editable yet.
  await expect(page.getByRole("button", { name: "New folder" })).toBeDisabled();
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
