// The first moments of a page load: the static shell, what the first render
// already shows, and what a signed-out visit does not pay for.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { createMock, linkAndOpen, MOCK_SERVER, watchCsp, openSearch } from "./mock";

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
    search: await box(page.getByRole("button", { name: "Search sessions" })),
    views: await box(page.getByRole("group", { name: "Session views" })),
    options: await box(page.getByRole("button", { name: "List options" })),
    top: (await box(page.locator(row).first()))[1],
  };
};

/** Reloads with the app held back: the static shell must leave the bar and the rows where the list puts them. */
async function shellMatches(page: Page, phone: boolean) {
  const rect = async (l: Locator) => {
    const b = (await l.first().boundingBox())!;
    return [b.x, b.y, b.width, b.height].map(Math.round);
  };
  const real = { places: await rect(page.getByRole("group", { name: "Session views" })), row: (await rect(page.locator("[data-index]")))[1], title: phone ? await rect(page.getByRole("heading", { level: 1 })) : null };
  const release = await holdApp(page);
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator(".boot-side")).toBeVisible();
  expect({ places: await rect(page.locator(".boot-tools")), row: (await rect(page.locator(".boot-row")))[1] }).toEqual({ places: real.places, row: real.row });
  if (real.title) expect((await rect(page.locator(".boot-title:visible"))).slice(0, 1)).toEqual(real.title.slice(0, 1));
  await release();
  await expect(page.getByRole("button", { name: /^Home/ })).toBeVisible();
  await page.unroute(/\/assets\/app-[^/]+\.js$/);
}

test("the shell follows a folded sidebar, and a phone that opens on Home", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: /^Home, 4/ }).click();
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  const release = await holdApp(page);
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator(".boot-side")).toBeVisible();
  expect(Math.round((await page.locator(".boot-side").boundingBox())!.width)).toBe(56);
  await expect(page.locator(".boot-side > *:visible")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".boot-title:visible")).toHaveText("Home");
  await release();
  await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();
});

for (const vp of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`the toolbar works before the list, and the list moves nothing (${vp.width}px)`, async ({ page }) => {
    await page.setViewportSize(vp);
    const mock = createMock();
    await mock.install(page);
    await linkAndOpen(page, mock);
    await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
    await expect(page.getByRole("button", { name: /^Home, 4/ })).toBeVisible();
    const loaded = await layout(page, "[data-index]");
    await shellMatches(page, vp.width < 768);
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
    await (await openSearch(page)).fill("flaky");
    await expect(page.getByRole("searchbox", { name: "Search sessions" })).toHaveValue("flaky");
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("link", { name: /^Inbox/ }).click();
    await expect(page).toHaveURL(/#\/inbox$/);
  });
}

for (const vp of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`a chat seen before opens from its saved copy, marked as loading (${vp.width}px)`, async ({ page }) => {
    await page.setViewportSize(vp);
    const violations = watchCsp(page);
    const mock = createMock();
    await mock.install(page);
    await linkAndOpen(page, mock);
    await page.goto("/#/s/s1");
    const text = page.getByText("Can you find why the login test is flaky");
    await expect(text).toBeVisible();
    const chats = () => page.evaluate(() => new Promise<{ keys: string[]; raw: string }>((resolve) => {
      const open = indexedDB.open("happy-web");
      open.onsuccess = () => {
        const s = open.result.transaction("cache").objectStore("cache");
        const range = IDBKeyRange.bound(["chat"], ["chat", []]);
        const keys = s.getAllKeys(range);
        const all = s.getAll(range);
        all.onsuccess = () => (open.result.close(), resolve({ keys: keys.result.map(String), raw: JSON.stringify(all.result) }));
      };
    }));
    await expect.poll(async () => (await chats()).keys).toEqual(["chat,s1"]);
    expect((await chats()).raw).not.toContain("login"); // ciphertext only
    await page.route(/\/messages/, () => new Promise(() => {}));
    await page.reload();
    await expect(text).toBeVisible();
    const chat = page.getByRole("region", { name: "Conversation" });
    await expect(chat).toHaveAttribute("aria-busy", "true");
    const checking = page.getByText("Checking for new messages…");
    await expect(checking).toHaveCSS("opacity", "1");
    await page.screenshot({ path: `screenshots/startup-saved-chat-${vp.width}.png` });
    await page.unroute(/\/messages/);
    await page.reload();
    await expect(chat).not.toHaveAttribute("aria-busy", "true");
    await expect(checking).toHaveCount(0);
    await expect(text).toHaveCount(1);
    expect(violations).toEqual([]);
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
  await page.getByRole("button", { name: "List options" }).click();
  await expect(page.getByRole("menuitem", { name: "New folder…" })).toBeDisabled();
});

/** An account with a deep archive, opened again with only the first part of
 * its list readable: the cache fails, and the server is silent until `release`. */
async function halfOpen(page: Page, url = "/") {
  const mock = createMock();
  const old = mock.sessions.find((s) => s.archived)!;
  for (let i = 0; i < 400; i++) {
    const meta = { path: "/home/denys/src/app", homeDir: "/home/denys", host: "laptop", machineId: "m-laptop", flavor: "claude", summary: { text: `Old task ${i}` } };
    mock.sessions.push({ ...old, id: `old${i}`, metadata: mock.enc(meta), activeAt: old.activeAt - i * 60_000, updatedAt: old.updatedAt - i * 60_000, createdAt: old.createdAt - i * 60_000 });
  }
  mock.messages.old7 = [{ id: "m1", seq: 1, localId: null, createdAt: old.updatedAt, content: JSON.stringify({ t: "encrypted", c: mock.enc({ role: "user", content: { type: "text", text: "An old question" } }) }) }];
  mock.sessions.find((s) => s.id === "old7")!.lastSeq = 1;
  await mock.install(page);
  await linkAndOpen(page, mock);
  await expect(page.getByRole("button", { name: /^Archived/ })).toBeAttached();
  await page.waitForTimeout(800); // the cache is written behind it
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  await page.route(`${MOCK_SERVER}/v2/sessions**`, async (route) => {
    await gate;
    await route.fallback();
  });
  await page.addInitScript(() => {
    IDBObjectStore.prototype.getAll = () => {
      throw new Error("unreadable");
    };
  });
  await page.goto("about:blank");
  await page.goto(url);
  return { mock, release };
}

for (const vp of [{ width: 1280, height: 750 }, { width: 390, height: 844 }]) {
  test(`a long list shows its current sessions first, and the rest moves none of them (${vp.width}px)`, async ({ page }) => {
    await page.setViewportSize(vp);
    const violations = watchCsp(page);
    const { release } = await halfOpen(page);
    const row = page.getByText("Fix flaky login test").first();
    const note = page.getByText("Loading older sessions…");
    await expect(row).toBeVisible();
    await expect(note).toBeAttached();
    // Nothing yet claims to know every session.
    await expect(page.getByRole("button", { name: /^Archived/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Home", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "List options" }).click();
    await expect(page.getByRole("menuitem", { name: "Catch me up" })).toBeDisabled();
    await page.keyboard.press("Escape");
    const list = page.getByRole("navigation", { name: "Sessions" });
    await list.evaluate((el) => (el.scrollTop = 120));
    await page.waitForTimeout(400);
    const rows = () => list.evaluate((el) => [el.scrollTop, ...[...el.querySelectorAll("[data-index]")].filter((r) => r.getBoundingClientRect().top < el.getBoundingClientRect().bottom).map((r) => `${r.textContent.slice(0, 12)} ${Math.round(r.getBoundingClientRect().top)}`)]);
    const before = await rows();
    await page.screenshot({ path: `screenshots/startup-partial-${vp.width}.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `screenshots/startup-partial-${vp.width}-dark.png` });
    release();
    await expect(note).toHaveCount(0);
    await page.waitForTimeout(400);
    expect(await rows()).toEqual(before);
    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(page.getByRole("button", { name: /^Archived/ })).toBeVisible();
    expect(violations).toEqual([]);
  });
}

test("a search before the whole list is there says so, then finds the rest", async ({ page }) => {
  const { release } = await halfOpen(page);
  await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
  await (await openSearch(page)).fill("old task 321");
  await expect(page.getByText("Still loading: more sessions may match…")).toBeVisible();
  await expect(page.getByText("No matching sessions")).toHaveCount(0);
  await page.screenshot({ path: "screenshots/startup-partial-search.png" });
  release();
  await expect(page.getByText("Old task 321")).toBeVisible();
  await expect(page.getByText(/Still loading/)).toHaveCount(0);
});

test("a link to an old session opens it before the list is whole", async ({ page }) => {
  await halfOpen(page, "/#/s/old7");
  await expect(page.getByText("An old question")).toBeVisible();
  await expect(page.getByText("Old task 7").first()).toBeVisible();
  await expect(page.getByText("Loading older sessions…")).toBeAttached();
});

test("a session archived before the list is whole stays archived", async ({ page }) => {
  const { mock, release } = await halfOpen(page);
  const row = page.locator("[data-index]").filter({ hasText: "Port nvim config" });
  await row.scrollIntoViewIfNeeded();
  await row.hover();
  await row.getByRole("button", { name: "Session actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await page.mouse.move(900, 400); // nothing moves under the pointer
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Archived/ })).toHaveCount(0);
  await expect.poll(() => mock.archives).toEqual([{ sessionId: "r6", archived: true }]);
  mock.sessions.find((s) => s.id === "r6")!.archived = true;
  release();
  await expect(page.getByText("Loading older sessions…")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Archived/ })).toBeAttached();
  await expect(row).toHaveCount(0);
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
  await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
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
