import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useAccount } from "@/app/auth";
import { useAccountSettings, useMachines, useNow } from "@/app/hooks";
import type { Account, SessionItem } from "@/lib/sync/account";
import {
  agentKind,
  machineCatalog,
  claudeCatalog,
  codexCatalog,
  currentPermissionMode,
  DEFAULT_MODEL,
  effortInSelection,
  listedCatalog,
  primeCatalog,
  resolvePick,
  selectionLabel,
  sendOptions,
  splitSelection,
  type AgentKind,
  type Catalog,
  type CodexCyberProgram,
  type ModelChoice,
  type Pick,
  type SendOptions,
  type Switch,
} from "@/lib/sync/models";
import { isUnsupported } from "@/lib/sync/machineUpdates";
import { isMachineOnline, podStateOf } from "@/lib/sync/sessionList";
import { findProfile, gatewayModels, sessionProfileId, usesAccountLogin } from "@/lib/sync/profiles";
import { parseAgyUsage, parseClaudeUsage, parseCodexUsage, usageFailure, usageProvider, type UsageProvider, type UsageSummary } from "@/lib/sync/usage";

async function fetchProviderUsage(account: Account, provider: UsageProvider, machineId: string): Promise<UsageSummary> {
  const raw = await (provider === "codex" ? account.codexUsage(machineId) : provider === "agy" ? account.agyUsage(machineId) : account.claudeUsageLimits(machineId));
  const summary = provider === "codex" ? parseCodexUsage(raw) : provider === "agy" ? parseAgyUsage(raw) : parseClaudeUsage(raw);
  if (summary) return summary;
  // Keep the last successful reading in React Query on failed refreshes.
  throw usageFailure(raw);
}

export function usePlanUsage(account: Account, provider: UsageProvider | null, machineId: string | undefined, online: boolean) {
  return useQuery({
    queryKey: ["usage-limits", provider, machineId],
    queryFn: () => fetchProviderUsage(account, provider!, machineId!),
    enabled: !!provider && !!machineId && online,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    staleTime: 30_000,
    retry: false,
  });
}

/** Gateway and API-key sessions don't use the machine login's plan. */
export function useUsageLimits(session: SessionItem) {
  const account = useAccount();
  const profiles = useAccountSettings().data?.profiles ?? [];
  const onPlan = usesAccountLogin(sessionProfileId(session.meta), profiles);
  const provider = onPlan ? usageProvider(session.meta.flavor) : null;
  const machineId = session.meta.machineId;
  const machine = useMachines().data?.find((m) => m.id === machineId);
  const now = useNow();
  const online = !machine || isMachineOnline(machine, now);
  const query = usePlanUsage(account, provider, machineId, online);
  return { provider, machineId, query, online, now };
}

class CodexUnavailable extends Error {}

function useCodexCatalog(session: SessionItem, enabled: boolean) {
  // A starting Pod may only see the machine catalog. Fetch again once ready.
  return useMachineCodexCatalog(useAccount(), session.meta.machineId, sessionProfileId(session.meta), enabled, session.meta.path, session.meta.podName, podStateOf(session) === "ready" ? session.id : undefined);
}

export function useMachineCodexCatalog(account: Account, machineId: string | undefined, profileId: string | undefined, enabled: boolean, path?: string, podName?: string, readySessionId?: string) {
  const client = useQueryClient();
  const queryKey = ["codex-models", machineId, path, profileId, podName, readySessionId];
  const load = async (refresh: boolean) => {
    const response = await account.codexModels(machineId!, path, profileId, refresh, readySessionId);
    if (response && typeof response === "object" && "providerUnavailable" in response && response.providerUnavailable === true) {
      throw new CodexUnavailable("Install Codex on this machine to load models.");
    }
    const catalog = codexCatalog(response);
    if (!catalog || catalog.groups.length === 1) throw new Error("Codex returned no available models.");
    return catalog;
  };
  const query = useQuery({
    queryKey,
    queryFn: () => load(false),
    enabled: enabled && !!machineId,
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });
  // Only explicit Refresh / Retry bypass the daemon's catalog cache. Keep
  // the same query so errors surface beside the last successful catalog.
  const refresh = () => {
    void client.fetchQuery({ queryKey, queryFn: () => load(true), staleTime: 0, retry: false }).catch(() => undefined);
  };
  return { query, refresh };
}

export function useListedModels(account: Account, machineId: string | undefined, agent: string | undefined) {
  const enabled = agent === "agy" || agent === "perplexity";
  return useQuery<Catalog | null>({
    queryKey: ["listed-models", agent, machineId],
    queryFn: async () => enabled ? machineCatalog(await account.listedModels(machineId!, agent)) : null,
    enabled: enabled && !!machineId,
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });
}

const EMPTY: Catalog = { groups: [] };

export function useCatalog(session: SessionItem, kind: AgentKind) {
  const account = useAccount();
  const { query: codex, refresh: refreshCodex } = useCodexCatalog(session, kind === "codex");
  const m = session.meta;
  const listed = useListedModels(account, m.machineId, kind === "agy" && m.agyModels?.length ? undefined : kind);
  const settings = useAccountSettings();
  // A gateway profile refuses the Claude tiers: offer its own models.
  const gateway = kind === "claude" ? gatewayModels(findProfile(settings.data?.profiles ?? [], sessionProfileId(m)))?.join("\n") : undefined;
  const catalog = useMemo((): Catalog => {
    switch (kind) {
      case "claude":
        return claudeCatalog(gateway ? gateway.split("\n").map((id) => ({ id, name: id, efforts: [] })) : m.claudeModels);
      case "codex":
        return codex.data ?? EMPTY;
      case "prime":
        return primeCatalog(m.primeagentModels, m.primeagentEfforts);
      case "opencode":
        return listedCatalog(m.opencodeModels);
      case "agy":
        return m.agyModels?.length ? listedCatalog(m.agyModels) : (listed.data ?? EMPTY);
      case "perplexity":
        return listed.data ?? EMPTY;
      default:
        return EMPTY;
    }
  }, [kind, codex.data, listed.data, gateway, m.claudeModels, m.primeagentModels, m.primeagentEfforts, m.opencodeModels, m.agyModels]);
  const remote = kind === "codex" ? codex : kind === "perplexity" || (kind === "agy" && !m.agyModels?.length) ? listed : undefined;
  const failed = remote?.isError || remote?.data === null;
  const unavailable = remote?.error instanceof CodexUnavailable;
  const needsUpdate = kind === "perplexity" && isUnsupported(remote?.error);
  return {
    catalog,
    loading: !!remote?.isFetching,
    catalogError: needsUpdate ? "Update the Happy daemon to switch Perplexity models." : unavailable ? remote.error?.message : failed ? (catalog.groups.length ? "Refresh failed. Showing saved models." : "Couldn’t load models.") : undefined,
    refreshCatalog: !remote || !m.machineId ? undefined : kind === "codex" ? refreshCodex : () => void remote.refetch(),
  };
}

interface Local extends Pick {
  sessionId: string;
  /** Sent with a message; shown until metadata moves off `sentOver`. */
  sentModel?: string | undefined;
  sentEffort?: string | undefined;
  sentOver?: string | undefined;
  mode?: string | undefined;
  cyberProgram?: { value: CodexCyberProgram } | undefined;
}

export interface SessionSwitch {
  kind: AgentKind;
  catalog: Catalog;
  catalogLoading: boolean;
  catalogError?: string;
  refreshCatalog?: () => void;
  droppedEffort?: string;
  undoPick(): void;
  /** Codex and Perplexity confirm the selection via metadata once it accepts the turn. */
  unconfirmed?: string;
  dismissSent(): void;
  /** The selection the session runs.
   * Claude/Codex: may carry an effort. */
  activeModel: string;
  /** What the pickers show: the pick, else the active model (no effort)… */
  model: string;
  /** …and its effort (undefined: the model's own default). */
  effort: string | undefined;
  /** Effort steps the shown model takes, lowest first. */
  efforts: ModelChoice[];
  /** A model switch is waiting for the next message. */
  pending: boolean;
  /** An effort switch is waiting for the next message. */
  effortPending: boolean;
  /** What the next message switches to ("Opus · High effort"), if anything. */
  pendingLabel: string | undefined;
  permissionMode: string;
  /** A base model; Claude/Codex selections with an effort set both. */
  setModel(v: string): void;
  /** "" = the model's own default. */
  setEffort(v: string): void;
  setPermissionMode(v: string): void;
  cyberProgram: CodexCyberProgram | undefined;
  setCyberProgram(value: CodexCyberProgram): void;
  /** Forgets model/effort picks, e.g. after a provider switch restarted the
   * agent on a model of its own. */
  clearModel(): void;
  /** Options for the next `ChatStore.send`. Call `markSent` after success. */
  options(): SendOptions;
  markSent(o: SendOptions): void;
}

/** Per-session model/effort/permission selection riding on the next message. */
export function useSessionSwitch(session: SessionItem): SessionSwitch {
  const kind = agentKind(session.meta.flavor);
  const { catalog, loading, catalogError, refreshCatalog } = useCatalog(session, kind);
  const [raw, setLocal] = useState<Local>({ sessionId: session.id });
  const local: Local = raw.sessionId === session.id ? raw : { sessionId: session.id };
  const update = (patch: Partial<Local>) => setLocal((p) => ({ ...(p.sessionId === session.id ? p : { sessionId: session.id }), ...patch }));

  const metaModel = session.meta.model || DEFAULT_MODEL;
  const sentValid = local.sentOver === metaModel;
  const sentModel = sentValid ? local.sentModel : undefined;
  // Never revive an old switch when a later turn returns to the same model.
  if (local.sentOver !== undefined && !sentValid) setLocal({ ...local, sentModel: undefined, sentEffort: undefined, sentOver: undefined });
  const waitsForConfirmation = kind === "codex" || kind === "perplexity";
  const activeModel = waitsForConfirmation ? metaModel : sentModel ?? metaModel;
  const activeEffort = (sentValid ? local.sentEffort : undefined) ?? session.meta.reasoningEffort;
  const permissionMode = local.mode ?? currentPermissionMode(kind, session.meta.permissionMode);
  const sw = (p: Pick): Switch => ({ ...p, activeModel, activeEffort, permissionMode, codexCyberAccessProgram: session.meta.codexCyberAccess && local.cyberProgram?.value });
  const shown = resolvePick(kind, catalog, sw(local));
  const active = splitSelection(kind, activeModel);
  const activeEff = (effortInSelection(kind) ? active.effort : activeEffort) ?? "";

  return {
    kind,
    catalog,
    catalogLoading: loading,
    catalogError,
    refreshCatalog,
    droppedEffort: shown.droppedEffort,
    undoPick: () => update({ model: undefined, effort: undefined }),
    unconfirmed: waitsForConfirmation && sentModel ? selectionLabel(catalog, sentModel) : undefined,
    dismissSent: () => update({ sentModel: undefined, sentOver: undefined }),
    activeModel,
    model: shown.model,
    effort: shown.effort,
    efforts: shown.efforts,
    pending: local.model !== undefined,
    effortPending: local.effort !== undefined,
    pendingLabel: pendingLabel(catalog, local, shown),
    permissionMode,
    setModel: (v) => {
      const { base, effort } = splitSelection(kind, v);
      const model = base === active.base ? undefined : base;
      const picked = effort ?? local.effort;
      // Returning to the running model cancels an incompatible staged effort.
      const discard = model === undefined && picked && resolvePick(kind, catalog, sw({})).efforts.every((e) => e.value !== picked);
      update({ model, effort: discard || picked === activeEff ? undefined : picked });
    },
    setEffort: (v) => update({ effort: v === activeEff ? undefined : v }),
    setPermissionMode: (v) => update({ mode: v }),
    cyberProgram: local.cyberProgram?.value,
    setCyberProgram: (value) => update({ cyberProgram: { value } }),
    clearModel: () => update({ model: undefined, effort: undefined, sentModel: undefined, sentEffort: undefined, sentOver: undefined, cyberProgram: undefined }),
    options: () => sendOptions(kind, catalog, sw(local)),
    markSent: (o) =>
      setLocal((p) => {
        if (p.sessionId !== session.id) return p;
        // A pick made while the message was in flight stays pending.
        const next: Local = { ...p };
        if (p.model === local.model) next.model = undefined;
        if (p.effort === local.effort) next.effort = undefined;
        if (o.codexCyberAccessProgram && p.cyberProgram === local.cyberProgram) next.cyberProgram = undefined;
        if (o.model || o.reasoningEffort) {
          next.sentModel = o.model ?? p.sentModel;
          next.sentEffort = o.reasoningEffort ?? p.sentEffort;
          next.sentOver = metaModel;
        }
        return next;
      }),
  };
}

function pendingLabel(catalog: Catalog, pick: Pick, shown: ReturnType<typeof resolvePick>): string | undefined {
  const parts: string[] = [];
  if (pick.model !== undefined) parts.push(selectionLabel(catalog, shown.model));
  if (pick.effort !== undefined || shown.droppedEffort) parts.push(`${shown.efforts.find((e) => e.value === shown.effort)?.label ?? "Auto"} effort`);
  return parts.length ? parts.join(" · ") : undefined;
}
