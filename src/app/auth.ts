import { useSyncExternalStore } from "react";
import type { LinkResult } from "@/lib/auth/link";
import type { Account } from "@/lib/sync/account";
import { login, type AuthState } from "./login";

interface AuthApi {
  state: AuthState;
  completeLink(result: LinkResult): Promise<void>;
  forget(): Promise<void>;
}

export function useAuth(): AuthApi {
  const state = useSyncExternalStore(login.state.subscribe, login.state.get);
  return { state, completeLink: login.completeLink, forget: login.forget };
}

export function useAccount(): Account {
  const { state } = useAuth();
  if (state.status !== "linked") throw new Error("not linked");
  return state.account;
}
