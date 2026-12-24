import { expect, test } from "@playwright/test";
import { createMock, linkAndOpen, watchCsp, openSearch } from "./mock";

test("inbox: badge, read on open, suggested reply, done", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);

  // Two wait for an answer; the finished goal is only news.
  const inbox = page.getByRole("link", { name: "Inbox, 2 need a reply, 1 unread" });
  await expect(inbox).toHaveText("2");
  await inbox.click();
  const list = page.getByRole("region", { name: "Inbox messages" });
  await expect(list.getByRole("link")).toHaveCount(3);
  await expect(page.getByText("Select a message to read it")).toBeVisible();

  // Newest first; opening a question marks it read and offers its options.
  await list.getByRole("link", { name: /Should the daemon reconnect/ }).click();
  await expect(page.getByRole("heading", { name: /Should the daemon reconnect/ })).toBeVisible();
  await expect(inbox).toBeVisible(); // reading is not answering
  await page.getByRole("group", { name: "Suggested replies" }).getByRole("button", { name: "Wait for the network" }).click();
  await expect(page.getByRole("link", { name: "Inbox, 1 needs a reply, 1 unread" })).toHaveText("1");
  await expect.poll(() => mock.sent.length).toBe(1);
  expect(mock.sent[0]).toMatchObject({ sessionId: "r4", record: { role: "user", content: { type: "text", text: "Re: Should the daemon reconnect immediately after resume, or wait for the network?\n\nWait for the network" } } });
  await expect(page.getByRole("region", { name: "Message", exact: true }).getByText("Wait for the network", { exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Suggested replies" })).toHaveCount(0);

  // Done moves it out of the Inbox folder, and it survives a reload.
  await page.getByRole("region", { name: "Message", exact: true }).getByRole("button", { name: "Done", exact: true }).click();
  await expect(list.getByRole("link")).toHaveCount(2);
  // Filing moves on to the next message instead of leaving an empty pane.
  await expect(page.getByRole("heading", { name: /GitHub token/ })).toBeVisible();
  await list.getByText("Done", { exact: true }).click();
  await expect(list.getByRole("link", { name: /Should the daemon reconnect/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("link", { name: "Inbox, 1 needs a reply, 1 unread" })).toBeVisible();
  expect(violations).toEqual([]);
});

test("inbox: G I opens it and Markdown bodies render", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.locator("body").press("g");
  await page.locator("body").press("i");
  await expect(page).toHaveURL(/#\/inbox$/);
  await page.getByRole("region", { name: "Inbox messages" }).getByRole("link", { name: /Drift report is ready/ }).click();
  await expect(page.getByRole("region", { name: "Message", exact: true }).locator("code", { hasText: "docs/drift-2026-11.md" })).toBeVisible();
  await page.getByRole("link", { name: "Open session" }).click();
  await expect(page).toHaveURL(/#\/s\/s3$/);
});

test("inbox: E files the open message, mark all as done, undo", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/inbox");
  const list = page.getByRole("region", { name: "Inbox messages" });
  await expect(list.getByRole("link")).toHaveCount(3);

  await list.getByRole("link", { name: /Drift report is ready/ }).click();
  await expect(page.getByRole("heading", { name: /Drift report is ready/ })).toBeVisible();
  await page.locator("body").press("e");
  await expect(list.getByRole("link")).toHaveCount(2);

  await page.getByRole("button", { name: "Mark all as done" }).click();
  await expect(page.getByText("You're all caught up")).toBeVisible();
  await expect(page.getByText("2 messages marked as done")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(list.getByRole("link")).toHaveCount(2);
});

test("inbox: Needs reply tracks unanswered questions and blockers through read, reply, done and undo", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/inbox");
  const list = page.getByRole("region", { name: "Inbox messages" });
  const thread = page.getByRole("region", { name: "Message", exact: true });
  const filter = list.getByRole("radiogroup", { name: "Folder" });
  await filter.getByText("Needs reply · 2").click();
  await expect(list.getByRole("link")).toHaveCount(2);
  await expect(list.getByRole("link", { name: /Drift report/ })).toHaveCount(0);

  await list.getByRole("link", { name: /Should the daemon reconnect/ }).click();
  await expect(page.getByRole("link", { name: "Inbox, 2 need a reply, 1 unread" })).toBeVisible();
  await expect(filter.getByRole("radio", { name: "Needs reply · 2" })).toBeChecked();
  await thread.getByRole("button", { name: "Wait for the network" }).click();
  await expect(filter.getByRole("radio", { name: "Needs reply · 1" })).toBeChecked();
  await expect(list.getByRole("link")).toHaveCount(1);
  await expect(thread.getByText("Wait for the network", { exact: true })).toBeVisible();
  await expect(thread.getByRole("heading", { name: /Should the daemon reconnect/ })).toBeVisible();

  await list.getByRole("link", { name: /GitHub token/ }).click();
  await thread.getByRole("button", { name: "Done", exact: true }).click();
  await expect(list.getByText("No replies pending")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(list.getByRole("link", { name: /GitHub token/ })).toBeVisible();

  // A deep link outside the retained filter reveals the corresponding row.
  await page.goto("/#/inbox/s3/i-drift");
  await expect(filter.getByRole("radio", { name: "Inbox · 3" })).toBeChecked();
  await expect(list.getByRole("link", { name: /Drift report/ })).toHaveAttribute("aria-current", "page");
});

test("inbox: a phone returns to Needs reply after answering", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/inbox");
  const filter = page.getByRole("radiogroup", { name: "Folder" });
  await filter.getByText("Needs reply · 2").click();
  await expect(filter.getByText("Done", { exact: true })).toBeInViewport();
  await page.getByRole("link", { name: /Should the daemon reconnect/ }).click();
  await page.getByRole("button", { name: "Wait for the network" }).click();
  await expect(page.getByRole("article").getByText("Wait for the network", { exact: true })).toBeInViewport();
  await page.getByRole("link", { name: "Back to Inbox" }).click();
  await expect(filter.getByRole("radio", { name: "Needs reply · 1" })).toBeChecked();
  await expect(page.getByRole("link", { name: /GitHub token/ })).toBeVisible();
});

test("phone Home remembers the view, defers and restores a result, and keeps All available", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  const tabs = page.getByRole("group", { name: "Session views" });
  const home = tabs.getByRole("button", { name: /^Home\b/ });
  await home.click();
  const list = page.getByRole("navigation", { name: "Sessions" });
  const report = list.getByRole("link", { name: /Terraform drift report/ });
  await expect(report).toHaveAttribute("href", "#/inbox/s3/i-drift");
  const search = await openSearch(page);
  await search.fill("nvim");
  await expect(list.getByRole("link", { name: /Port nvim/ })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(home).toHaveAttribute("aria-pressed", "true");
  await list.getByRole("button", { name: "Later for Terraform drift report" }).click();
  await page.getByRole("menuitem", { name: "In an hour" }).click();
  await expect(report).toHaveCount(0);
  await page.reload();
  await expect(home).toHaveAttribute("aria-pressed", "true");
  await list.getByRole("button", { name: "Later 1" }).click();
  await list.getByRole("button", { name: "Return Terraform drift report to Home" }).click();
  await list.getByRole("button", { name: "Done with Terraform drift report" }).click();
  await expect(report).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).last().click();
  await expect(report).toBeVisible();
  await tabs.getByRole("button", { name: /^Sessions/ }).click();
  await expect(list.getByRole("link", { name: /Port nvim/ })).toBeVisible();
  await page.reload();
  await expect(home).toHaveAttribute("aria-pressed", "false");
});

test("phone Home previews the original request and keeps live approvals in chat", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: /^Home\b/ }).click();
  const list = page.getByRole("navigation", { name: "Sessions" });
  const approval = list.getByRole("link", { name: /Fix flaky login test/ });
  await approval.click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("Your last request")).toBeVisible();
  await expect(sheet.getByText("Can you find why the login test is flaky and fix it?")).toBeVisible();
  await expect(sheet.getByText("Approval requested")).toBeVisible();
  await expect(sheet.getByRole("textbox", { name: "Quick reply" })).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "Done", exact: true })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toBeHidden();
  await expect(approval).toBeVisible();
  await approval.click();
  await sheet.getByRole("button", { name: "Open chat" }).click();
  await expect(page).toHaveURL(/#\/s\/s1$/);
  expect(mock.sent).toHaveLength(0);
});

test("phone Home edits a suggested answer and sends it to the correct Inbox thread", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  const home = page.getByRole("button", { name: /^Home\b/ });
  await home.click();
  const list = page.getByRole("navigation", { name: "Sessions" });
  const question = list.getByRole("link", { name: /Investigate why the daemon/ });
  await question.click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: "Wait for the network" }).click();
  const draft = sheet.getByRole("textbox", { name: "Quick reply" });
  await expect(draft).toHaveValue("Wait for the network");
  expect(mock.sent).toHaveLength(0);
  await draft.fill("Wait for the network and log the delay.");
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toBeHidden();
  await question.click();
  await expect(draft).toHaveValue("Wait for the network and log the delay.");
  await sheet.getByRole("button", { name: "Send reply" }).click();
  await expect(sheet).toBeHidden();
  await expect(home).toHaveAttribute("aria-pressed", "true");
  await expect(question).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Inbox, 1 needs a reply, 1 unread" })).toBeVisible();
  expect(mock.sent).toHaveLength(1);
  expect(mock.sent[0]).toMatchObject({
    sessionId: "r4",
    record: { role: "user", content: { type: "text", text: "Re: Should the daemon reconnect immediately after resume, or wait for the network?\n\nWait for the network and log the delay." } },
  });
  await list.getByRole("link", { name: /Terraform drift report/ }).click();
  await sheet.getByRole("button", { name: "Open Inbox" }).click();
  await expect(page).toHaveURL(/#\/inbox\/s3\/i-drift$/);
  expect(violations).toEqual([]);
});

test("Home keeps a failed reply editable and prevents Done during delivery", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: /^Home\b/ }).click();
  await page.getByRole("link", { name: /Investigate why the daemon/ }).click();
  const sheet = page.getByRole("dialog");
  const draft = sheet.getByRole("textbox", { name: "Quick reply" });
  await draft.fill("Please wait");
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  await page.route("**/v3/sessions/r4/messages**", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await pending;
    await route.abort();
  });
  const send = sheet.getByRole("button", { name: "Send reply" });
  const done = sheet.getByRole("button", { name: "Done", exact: true });
  await send.click();
  try {
    await expect(done).toBeDisabled();
    await expect(send).toBeDisabled();
  } finally {
    finish();
  }
  await expect(send).toBeEnabled();
  await expect(done).toBeEnabled();
  await expect(draft).toHaveValue("Please wait");
  expect(mock.sent).toHaveLength(0);
});
