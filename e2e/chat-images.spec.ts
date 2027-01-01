import { expect, test } from "@playwright/test";
import { statSync } from "node:fs";
import { DEMO_IMAGE } from "../src/components/chat/fixtures";
import { BIG_FILE_SIZE, createMock, createMockWithReply, linkAndOpen, watchCsp } from "./mock";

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

// 2000x1000, a red to blue gradient with a green top left corner. Chromium cannot decode HEIC.
const HEIC = Buffer.from(
  "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAUBtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAAA5waXRtAAAAAAABAAAAImlsb2MAAAAAREAAAQABAAAAAAFkAAEAAAAAAAAEYwAAACNpaW5mAAAAAAABAAAAFWluZmUCAAAAAAEAAGh2YzEAAAAAwGlwcnAAAACiaXBjbwAAAHZodmNDAQNwAAAAAAAAAAAAePAA/P34+AAADwMgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAeLoCQCEAAQApQgEBA3AAAAMAkAAAAwAAAwB4oAPogD6WW6kkprmwIAAAAwAgAAADACEiAAEAB0QBwXKwYkAAAAAUaXNwZQAAAAAAAAfQAAAD6AAAABBwaXhpAAAAAAMICAgAAAAWaXBtYQAAAAAAAAABAAEDgQKDAAAEa21kYXQAAARfKAGvGQgIbUVKTUI/rDEuLy4uLSssgPd8hTe07vmf/Nd2/53BXis/yxso86gHCF6EWdgwHEPiN8JAMS6J/a2wNJfLsK2i7SylXHFGUPMEOjOxm7pGKLQin5qXKOxBzejQOMnogKNrIAFOCkGKAAADAAADAAADAAADAAADAAADAAADAEskprc6gHqFaPIAdN9O3H3+4fK84wCRnYergdWcDmbwfcxgHcYn3I84kFrv8AAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwBJQJMFqOAAAAMA9YpedwT/UH+QHFAZeGyEktRn+7+22ec+TSxowd079AdJ8Wk/u89E9AAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwDMgIcAAAMAAAMCU5accboK/w5P/024BTqxBh2ZP/1P5l48C0+BqqacBXU8Yk4JbJybR9p6eYegAAADAAADAAADAAADAAADAAADAAADAAAgYAAAAwAAAwCHD/UIbZ9FVy8pj7tPHOYEIPc9Sc4Hs4bcvPs6D3VOb+gAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMA22AAAAMAAAf2/4coCtPFzsCeoQC/6ifxi7pCgUKXUjiIjaMHROY0tnbAAAADAAADAAADAAADAAADAAADAAADAFR8feH990+NuP3C3xmLddG3YjbzBmhcX8DtOMkhBNN6oDKk7GQ3PhiwImIvb/mePQlBHFsrr2axklRpY86H6n9SbAH3HvPpun5HlGWH/sY/3+P0ALKtyvbZ4ynkITyGs6WvkKki071Svn4k8VatuSTcNigZVesMR7MKWEMmDTawh3hq6RFBIbGQnpAFrl92vUxy2e60OeHEPPSy557a3FRwqndwh/iZY4QbtT+T8IDuQo0W6Wjv/vjyB6NyCNAQI8gAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAkrgPg/OZC2uNHm48ycQ2wZMAAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwI25PVV2538mO01usUPJiUBgAAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwMi8sEyhSvgqe7PpfFTm8AAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMA9oDdarsx5IXkcTikQk8GTkAAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAeIgPC59EEzoc8bzK0URPAAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMBeKAwMlmSXgG7jEhpH/aAAAADAAADAAADAAADAAADAAADAAADAAADAAADAAAu5DWVCRd1Mr3GXqumDwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwCp+EVm7Js8h2ZxnAGCsoAAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAAMAAARc",
  "base64",
);

test("HEIC photos attach as JPEG, even without a type", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.locator('input[type="file"]').setInputFiles([
    { name: "IMG_0001.HEIC", mimeType: "image/heic", buffer: HEIC },
    { name: "IMG_0002.heic", mimeType: "application/octet-stream", buffer: HEIC },
    { name: "broken.heic", mimeType: "image/heic", buffer: HEIC.subarray(0, 200) },
  ]);
  const previews = page.getByRole("button", { name: /^View image/ }).locator("img");
  await expect(page.getByText("Could not read one image.")).toBeVisible({ timeout: 15_000 });
  await expect(previews).toHaveCount(2);
  await expect(previews.last()).toHaveAttribute("src", /^data:image\/jpeg;base64,/);
  await expect(previews.last()).toHaveJSProperty("naturalWidth", 1568);
  await expect(previews.last()).toHaveJSProperty("naturalHeight", 784);
  const corner = await previews.last().evaluate((img: HTMLImageElement) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return [...ctx.getImageData(50, 50, 1, 1).data];
  });
  expect(corner[1]).toBeGreaterThan(200);
  expect(corner[0]).toBeLessThan(60);
  expect(corner[2]).toBeLessThan(60);
  expect(violations).toEqual([]);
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

test("images too big for one message are stored in the session and shown from there", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  // Valid PNG, padded past the message cap: decoders ignore what follows IEND.
  const big = Buffer.concat([TINY_PNG, Buffer.alloc(1_800_000)]);
  const path = "/tmp/happy-image-Ab12Cd34/image-1.png";
  let stored = "";
  await mock.install(page, {
    rpc: {
      "s2:bash": (p) => {
        const { command, stdin } = p as { command: string; stdin: string };
        const ok = (stdout: string) => ({ success: true, stdout, stderr: "", exitCode: 0 });
        if (command.includes("mktemp")) {
          stored = stdin;
          return ok(path);
        }
        if (stdin !== `${path}\n`) return mock.bash(p);
        return ok(command.includes("wc -c") ? `${TINY_PNG.length}\n1\n` : TINY_PNG.toString("base64"));
      },
    },
  });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("textbox", { name: "Message" }).fill("Check this screenshot");
  await page.locator('input[type="file"]').setInputFiles({ name: "big.png", mimeType: "image/png", buffer: big });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => mock.sent.length).toBe(1);
  expect(stored).toBe(`image-1.png\n${big.toString("base64")}`);
  const { record, localId } = mock.sent[0]!;
  expect(record).toMatchObject({ content: { type: "text", text: `Check this screenshot\n\n[Image attached by the user, open this file to see it: ${path}]` } });

  // Once the row is on the server, the picture comes from the session.
  mock.messages.s2 = [{ id: "big", seq: 1, localId, createdAt: Date.now(), content: mock.enc(record) }];
  mock.sessions.find((s) => s.id === "s2")!.lastSeq = 1;
  await page.reload();
  const chat = page.getByRole("region", { name: "Conversation" });
  await expect(chat.getByText("Check this screenshot")).toBeVisible();
  await expect(chat.getByRole("button", { name: /^View image/ }).locator("img")).toHaveJSProperty("naturalWidth", 1);
  await expect(chat.getByText(/happy-image/)).toHaveCount(0);
  await page.screenshot({ path: "test-results/stored-image.png" });
  expect(violations).toEqual([]);
});

for (const [agent, flavor, model, id] of [
  ["Antigravity", "agy", "Gemini 4 Neon (High)", "gemini-4-neon-high"],
  ["Perplexity", "perplexity", "Test Mode", "test-mode"],
] as const) {
  test(`${agent} starting pod lists models immediately and supports picture attachments`, async ({ page }) => {
    const mock = createMock();
    mock.sessions.unshift({
      id: `s-${flavor}-starting`,
      seq: 1,
      metadata: mock.enc({
        path: "/workspace/happy-web",
        host: "happy-daemon",
        machineId: "m-k8s",
        flavor,
        runtimeType: "kubernetes",
        podPhase: "Pending",
        repoUrl: "https://github.com/acme/happy-web",
        summary: { text: `${agent} starting pod` },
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

    await page.getByText(`${agent} starting pod`).first().click();
    await expect(page.locator("main").getByText("Pod starting")).toBeVisible();

    // Model list comes immediately from the daemon while the pod is starting.
    await page.getByRole("button", { name: /^Model:/ }).click();
    await expect(page.getByRole("option", { name: model })).toBeVisible();
    await page.getByRole("option", { name: model }).click();

    // Image attachment button is enabled and sends base64 image + selected model.
    await expect(page.getByRole("button", { name: "Attach images" })).toBeVisible();
    await page.locator('input[type="file"]').setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: TINY_PNG });
    await expect(page.locator('img[src^="data:image/png"]').first()).toBeVisible();
    await page.getByRole("button", { name: "Send" }).click();

    await expect.poll(() => mock.sent.length).toBe(1);
    const sent = mock.sent[0]!.record as { content: { type: string }[]; meta: { model: string } };
    expect(sent.meta.model).toBe(id);
    expect(sent.content.some((b) => b.type === "image")).toBe(true);

    // New session sheet also offers the model list immediately.
    await page.getByRole("button", { name: "New session" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText(agent, { exact: true }).click();
    await dialog.getByRole("button", { name: /^Advanced/ }).click();
    await dialog.getByLabel("Model").click();
    await expect(dialog.getByRole("option", { name: model })).toBeVisible();
  });
}

test("OpenCode sessions take picture attachments", async ({ page }) => {
  const mock = createMock();
  const session = mock.sessions[0]!;
  session.metadata = mock.enc({ ...(mock.dec(session.metadata) as object), flavor: "opencode", summary: { text: "OpenCode pictures" } });
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByText("OpenCode pictures").first().click();

  await expect(page.getByRole("button", { name: "Attach images" })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: TINY_PNG });
  await page.getByRole("button", { name: "Send", exact: true }).click();

  await expect.poll(() => mock.sent.length).toBe(1);
  const sent = mock.sent[0]!.record as { content: { type: string }[] };
  expect(sent.content.some((b) => b.type === "image")).toBe(true);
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

// Codex reads files with shell commands and names the images it views. Its
// daemon passes on Codex's own labels, and the picture the model saw: it shows
// even after the session stopped, when the file is out of reach.
test("Codex file reads and image views show as reads, picture included", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  const codex = (data: object) => ({ role: "agent", content: { type: "codex", data } });
  const cmd = "nl -ba src/lamp.ts | sed -n '1,2p'";
  const records = [
    { role: "user", content: { type: "text", text: "Does the lamp look right?" } },
    codex({ type: "tool-call", callId: "c1", toolName: "CodexBash", args: { command: [`/bin/bash -lc "${cmd}"`], parsed_cmd: [{ type: "read", cmd, name: "lamp.ts", path: "/workspace/happy-web/src/lamp.ts" }] } }),
    codex({ type: "tool-result", callId: "c1", result: { stdout: "     1\texport const lamp = 1;\n     2\texport const glow = 2;\n", exitCode: 0, status: "completed" } }),
    codex({ type: "tool-call", callId: "c2", name: "view_image", input: { path: "/tmp/lamp.png" } }),
    codex({ type: "tool-call-result", callId: "c2", output: { content: [{ type: "image", mimeType: "image/png", data: DEMO_IMAGE }] } }),
    codex({ type: "message", message: "It glows as it should." }),
    { role: "agent", content: { type: "event", data: { type: "ready" } } },
  ];
  mock.messages.s2 = records.map((r, i) => ({ id: `x${i}`, seq: i + 1, localId: null, createdAt: Date.now() - (records.length - i) * 1000, content: mock.enc(r) }));
  Object.assign(mock.sessions.find((s) => s.id === "s2")!, { lastSeq: records.length, active: false });
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const chat = page.getByRole("region", { name: "Conversation" });
  await expect(chat.getByText("It glows as it should.")).toBeVisible();
  await chat.getByRole("button", { name: "Read 2 files" }).click();
  await chat.getByRole("button", { name: /^Read .*src\/lamp\.ts$/ }).click();
  await expect(chat.getByText("export const glow = 2;")).toBeVisible();
  await chat.getByRole("button", { name: /^Read \/tmp\/lamp\.png$/ }).click();
  await expect(chat.locator('img[src^="data:image/png"]')).toHaveJSProperty("naturalWidth", 160);
  await page.screenshot({ path: "test-results/codex-reads.png" });
  expect(mock.rpcCalls.filter((c) => c.method === "s2:bash")).toHaveLength(0);
  expect(violations).toEqual([]);
});

test("sandbox images load inline from the replying session and open in the lightbox", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMockWithReply([
    "![Updated charging dashboard](sandbox:/tmp/charging.png)",
    "![Missing image](sandbox:/tmp/missing%20image.png)",
    "![Non-image](sandbox:/tmp/notes.txt) ![Invalid path](sandbox:/tmp/bad%0Aname.png)",
    "[Ordinary link](sandbox:/tmp/other.png)",
  ].join("\n\n"));
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");

  const chat = page.getByRole("region", { name: "Conversation" });
  await expect(chat.getByAltText("Updated charging dashboard")).toHaveJSProperty("naturalWidth", 160);
  await expect(chat).toContainText("Missing image · Couldn't load image");
  await expect(chat).toContainText("Non-image Invalid path");
  await expect(chat.locator('[href^="sandbox:"], [src^="sandbox:"]')).toHaveCount(0);
  const paths = mock.rpcCalls.filter((c) => c.method === "s2:bash").map((c) => (c.params as { stdin: string }).stdin);
  expect(new Set(paths)).toEqual(new Set(["/tmp/charging.png\n", "/tmp/missing image.png\n"]));
  await chat.getByAltText("Updated charging dashboard").click();
  await expect(page.getByRole("dialog").getByAltText("charging.png")).toBeVisible();
  expect(violations).toEqual([]);
});

test("sandbox links open session files only on click", async ({ page }) => {
  const mock = createMockWithReply([
    "[Preview the updated UI](sandbox:/tmp/view360.png)",
    "[Notes](sandbox:/tmp/my%20notes.txt)",
    "[Invalid](sandbox:/tmp/%2e%2e/bad.png)",
    "[Missing](sandbox:/tmp/gone.png)",
  ].join("\n\n"));
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const chat = page.getByRole("region", { name: "Conversation" });
  const preview = chat.getByRole("button", { name: "Preview the updated UI" });
  await expect(preview).toBeVisible();
  await expect(chat.getByRole("button", { name: "Invalid" })).toHaveCount(0);
  expect(mock.rpcCalls.filter((c) => c.method === "s2:bash")).toHaveLength(0);
  await preview.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByAltText("view360.png")).toHaveJSProperty("naturalWidth", 160);
  await page.keyboard.press("Escape");
  await expect(preview).toBeFocused();
  await chat.getByRole("button", { name: "Notes" }).click();
  await expect(dialog).toContainText("Hello world");
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download file" }).click();
  expect((await download).suggestedFilename()).toBe("my notes.txt");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await chat.getByRole("button", { name: "Missing" }).click();
  await expect(dialog).toContainText("file not found");
});

test("HTML attachments render styled, interactive documents in an isolated frame", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const violations = watchCsp(page);
  const html = `<!doctype html>
    <style>body { font: 16px system-ui; padding: 12px } h1 { color: #156452; font-size: 24px }</style>
    <h1>Layout review</h1><button>Next scene</button>
    <script>
      document.querySelector("button").onclick = () => {
        document.querySelector("h1").textContent = "Scene 2";
      };
    </script>`;
  const mock = createMockWithReply("[Review](sandbox:/tmp/review.HTML)");
  await mock.install(page, {
    rpc: {
      bash: (p) => ({
        success: true, stderr: "", exitCode: 0,
        stdout: (p as { command: string }).command.includes("wc -c") ? `${html.length}\nversion\n` : btoa(html),
      }),
    },
  });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Download file" })).toBeVisible();
  const doc = dialog.frameLocator("iframe").frameLocator("iframe");
  const heading = doc.getByRole("heading");
  await expect(heading).toHaveCSS("color", "rgb(21, 100, 82)");
  expect(await heading.evaluate(() => window.origin)).toBe("null");
  await doc.getByRole("button").click();
  await expect(heading).toHaveText("Scene 2");
  await dialog.getByRole("button", { name: "Close preview" }).click();
  await expect(dialog).toBeHidden();
  expect(violations).toEqual([]);
});

test("reopening a file re-reads it only when its contents changed", async ({ page }) => {
  let text = "first run";
  let reads = 0;
  const mock = createMockWithReply("[Notes](sandbox:/tmp/notes.txt)");
  await mock.install(page, {
    rpc: {
      bash: (p) => {
        const ok = (stdout: string) => ({ success: true, stdout, stderr: "", exitCode: 0 });
        // The text stands in for its checksum.
        if ((p as { command: string }).command.includes("wc -c")) return text ? ok(`${text.length}\n${text}\n`) : { success: false, stdout: "", stderr: "", exitCode: 1 };
        reads++;
        return ok(btoa(text));
      },
    },
  });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const dialog = page.getByRole("dialog");
  const reopen = async (content: string) => {
    await page.getByRole("button", { name: "Notes" }).click();
    await expect(dialog).toContainText(content);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  };
  await reopen("first run");
  await reopen("first run");
  expect(reads).toBe(1);
  text = "other run"; // same length
  await reopen("other run");
  expect(reads).toBe(2);
  text = "";
  await reopen("file not found");
});

test("a linked file too big to preview downloads with progress, even after closing", async ({ page }) => {
  test.setTimeout(120_000);
  const violations = watchCsp(page);
  const mock = createMockWithReply("[Firmware](sandbox:/home/denys/src/app/dist/firmware.bin) ![Huge](sandbox:/tmp/huge.png)");
  await mock.install(page, {
    rpc: {
      // Everything but the oversized picture comes from the default files.
      "s2:bash": (p) => ((p as { stdin: string }).stdin === "/tmp/huge.png\n" ? { success: true, stdout: "400000000\n", stderr: "", exitCode: 0 } : mock.bash(p)),
    },
  });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await expect(page.getByText("Huge · Too big to preview (381 MB)")).toBeVisible();
  await page.getByRole("button", { name: "Firmware" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("128 MB");
  await expect(dialog).toContainText("Preview unavailable");
  const read = () => mock.rpcCalls.filter((c) => (c.params as { command?: string }).command?.includes("skip=")).length;
  expect(read()).toBe(0);
  const download = page.waitForEvent("download", { timeout: 60_000 });
  await dialog.getByRole("button", { name: "Download file" }).click();
  await expect(dialog.getByRole("button", { name: /^Downloading \d+% · Cancel$/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(statSync(await (await download).path()).size).toBe(BIG_FILE_SIZE);
  expect(violations).toEqual([]);
});

test("Mermaid diagrams render as local images with source, invalid fences stay code", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMockWithReply([
    "The dashboard updates when the charger reports a change.",
    "```mermaid\nflowchart LR\n A[Charger] --> B[API] --> C[Dashboard]\n```",
    "```mermaid\nthis is not a diagram\n```",
  ].join("\n\n"));
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const chat = page.getByRole("region", { name: "Conversation" });
  const diagram = chat.getByAltText("Mermaid diagram");
  await expect(diagram).toBeVisible();
  await expect(diagram).toHaveAttribute("src", /^data:image\/svg\+xml,/);
  await expect.poll(() => diagram.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(100);
  await expect(chat.getByText("this is not a diagram")).toBeVisible();
  await expect(chat.getByText(/flowchart LR/)).toBeHidden();
  await chat.getByText("Mermaid source").click();
  await expect(chat.getByText(/flowchart LR/)).toBeVisible();
  await expect(chat.locator("details").getByRole("button", { name: "Copy code" })).toBeVisible();
  expect(violations).toEqual([]);
});

test("only agent replies read sandbox images, with a fresh read per reply even for identical Markdown", async ({ page }) => {
  const text = "![Dashboard](sandbox:/tmp/charging.png)";
  const mock = createMockWithReply(text);
  const rows = mock.messages.s2!;
  const reply = rows[0]!;
  rows.push(
    { ...reply, id: "prompt", seq: 2, content: mock.enc({ role: "user", content: { type: "text", text } }) },
    { ...reply, id: "update", seq: 3 },
  );
  mock.sessions.find((s) => s.id === "s2")!.lastSeq = rows.length;
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await expect(page.getByAltText("Dashboard")).toHaveCount(2);
  const calls = mock.rpcCalls.filter((c) => c.method === "s2:bash" && (c.params as { command: string }).command.includes("wc -c"));
  expect(calls).toHaveLength(2);
});

test("Home and Inbox resolve images from the same session and explain unavailable files", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const violations = watchCsp(page);
  const mock = createMock();
  for (const id of ["s3", "r4"]) {
    const session = mock.sessions.find((s) => s.id === id)!;
    session.active = id === "r4";
    const meta = mock.dec(session.metadata) as { inbox: { body: string }[] };
    meta.inbox[0]!.body = "![Session screenshot](sandbox:/tmp/charging.png)";
    session.metadata = mock.enc(meta);
  }
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: /^Home\b/ }).click();
  await page.getByRole("link", { name: /Investigate why the daemon/ }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByAltText("Session screenshot")).toBeVisible();
  await sheet.getByRole("button", { name: "Open Inbox" }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByAltText("Session screenshot")).toBeVisible();
  await page.goto("/#/inbox/s3/i-drift");
  await expect(page.getByText("Session screenshot · viewable while the session runs")).toBeVisible();
  expect(mock.rpcCalls.filter((call) => call.method.endsWith(":bash")).map((call) => call.method)).toEqual(["r4:bash", "r4:bash", "r4:bash"]); // check, read, re-check
  expect(violations).toEqual([]);
});

test("Perplexity shows thoughts, named image reads and the completed command", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const mock = createMock();
  const session = mock.sessions.find((s) => s.id === "s2")!;
  session.metadata = mock.enc({ ...mock.dec(session.metadata) as object, flavor: "perplexity", model: "test-mode" });
  const call = (callId: string, name: string, description: string, command?: string) =>
    ({ type: "tool-call", callId, name, input: { description, command } });
  const result = (callId: string, output = "", isError = false) => ({ type: "tool-result", callId, output, isError });
  mock.messages.s2 = [
    call("a", "tool", "Let me start by looking at the attached image."), result("a"),
    { type: "message", message: "I'll check the attached image first." },
    call("b", "read_file", "Reading image-1.jpg"), result("b", "File not found", true),
    call("c", "tool", "Let me use the exact path given."), result("c"),
    call("d", "read_file", "Reading image-1.jpg"), result("d"),
    call("e", "bash", "Running git status"), call("e", "bash", "Ran git status", "git status --short"), result("e", "M README.md"),
    { type: "message", message: "The image shows five frames." },
  ].map((data, i) => ({
    id: String(i), seq: i + 1, createdAt: Date.now() + i, localId: null,
    content: mock.enc({ role: "agent", content: { type: "acp", data } }),
  }));
  session.lastSeq = mock.messages.s2.length;
  await mock.install(page, { thinking: ["s2"] });
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  await page.getByRole("button", { name: /Read 2 files, ran 1 command.*1 failed/ }).click();
  await expect(page.getByRole("button", { name: /Thought Let me/ })).toHaveCount(2);
  await page.getByRole("button", { name: /Read image-1.jpg/ }).last().click();
  await expect(page.getByText("Image", { exact: true })).toBeVisible();
  await expect(page.getByText("Empty file")).toHaveCount(0);
  await page.getByRole("button", { name: "Ran git status --short" }).click();
  await expect(page.getByText("M README.md")).toBeVisible();
});
