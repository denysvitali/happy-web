import { expect, test, type Page } from "@playwright/test";
import type { FolderDoc } from "../src/lib/sync/folders";
import { createFleetMock, FLEET_BACKGROUND, FLEET_FOLDERS, FLEET_SEEN, FLEET_THINKING } from "./fleetMock";
import { linkAndOpen, swipeLeft, watchCsp } from "./mock";

const nav = (page: Page) => page.getByRole("navigation", { name: "Sessions" });
const strip = (page: Page, parent: string) => nav(page).getByRole("button", { name: new RegExp(`started by ${parent}`) });
const row = (page: Page, text: string) => nav(page).locator("[data-status]").filter({ hasText: text }).first();
const archived = (mock: ReturnType<typeof createFleetMock>, on = true) => mock.archives.filter((a) => a.archived === on).map((a) => a.sessionId).sort();

async function open(page: Page, folders: FolderDoc | null = FLEET_FOLDERS) {
  const violations = watchCsp(page);
  const mock = createFleetMock();
  await page.addInitScript(([k, v]) => localStorage.getItem(k) ?? localStorage.setItem(k, v), FLEET_SEEN);
  await mock.install(page, { folders, thinking: FLEET_THINKING, background: FLEET_BACKGROUND });
  await linkAndOpen(page, mock);
  await expect(strip(page, "Release 2.4")).toHaveAccessibleName(/^9 sessions .* 3 unread: 1 needs you, 1 failed, 2 running, 2 done, 3 archived$/);
  return { mock, violations };
}

async function archivedMode(page: Page, mode: string) {
  await page.getByRole("button", { name: "List options" }).click();
  await page.getByRole("menuitem", { name: mode, exact: true }).click();
  await page.keyboard.press("Escape");
}

for (const [name, folders] of [["with folders", FLEET_FOLDERS], ["without folders", null]] as const) {
  test(`a closed fleet lists only who needs the user; keys open and close it (${name})`, async ({ page }) => {
    const { violations } = await open(page, folders);
    const release = strip(page, "Release 2.4");
    await expect(release).toHaveAttribute("aria-expanded", "false");
    await expect(nav(page).getByText("npm publish --access public")).toBeVisible();
    await expect(nav(page).getByText("Run the e2e suite against staging")).toHaveCount(0);
    await nav(page).getByRole("link", { name: /^Release 2.4/ }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(release).toHaveAttribute("aria-expanded", "true");
    await expect(nav(page).getByText("Run the e2e suite against staging")).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowLeft");
    await expect(nav(page).getByRole("link", { name: /^Release 2.4/ })).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(release).toHaveAttribute("aria-expanded", "false");
    // The open chat stays listed.
    await page.goto("/#/s/k3");
    await expect(nav(page).getByText("Run the e2e suite against staging")).toBeVisible();
    await expect(release).toHaveAttribute("aria-expanded", "false");
    expect(violations).toEqual([]);
  });
}

test("archived children are counted, and listed only in their folders", async ({ page }) => {
  await open(page);
  const release = strip(page, "Release 2.4");
  await release.click();
  await expect(nav(page).getByText("Run the e2e suite against staging")).toBeVisible();
  await expect(nav(page).getByText("Audit licences")).toHaveCount(0);
  await archivedMode(page, "Hide");
  await expect(release).toHaveAccessibleName(/3 archived$/);
  await expect(nav(page).getByText("Audit licences")).toHaveCount(0);
  await archivedMode(page, "In their folders");
  await expect(release).toHaveAccessibleName(/5 done$/);
  await expect(nav(page).getByText("Audit licences")).toBeVisible();
});

test("selecting a closed parent selects its fleet: one confirmation, one Undo", async ({ page }) => {
  const { mock } = await open(page);
  const bar = page.getByRole("toolbar", { name: "Selected sessions" });
  const all = ["k1", "k2", "k3", "k4", "k5", "k6", "p1"];
  await row(page, "Release 2.4").getByRole("link").click({ modifiers: ["ControlOrMeta"] });
  // Three of its nine are archived already.
  await expect(bar).toContainText("7 selected");
  // Open, the rows speak for themselves; closing it drops what it hides.
  await strip(page, "Release 2.4").click();
  await expect(bar).toContainText("1 selected");
  await row(page, "Run the e2e suite").getByRole("link").click();
  await expect(bar).toContainText("2 selected");
  await strip(page, "Release 2.4").click();
  await expect(bar).toContainText("7 selected");

  await bar.getByRole("button", { name: "Stop and archive" }).click();
  const confirm = page.getByRole("dialog", { name: "Stop and archive 7 sessions?" });
  await expect(confirm).toContainText("4 of them are still running or waiting for you.");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(bar).toContainText("7 selected");
  // The row menu asks the same.
  await bar.getByRole("button", { name: "Clear selection" }).click();
  await row(page, "Release 2.4").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Stop and archive" }).click();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await row(page, "Release 2.4").getByRole("link").click({ modifiers: ["ControlOrMeta"] });
  await expect(bar).toContainText("7 selected");
  expect(mock.archives).toEqual([]);

  await bar.getByRole("button", { name: "Stop and archive" }).click();
  await confirm.getByRole("button", { name: "Stop and archive" }).click();
  await expect(page.getByText("Stopped 7 and archived 7 sessions. Undo only unarchives.")).toBeVisible();
  await expect(bar).toHaveCount(0);
  await expect.poll(() => archived(mock)).toEqual(all);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => archived(mock, false)).toEqual(all);
});

test("deleting a closed parent leaves its children, and says so", async ({ page }) => {
  await open(page);
  await row(page, "Release 2.4").getByRole("link").click({ modifiers: ["ControlOrMeta"] });
  await page.getByRole("toolbar", { name: "Selected sessions" }).getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete 1 session?" });
  await expect(confirm).toContainText("9 child sessions stay.");
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(nav(page).getByText("Release 2.4")).toHaveCount(0);
  await expect(nav(page).getByText("Run the e2e suite against staging")).toBeVisible();
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("swiping a closed fleet archives all of it, asking when something runs", async ({ page }) => {
    const { mock } = await open(page);
    await swipeLeft(page, row(page, "Compare five queue libraries"), 250);
    await expect.poll(() => archived(mock)).toEqual(["p3", "q0", "q1", "q2", "q3", "q4"]);
    await expect(nav(page).getByText("Compare five queue libraries")).toHaveCount(0);
    await page.waitForTimeout(500); // the rows below slide up
    await swipeLeft(page, row(page, "child session fleet"), 250);
    const confirm = page.getByRole("dialog", { name: "Stop and archive 2 sessions?" });
    await expect(confirm).toContainText("1 of them is still running or waiting for you.");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    expect(mock.archives).toHaveLength(6);
  });
});
