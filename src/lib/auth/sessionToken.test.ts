import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { requestJson } from "../api/http";
import { markDecrypted } from "../decrypted";
import { SessionToken } from "./sessionToken";
import { forgetDevice, loadCredentials, saveCredentials } from "./storage";

const server = "https://h.example";
const expired = "header." + btoa('{"exp":1}') + ".signature";
const secret = markDecrypted(new Uint8Array(32).fill(7));

afterEach(async () => {
  vi.unstubAllGlobals();
  await forgetDevice();
});

it("shares one renewal across a startup burst and saves only the new bearer", async () => {
  await saveCredentials({ serverUrl: server, token: expired, secret });
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.pathname).toBe("/v1/auth/refresh");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + expired);
    expect(init.body).toBeNull();
    return Response.json({ token: "fresh" });
  });
  vi.stubGlobal("fetch", fetch);
  const source = new SessionToken(server, expired, vi.fn());
  expect(await Promise.all(Array.from({ length: 100 }, () => source.get()))).toEqual(Array(100).fill("fresh"));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await loadCredentials()).toEqual({ serverUrl: server, token: "fresh", secret });
});

it("replays HTTP once after 401 and ignores late rejections of the old token", async () => {
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname === "/v1/auth/refresh") return Response.json({ token: "fresh" });
    return new Headers(init.headers).get("authorization") === "Bearer fresh"
      ? Response.json({ ok: true }) : new Response(null, { status: 401 });
  });
  vi.stubGlobal("fetch", fetch);
  const token = new SessionToken(server, "old", vi.fn());
  expect(await requestJson(server, "/v1/machines", { token })).toEqual({ ok: true });
  expect(await token.get("old")).toBe("fresh");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await loadCredentials()).toBeNull();
});

it("stops requests after denial and signals re-link once", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  const expiredLink = vi.fn();
  const token = new SessionToken(server, expired, expiredLink);
  await expect(token.get()).rejects.toMatchObject({ status: 401 });
  await expect(requestJson(server, "/v1/machines", { token })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(expiredLink).toHaveBeenCalledTimes(1);
});

it("backs off on outages without unlinking or sending an expired bearer", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const expiredLink = vi.fn();
  const token = new SessionToken(server, expired, expiredLink);
  await expect(token.get()).rejects.toMatchObject({ status: 503 });
  await expect(token.get()).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(expiredLink).not.toHaveBeenCalled();
});
