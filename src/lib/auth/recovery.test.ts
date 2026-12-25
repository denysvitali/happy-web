import nacl from "tweetnacl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeBase64, encodeBase64, encodeBase64Url } from "../crypto/base64";
import { formatRecoveryKey, opensAccount, parseRecoveryKey, restoreAccount, UnknownKeyError } from "./recovery";

const secret = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
// From Go's base32.StdEncoding without padding, grouped by five.
const KEY = "AEBAG-BAFAY-DQQCI-KBMGA-2DQPC-AIREE-YUCUL-BOGAZ-DINRY-HI6D4-QA";

const tokenFor = (user: string) => `h.${encodeBase64Url(new TextEncoder().encode(JSON.stringify({ user })))}.s`;

/** A server that knows one account. */
function server(known: Uint8Array, user = "u1") {
  const seen: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.toString()).toBe("https://h.example/v1/auth");
      const body = JSON.parse(init.body as string) as Record<string, string>;
      seen.push(body);
      const key = decodeBase64(body.publicKey!);
      expect(nacl.sign.detached.verify(decodeBase64(body.challenge!), decodeBase64(body.signature!), key)).toBe(true);
      const ok = body.publicKey === encodeBase64(nacl.sign.keyPair.fromSeed(known).publicKey);
      return ok ? Response.json({ success: true, token: tokenFor(user), userId: user }) : Response.json({ code: 5, message: "no account for this key" }, { status: 404 });
    }),
  );
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

describe("recovery key", () => {
  it("is the grouped base32 of the secret", () => {
    expect(formatRecoveryKey(secret)).toBe(KEY);
    expect(parseRecoveryKey(KEY)).toEqual(secret);
  });

  it("round-trips any secret", () => {
    for (let i = 0; i < 200; i++) {
      const s = nacl.randomBytes(32);
      expect(parseRecoveryKey(formatRecoveryKey(s))).toEqual(s);
    }
  });

  it("reads keys typed loosely, with look-alike digits", () => {
    const typed = KEY.toLowerCase().replaceAll("-", " ").replaceAll("o", "0").replaceAll("i", "1").replaceAll("b", "8").replaceAll("g", "9");
    expect(parseRecoveryKey(` ${typed}\n`)).toEqual(secret);
  });

  it("refuses what cannot be a key", () => {
    for (const bad of ["", "hello", KEY.slice(0, -1), `${KEY}A`, `${KEY.slice(0, -1)}B`]) expect(parseRecoveryKey(bad)).toBeNull();
  });
});

describe("signing in with it", () => {
  it("returns the token and secret, and never asks for a new account", async () => {
    const seen = server(secret);
    const res = await restoreAccount("https://h.example", secret);
    expect(res.token).toBe(tokenFor("u1"));
    expect(res.secret).toEqual(secret);
    expect(seen).toMatchObject([{ mustExist: true }]);
    expect(JSON.stringify(seen)).not.toContain(encodeBase64(secret));
  });

  it("says so when no account has the key", async () => {
    server(nacl.randomBytes(32));
    await expect(restoreAccount("https://h.example", secret)).rejects.toThrow(UnknownKeyError);
  });

  it("checks that the key opens the account in use", async () => {
    server(secret, "u1");
    expect(await opensAccount("https://h.example", secret, tokenFor("u1"))).toBe(true);
    expect(await opensAccount("https://h.example", secret, tokenFor("u2"))).toBe(false);
    server(nacl.randomBytes(32));
    expect(await opensAccount("https://h.example", secret, tokenFor("u1"))).toBe(false);
  });

  it("does not call an unreachable server a wrong key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"nope"}', { status: 403 })));
    await expect(opensAccount("https://h.example", secret, tokenFor("u1"))).rejects.toThrow("HTTP 403");
  });
});
