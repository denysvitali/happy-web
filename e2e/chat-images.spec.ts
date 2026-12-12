import { expect, test } from "@playwright/test";
import { createMock, linkAndOpen, watchCsp } from "./mock";

// Read on an image file returns a base64 image block; it must show as a
// picture, and Claude Code's "[Image: …]" note records must not render.
test("tool-result images render and image notes are hidden", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByText("Fix flaky login test").first().click();
  await expect(page.getByText("Can you find why the login test is flaky")).toBeVisible();
  for (let i = 0; i < 3; i++) {
    await page.locator("main [data-index]").first().evaluate((el) => {
      let p = el.parentElement;
      while (p && getComputedStyle(p).overflowY !== "auto") p = p.parentElement;
      p?.scrollTo(0, 0);
    });
    await page.waitForTimeout(200);
  }
  await page.getByRole("button", { name: /^Worked for/ }).first().click();
  await page.getByRole("button", { name: /^Read 3 files/ }).first().click();
  await page.getByRole("button", { name: /login\.png/ }).first().click();
  await expect(page.locator('img[src^="data:image/png"]').first()).toBeVisible();
  await expect(page.getByText(/\[Image:/)).toHaveCount(0);
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

test("attachments use the browser image decoder when createImageBitmap is unavailable", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "createImageBitmap", { value: undefined });
  });
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.locator('input[type="file"]').setInputFiles([
    { name: "pixel.png", mimeType: "image/png", buffer: TINY_PNG },
    {
      name: "wide.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1000"><rect width="2000" height="1000"/></svg>'),
    },
  ]);
  const previews = page.getByRole("button", { name: /^View image/ }).locator("img");
  await expect(previews).toHaveCount(2);
  await expect(previews.first()).toHaveAttribute("src", `data:image/png;base64,${TINY_PNG.toString("base64")}`);
  await expect(previews.last()).toHaveAttribute("src", /^data:image\/jpeg;base64,/);
  await expect(previews.last()).toHaveJSProperty("naturalWidth", 1568);
  await expect(previews.last()).toHaveJSProperty("naturalHeight", 784);
});

test("image drafts stay with their session and clear on send", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const message = page.getByRole("textbox", { name: "Message" });
  const remove = page.getByRole("button", { name: /^Remove image/ });
  await message.fill("Check these screenshots");
  const image = { name: "pixel.png", mimeType: "image/png", buffer: TINY_PNG };
  await page.locator('input[type="file"]').setInputFiles([image, { ...image, buffer: Buffer.from("invalid") }, image]);
  await expect(remove).toHaveCount(2);
  await remove.last().click();
  await page.goto("/#/s/s1");
  await expect(message).toHaveValue("");
  await expect(remove).toHaveCount(0);
  await page.goto("/#/s/s2");
  await expect(message).toHaveValue("Check these screenshots");
  await expect(remove).toHaveCount(1);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => mock.sent.length).toBe(1);
  const sent = mock.sent[0]!.record as { content: { type: string }[] };
  expect(sent.content.map((b) => b.type)).toEqual(["text", "image"]);
  await expect(remove).toHaveCount(0);
});

test("Antigravity starting pod lists models immediately and supports picture attachments", async ({ page }) => {
  const mock = createMock();
  mock.sessions.unshift({
    id: "s-agy-starting",
    seq: 1,
    metadata: mock.enc({
      path: "/workspace/happy-web",
      host: "happy-daemon",
      machineId: "m-k8s",
      flavor: "agy",
      runtimeType: "kubernetes",
      podPhase: "Pending",
      repoUrl: "https://github.com/acme/happy-web",
      summary: { text: "Antigravity starting pod" },
    }),
    metadataVersion: 1,
    agentState: null,
    agentStateVersion: 0,
    dataEncryptionKey: null,
    active: true,
    archived: false,
    lifecycleStateCleartext: "starting",
    activeAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastSeq: 0,
  });
  await mock.install(page);
  await linkAndOpen(page, mock);

  await page.getByText("Antigravity starting pod").first().click();
  await expect(page.locator("main").getByText("Pod starting")).toBeVisible();

  // Model list comes immediately from the daemon's get-agy-models RPC while the pod is starting.
  await page.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.getByRole("option", { name: "Gemini 4 Neon (High)" })).toBeVisible();
  await page.getByRole("option", { name: "Gemini 4 Neon (High)" }).click();

  // Image attachment button is enabled for Antigravity and sends base64 image + selected model.
  await expect(page.getByRole("button", { name: "Attach images" })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: TINY_PNG });
  await expect(page.locator('img[src^="data:image/png"]').first()).toBeVisible();
  await page.getByRole("button", { name: "Send" }).click();

  await expect.poll(() => mock.sent.length).toBe(1);
  const sent = mock.sent[0]!.record as { content: { type: string }[]; meta: { model: string } };
  expect(sent.meta.model).toBe("gemini-4-neon-high");
  expect(sent.content.some((b) => b.type === "image")).toBe(true);

  // New session sheet also offers the Antigravity model list immediately.
  await page.getByRole("button", { name: "New session" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Antigravity", { exact: true }).click();
  await dialog.getByRole("button", { name: /^Advanced/ }).click();
  await dialog.getByLabel("Model").click();
  await expect(dialog.getByRole("option", { name: "Gemini 4 Neon (High)" })).toBeVisible();
});

// Antigravity shows the model an image but returns an empty Read result; the
// card fetches the file from the session instead.
test("Antigravity image reads fetch the file from the session", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  const now = Date.now();
  const acp = (data: object) => ({ role: "agent", content: { type: "acp", provider: "agy", data } });
  const records = [
    { role: "user", content: { type: "text", text: "Check the screenshot" } },
    acp({ type: "tool-call", callId: "v1", name: "view_file", kind: "read", input: { AbsolutePath: "/home/denys/src/app/dist/screenshot.png" } }),
    acp({ type: "tool-result", callId: "v1", output: "" }),
    acp({ type: "message", message: "Looks right." }),
  ];
  mock.sessions.unshift({
    ...mock.sessions[0]!,
    id: "s-agy-img",
    metadata: mock.enc({ path: "/home/denys/src/app", host: "laptop", machineId: "m-laptop", flavor: "agy", summary: { text: "Agy image read" } }),
    agentState: null,
    agentStateVersion: 0,
    lastSeq: records.length,
  });
  mock.messages["s-agy-img"] = records.map((r, i) => ({ id: `g${i}`, seq: i + 1, localId: null, createdAt: now - (records.length - i) * 1000, content: JSON.stringify({ t: "encrypted", c: mock.enc(r) }) }));
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s-agy-img");
  await expect(page.getByRole("region", { name: "Conversation" }).getByText("Looks right.")).toBeVisible();
  await page.getByRole("button", { name: /screenshot\.png/ }).first().click();
  const img = page.locator('main img[src^="data:image/png"]').first();
  await expect(img).toBeVisible();
  expect(await img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  expect(mock.rpcCalls.find((c) => c.method === "s-agy-img:bash")?.params).toMatchObject({ stdin: "/home/denys/src/app/dist/screenshot.png\n" });
  await expect(page.getByText("Empty file")).toHaveCount(0);
  expect(violations).toEqual([]);
});
