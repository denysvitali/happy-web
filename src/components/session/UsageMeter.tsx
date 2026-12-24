import { Popover } from "@mantine/core";
import { ChartNoAxesColumn, ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useAccount } from "@/app/auth";
import { useNow } from "@/app/hooks";
import { openUsage } from "@/components/account/open";
import type { Account, SessionItem } from "@/lib/sync/account";
import { UsageFailure, availableResets, formatResetIn, headlineWindow, resetCountdown, shortCountdown, shortWindowLabel, usageLevel, type UsageProvider, type UsageWindow } from "@/lib/sync/usage";
import { useUsageLimits, type usePlanUsage } from "./hooks";
import classes from "./session.module.css";

const USAGE_PROVIDER_NAME: Record<UsageProvider, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
};

const resetTime = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

const expiryTime = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
/** Where each provider lets the user spend a reset; this app only shows them. */
const RESET_SITE: Partial<Record<UsageProvider, { name: string; url: string }>> = {
  claude: { name: "Claude", url: "https://claude.ai/new#settings/usage" },
  codex: { name: "ChatGPT", url: "https://chatgpt.com/settings/usage" },
};

function urgency(expiresAt: number | undefined, now: number) {
  if (!expiresAt) return;
  const hours = (expiresAt - now) / 3_600_000;
  return hours <= 1 ? "critical" : hours <= 48 ? "warn" : undefined;
}

function ResetDetails({ resets, provider, now }: { resets: NonNullable<ReturnType<typeof availableResets>>; provider: UsageProvider; now: number }) {
  const { count, dated } = resets;
  const site = RESET_SITE[provider];
  const listed = dated.reduce((n, d) => n + (d.count ?? 1), 0);
  return (
    <div className={classes.resetDetails}>
      <div className={classes.usageRowTop}>
        <span className={classes.usageRowPct}>{count} {count === 1 ? "reset" : "resets"} available</span>
        {site && <a href={site.url} target="_blank" rel="noopener noreferrer">Manage in {site.name} <ExternalLink size={12} /></a>}
      </div>
      {dated.map(({ label, expiresAt, count: n = 1 }, i) => (
        <div key={i} className={classes.resetRow} data-urgency={urgency(expiresAt, now)}>
          <div className={classes.usageRowTop}>
            <span className={classes.usageRowLabel}>{label}{n > 1 && ` · ${n}`}</span>
            <span className={classes.usageRowPct}>Expires in {resetCountdown(expiresAt, now)}</span>
          </div>
          <time className={classes.usageRowReset} dateTime={new Date(expiresAt).toISOString()}>{expiryTime.format(expiresAt)}</time>
        </div>
      ))}
      {site && count > listed && <span className={classes.usageRowReset}>Check {site.name} for {listed ? "other " : ""}expiry dates.</span>}
    </div>
  );
}

function WindowRow({ w, now }: { w: UsageWindow; now: number }) {
  const reset = w.resetsAt !== undefined && w.resetsAt <= now ? "Reset time passed" : formatResetIn(w.resetsAt, now);
  const label = w.label.replace(/^7-Day\b/, "Weekly").replace(/^5-Hour\b/, "5-hour");
  return (
    <div className={classes.usageRow} data-level={usageLevel(w.percent)}>
      <div className={classes.usageRowTop}>
        <span className={classes.usageRowLabel}>{label}</span>
        <span className={classes.usageRowPct}>{Math.round(w.percent)}% used</span>
      </div>
      <div className={classes.track}>
        <div className={classes.fill} style={{ width: `${w.percent}%` }} />
      </div>
      {reset && <span className={classes.usageRowReset}>
        {reset}{w.resetsAt && w.resetsAt > now ? ` · ${resetTime.format(w.resetsAt)}` : ""}
      </span>}
    </div>
  );
}

interface CardProps {
  account: Account;
  query: ReturnType<typeof usePlanUsage>;
  provider: UsageProvider;
  machineId: string;
  online: boolean;
  title?: string;
  onOpen?: () => void;
  onClose?: () => void;
}

export function UsageCard({ account, query, provider, machineId, online, title, onOpen, onClose }: CardProps) {
  const now = useNow(30_000);
  const u = query.data;
  const resets = availableResets(u?.resets, now);
  const plan = u?.facts.find((f) => f.label === "Plan")?.value;
  const facts = u?.facts.filter((f) => f.label !== "Plan") ?? [];
  const minutes = Math.max(0, Math.floor((now - query.dataUpdatedAt) / 60_000));
  const age = minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : new Date(query.dataUpdatedAt).toLocaleString();
  const auth = query.error instanceof UsageFailure && query.error.signIn;
  const offline = !online || query.isPaused;
  const error = query.error instanceof UsageFailure ? query.error.message : "Couldn’t refresh";
  const issue = offline ? "Offline" : query.isError ? error : "";
  return (
    <div className={classes.usageCard}>
      <div className={classes.usageHead}>
        <span className={classes.usageTitle}>{title ?? `${USAGE_PROVIDER_NAME[provider]} plan usage`}</span>
        {plan && <span className={classes.planBadge}>{plan}</span>}
        {!onOpen && !u && query.isFetching && <span className={classes.usageRowReset}>Checking…</span>}
        {!onOpen && u && !issue && minutes >= 2 && <span className={classes.usageRowReset}>Updated {age}</span>}
      </div>
      {resets && <ResetDetails resets={resets} provider={provider} now={now} />}
      {u?.limitReached && <span className={classes.badge}>Limit reached</span>}
      {u?.windows.map((w, i) => <WindowRow key={`${w.label}-${i}`} w={w} now={now} />)}
      {u?.pools?.map((pool, i) => (
        <div key={`${pool.name}-${i}`} className={classes.usagePool}>
          <div className={classes.usageHead}>
            <span className={classes.usageTitle}>{pool.name}</span>
            {pool.limitReached && <span className={classes.badge}>Limit reached</span>}
          </div>
          {pool.windows.map((w, j) => <WindowRow key={j} w={w} now={now} />)}
        </div>
      ))}
      {facts.length > 0 && (
        <dl className={classes.usageFacts}>
          {facts.map(({ label, value }) => (
            <div key={label}>
              <dt>{label === "Credits" ? "Available credits" : label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {(onOpen || issue) && (
        <div className={classes.usageActions}>
          <span>{query.isFetching ? "Checking…" : issue}{u && !query.isFetching && `${issue ? " · " : ""}Updated ${age}`}</span>
          {auth && !offline && (
            <button type="button" onClick={() => {
              onClose?.();
              void import("@/components/account/AgentSignIns").then((m) => m.openSignIn(account, provider, machineId));
            }}>Sign in</button>
          )}
          {!offline && (
            <button type="button" disabled={query.isFetching} aria-label={`Refresh ${USAGE_PROVIDER_NAME[provider]} usage`} onClick={() => void query.refetch()}>
              {issue && !auth ? "Retry" : <RefreshCw size={14} />}
            </button>
          )}
          {onOpen && <button type="button" onClick={onOpen}>Details <ChevronRight size={14} /></button>}
        </div>
      )}
    </div>
  );
}

export function UsageMeter({ session }: { session: SessionItem }) {
  const account = useAccount();
  const { query, provider, machineId, online, now } = useUsageLimits(session);
  const [opened, setOpened] = useState(false);
  if (!provider || !machineId) return null;
  const u = query.data;
  const head = u && headlineWindow(u);
  const pct = head ? Math.round(head.percent) : undefined;
  const stale = !online || query.isError || query.isPaused;
  const usageLabel = `${USAGE_PROVIDER_NAME[provider]} ${head ? `${head.label} usage ${pct}%` : "plan usage"}`;
  const resets = availableResets(u?.resets, now);
  const next = resets?.dated[0]?.expiresAt;
  const resetLabel = resets && [
    `${resets.count} ${resets.count === 1 ? "reset" : "resets"} available`,
    next && `${resets.count > 1 ? "Next expires" : "Expires"} in ${resetCountdown(next, now)}`,
    stale && "Last known",
  ].filter(Boolean).join(" · ");
  return (
    <Popover opened={opened} onChange={setOpened} position="top-end" width="min(300px, calc(100vw - 16px))" shadow="md" radius="md" withinPortal trapFocus returnFocus>
      <Popover.Target>
        <button
          type="button"
          className={`${classes.chip} ${classes.meter}`}
          data-level={u?.limitReached ? "critical" : head && usageLevel(head.percent)}
          data-open={opened || undefined}
          onClick={() => setOpened((o) => !o)}
          title={resetLabel}
          aria-label={[usageLabel, resetLabel, stale && "refresh unavailable"].filter(Boolean).join(" · ")}
        >
          <ChartNoAxesColumn size={15} className={classes.meterIcon} data-reset={resets && (urgency(next, now) ?? "available")} aria-hidden="true">
            {resets && <circle cx="5" cy="6" r="3.5" fill="currentColor" stroke="none" />}
          </ChartNoAxesColumn>
          {next && urgency(next, now) && (
            <span className={classes.meterReset} data-urgency={urgency(next, now)}>
              <span className={classes.meterResetLong}>Reset ends {resetCountdown(next, now)}</span>
              <span className={classes.meterResetShort}>{shortCountdown(next, now)}</span>
            </span>
          )}
          {head && <span className={classes.meterLabel}>{shortWindowLabel(head.label)}</span>}
          <span>{head ? `${pct}%` : query.isFetching ? "…" : "—"}{stale && "!"}</span>
        </button>
      </Popover.Target>
      <Popover.Dropdown className={classes.usagePopup}>
        <UsageCard account={account} query={query} provider={provider} machineId={machineId} online={online} onClose={() => setOpened(false)} onOpen={() => {
          setOpened(false);
          openUsage(account, machineId);
        }} />
      </Popover.Dropdown>
    </Popover>
  );
}
