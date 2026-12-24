// Provider profiles a machine's agents may start child sessions on
// (`session_spawn {provider, model}`; happy-cli-go docs/operations/nested-sessions.md,
// "Shared providers"). The daemon cannot decrypt the account settings, so this
// client sends it a copy per profile: the routing env for every agent and listed
// model, built by `providerSpawn` like any other spawn. Replies never carry env.
import { z } from "zod/mini";
import type { Account } from "./account";
import { inferredDefaultModel, modelId, providerSpawn, type AccountSettings, type ProviderProfile } from "./profiles";

const AGENTS = ["claude", "codex"] as const;

export interface ProviderCopy {
  id: string;
  name: string;
  /** Fingerprint of everything above and below; a mismatch means the profile changed since. */
  revision: string;
  agents: Record<string, { defaultModel: string; models: { id: string; env: Record<string, string> }[] }>;
}

/** The copy of `p` to hand to a daemon, or null when no agent can run on it. */
export async function providerCopy(p: ProviderProfile): Promise<ProviderCopy | null> {
  const agents: ProviderCopy["agents"] = {};
  const wanted = [...new Set([inferredDefaultModel(p), ...p.models.map(modelId)])].filter((m): m is string => !!m);
  for (const agent of AGENTS) {
    if (!p.compatibility[agent]) continue;
    const resolve = (id: string) => {
      try {
        const s = providerSpawn({ profile: p, agent, model: id });
        // "default" in place of a named model: this provider cannot serve it.
        return s.model === id ? [{ id, env: s.environmentVariables }] : [];
      } catch {
        return [];
      }
    };
    const named = wanted.flatMap(resolve);
    const models = named.length ? named : resolve("default");
    if (models[0]) agents[agent] = { defaultModel: models[0].id, models };
  }
  if (!Object.keys(agents).length) return null;
  const copy = { id: p.id, name: p.name, agents };
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(copy)));
  return { ...copy, revision: Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("") };
}

const reply = z.object({
  success: z.catch(z.boolean(), false),
  error: z.catch(z.optional(z.string()), undefined),
  supported: z.catch(z.boolean(), false),
  providers: z.catch(z.array(z.object({ id: z.string(), name: z.string(), revision: z.catch(z.string(), "") })), []),
});

export interface SharedProviders {
  /** False where sessions cannot start child sessions (no Kubernetes). */
  supported: boolean;
  providers: { id: string; name: string; revision: string }[];
}

export function parseSharedProviders(raw: unknown): SharedProviders {
  const r = z.safeParse(reply, raw);
  if (!r.success) throw new Error("unexpected reply from the daemon");
  if (!r.data.success) throw new Error(r.data.error || "The daemon did not save the change");
  return { supported: r.data.supported, providers: r.data.providers };
}

export const sharedProvidersKey = (machineId: string) => ["shared-providers", machineId] as const;

/** After profile `id` was edited or deleted: machines that hold a copy get the
 * new one, or drop it. Throws when a machine that holds one was not updated. */
export async function refreshCopies(account: Account, machineIds: readonly string[], settings: AccountSettings, id: string): Promise<void> {
  const p = settings.profiles.find((x) => x.id === id);
  const copy = p && (await providerCopy(p));
  await Promise.all(
    machineIds.map(async (m) => {
      // Offline machines and daemons without the RPC hold nothing to update now;
      // the machine sheet flags a copy that stayed behind.
      const held = await account.sharedProviders(m).catch(() => null);
      const old = held?.providers.find((x) => x.id === id);
      if (!old || old.revision === copy?.revision) return;
      await (copy ? account.shareProvider(m, copy) : account.unshareProvider(m, id));
    }),
  );
}
