import { expect, test } from "@playwright/test";
import { createMock, linkAndOpen, watchCsp } from "./mock";

test("inbox: badge, read on open, suggested reply, done", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);

  const inbox = page.getByRole("link", { name: "Inbox, 3 unread" });
  await expect(inbox).toBeVisible();
  await inbox.click();
  const list = page.getByRole("region", { name: "Inbox messages" });
  await expect(list.getByRole("link")).toHaveCount(3);
  await expect(page.getByText("Select a message to read it")).toBeVisible();

  // Newest first; opening a question marks it read and offers its options.
  await list.getByRole("link", { name: /Should the daemon reconnect/ }).click();
  await expect(page.getByRole("heading", { name: /Should the daemon reconnect/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "Inbox, 2 unread" })).toBeVisible();
  await page.getByRole("group", { name: "Suggested replies" }).getByRole("button", { name: "Wait for the network" }).click();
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
  await expect(page.getByRole("link", { name: "Inbox, 1 unread" })).toBeVisible();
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
  await expect(page.getByRole("link", { name: "Inbox, 2 unread" })).toBeVisible();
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
