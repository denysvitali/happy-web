import { expect, test } from "@playwright/test";
import nacl from "tweetnacl";
import { decodeBase64, encodeBase64Url } from "../src/lib/crypto/base64";
import { decryptWithEphemeralKey } from "../src/lib/crypto/primitives";
import { addOldMachines, createMock, linkAndOpen, MOCK_SERVER, watchCsp } from "./mock";

test("machine: check versions, update an agent CLI and the daemon", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await expect(sheet.getByText("v2.1.3 · 2.1.7 available")).toBeVisible();
  await expect(sheet.getByText("v2026.12.27.1798391080+644baad")).toBeVisible();
  // Opening checks once (refresh), then reads the cached status.
  expect(mock.rpcCalls.filter((c) => c.method === "m-laptop:get-provider-versions").map((c) => c.params)).toContainEqual({ refresh: true });

  await sheet.getByRole("button", { name: "Update Claude Code" }).click();
  // Never one tap: an update restarts the daemon.
  expect(mock.rpcCalls.some((c) => c.method === "m-laptop:update-provider")).toBe(false);
  await page.getByRole("dialog", { name: "Update Claude Code on denys@laptop?" }).getByRole("button", { name: "Update", exact: true }).click();
  await expect(sheet.getByText("Updating to 2.1.7…")).toBeVisible();
  expect(mock.rpcCalls.find((c) => c.method === "m-laptop:update-provider")?.params).toEqual({ provider: "claude" });

  await sheet.getByRole("button", { name: "Update Happy daemon" }).click();
  await page.getByRole("dialog", { name: "Update the Happy daemon on denys@laptop?" }).getByRole("button", { name: "Update", exact: true }).click();
  await expect(sheet.getByText("Updating to 0.43.1…")).toBeVisible();
  expect(mock.rpcCalls.some((c) => c.method === "m-laptop:update-daemon")).toBe(true);
  expect(violations).toEqual([]);
});

test("machine: sign in to Antigravity by pasting Google's code", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await expect(sheet.getByText("Not signed in")).toHaveCount(4);

  await sheet.getByRole("button", { name: "Sign in to Antigravity" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Antigravity" });
  await expect(dialog.getByRole("link", { name: "Open Google sign-in" })).toHaveAttribute("href", /^https:\/\/accounts\.google\.com\//);
  await dialog.getByLabel("2. Paste the code Google shows").fill("4/0Abad");
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog.getByText(/Google rejected the authorization code/)).toBeVisible();

  await dialog.getByRole("button", { name: "Start again" }).click();
  await dialog.getByLabel("2. Paste the code Google shows").fill("4/0Agood");
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog).toBeHidden();
  await expect(sheet.getByText(/^Signed in · shared by every Antigravity session/)).toBeVisible();
  expect(mock.rpcCalls.filter((c) => c.method === "m-laptop:agy-auth-complete").map((c) => c.params)).toContainEqual({ flowId: "agy-flow", authResponse: "4/0Agood" });
  expect(violations).toEqual([]);
});

test("machine: sign in to Claude by pasting its code", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await sheet.getByRole("button", { name: "Sign in to Claude" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Claude" });
  await expect(dialog.getByRole("link", { name: "Open Claude sign-in" })).toHaveAttribute("href", /^https:\/\/claude\.com\//);
  await dialog.getByLabel("2. Paste the code Claude shows").fill("good#state");
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog).toBeHidden();
  await expect(sheet.getByText("Signed in · shared by every Claude session")).toBeVisible();
});

test("machine: sign in to Codex with a device code", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await sheet.getByRole("button", { name: "Sign in to Codex" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Codex" });
  await expect(dialog.getByRole("link", { name: "Open OpenAI sign-in" })).toHaveAttribute("href", "https://auth.openai.com/codex/device");
  await expect(dialog.getByText("ABCD-1234")).toBeVisible();
  await expect(dialog).toBeHidden();
  await expect(sheet.getByText("Signed in · dev@example.com · pro")).toBeVisible();
  expect(violations).toEqual([]);
});

test("machine: sign in to Perplexity by approving its link", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await sheet.getByRole("button", { name: "Sign in to Perplexity" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Perplexity" });
  await expect(dialog.getByRole("link", { name: "Open Perplexity sign-in" })).toHaveAttribute("href", /^https:\/\/www\.perplexity\.ai\//);
  await expect(dialog.getByText("Approve only if it shows this code")).toBeVisible();
  await expect(dialog.getByText("WXYZ-5678")).toBeVisible();
  await expect(dialog).toBeHidden();
  await expect(sheet.getByText("Signed in · dev@example.com", { exact: true })).toBeVisible();
  expect(violations).toEqual([]);
});

test("machine: no sign-ins where the daemon has none", async ({ page }) => {
  const mock = createMock();
  await mock.install(page, { unregistered: ["agy-auth-status", "claude-auth-status", "codex-auth-status", "perplexity-auth-status"] });
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await expect(sheet.getByText("v2.1.3 · 2.1.7 available")).toBeVisible();
  await expect(sheet.getByText("Sign-ins")).toHaveCount(0);
});

test("machine: a session's menu opens its machine", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1");
  await page.locator("header").getByRole("button", { name: "Session actions" }).click();
  await page.getByRole("menuitem", { name: "Machine…" }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await expect(sheet.getByText("v2.1.3 · 2.1.7 available")).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Update Claude Code" })).toBeVisible();
});

test("machine: a daemon without self-update is an old daemon, not a failed check", async ({ page }) => {
  const mock = createMock();
  // Production today: provider RPCs exist, get-daemon-version is not registered anywhere.
  await mock.install(page, { unregistered: ["get-daemon-version", "update-daemon"] });
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await expect(sheet.getByText("v2.1.3 · 2.1.7 available")).toBeVisible();
  await expect(sheet.getByText(/this version cannot update itself/)).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Check for updates" })).toBeVisible();
  await expect(sheet.getByText(/Check failed/)).toHaveCount(0);
});

test("machine: a terminal's web login lands on an approve page; one tap links it", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  const terminal = nacl.box.keyPair();
  // What `happy auth login --method web` opens (no hash route).
  await page.goto(`/terminal/connect#key=${encodeBase64Url(terminal.publicKey)}`);
  await expect(page).toHaveURL(/#\/terminal\/connect\?key=/);
  await expect(page.getByText("A terminal wants to join as a machine")).toBeVisible();
  expect(mock.approvals).toEqual([]);
  await page.getByRole("button", { name: "Approve machine" }).click();
  await expect(page.getByText(/Machine approved/)).toBeVisible();
  const [a] = mock.approvals;
  expect(a?.path).toBe("/v1/auth/response");
  expect(decodeBase64(a!.publicKey)).toEqual(terminal.publicKey);
  // The data-key answer: 0x00 || content public key, never the master secret.
  const answer = decryptWithEphemeralKey(decodeBase64(a!.response), terminal.secretKey);
  expect(answer.length).toBe(33);
  expect(answer[0]).toBe(0);
  expect(violations).toEqual([]);
});

test("machine: settings pastes another browser's code; forget drops a machine", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^Link a device/ }).click();
  const sheet = page.getByRole("dialog", { name: "Link a device" });
  await sheet.getByLabel("Link code").fill("happy://terminal?nope");
  await expect(sheet.getByText("That isn't a Happy link code")).toBeVisible();
  const other = nacl.box.keyPair();
  await sheet.getByLabel("Link code").fill(`happy:///account?${encodeBase64Url(other.publicKey)}`);
  await expect(sheet.getByText("Another app wants full access")).toBeVisible();
  await sheet.getByRole("button", { name: "Give full access" }).click();
  await expect(sheet.getByText(/Device linked/)).toBeVisible();
  expect(mock.approvals[0]?.path).toBe("/v1/auth/account/response");
  expect(decryptWithEphemeralKey(decodeBase64(mock.approvals[0]!.response), other.secretKey)).toEqual(mock.secret);
  await sheet.getByRole("button", { name: "Done" }).click();

  const before = mock.machines.length;
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  await page.getByRole("dialog", { name: "denys@laptop" }).getByRole("button", { name: "Forget this machine…" }).click();
  await page.getByRole("dialog", { name: "Forget denys@laptop?" }).getByRole("button", { name: "Forget", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "denys@laptop" })).toHaveCount(0);
  expect(mock.machines.length).toBe(before - 1);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await expect(page.getByRole("button", { name: /^denys@laptop/ })).toHaveCount(0);
});

test("machine: rename sticks as the user's name; reset hands it back", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  // A write this tab never saw (the daemon's): the rename edits fresh metadata, so it survives.
  const laptop = mock.machines.find((m) => m.id === "m-laptop")!;
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^denys@laptop/ }).click();
  const sheet = page.getByRole("dialog", { name: "denys@laptop" });
  await expect(sheet.getByText("Name from the machine")).toBeVisible();
  laptop.metadata = mock.enc({ ...(mock.dec(laptop.metadata) as object), sandboxEnabled: true });
  laptop.metadataVersion = 5;
  await sheet.getByRole("button", { name: "Rename", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Rename machine" });
  await form.getByLabel("Name").fill("Work laptop");
  await form.getByRole("button", { name: "Rename" }).click();
  const renamed = page.getByRole("dialog", { name: "Work laptop" });
  await expect(renamed.getByText("Named by you")).toBeVisible();
  expect(mock.dec(laptop.metadata)).toMatchObject({ displayName: "Work laptop", displayNameByUser: true, sandboxEnabled: true, host: "laptop" });
  expect(laptop.metadataVersion).toBe(6);

  await renamed.getByRole("button", { name: "Reset" }).click();
  await expect(page.getByRole("dialog", { name: "laptop" }).getByText("Name from the machine")).toBeVisible();
  expect(mock.dec(laptop.metadata)).not.toHaveProperty("displayName");
});

test("machine: a session continues after restart with a message", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s1");
  const menu = page.locator("header").getByRole("button", { name: "Session actions" });
  await menu.click();
  await page.getByRole("menuitem", { name: "After restart…" }).click();
  const dialog = page.getByRole("dialog", { name: "Continue after restart" });
  await dialog.getByRole("switch").check({ force: true });
  await dialog.getByRole("textbox", { name: "Message" }).fill("  run the test suite  ");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Will continue after restart")).toBeVisible();
  expect(mock.rpcCalls.find((c) => c.method === "m-laptop:session-startup-resume-set")?.params).toEqual({ sessionId: "s1", enabled: true, message: "run the test suite" });
  // The menu shows it is on, and the form reopens with the saved message.
  await menu.click();
  await expect(page.getByRole("menuitem", { name: /After restart… On/ })).toBeVisible();
  await page.getByRole("menuitem", { name: /After restart…/ }).click();
  await expect(dialog.getByRole("textbox", { name: "Message" })).toHaveValue("run the test suite");
});

test("machine: a session continues when its usage limit resets", async ({ page }) => {
  const mock = createMock();
  const row = mock.sessions.find((s) => s.id === "s2")!;
  const meta = mock.dec(row.metadata) as object;
  row.metadata = mock.enc({ ...meta, lastTurn: { text: "You've hit your usage limit.", updatedAt: Date.now(), limitResetsAt: Date.now() + 2 * 60 * 60_000 } });
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");
  const main = page.getByRole("main");
  await expect(page.getByRole("navigation", { name: "Sessions" }).getByText(/^Limit resets at /)).toBeVisible();
  await expect(main.getByText(/^Limit resets at /)).toBeVisible();
  await expect(main.getByText(/^To continue automatically/)).toBeVisible();
  const menu = page.locator("header").getByRole("button", { name: "Session actions" });
  await menu.click();
  await page.getByRole("menuitem", { name: "After limit reset…" }).click();
  const dialog = page.getByRole("dialog", { name: "Continue when the usage limit resets" });
  await expect(dialog.getByText(/uses your quota while you're away, and also covers the sessions this one starts/)).toBeVisible();
  await dialog.getByRole("switch").check({ force: true });
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Will continue when the limit resets")).toBeVisible();
  expect(mock.rpcCalls.find((c) => c.method === "m-k8s:session-limit-resume-set")?.params).toEqual({ sessionId: "s2", enabled: true });
  await expect(main.getByText("The session continues on its own then.")).toBeVisible();
  await menu.click();
  await expect(page.getByRole("menuitem", { name: /After limit reset… On/ })).toBeVisible();
});

test("recovery: a forgotten browser gets back in with its recovery key", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^Recovery key/ }).click();
  const sheet = page.getByRole("dialog", { name: "Recovery key" });
  await expect(sheet.getByTestId("recovery-key")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Show recovery key" }).click();
  const key = (await sheet.getByTestId("recovery-key").textContent())!;
  expect(key).toMatch(/^([A-Z2-7]{5}-){10}[A-Z2-7]{2}$/);
  await expect(sheet.getByText("This key works")).toBeVisible();
  await sheet.getByRole("button", { name: "Close" }).click();

  // From here on no other device approves the link.
  await page.route(`${MOCK_SERVER}/v1/auth/account/request`, (route) => route.fulfill({ json: { state: "requested" } }));
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: "Forget this device…" }).click();
  await page.getByRole("button", { name: "Forget device" }).click();
  await page.getByRole("button", { name: "Use your recovery key" }).click();
  const input = page.getByLabel("Recovery key", { exact: true });
  const signIn = page.getByRole("button", { name: "Sign in" });
  await input.fill("ABCDE");
  await signIn.click();
  await expect(page.getByText("That isn't a complete recovery key.")).toBeVisible();
  // One wrong letter: well-formed, but nobody's.
  await input.fill((key.startsWith("A") ? "B" : "A") + key.slice(1));
  await signIn.click();
  await expect(page.getByText("No account on this server uses this key.")).toBeVisible();
  await input.fill(key.toLowerCase());
  await signIn.click();
  await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
  expect(violations).toEqual([]);
});

test("machine: free the workspaces of stopped sessions", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^happy-daemon \(k8s\)/ }).click();
  await page.getByRole("dialog", { name: "happy-daemon (k8s)" }).getByRole("button", { name: "Session workspaces" }).click();
  const sheet = page.getByRole("dialog", { name: "Session workspaces" });
  await expect(sheet.getByText("31 GB in 3 workspaces")).toBeVisible();
  await expect(sheet.getByText("32 KB free")).toBeVisible();
  await expect(sheet.getByText("Kept until you delete it", { exact: false })).toBeVisible();
  await expect(sheet.getByText("2 more workspaces couldn't be tied to this machine", { exact: false })).toBeVisible();

  // One tap picks only what the session said was pushed.
  await sheet.getByRole("button", { name: "Select pushed on talos-21" }).click();
  await expect(sheet.getByRole("checkbox", { name: "Spike: websocket fallback" })).toBeChecked();
  await expect(sheet.getByRole("checkbox", { name: "Terraform drift report" })).not.toBeChecked();
  await sheet.getByRole("checkbox", { name: "Phone push navigation polish" }).check();
  await sheet.getByRole("button", { name: "Delete…" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete 2 workspaces?" });
  await expect(confirm.getByText("Phone push navigation polish (unpushed work unknown)")).toBeVisible();
  const deletes = () => mock.rpcCalls.filter((c) => c.method === "m-k8s:session-workspace-delete").map((c) => c.params);
  expect(deletes()).toEqual([]);
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();

  // The daemon refuses one that runs again; the other is gone.
  await expect(page.getByText("Couldn't delete 1 workspace")).toBeVisible();
  await expect(page.getByText(/the session is running again/)).toBeVisible();
  await expect(sheet.getByText("Spike: websocket fallback")).toHaveCount(0);
  await expect(sheet.getByText("Phone push navigation polish")).toBeVisible();
  expect(deletes()).toHaveLength(2);
  expect(violations).toEqual([]);
});

test("machine: a daemon without the workspaces RPC says so", async ({ page }) => {
  const mock = createMock();
  await mock.install(page, { unregistered: ["session-workspaces-list"] });
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^happy-daemon \(k8s\)/ }).click();
  await page.getByRole("button", { name: "Session workspaces" }).click();
  await expect(page.getByText("Update the Happy daemon")).toBeVisible();
});

test("settings: online machines first, the rest folded with when they were seen", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  addOldMachines(mock);
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  const sheet = page.getByRole("dialog", { name: "Settings" });
  await expect(sheet.getByRole("button", { name: /^pmos@dumpling build 8e180684/ })).toBeVisible();
  await expect(sheet.getByText("dvitali@dc1")).toHaveCount(0);
  const fold = sheet.getByRole("button", { name: "4 offline", exact: true });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await fold.click();
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  // Last seen first.
  await expect(sheet.getByRole("button", { name: /Seen / })).toHaveText([/surface-pro-x.*Seen 3d/, /vcnlq.*Seen/, /dc1.*Seen/, /panther.*Seen/]);
  await sheet.getByRole("button", { name: /^dvitali@dc1/ }).click();
  await expect(page.getByRole("dialog", { name: "dvitali@dc1" })).toBeVisible();
  expect(violations).toEqual([]);
});

test("settings: forget every machine not seen for a month at once", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  addOldMachines(mock);
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "Account and settings" }).click();
  const sheet = page.getByRole("dialog", { name: "Settings" });
  await sheet.getByRole("button", { name: "4 offline", exact: true }).click();
  await sheet.getByRole("button", { name: "Forget 2 machines not seen for 30 days…" }).click();
  const confirm = page.getByRole("dialog", { name: "Forget 2 machines?" });
  await expect(confirm.getByRole("listitem")).toHaveText([/^dvitali@dc1/, /^root@panther/]);
  expect(mock.machines).toHaveLength(7);
  await confirm.getByRole("button", { name: "Forget", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "2 offline", exact: true })).toBeVisible();
  await expect(sheet.getByRole("button", { name: /not seen for 30 days/ })).toHaveCount(0);
  expect(mock.machines.map((m) => m.id).sort()).toEqual(["m-k8s", "m-laptop", "m-phone", "m-pod", "m-surface"]);
  expect(violations).toEqual([]);
});
