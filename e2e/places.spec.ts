// The frame around the session list: places, jumping, closed projects, search.
import { expect, test, type Page } from "@playwright/test";
import { createFleetMock, FLEET_BACKGROUND, FLEET_FOLDERS, FLEET_SEEN, FLEET_THINKING } from "./fleetMock";
import { linkAndOpen, listOption, openSearch, watchCsp } from "./mock";

const list = (page: Page) => page.getByRole("navigation", { name: "Sessions" });
const places = (page: Page) => page.getByRole("group", { name: "Session views" });
const sessions = (page: Page) => places(page).getByRole("button", { name: /^(Sessions|Needs you|Unread)/ });
const project = (page: Page, name: string) => list(page).getByRole("button", { name: new RegExp(`^${name}`) });
const top = (page: Page) => list(page).evaluate((el) => Math.round(el.scrollTop));

/** p1 leads the only project with a fleet; without its request it is not pinned under "Needs attention". */
async function open(page: Page, { calm = true, folders = true } = {}) {
  const violations = watchCsp(page);
  const mock = createFleetMock();
  const codex = mock.sessions.find((s) => s.id === "n2")!;
  codex.metadata = mock.enc({ ...(mock.dec(codex.metadata) as object), flavor: "codex" });
  if (calm) mock.sessions.find((s) => s.id === "k1")!.agentState = null;
  await page.addInitScript(([k, v]) => localStorage.getItem(k) ?? localStorage.setItem(k, v), FLEET_SEEN);
  await mock.install(page, { folders: folders ? FLEET_FOLDERS : null, thinking: FLEET_THINKING, background: FLEET_BACKGROUND });
  await linkAndOpen(page, mock);
  await expect(list(page).getByRole("button", { name: /started by Release 2.4.* 2 running/ })).toBeAttached();
  return { mock, violations };
}

for (const [name, size] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 700 }]] as const)
  test.describe(name, () => {
    test.use({ viewport: size });

    test("a closed project answers for its fleet, and drops it from the selection", async ({ page }) => {
      const { violations } = await open(page);
      // p1, its six unarchived children and o1; the three archived ones are listed elsewhere.
      await expect(project(page, "some-project")).toHaveAccessibleName(/^some-project\s*8$/);
      const bar = page.getByRole("toolbar", { name: "Selected sessions" });
      await list(page).getByRole("link", { name: /^Release 2.4/ }).click({ modifiers: ["ControlOrMeta"] });
      await expect(bar).toContainText("7 selected");
      await list(page).locator("[data-status]").filter({ hasText: "drops the websocket" }).getByRole("link").click();
      await expect(bar).toContainText("8 selected");
      await project(page, "some-project").click();
      await expect(bar).toContainText("1 selected");
      await expect(project(page, "some-project")).toHaveAccessibleName(/8\s*, 3 running, 3 unread$/);
      await page.reload();
      await expect(project(page, "some-project")).toHaveAttribute("aria-expanded", "false");
      expect(violations).toEqual([]);
    });

    test("a filter drops what it hides from the selection", async ({ page }) => {
      await open(page);
      await list(page).getByRole("link", { name: /^Port nvim/ }).click({ modifiers: ["ControlOrMeta"] });
      await list(page).locator("[data-status]").filter({ hasText: "drops the websocket" }).getByRole("link").click();
      const bar = page.getByRole("toolbar", { name: "Selected sessions" });
      await expect(bar).toContainText("2 selected");
      await listOption(page, "Codex");
      await expect(bar).toContainText("1 selected");
      await page.keyboard.press("Escape");
      // The chip sits between the title and the rows, which start right below it.
      const chip = (await page.getByRole("button", { name: "Remove Codex filter" }).boundingBox())!;
      const title = (await page.getByRole("button", { name: "Account and settings" }).boundingBox())!;
      expect(chip.y).toBeGreaterThanOrEqual(title.y + title.height);
      const gap = async () => (await page.locator("[data-index]").first().boundingBox())!.y - chip.y - chip.height; // rows slide into place
      await expect.poll(gap).toBeLessThan(20);
      expect(await gap()).toBeGreaterThanOrEqual(0);
    });

    test("rows pass under the pinned header from the first pixel", async ({ page }) => {
      await page.setViewportSize({ ...size, height: 360 }); // enough to scroll
      await open(page, { folders: false });
      const slot = page.locator("[data-index]").filter({ has: page.getByRole("button", { name: /^some-project/ }) });
      const top = async () => (await slot.boundingBox())!.y - (await list(page).boundingBox())!.y;
      const start = await top();
      await list(page).evaluate((el, y) => el.scrollTo(0, y), start + 20);
      await expect.poll(top).toBeCloseTo(0, 0);
      // The first row now reaches 20px into the header's lower edge.
      const onTop = () => slot.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.left + box.width / 2, box.bottom - 6));
      });
      await expect.poll(onTop).toBe(true);
    });

    test("folding from the pinned header holds it in place", async ({ page }) => {
      await page.setViewportSize({ ...size, height: 360 }); // closed, the list still overflows
      await open(page, { folders: false });
      await list(page).getByRole("button", { name: /started by Release 2.4/ }).click();
      const header = project(page, "some-project");
      const start = await header.evaluate((el) => el.getBoundingClientRect().top - el.closest("nav, [role=navigation]")!.getBoundingClientRect().top);
      await list(page).evaluate((el, y) => el.scrollTo(0, y), start + 150);
      await expect(page.locator("[data-pinned]")).toContainText("some-project");
      // Pinned over strips and one-line rows, it still takes the click.
      const before = (await header.boundingBox())!.y;
      await header.click();
      await expect(header).toHaveAttribute("aria-expanded", "false");
      await page.waitForTimeout(300);
      expect(Math.abs((await header.boundingBox())!.y - before)).toBeLessThanOrEqual(4);
    });

    test("Sessions is a menu while it is open: jump, collapse all", async ({ page }) => {
      await open(page);
      await expect(sessions(page)).toHaveAttribute("aria-haspopup", "menu");
      await expect(sessions(page)).toHaveAccessibleName("Sessions: choose a view or jump to a project");
      await sessions(page).click();
      await page.getByRole("menuitem", { name: "Collapse all" }).click();
      await expect(list(page).getByRole("link", { name: /^Release 2.4/ })).toHaveCount(0);
      await sessions(page).click();
      await page.getByRole("menuitem", { name: /^some-project/ }).click();
      await expect(list(page).getByRole("link", { name: /^Release 2.4/ })).toBeInViewport();
      await places(page).getByRole("button", { name: /^Home/ }).click();
      await expect(sessions(page)).not.toHaveAttribute("aria-haspopup");
      await expect(sessions(page)).toHaveAccessibleName("Sessions");
      await sessions(page).click();
      await expect(list(page).getByRole("link", { name: /^Release 2.4/ })).toBeVisible();
      await expect(page.getByRole("menu")).toHaveCount(0);
    });

    test("Needs you and Unread: from the menu, named in the title, one tap back", async ({ page }) => {
      await open(page, { calm: false });
      await sessions(page).click();
      await page.getByRole("menuitem", { name: /^Needs you\s*2$/ }).click();
      await expect(page.getByRole("complementary").getByRole("heading", { name: "Needs you" })).toBeVisible();
      await expect(list(page).getByRole("link")).toHaveCount(2);
      await page.getByRole("button", { name: "Show all sessions" }).click();
      await expect(list(page).getByRole("link", { name: /^Release 2.4/ })).toBeVisible();
      await listOption(page, /^Unread/);
      await expect(page.getByRole("complementary").getByRole("heading", { name: "Unread" })).toBeVisible();
      await expect(sessions(page)).toHaveAccessibleName(/^Unread/);
      await sessions(page).click();
      await page.getByRole("menuitem", { name: "All sessions" }).click();
      await expect(page.getByRole("complementary").getByRole("heading", { name: "Unread" })).toHaveCount(0);
    });

    test("Unread is one tap away, also from Home", async ({ page }) => {
      await open(page);
      await places(page).getByRole("button", { name: /^Home/ }).click();
      const unread = page.getByRole("button", { name: "Show unread, 2" });
      await unread.click();
      await expect(page.getByRole("complementary").getByRole("heading", { name: "Unread" })).toBeVisible();
      await expect(list(page).getByRole("link")).toHaveCount(2);
      // In the sidebar the same button leaves it; a phone has "Show all" in its place.
      if (name === "desktop") await unread.click();
      else {
        await expect(unread).toHaveCount(0);
        await page.getByRole("button", { name: "Show all sessions" }).click();
      }
      await expect(list(page).getByRole("link", { name: /^Release 2.4/ })).toBeVisible();
    });

    test("cancelling a search returns to where it began", async ({ page }) => {
      await open(page, { folders: false });
      await list(page).getByRole("button", { name: /started by Release 2.4/ }).click();
      await list(page).evaluate((el) => el.scrollTo(0, 150));
      await expect.poll(() => top(page)).toBe(150);
      const field = await openSearch(page);
      await expect(field).toBeFocused();
      await field.fill("licences");
      await expect(list(page).getByRole("link", { name: /^Audit licences/ })).toBeVisible();
      await field.press("Escape");
      await expect(field).toHaveCount(0);
      await expect.poll(() => top(page)).toBe(150);
    });
  });

test("projects without news for days fold into one section", async ({ page }) => {
  const mock = createFleetMock();
  const ago = Date.now() - 6 * 24 * 60 * 60_000;
  const from = mock.sessions.find((s) => s.id === "n2")!;
  for (const name of ["alpha", "beta", "gamma"])
    mock.sessions.push({ ...from, id: name, updatedAt: ago, metadata: mock.enc({ path: `/workspace/${name}`, repoUrl: `https://github.com/acme/${name}`, flavor: "claude", summary: { text: `Old work on ${name}` } }) });
  await mock.install(page);
  await linkAndOpen(page, mock);
  const quiet = list(page).getByRole("button", { name: /^Quiet for days\s*3/ });
  await list(page).evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(quiet).toHaveAttribute("aria-expanded", "false");
  await expect(project(page, "alpha")).toHaveCount(0);
  // From the menu it opens and comes to the top; a chat opened in it stays put.
  await sessions(page).click();
  await page.getByRole("menuitem", { name: /^Quiet for days/ }).click();
  await expect(quiet).toHaveAttribute("aria-expanded", "true");
  const row = list(page).getByRole("link", { name: /^Old work on beta/ });
  await expect(row).toBeInViewport();
  await page.waitForTimeout(300);
  const before = (await row.boundingBox())!.y;
  await row.click();
  await expect(page).toHaveURL(/#\/s\/beta/);
  await page.waitForTimeout(300);
  expect((await row.boundingBox())!.y).toBe(before);
});

test("phone: 44px targets above the safe area; the selection bar takes the bar's place", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await open(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34 } });
  await expect.poll(async () => (await places(page).boundingBox())!.height).toBe(90);
  const bar = (await places(page).boundingBox())!;
  for (const el of await places(page).locator("button, a").all()) {
    const r = (await el.boundingBox())!;
    expect(Math.min(r.width, r.height)).toBeGreaterThanOrEqual(44);
    expect(r.y + r.height).toBeLessThanOrEqual(640 - 34);
  }
  await sessions(page).click();
  const item = page.getByRole("menuitem", { name: /^some-project/ });
  await expect.poll(async () => (await item.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  // The whole menu fits a small phone.
  await expect(page.getByRole("menuitem", { name: /^Needs you/ })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("menuitem", { name: "Back to top" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await list(page).getByRole("link", { name: /^Release 2.4/ }).click({ modifiers: ["ControlOrMeta"] });
  const selection = (await page.getByRole("toolbar", { name: "Selected sessions" }).boundingBox())!;
  expect([selection.y, selection.height].map(Math.round)).toEqual([bar.y, bar.height - 34].map(Math.round));
});

for (const width of [240, 300, 345])
  test(`a ${width}px sidebar fits every place, also in a queue`, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.addInitScript((width) => localStorage.setItem("happy.sidebar", JSON.stringify({ width, collapsed: false })), width);
  await open(page, { calm: false });
  const spills = () => places(page).evaluate((el, width) => {
    const all = [...el.querySelectorAll("button")];
    return all.filter((b, i) => b.scrollWidth > b.clientWidth || (all[i + 1]?.getBoundingClientRect().left ?? Infinity) < b.getBoundingClientRect().right || b.getBoundingClientRect().right > width).length;
  }, width);
  expect(await spills()).toBe(0);
  await listOption(page, /^Needs you/);
  expect(await spills()).toBe(0);
});
