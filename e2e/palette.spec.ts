import { expect, test } from "@playwright/test";
import { demoRecords, opsRecords } from "../src/components/chat/fixtures";
import { createMock, linkAndOpen, MOCK_SERVER, watchCsp, listOption } from "./mock";

async function open(page: import("@playwright/test").Page) {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
}

test("palette opens with Ctrl+K, filters, Enter navigates, Esc closes", async ({
  page,
}) => {
  const violations = watchCsp(page);
  await open(page);

  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  const input = dialog.getByRole("combobox");
  await expect(input).toBeFocused();
  // Empty query: recent sessions and actions.
  await expect(
    dialog.getByRole("option", {
      name: /Switch to dark mode|Switch to light mode/,
    }),
  ).toBeVisible();

  await input.fill("terraform");
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await expect(input).toHaveAttribute(
    "aria-activedescendant",
    /palette-opt-s-s3/,
  );
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#\/s\/s3$/);

  await page.keyboard.press("Control+k");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Empty state, then session actions while inside a session.
  await page.keyboard.press("Control+k");
  await dialog.getByRole("combobox").fill("qqqzzz");
  await expect(dialog.getByText("No results")).toBeVisible();
  await dialog.getByRole("combobox").fill("copy");
  await expect(
    dialog.getByRole("option", { name: "Copy session ID" }),
  ).toBeVisible();
  expect(violations).toEqual([]);
});

test("palette runs actions: settings sheet and theme toggle", async ({
  page,
}) => {
  await open(page);
  await listOption(page, /Command palette/);
  const input = page.getByRole("combobox");
  await input.fill("settings");
  await page.keyboard.press("Enter");
  const sheet = page.getByRole("dialog", { name: "Settings" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("settings-server")).toHaveText(
    "https://mock.happy.test",
  );
  await sheet.getByText("Dark", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-mantine-color-scheme",
    "dark",
  );
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toHaveCount(0);
});

test("shortcuts: ? sheet, N, brackets, and nothing fires while typing", async ({
  page,
}) => {
  await open(page);
  await page.getByText("Fix flaky login test").first().click();
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(composer).toBeVisible();

  // Typing in the composer must not trigger shortcuts.
  await composer.click();
  await page.keyboard.type("?n[]g");
  await expect(composer).toHaveValue("?n[]g");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(/#\/s\/s1$/);

  // Outside inputs: "]" steps through the list, "?" opens the cheat-sheet.
  await composer.fill("");
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  await page.keyboard.press("]");
  await expect(page).not.toHaveURL(/#\/s\/s1$/);
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  await expect(help.getByText("Command palette")).toBeVisible();
  // While a dialog is open, plain keys are ignored.
  await page.keyboard.press("g");
  await page.keyboard.press("h");
  await expect(page).not.toHaveURL(/#\/$/);
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);

  await page.keyboard.press("g");
  await page.keyboard.press("h");
  await expect(page).toHaveURL(/#\/$/);
});

test("Esc that dismisses a dropdown does not also leave the session", async ({ page }) => {
  await open(page);
  await page.getByText("Fix flaky login test").first().click();
  await expect(page).toHaveURL(/#\/s\/s1$/);
  await page.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.getByRole("listbox").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page).toHaveURL(/#\/s\/s1$/);
});

test("overview previews requests and follows Inbox questions through a reply", async ({ page }) => {
  const violations = watchCsp(page);
  await open(page);
  const home = page.getByRole("main");
  const needs = home.getByRole("button", { name: "Needs you 4" });
  await needs.click();
  await expect(needs).toHaveAttribute("aria-pressed", "true");
  await expect(home.getByRole("article")).toHaveCount(4);
  await expect(home.getByText(/Flash the rebuilt image now/)).toBeVisible();
  await expect(home.getByRole("link", { name: /Fix flaky login/ })).toHaveAttribute("href", "#/s/s1");
  await home.getByRole("link", { name: /Should the daemon reconnect/ }).click();
  await expect(page).toHaveURL(/#\/inbox\/r4\/i-sleep$/);
  const views = page.getByRole("group", { name: "Session views" });
  await expect(views.getByRole("button", { name: /^Home, 4 need you/ })).toBeVisible();
  await page.getByRole("button", { name: "Wait for the network" }).click();
  await expect(views.getByRole("button", { name: /^Home, 3 need you/ })).toBeVisible();
  await page.getByRole("link", { name: "Happy overview" }).click();
  await expect(home.getByRole("button", { name: "Needs you 3" })).toBeVisible();
  await expect(home.getByText(/Should the daemon reconnect/)).toHaveCount(0);
  expect(violations).toEqual([]);
});

test("phone focus views reach hidden sessions and preserve folder collapse", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await open(page);
  const list = page.getByRole("navigation", { name: "Sessions" });
  const folder = list.getByRole("button", { name: /^Web client,/ });
  const target = list.getByRole("link", { name: /Phone push navigation/ });
  await folder.click();
  await expect(target).toHaveCount(0);
  await listOption(page, /^Needs you/);
  await expect(list.getByRole("link")).toHaveCount(4);
  await expect(target).toHaveAttribute("href", "#/inbox/r5/i-push");
  await page.getByRole("button", { name: "Show all sessions" }).click();
  await expect(folder).toHaveAttribute("aria-expanded", "false");
  await expect(target).toHaveCount(0);
  await list.getByRole("link", { name: /Fix flaky login/ }).click();
  await page.getByRole("button", { name: /Switch session/ }).click();
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await dialog.getByRole("combobox").fill("terraform");
  await dialog.getByRole("option").click();
  await expect(page).toHaveURL(/#\/s\/s3$/);
});

test("brackets follow search results and slash works with the folded rail", async ({ page }) => {
  await open(page);
  await page.keyboard.press("/");
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  await expect(search).toBeFocused();
  await search.fill("web client");
  const results = page.getByRole("navigation", { name: "Sessions" }).getByRole("link");
  await expect(results).toHaveCount(1);
  await search.press("Enter");
  await expect(page).toHaveURL(/#\/s\/s2$/);
  await page.locator("body").press("]");
  await expect(page).toHaveURL(/#\/s\/s2$/);
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await page.locator("body").press("/");
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
});

test("New session in this directory opens the local project", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "New session in this directory" }).first().click();
  await expect(page.getByRole("dialog").getByLabel("Directory")).toHaveValue("/home/denys/src/dotfiles");
});

test("unread session counts follow read state, independently of outstanding requests", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await page.addInitScript(
    ([key, seen]) => localStorage.getItem(key) ?? localStorage.setItem(key, seen),
    [`happy.seen:${MOCK_SERVER}`, JSON.stringify({ s1: demoRecords.length - 20, s6: opsRecords.length - 30 })] as const,
  );
  await linkAndOpen(page, mock);
  const sidebar = page.getByRole("complementary");
  await expect(sidebar.getByRole("button", { name: "Home, 4 need you, 2 unread" })).toBeVisible();
  await listOption(page, /^Unread/);
  const list = sidebar.getByRole("navigation", { name: "Sessions" });
  await expect(list.getByRole("link")).toHaveCount(2);
  await list.getByRole("link", { name: /Fix flaky login/ }).click();
  await expect(sidebar.getByRole("heading", { name: "Unread" })).toBeVisible();
  await expect(list.getByRole("link")).toHaveCount(1);
  await expect(sidebar.getByRole("button", { name: "Home, 4 need you, 1 unread" })).toBeVisible();
});
