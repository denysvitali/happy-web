// Account-wide usage overview: plan quota windows for Claude Code, Codex and
// Antigravity (via daemon RPCs on an online machine), plus aggregated token
// and cost reports stored on the Happy server (POST /v1/usage/query).
import { Button, SegmentedControl } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { useNow } from "@/app/hooks";
import { usePlanUsage } from "@/components/session/hooks";
import { UsageCard } from "@/components/session/UsageMeter";
import { machinesKey, type Account, type MachineItem } from "@/lib/sync/account";
import { machineName } from "@/lib/sync/decode";
import { isMachineOnline } from "@/lib/sync/sessionList";
import {
  formatCost,
  formatTokens,
  summarizeUsageReports,
  type UsageProvider,
  usageTimeline,
} from "@/lib/sync/usage";
import { FormRow, FormSection } from "@/ui/FormSection";
import { openSheet, SheetBody, SheetFooter } from "@/ui/Sheet";
import { UsageChart } from "./UsageChart";
import classes from "./usage.module.css";

type RangeKey = "24h" | "7d" | "30d";

const RANGES: Record<RangeKey, { label: string; seconds: number; groupBy: "hour" | "day" }> = {
  "24h": { label: "24 hours", seconds: 24 * 3600, groupBy: "hour" },
  "7d": { label: "7 days", seconds: 7 * 86_400, groupBy: "day" },
  "30d": { label: "30 days", seconds: 30 * 86_400, groupBy: "day" },
};

const PROVIDERS: { id: UsageProvider; title: string }[] = [
  { id: "claude", title: "Claude Code" },
  { id: "codex", title: "Codex" },
  { id: "agy", title: "Antigravity" },
];

function ProviderUsageRow({ account, machineId, online, provider, title }: { account: Account; machineId: string; online: boolean; provider: UsageProvider; title: string }) {
  const query = usePlanUsage(account, provider, machineId, online);
  return (
    <FormRow layout="bare">
      <div className={classes.cardRow}>
        <UsageCard account={account} query={query} title={title} provider={provider} machineId={machineId} online={online} />
      </div>
    </FormRow>
  );
}

function PlanLimitsSection({ account, initialMachine }: { account: Account; initialMachine: string | undefined }) {
  const now = useNow();
  const machinesQ = useQuery<MachineItem[]>({
    queryKey: machinesKey,
    queryFn: ({ signal }) => account.fetchMachines(signal),
    staleTime: 60_000,
  });
  const online = useMemo(
    () => (machinesQ.data ?? []).filter((m) => isMachineOnline(m, now)),
    [machinesQ.data, now],
  );
  const [picked, setPicked] = useState(initialMachine ?? "");
  const machines = machinesQ.data ?? [];
  const machine = machines.find((m) => m.id === picked) ?? online[0] ?? machines[0];

  return (
    <FormSection title="Plan limits" footer={machines.length === 1 && machine ? (
      <span className={classes.source}>From {machineName(machine.meta, machine.id)}</span>
    ) : undefined}>
      {machinesQ.isPending && !machinesQ.data ? (
        <div className={classes.note}>Loading machines…</div>
      ) : !machine ? (
        <div className={classes.note}>No machine is online. Start a daemon to view plan limits.</div>
      ) : (
        <>
          {machines.length > 1 && (
            <FormRow label="Machine" labelFor="usage-machine">
              <span className={classes.selectWrap}>
                <select
                  id="usage-machine"
                  className={classes.select}
                  value={machine.id}
                  onChange={(e) => setPicked(e.target.value)}
                >
                  {machines.map((m) => (
                    <option key={m.id} value={m.id}>
                      {machineName(m.meta, m.id)}{!isMachineOnline(m, now) && " (offline)"}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} className={classes.selectChevron} aria-hidden />
              </span>
            </FormRow>
          )}
          {PROVIDERS.map((p) => (
            <ProviderUsageRow key={`${machine.id}-${p.id}`} account={account} machineId={machine.id} online={isMachineOnline(machine, now)} provider={p.id} title={p.title} />
          ))}
        </>
      )}
    </FormSection>
  );
}

function ServerUsageSection({ account, range, onRange }: { account: Account; range: RangeKey; onRange: (r: RangeKey) => void }) {
  const cfg = RANGES[range];
  const q = useQuery({
    queryKey: ["usage-reports", range],
    queryFn: async ({ signal }) => {
      const endTime = Math.floor(Date.now() / 1000);
      const startTime = endTime - cfg.seconds;
      const response = await account.queryUsage({ startTime, endTime, groupBy: cfg.groupBy }, signal);
      const summary = summarizeUsageReports(response);
      return {
        ...summary,
        legacy: response.usage.some((pt) => (pt.tokens.legacyReports ?? 0) > 0),
        buckets: usageTimeline(summary.buckets, startTime * 1000, endTime * 1000, cfg.groupBy),
      };
    },
    staleTime: 30_000,
    retry: false,
  });

  const data = q.data;
  const hasReports = data && (data.totalReports > 0 || data.totalTokens > 0);
  const parts = useMemo(() => {
    if (!data) return [];
    const out: string[] = [];
    if (data.inputTokens > 0) out.push(`Input ${formatTokens(data.inputTokens)}`);
    if (data.outputTokens > 0) out.push(`Output ${formatTokens(data.outputTokens)}`);
    if (data.cacheReadTokens > 0) out.push(`Cache read ${formatTokens(data.cacheReadTokens)}`);
    if (data.cacheCreationTokens > 0) out.push(`Cache write ${formatTokens(data.cacheCreationTokens)}`);
    return out;
  }, [data]);

  return (
    <FormSection title="Session reports" footer={hasReports && !q.isError ? "Across all machines. Select a bar for details. Daily totals use UTC. The first and last bars cover partial periods." : undefined}>
      <FormRow layout="bare">
        <div className={classes.segment}>
          <SegmentedControl
            fullWidth
            aria-label="Usage time range"
            value={range}
            onChange={(v) => onRange(v as RangeKey)}
            data={[
              { value: "24h", label: "24h" },
              { value: "7d", label: "7 days" },
              { value: "30d", label: "30 days" },
            ]}
          />
        </div>
      </FormRow>

      {q.isPending && !data ? (
        <div className={classes.note}>Loading usage reports…</div>
      ) : q.isError ? (
        <div className={classes.errorRow}>
          <span>Couldn't load usage reports from the server.</span>
          <Button size="compact-xs" variant="light" onClick={() => void q.refetch()}>
            Retry
          </Button>
        </div>
      ) : !hasReports ? (
        <div className={classes.note}>No sessions reported token usage in the last {cfg.label}. Plan limits come directly from each provider.</div>
      ) : (
        <>
          <FormRow layout="bare">
            <div className={classes.metrics}>
              <div className={classes.metric}>
                <span className={classes.metricLabel}>Tokens</span>
                <span className={classes.metricValue}>{formatTokens(data.totalTokens)}</span>
              </div>
              <div className={classes.metric}>
                <span className={classes.metricLabel}>{data.coverage === "partial" ? "Cost (partial)" : "Cost"}</span>
                <span className={classes.metricValue}>{data.coverage === "unavailable" ? "—" : formatCost(data.totalCost)}</span>
              </div>
              <div className={classes.metric}>
                <span className={classes.metricLabel}>Reports</span>
                <span className={classes.metricValue}>{data.totalReports}</span>
              </div>
            </div>
          </FormRow>
          {parts.length > 0 && (
            <FormRow layout="bare">
              <div className={classes.breakdown}>
                {parts.map((p) => (
                  <span key={p}>{p}</span>
                ))}
              </div>
            </FormRow>
          )}
          {data.coverage !== "complete" && <div className={classes.note}>
            {data.coverage === "unavailable" ? "Cost unavailable for this period." : "Cost includes only reports with pricing."}
          </div>}
          {data.legacy && <div className={classes.note}>Older usage is grouped by the first report time. Exact activity times are unavailable.</div>}
          <FormRow layout="bare">
            <UsageChart key={range} buckets={data.buckets} hourly={cfg.groupBy === "hour"} />
          </FormRow>
        </>
      )}
    </FormSection>
  );
}

function UsageContent({ account, initialMachine }: { account: Account; initialMachine: string | undefined }) {
  const qc = useQueryClient();
  const [range, setRange] = useState<RangeKey>("7d");
  const [refreshing, setRefreshing] = useState(false);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        qc.invalidateQueries({ queryKey: machinesKey }),
        qc.invalidateQueries({ queryKey: ["usage-limits"] }),
        qc.invalidateQueries({ queryKey: ["usage-reports"] }),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <>
      <SheetBody>
        <PlanLimitsSection account={account} initialMachine={initialMachine} />
        <ServerUsageSection account={account} range={range} onRange={setRange} />
      </SheetBody>
      <SheetFooter>
        <Button variant="light" size="xs" radius="xl" leftSection={<RefreshCw size={14} />} loading={refreshing} onClick={() => void refresh()}>
          Refresh
        </Button>
      </SheetFooter>
    </>
  );
}

export function openUsage(account: Account, machineId?: string): void {
  openSheet({
    title: "Usage",
    size: 520,
    children: () => <UsageContent account={account} initialMachine={machineId} />,
  });
}
