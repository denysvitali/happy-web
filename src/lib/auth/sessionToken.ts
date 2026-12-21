import { HttpError, requestJson } from "../api/http";
import { decodeBase64Url } from "../crypto/base64";
import { replaceToken } from "./storage";

// Scheduling hint only. The server authenticates both requests and renewals.
function expiry(token: string): number {
  try {
    const payload = token.split(".")[1]!;
    const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload))) as { exp?: number };
    if (typeof claims.exp === "number") return claims.exp * 1000;
  } catch {
    // Opaque tokens can still be renewed on rejection.
  }
  return Infinity;
}

const LEAD = 7 * 86_400_000;
const COOLDOWN = 60_000;

/** One renewal shared by HTTP requests and Socket.IO handshakes per account. */
export class SessionToken {
  private expires: number;
  private pending: Promise<string> | undefined;
  private retryAt = 0;
  private rejected = false;
  private ended = false;

  constructor(private readonly serverUrl: string, private token: string, private readonly onExpired: () => void) {
    this.expires = expiry(token);
  }

  async get(rejectedToken?: string): Promise<string> {
    if (this.ended) throw new Error("Link expired");
    if (rejectedToken === this.token) this.rejected = true;
    if (this.pending) return this.pending;
    const now = Date.now();
    if (!this.rejected && now + LEAD < this.expires) return this.token;
    if (now < this.retryAt) {
      if (this.rejected || now >= this.expires) throw new Error("Authentication renewal unavailable");
      return this.token;
    }
    this.pending = this.refresh().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async refresh(): Promise<string> {
    try {
      const result = await requestJson(this.serverUrl, "/v1/auth/refresh", { method: "POST", token: this.token });
      const next = (result as { token?: unknown } | null)?.token;
      if (typeof next !== "string" || !next) throw new Error("Missing renewed token");
      await replaceToken(this.serverUrl, this.token, next).catch(() => undefined);
      this.token = next;
      this.expires = expiry(next);
      this.rejected = false;
      this.retryAt = Date.now() + COOLDOWN;
      return next;
    } catch (error) {
      this.retryAt = Date.now() + COOLDOWN;
      if (error instanceof HttpError && (error.status === 401 || error.status === 403 ||
          (error.status === 404 && (this.rejected || Date.now() >= this.expires)))) {
        this.ended = true;
        this.onExpired();
      } else if (!this.rejected && Date.now() < this.expires) {
        return this.token;
      }
      throw error;
    }
  }
}
