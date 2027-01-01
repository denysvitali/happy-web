import { expect, test } from "@playwright/test";
import { secretAgentState } from "../src/components/chat/fixtures";
import { createMock, linkAndOpen, MOCK_TOKEN, watchCsp } from "./mock";

test("components demo renders without CSP violations", async ({ page }) => {
  const violations = watchCsp(page);
  await page.goto("/#/components-demo");
  await expect(page.getByRole("heading", { name: "Components demo" })).toBeVisible();
  await expect(page.getByText("Permission required").first()).toBeVisible();
  await page.getByRole("button", { name: "Show notification" }).click();
  await expect(page.getByText("This is a notification")).toBeVisible();
  expect(violations).toEqual([]);
});

test("link, list, open chat and send", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  expect(mock.socketAuth()).toEqual({ token: MOCK_TOKEN, clientType: "user-scoped" });

  await page.getByText("Fix flaky login test").first().click();
  await expect(page.getByText("Can you find why the login test is flaky")).toBeVisible();

  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("ship it");
  await composer.press("Enter");
  await expect(page.getByText("ship it")).toBeVisible();
  await expect.poll(() => mock.sent.length).toBe(1);
  expect(mock.sent[0]!.localId).toMatch(/^[0-9a-f-]{36}$/);
  expect(mock.sent[0]!.record).toMatchObject({ role: "user", content: { type: "text", text: "ship it" } });

  expect(violations).toEqual([]);
});

test("a pending question is answered through the permission RPC", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);

  await page.getByText("pmos-galaxy").first().click();
  const send = page.getByRole("button", { name: "Send answers" });
  await expect(send).toBeDisabled();
  await page.getByRole("radio", { name: /Flash now/ }).click();
  await page.getByRole("checkbox", { name: /build log/ }).click();
  await page.getByLabel("Other answer to: Which artefacts should I keep after flashing?").fill("dmesg");
  await send.click();
  await expect.poll(() => mock.rpcCalls.filter((c) => c.method === "s6:permission").length).toBe(1);
  expect(mock.rpcCalls.find((c) => c.method === "s6:permission")!.params).toMatchObject({
    id: "ask1",
    approved: true,
    updatedInput: {
      questions: [{ header: "Flash" }, { header: "Keep" }],
      answers: {
        "The tab is in download mode. Flash the rebuilt image now?": "Flash now",
        "Which artefacts should I keep after flashing?": "build log, dmesg",
      },
    },
  });
  expect(violations).toEqual([]);
});

test("switching provider restarts the session on the new profile", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);

  await page.getByText("Fix flaky login test").first().click();
  await page.getByRole("button", { name: "Provider: Anthropic (Default)" }).click();
  await page.getByRole("option", { name: /Z\.AI GLM \(work\)/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Switch to Z.AI GLM (work)?")).toBeVisible();
  await expect(dialog.getByText("$Z_AI_AUTH_TOKEN on the daemon")).toBeVisible();
  await dialog.getByRole("button", { name: "Restart on Z.AI GLM (work)" }).click();

  await expect(page.getByRole("button", { name: "Provider: Z.AI GLM (work)" })).toBeVisible();
  await expect(page.getByText("Now on Z.AI GLM (work)")).toBeVisible();
  const spawns = mock.rpcCalls.filter((c) => c.method === "m-laptop:spawn-happy-session");
  expect(spawns).toHaveLength(1);
  expect(spawns[0]!.params).toMatchObject({
    type: "spawn-in-directory",
    sessionId: "s1",
    isRestore: true,
    directory: "/home/denys/src/app",
    agent: "claude",
    profileId: "zai-work",
    model: "glm-5.1",
    permissionMode: "default",
    spawnBackend: "local",
    environmentVariables: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic", ANTHROPIC_AUTH_TOKEN: "${Z_AI_AUTH_TOKEN:-}", ANTHROPIC_MODEL: "glm-5.1" },
  });
  // The daemon owns the process boundary: no separate stop.
  expect(mock.rpcCalls.some((c) => c.method.endsWith(":stop-session"))).toBe(false);
  // The gateway's own models replace the Claude tiers.
  await page.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.getByRole("option", { name: "glm-4.7" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Opus" })).toHaveCount(0);

  expect(violations).toEqual([]);
});

test("introspection is off until chosen, and only offered by machines that support it", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByRole("button", { name: "New session" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Advanced" }).click();
  const toggle = dialog.getByRole("switch", { name: "Introspection" });
  await expect(toggle).toHaveCount(0); // the local machine
  await dialog.getByRole("radio", { name: /Kubernetes/ }).click();
  await dialog.getByRole("combobox", { name: "Repository" }).fill("acme/happy-web");
  await expect(toggle).not.toBeChecked();
  // The switch itself is visually hidden; its label is what people press.
  await dialog.getByText("Introspection", { exact: true }).click();
  await expect(toggle).toBeChecked();
  await dialog.getByRole("button", { name: "Start in Kubernetes" }).click();
  await expect.poll(() => mock.rpcCalls.filter((c) => c.method === "m-k8s:spawn-happy-session").length).toBe(1);
  expect(mock.rpcCalls.find((c) => c.method === "m-k8s:spawn-happy-session")!.params).toMatchObject({ introspection: true });
});

test("new session sends the chosen provider", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  // Recent folders come from the loaded session list.
  await expect(page.getByText("Fix flaky login test").first()).toBeVisible();
  await page.getByRole("button", { name: "New session" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "~/src/app" }).click();
  await expect(dialog.getByText("1 active session uses this directory")).toBeVisible();
  await expect(dialog.getByText("Fix flaky login test")).toBeVisible();
  await dialog.getByRole("button", { name: "Advanced" }).click();
  await dialog.getByRole("combobox", { name: "Provider", exact: true }).click();
  await page.getByRole("option", { name: "Z.AI (GLM-5.1)" }).click();
  await dialog.getByRole("button", { name: "Start session" }).click();
  await expect.poll(() => mock.rpcCalls.filter((c) => c.method === "m-laptop:spawn-happy-session").length).toBe(1);
  const spawn = mock.rpcCalls.find((c) => c.method === "m-laptop:spawn-happy-session")!;
  expect(spawn.params).toMatchObject({ profileId: "zai", model: "GLM-5.1", environmentVariables: { ANTHROPIC_BASE_URL: "${Z_AI_BASE_URL:-https://api.z.ai/api/anthropic}" } });
  expect((spawn.params as { isRestore?: boolean }).isRestore).toBeFalsy();
  // Until the daemon's session shows up the chat says it is starting, not missing.
  await expect(page.getByText("Starting session…")).toBeVisible();
  await expect(page.getByText("Session not found")).toHaveCount(0);
});

test("Daybreak changes ride on the next Codex message only", async ({ page }) => {
  const mock = createMock();
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.goto("/#/s/s2");

  const daybreak = page.getByRole("button", { name: /^Daybreak access/ });
  await daybreak.click();
  await expect(page.getByRole("menuitemradio", { name: /^Machine default/ })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: "Daybreak Blue" }).click();
  await expect(daybreak).toHaveAccessibleName("Daybreak access: Daybreak Blue, applies on next message");
  expect(mock.sent).toHaveLength(0);

  const message = page.getByLabel("Message", { exact: true });
  await message.fill("Check the status");
  await message.press("Enter");
  await expect.poll(() => mock.sent.length).toBe(1);
  expect(mock.sent[0]).toMatchObject({ sessionId: "s2", record: { meta: { codexCyberAccessProgram: "daybreak_blue" } } });

  await message.fill("Continue");
  await message.press("Enter");
  await expect.poll(() => mock.sent.length).toBe(2);
  expect(mock.sent[1]?.record).not.toHaveProperty("meta.codexCyberAccessProgram");

  await page.goto("/#/s/s1");
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  await expect(daybreak).toHaveCount(0);
});

test("Codex questions send selected and typed answers by ID", async ({ page }) => {
  const mock = createMock();
  const session = mock.sessions.find((s) => s.id === "s2")!;
  const input = { codex: true, questions: [
    { id: "install", header: "Update", question: "Install the update?", options: [{ label: "Stage only" }, { label: "Install now" }] },
    { id: "when", header: "Timing", question: "When should I retry?", options: null },
  ] };
  const data = { type: "tool-call", callId: "q1", name: "AskUserQuestion", input };
  session.agentState = mock.enc({ requests: { q1: { tool: data.name, arguments: input, createdAt: Date.now() } } });
  session.agentStateVersion = 1;
  session.lastSeq = 1;
  const record = { role: "agent", content: { type: "codex", data } };
  mock.messages["s2"] = [{ id: "m", seq: 1, createdAt: Date.now(), localId: null, content: JSON.stringify({ t: "encrypted", c: mock.enc(record) }) }];
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByText("Build the web client").first().click();
  await page.getByRole("radio", { name: "Stage only" }).click();
  await page.getByLabel("Other answer to: When should I retry?").fill("Tomorrow, after lunch");
  await page.getByRole("button", { name: "Send answers" }).click();
  await expect.poll(() => mock.rpcCalls.find((c) => c.method === "s2:permission")?.params).toMatchObject({
    id: "q1", approved: true,
    updatedInput: { codexAnswerIds: true, answers: { install: "Stage only", when: "Tomorrow, after lunch" } },
  });
});

test("private input goes to the session RPC and nowhere else", async ({ page }) => {
  const violations = watchCsp(page);
  const mock = createMock();
  const session = mock.sessions.find((s) => s.id === "s2")!;
  session.agentState = mock.enc(secretAgentState);
  session.agentStateVersion = 1;
  await mock.install(page);
  await linkAndOpen(page, mock);
  await page.getByText("Build the web client").first().click();
  await expect(page.getByLabel("Command to run")).toHaveText("wanderlog login --stdin");
  const run = page.getByRole("button", { name: "Run command" });
  await page.getByLabel("Wanderlog email").fill("me@example.com");
  await expect(run).toBeDisabled();
  const password = page.getByRole("textbox", { name: "Wanderlog password" });
  await expect(password).toHaveAttribute("type", "password");
  await password.fill("hunter2-secret");
  await run.click();
  await expect.poll(() => mock.rpcCalls.find((c) => c.method === "s2:secret-input-respond")?.params).toEqual({
    id: "secret-demo", approved: true, secrets: { email: "me@example.com", password: "hunter2-secret" },
  });
  // Nobody was waiting on the call, so the agent is told, without the values.
  await expect.poll(() => mock.sent.length).toBe(1);
  expect(JSON.stringify(mock.sent)).toContain("secret-demo");
  expect(JSON.stringify(mock.sent)).not.toContain("hunter2");
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("hunter2");
  await expect(password).toHaveValue("");
  expect(violations).toEqual([]);
});
