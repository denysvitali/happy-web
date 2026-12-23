import { expect, test } from "@playwright/test";
import { statSync } from "node:fs";
import { BIG_FILE_SIZE, createMock, linkAndOpen, watchCsp } from "./mock";

test("files: browse from the session menu, download, oversize", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1");

  await page.locator("header").getByRole("button", { name: "Session actions" }).click();
  await page.getByRole("menuitem", { name: "Browse files" }).click();
  await expect(page.getByRole("button", { name: /^README\.md/ })).toBeVisible();
  await page.getByRole("button", { name: /^dist/ }).click();
  await expect(page).toHaveURL(/files\?path=dist/);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /^index\.html/ }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("index.html");
  expect(mock.rpcCalls.find((c) => c.method === "s1:readFile")?.params).toEqual({ path: "/home/denys/src/app/dist/index.html" });

  // Images open in the viewer instead of downloading, and still download from it.
  await page.getByRole("button", { name: /^screenshot\.png/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator('img[alt="screenshot.png"]')).toBeVisible();
  expect(await dialog.locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  const saved = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download image" }).click();
  expect((await saved).suggestedFilename()).toBe("screenshot.png");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();

  // Over the limit: a toast.
  await page.getByRole("button", { name: /^trace\.zip/ }).click();
  await expect(page.getByText(/can't be downloaded/)).toBeVisible();

  await page.getByRole("button", { name: ".." }).click();
  await expect(page.getByRole("button", { name: /^package\.json/ })).toBeVisible();
  expect(violations).toEqual([]);
});

test("files: upload several, asking before replacing", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1/files");
  await expect(page.getByRole("button", { name: /^README\.md/ })).toBeVisible();

  const files = [
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") },
    { name: "README.md", mimeType: "text/markdown", buffer: Buffer.from("# new") },
  ];
  await page.locator('input[type="file"]').setInputFiles(files);
  await expect(page.getByRole("dialog", { name: "Replace README.md?" })).toBeVisible();
  await page.getByRole("button", { name: "Skip them" }).click();
  await expect(page.getByText("Uploaded 1 file to app")).toBeVisible();
  const writes = mock.rpcCalls.filter((c) => c.method === "s1:writeFile").map((c) => c.params);
  expect(writes).toEqual([{ path: "/home/denys/src/app/notes.txt", content: btoa("hello"), expectedHash: "" }]);

  // Replacing overwrites (no expectedHash).
  await page.locator('input[type="file"]').setInputFiles([files[1]!]);
  await page.getByRole("button", { name: "Replace" }).click();
  await expect.poll(() => mock.rpcCalls.filter((c) => c.method === "s1:writeFile").length).toBe(2);
  expect(mock.rpcCalls.filter((c) => c.method === "s1:writeFile")[1]!.params).toEqual({ path: "/home/denys/src/app/README.md", content: btoa("# new") });
  expect(violations).toEqual([]);
});

test("files: an upload keeps going after leaving the files page, and closing the tab asks first", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  const held: (() => void)[] = [];
  let hold = true;
  await mock.install(page, {
    rpc: {
      // Chunks after the first wait until the test lets them through.
      bash: async (p) => {
        const { command } = p as { command: string };
        if (hold && /seek=[1-9]/.test(command)) await new Promise<void>((r) => held.push(r));
        return mock.bash(p);
      },
    },
  });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1/files");
  await expect(page.getByRole("button", { name: /^README\.md/ })).toBeVisible();
  const big = { name: "app.apk", mimeType: "application/octet-stream", buffer: Buffer.alloc(5 * 1024 * 1024) }; // two chunks
  const next = { name: "next.txt", mimeType: "text/plain", buffer: Buffer.from("next") };
  await page.locator('input[type="file"]').setInputFiles([big, next]);
  await expect(page.getByText("59% of 5 MB")).toBeVisible();

  // A waiting file leaves the list as soon as it is cancelled.
  await page.getByRole("button", { name: "Cancel uploading next.txt" }).click();
  await expect(page.getByText("next.txt")).toBeHidden();

  await page.getByRole("link", { name: "Back to the chat" }).click();
  await expect(page).not.toHaveURL(/files/);
  const asked = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();

  // Back on the page it is still there; picking it again doesn't start it twice.
  await page.goto("/#/s/s1/files");
  await expect(page.getByText("59% of 5 MB")).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles([big]);
  await expect(page.getByText("app.apk (already uploading)")).toBeVisible();
  await page.getByRole("link", { name: "Back to the chat" }).click();
  await expect(page).not.toHaveURL(/files/);

  hold = false;
  held.forEach((r) => r());
  await expect(page.getByText("Uploaded 1 file to app")).toBeVisible();
  const commands = mock.rpcCalls.filter((c) => c.method === "s1:bash").map((c) => (c.params as { command: string }).command);
  expect(commands.filter((c) => c.includes("seek="))).toHaveLength(2);
  expect(commands.filter((c) => c.includes("mv -f"))).toHaveLength(1);
  expect(mock.rpcCalls.some((c) => c.method === "s1:writeFile")).toBe(false);
  expect(violations).toEqual([]);
});

test("files: create and delete folders", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1/files");
  await expect(page.getByRole("button", { name: /^README\.md/ })).toBeVisible();
  const shell = () => mock.rpcCalls.filter((c) => c.method === "s1:bash").map((c) => c.params as { command: string; stdin: string });

  await page.getByRole("button", { name: "New directory" }).click();
  await page.getByRole("dialog", { name: "New directory" }).getByRole("textbox").fill("build output");
  await page.getByRole("button", { name: "Create" }).click();
  await expect.poll(() => shell().length).toBe(1);
  expect(shell()[0]).toMatchObject({ command: 'IFS= read -r p && mkdir -- "$p"', stdin: "/home/denys/src/app/build output\n" });

  await page.getByRole("button", { name: "Actions for dist" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await expect(page.getByRole("dialog", { name: "Delete dist?" })).toContainText("everything in it");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(() => shell().length).toBe(2);
  expect(shell()[1]).toMatchObject({ command: 'IFS= read -r p && rm -rf -- "$p"', stdin: "/home/denys/src/app/dist\n" });
  expect(violations).toEqual([]);
});

test("files: unavailable while the session isn't running", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s3/files");
  await expect(page.getByText("Files unavailable")).toBeVisible();
});

// navigator.onLine lies on VPN-only routes: a stray `offline` event must not
// park queries (TanStack's default networkMode) while the server is reachable.
test("files: a browser 'offline' event doesn't stall the listing", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1");
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page.locator("header").getByRole("button", { name: "Session actions" }).click();
  await page.getByRole("menuitem", { name: "Browse files" }).click();
  await expect(page.getByRole("button", { name: /^README\.md/ })).toBeVisible();
});

// Big files stream through public/download-sw.js into the browser's own
// download, never a Blob in RAM or the storage quota.
test("files: big downloads stream through the service worker", async ({ page }) => {
  test.setTimeout(120_000);
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1/files?path=dist");
  const download = page.waitForEvent("download", { timeout: 60_000 });
  await page.getByRole("button", { name: /^firmware\.bin/ }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("firmware.bin");
  expect(file.url()).toMatch(/\/dl\/[0-9a-f-]{36}\/firmware\.bin$/);
  const path = await file.path();
  expect(statSync(path).size).toBe(BIG_FILE_SIZE);
  await expect(page.getByRole("button", { name: /^firmware\.bin/ })).not.toContainText("%");
  expect(violations).toEqual([]);
});

test("files: a download keeps going after leaving the files page", async ({ page }) => {
  test.setTimeout(120_000);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1/files?path=dist");
  const download = page.waitForEvent("download", { timeout: 60_000 });
  await page.getByRole("button", { name: /^firmware\.bin/ }).click();
  await expect(page.getByRole("button", { name: /^firmware\.bin/ })).toContainText("%");
  await page.locator("header").getByRole("button", { name: "Back" }).or(page.getByRole("link", { name: "Chat" })).first().click();
  await expect(page).not.toHaveURL(/files/);
  const file = await download;
  expect(statSync(await file.path()).size).toBe(BIG_FILE_SIZE);
  expect(mock.rpcCalls.filter((c) => c.method === "s1:bash").length).toBeGreaterThanOrEqual(Math.ceil(BIG_FILE_SIZE / (768 * 1024)));
});

test("files: browse above the session up to / and download read-only files", async ({ page }) => {
  const mock = createMock();
  await mock.install(page, {
    rpc: {
      bash: (params) => {
        const { command, stdin } = params as { command: string; stdin: string };
        if (command.includes("stat -L")) return { success: true, stdout: "5 1 then" };
        const data: Record<string, string> = {
          "/home/denys/src": "d 0 0 app\0",
          "/home/denys": "d 0 0 src\0",
          "/home": "d 0 0 denys\0",
          "/": "d 0 0 etc\0d 0 0 private\0",
          "/etc": "f 5 0 hello.txt\0",
          "/etc/hello.txt": btoa("hello"),
        };
        const stdout = data[stdin.trim()];
        return stdout === undefined ? { success: false, stderr: "Permission denied", exitCode: 1 } : { success: true, stdout };
      },
    },
  });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1/files");
  const up = page.getByRole("button", { name: "..", exact: true });
  await up.click();
  await expect(page.getByRole("button", { name: "Upload files" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Actions for app" })).toBeHidden();
  await page.getByRole("button", { name: "app", exact: true }).click();
  await expect(page.getByRole("button", { name: "Upload files" })).toBeVisible();
  for (let i = 0; i < 4; i++) await up.click();
  await page.getByRole("button", { name: "private" }).click();
  await expect(page.getByText("Permission denied")).toBeVisible();
  await up.click();
  await expect(up).toBeHidden();
  await page.getByRole("button", { name: "etc" }).click();
  await page.reload();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /^hello.txt/ }).click();
  expect(statSync(await (await download).path()).size).toBe(5);
  expect(mock.rpcCalls.some((c) => c.method === "s1:readFile")).toBe(false);
});
