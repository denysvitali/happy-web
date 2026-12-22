// This browser's link to an account: reads the stored credentials, brings the
// account up (socket, folders, session list) and takes it down again. It lives
// outside React so that main.tsx can start all of it before the first render.
import type { QueryClient } from "@tanstack/react-query";
import type { LinkResult } from "@/lib/auth/link";
import { forgetDevice, loadCredentials, saveCredentials } from "@/lib/auth/storage";
import { getServerUrl } from "@/lib/config";
import { deriveAccountKeys } from "@/lib/crypto/keys";
import { Account } from "@/lib/sync/account";
import { Store } from "@/lib/sync/store";
import { listed, machinesQuery, queryClient, sessionsQuery } from "./queries";

export type AuthState =
  | { status: "loading" }
  | { status: "unlinked"; note?: string }
  | { status: "linked"; account: Account };

/** The server whose session list this browser has shown, unset when signed out.
 * src/boot/boot.ts outlines the app for it instead of showing the splash. */
export const LISTED_KEY = "happy.listed";

/** Whether this browser has shown a session list before, so it is probably cached. */
export function hasListed(): boolean {
  try {
    return !!localStorage.getItem(LISTED_KEY);
  } catch {
    return false;
  }
}

/** `serverUrl`: whose list was shown; null: none is any more. */
function setListed(serverUrl: string | null): void {
  try {
    if (serverUrl === null) localStorage.removeItem(LISTED_KEY);
    else localStorage.setItem(LISTED_KEY, serverUrl);
  } catch {
    // Private mode: the next start just shows the splash first.
  }
}

export class Login {
  readonly state = new Store<AuthState>({ status: "loading" });
  /** Bumped by every sign-in and sign-out, so one still opening gives way to it. */
  private turn = 0;

  constructor(private readonly qc: QueryClient) {}

  /** Signs in with the credentials this browser holds, if any. Never rejects. */
  restore = async (): Promise<void> => {
    try {
      const creds = await loadCredentials();
      if (!creds) return this.leave();
      if (creds.serverUrl !== getServerUrl()) return this.leave(`This device was linked to ${creds.serverUrl}. Link again for the current server.`);
      await this.enter(creds.serverUrl, creds.token, creds.secret);
    } catch {
      this.leave("Could not read this device's stored credentials.");
    }
  };

  completeLink = async (r: LinkResult): Promise<void> => {
    const serverUrl = getServerUrl();
    await saveCredentials({ serverUrl, token: r.token, secret: r.secret });
    await this.enter(serverUrl, r.token, r.secret);
  };

  forget = async (): Promise<void> => {
    this.turn++;
    const s = this.state.get();
    if (s.status === "linked") s.account.folders.stopCaching();
    this.stop();
    await forgetDevice();
    this.leave();
  };

  private async enter(serverUrl: string, token: string, secret: Uint8Array): Promise<void> {
    const turn = ++this.turn;
    const keys = await deriveAccountKeys(secret);
    if (turn !== this.turn) return;
    this.stop();
    const account = new Account(serverUrl, token, keys, this.qc, () => {
      if (turn === this.turn) this.leave("Your sign-in expired. Link this browser again.");
    });
    this.state.set({ status: "linked", account });
    account.start();
    // The sidebar's queries, begun early: it picks them up when it mounts.
    void this.qc.prefetchQuery(sessionsQuery(account));
    void this.qc.prefetchQuery(machinesQuery(account));
    void listed(this.qc).then(() => {
      if (turn === this.turn) setListed(serverUrl);
    });
  }

  private stop(): void {
    const s = this.state.get();
    if (s.status === "linked") s.account.stop();
  }

  private leave(note?: string): void {
    this.turn++;
    this.stop();
    setListed(null);
    this.state.set(note === undefined ? { status: "unlinked" } : { status: "unlinked", note });
    this.qc.clear();
  }
}

export const login = new Login(queryClient);
