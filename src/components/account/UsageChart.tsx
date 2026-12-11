import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { formatCost, formatTokens, type UsageReportBucket } from "@/lib/sync/usage";
import classes from "./usage.module.css";

const hourFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

export function UsageChart({ buckets, hourly }: { buckets: UsageReportBucket[]; hourly: boolean }) {
  const [picked, setPicked] = useState<number>();
  const peak = Math.max(...buckets.map((b) => b.tokens), 1);
  const selected = buckets.find((b) => b.timestamp === picked) ?? buckets.findLast((b) => b.reportCount > 0) ?? buckets[buckets.length - 1]!;
  const current = buckets.indexOf(selected);
  const label = (b: UsageReportBucket) => hourly ? hourFmt.format(b.timestamp) : dayFmt.format(b.timestamp) + " UTC";
  const detail = (b: UsageReportBucket) => {
    if (!b.reportCount) return "No reports";
    const cost = b.coverage === "unavailable" ? "Cost unavailable" : formatCost(b.cost) + (b.coverage === "partial" ? " partial" : "");
    return `${formatTokens(b.tokens)} tokens · ${cost}`;
  };
  return (
    <div className={classes.history}>
      <div className={classes.selection}>
        <button type="button" aria-label="Previous period" disabled={current === 0} onClick={() => setPicked(buckets[current - 1]!.timestamp)}><ChevronLeft size={18} /></button>
        <div aria-live="polite"><strong>{label(selected)}</strong><br />{detail(selected)}</div>
        <button type="button" aria-label="Next period" disabled={current === buckets.length - 1} onClick={() => setPicked(buckets[current + 1]!.timestamp)}><ChevronRight size={18} /></button>
      </div>
      <div className={classes.chart} role="group" aria-label="Tokens by reporting period">
        {buckets.map((b) => (
          <button key={b.timestamp} type="button" aria-pressed={selected === b} aria-label={`${label(b)}, ${detail(b)}`}
            tabIndex={selected === b ? 0 : -1}
            onKeyDown={(event) => {
              const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
              const next = buckets[current + offset];
              if (!offset || !next) return;
              event.preventDefault();
              setPicked(next.timestamp);
              const target = offset < 0 ? event.currentTarget.previousElementSibling : event.currentTarget.nextElementSibling;
              if (target instanceof HTMLButtonElement) target.focus();
            }}
            onClick={() => setPicked(b.timestamp)}>
            <span style={{ height: `${100 * b.tokens / peak}%` }} data-empty={!b.reportCount || undefined} />
          </button>
        ))}
      </div>
      <div className={classes.axis}><span>{label(buckets[0]!)}</span><span>{label(buckets[buckets.length - 1]!)}</span></div>
    </div>
  );
}
