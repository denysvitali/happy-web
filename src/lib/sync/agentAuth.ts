// Agent sign-ins run by the daemon: machine RPCs `<agent>-auth-{begin,status,
// cancel}` (+ `-complete` for pasted codes). happy-cli-go:
// `internal/daemon/daemon_claude_auth.go`, `daemon_agy_auth.go` (protojson of
// `ClaudeAuth*`/`AgyAuth*` in proto/rpc/v1/daemon.proto) and
// `daemon_device_login.go` (Codex and Perplexity, plain JSON). The daemon runs each CLI's own login;
// the app only opens its link and relays the code. On Kubernetes the login
// lands in a Secret every session of that agent shares.
//   - Claude, Antigravity: open the link, paste the code it shows back.
//   - Codex: ChatGPT device code; the user enters the code on OpenAI's page
//     and the daemon notices by itself.
//   - Perplexity: the same, but its page shows the code to compare.
import { z } from "zod/mini";

export type AuthAgent = "claude" | "codex" | "agy" | "perplexity";

interface AgentAuthSpec {
  label: string;
  /** "code": paste a code back; "device": type a code on the provider's page;
   * "approve": check that the page shows the same code. */
  flow: "code" | "device" | "approve";
  /** Sign-in pages we open; nothing else is ever opened from here. */
  hosts: readonly string[];
  /** Who the link belongs to, for buttons and errors. */
  site: string;
}

export const AUTH_AGENTS: Record<AuthAgent, AgentAuthSpec> = {
  claude: { label: "Claude", flow: "code", hosts: ["claude.ai", "claude.com", "anthropic.com"], site: "Claude" },
  codex: { label: "Codex", flow: "device", hosts: ["auth.openai.com", "chatgpt.com"], site: "OpenAI" },
  agy: { label: "Antigravity", flow: "code", hosts: ["accounts.google.com"], site: "Google" },
  perplexity: { label: "Perplexity", flow: "approve", hosts: ["perplexity.ai"], site: "Perplexity" },
};

export const AUTH_AGENT_ORDER: readonly AuthAgent[] = ["claude", "codex", "agy", "perplexity"];

const str = z.catch(z.string(), "");
const bool = z.catch(z.boolean(), false);

const statusReply = z.object({ flowId: str, status: str, authenticated: bool, error: str, email: str, planType: str });
const codeBeginReply = z.object({ flowId: str, authorizationUrl: str });
const deviceBeginReply = z.object({ flowId: str, verificationUrl: str, userCode: str, status: str, error: str });

export interface AgentAuthState {
  flowId: string;
  /** signed_out, authenticated, invalid, unsupported, unavailable; a flow's
   * waiting_for_*, completing, failed, cancelled, expired, not_found. */
  status: string;
  authenticated: boolean;
  error: string;
  /** Codex and Perplexity: the signed-in account (its plan: Codex only). */
  email: string;
  planType: string;
}

export interface AgentAuthFlow {
  flowId: string;
  url: string;
  /** The code to enter, or to compare, on `url`. */
  userCode?: string;
}

const bad = (raw: unknown) => new Error(`unexpected reply: ${JSON.stringify(raw)?.slice(0, 120)}`);

export function parseAuthStatus(raw: unknown): AgentAuthState {
  const r = z.safeParse(statusReply, raw);
  if (!r.success) throw bad(raw);
  const { flowId, status, error, email, planType } = r.data;
  // Codex reports a signed-in account by status alone on some paths.
  return { flowId, status, authenticated: r.data.authenticated || status === "authenticated", error, email, planType };
}

function signInUrl(agent: AuthAgent, raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  const host = u.hostname.toLowerCase();
  const ok = u.protocol === "https:" && !u.username && !u.password && AUTH_AGENTS[agent].hosts.some((h) => host === h || host.endsWith(`.${h}`));
  return ok ? u.href : undefined;
}

export function parseAuthBegin(agent: AuthAgent, raw: unknown): AgentAuthFlow {
  const spec = AUTH_AGENTS[agent];
  if (spec.flow !== "code") {
    const r = z.safeParse(deviceBeginReply, raw);
    if (!r.success) throw bad(raw);
    if (r.data.error && !r.data.userCode) throw new Error(r.data.error);
    if (!r.data.flowId || !r.data.userCode) throw bad(raw);
    const url = signInUrl(agent, r.data.verificationUrl);
    if (!url) throw new Error(`the daemon sent a sign-in link that is not ${spec.site}'s`);
    return { flowId: r.data.flowId, url, userCode: r.data.userCode };
  }
  const r = z.safeParse(codeBeginReply, raw);
  if (!r.success || !r.data.flowId) throw bad(raw);
  const url = signInUrl(agent, r.data.authorizationUrl);
  if (!url) throw new Error(`the daemon sent a sign-in link that is not ${spec.site}'s`);
  return { flowId: r.data.flowId, url };
}

/** One line under the agent's name, or null when this machine cannot sign it in. */
export function authStatusLine(agent: AuthAgent, s: AgentAuthState): string | null {
  switch (s.status) {
    case "authenticated": {
      const who = [s.email, s.planType].filter(Boolean).join(" · ");
      return who ? `Signed in · ${who}` : `Signed in · shared by every ${AUTH_AGENTS[agent].label} session`;
    }
    case "invalid":
      return "Stored login no longer works · sign in again";
    case "unsupported":
      return null;
    case "unavailable":
      return s.error || "Sign-in is unavailable on this machine";
    default:
      return "Not signed in";
  }
}

/** A flow that will not move on by itself. */
export const isFlowOver = (s: AgentAuthState): boolean =>
  s.status === "authenticated" || s.status === "failed" || s.status === "cancelled" || s.status === "expired" || s.status === "not_found";
