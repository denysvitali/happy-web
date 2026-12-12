import { createContext } from "react";
import type { Account, SessionItem } from "@/lib/sync/account";

/** Session whose sub-agent pages agent cards link to; without one (the
 * components demo, tests) a card is a plain summary. */
export const AgentSession = createContext<string | undefined>(undefined);

/** File access for image previews. The Home sheet is mounted outside the
 * AuthProvider, so supply the account alongside the session. */
export interface ImageSession {
  account: Account;
  session: SessionItem;
}
export const ImageSession = createContext<ImageSession | undefined>(undefined);
