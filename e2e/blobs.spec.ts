import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { DEMO_IMAGE } from "../src/components/chat/fixtures";
import { encodeBase64 } from "../src/lib/crypto/base64";
import { encryptLegacyBytes } from "../src/lib/crypto/primitives";
import { createMock, linkAndOpen, watchCsp } from "./mock";

/** A chat on s2 whose oldest rows hold images stored apart from them. */
function withBlobs(mock: ReturnType<typeof createMock>, filler: number) {
  const sealed = Buffer.from(encryptLegacyBytes(Buffer.from(DEMO_IMAGE, "base64"), mock.secret));
  const id = createHash("sha256").update(sealed).digest("hex");
  mock.blobs.set(id, sealed);
  const uri = (w: number, h: number) => `happy-blob:${id}?mime=image%2Fpng&w=${w}&h=${h}&bytes=${sealed.length}`;
  const say = (text: string) => ({ role: "agent", content: { type: "codex", data: { type: "message", message: text } } });
  const records = [
    { role: "user", content: [{ type: "text", text: "Compare with this" }, { type: "image", source: { type: "happy-blob", media_type: "image/png", url: uri(1600, 1000) } }] },
    ...Array.from({ length: filler }, (_, i) => say(`Step ${i + 1}\n\n${"Checked another part of the page.\n\n".repeat(6)}`)),
  ];
  mock.messages.s2 = records.map((r, i) => ({ id: `b${i}`, seq: i + 1, localId: null, createdAt: Date.now() - (records.length - i) * 1000, content: mock.enc(r) }));
  mock.sessions.find((s) => s.id === "s2")!.lastSeq = records.length;
  return { id, sealed };
}

test("an image stored apart loads only near the screen, in a box of its size, once", async ({ page }) => {
  test.setTimeout(60_000);
  const violations = watchCsp(page);
  const mock = createMock();
  withBlobs(mock, 25);
  mock.state.blobMisses = 2; // the message can be ahead of its image
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const chat = page.getByRole("region", { name: "Conversation" });
  await expect(chat.getByText("Step 25")).toBeVisible();
  await page.waitForTimeout(500);
  expect(mock.blobReads).toEqual([]);

  const top = async () => page.locator("main [data-index]").first().evaluate((el) => {
    let p = el.parentElement;
    while (p && getComputedStyle(p).overflowY !== "auto") p = p.parentElement;
    p?.scrollTo(0, 0);
  });
  const thumb = chat.getByRole("button", { name: "View image 1" });
  await expect(async () => {
    await top();
    await expect(thumb).toBeInViewport({ timeout: 500 });
  }).toPass();
  await expect(thumb.locator("img")).toHaveCount(0);
  const before = (await thumb.boundingBox())!;
  expect(before.width / before.height).toBeCloseTo(1.6, 1);
  await page.screenshot({ path: "test-results/blob-loading.png" });
  await expect(thumb.locator('img[src^="data:image/png"]')).toHaveJSProperty("naturalWidth", 160, { timeout: 15_000 });
  const after = (await thumb.boundingBox())!;
  expect([after.width, after.height]).toEqual([before.width, before.height]);
  expect(mock.blobReads).toHaveLength(3);
  await page.screenshot({ path: "test-results/blob-loaded.png" });
  await thumb.click();
  await expect(page.getByRole("dialog").getByAltText("Attached image 1 of 1")).toBeVisible();
  await page.keyboard.press("Escape");

  // The ciphertext is on disk: a reload needs no download.
  await page.reload();
  await expect(chat.getByText("Step 25")).toBeVisible();
  await expect(async () => {
    await top();
    await expect(thumb.locator("img")).toBeVisible({ timeout: 500 });
  }).toPass();
  expect(mock.blobReads).toHaveLength(3);
  expect(violations).toEqual([]);
});

test("an agent that reads the compact wire gets compressed text and image references", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  const s2 = mock.sessions.find((s) => s.id === "s2")!;
  s2.metadata = mock.enc({ ...(mock.dec(s2.metadata) as object), wire: 1, wireBy: "1.0.0", version: "1.0.0" });
  await mock.install(page);
  const posted: string[] = [];
  page.on("request", (r) => void (r.method() === "POST" && r.url().endsWith("/messages") && posted.push(r.postData()!)));
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const png = Buffer.concat([Buffer.from(DEMO_IMAGE, "base64"), Buffer.alloc(20_000, 7)]); // decoders ignore what follows IEND
  const text = "Look at this screenshot. ".repeat(100).trim();
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.locator('input[type="file"]').setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: png });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => mock.sent.length).toBe(1);
  const [id] = [...mock.blobs.keys()];
  expect(createHash("sha256").update(mock.blobs.get(id!)!).digest("hex")).toBe(id);
  const content = (mock.sent[0]!.record as { content: { text?: string; source?: { type: string; url: string } }[] }).content;
  expect(content[0]!.text).toBe(text);
  expect(content[1]!.source!.type).toBe("happy-blob");
  expect(content[1]!.source!.url).toContain(`happy-blob:${id}?mime=image%2Fpng&w=160&h=`);
  expect(posted[0]!.length).toBeLessThan(1500);
  expect(violations).toEqual([]);
});

test("compressed rows open, ones with trailing data do not", async ({ page }) => {
  const mock = createMock();
  const seal = (text: string, tail: string) => {
    const json = JSON.stringify({ role: "agent", content: { type: "codex", data: { type: "message", message: text } } });
    return encodeBase64(encryptLegacyBytes(Buffer.concat([Buffer.from([1]), deflateRawSync(json), Buffer.from(tail)]), mock.secret));
  };
  mock.messages.s2 = [seal("Fine and packed", ""), seal("Not to be shown", "junk")].map((content, i) => ({ id: `p${i}`, seq: i + 1, localId: null, createdAt: Date.now(), content }));
  mock.sessions.find((s) => s.id === "s2")!.lastSeq = 2;
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const chat = page.getByRole("region", { name: "Conversation" });
  await expect(chat.getByText("Fine and packed")).toBeVisible();
  await expect(chat.getByText("Not to be shown")).toHaveCount(0);
});
