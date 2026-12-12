import { sessionInbox, type InboxEntryState } from "./inbox";
import { byRank, hashString, lifecycleNotice, type ListRow, type SessionView } from "./sessionList";

const labels = {
  needs: "Action needed",
  review: "Ready for review",
  more: "More results",
  working: "Working",
  online: "Online",
  later: "Later",
  done: "Done",
};
type Group = keyof typeof labels;
export interface HomeEvent {
  group: Group;
  key: string;
  text: string;
  flag?: "Failed" | "Check status";
  until?: number;
  messageId?: string;
}

type States = ReadonlyMap<string, InboxEntryState>;

// Match daemon failure notices only at the start of an agent message.
const failedTurn = /^(?:Codex stopped because .*?turn failed\b|(?:Codex |Agent )?turn failed:)/i;

function currentEvent(v: SessionView, states: States, now: number, offline: ReadonlySet<string>): HomeEvent | undefined {
  const { item, attention, statusLine } = v;
  if (item.archived) return;
  const { meta, latestText } = item;
  const turn = meta.lastTurn;
  const live = latestText && latestText.at > (turn?.updatedAt ?? 0) ? latestText : undefined;
  const text = live ? (live.mine ? "" : live.text) : turn?.text;
  // Key actions to an event. Heartbeats and opening a chat must never reset them.
  const key = (kind: string, stamp: number | undefined, detail: string) =>
    `${v.id}/home:${kind}:${stamp ?? ""}:${hashString(detail)}`;
  const notice = lifecycleNotice(meta);
  const starting = meta.lifecycleState === "starting" || item.lifecycle === "starting";
  const stamp = live?.at ?? turn?.updatedAt;
  // An older, deferred Inbox question must not hide a newly failed run.
  if (!starting && !v.pending) {
    const failure = notice || v.pod === "failed" || item.lifecycle === "errored" || meta.lifecycleState === "errored";
    const turnFailed = v.status !== "thinking" && text && failedTurn.test(text.trim());
    if (failure || turnFailed) {
      const reason = failure ? notice?.text || "Session failed" : text!;
      const id = failure ? key("failure", meta.lifecycleStateSince ?? item.lastSeq, reason) : key("turn", stamp, reason);
      const triage = states.get(id);
      if (!attention || (!triage?.done && (triage?.laterUntil ?? 0) <= now)) {
        return { group: "needs", flag: "Failed", key: id, text: reason };
      }
    }
  }
  if (attention) {
    const request = Object.keys(item.agentState.requests ?? {}).sort().join(",");
    return {
      group: "needs", text: statusLine,
      key: attention.triageKey ?? key("request", undefined, request),
      ...(attention.messageId && { messageId: attention.messageId }),
    };
  }
  if (starting) return { group: "working", key: "", text: notice?.title ?? "Starting" };
  if (v.status === "thinking") return { group: "working", key: "", text: statusLine || "Thinking" };
  const goal = meta.inbox?.length && sessionInbox(item).findLast((i) => i.message.kind === "goal_reached" && !states.get(i.key)?.done);
  if (goal) return { group: "review", key: goal.key, text: goal.message.subject, messageId: goal.message.id };

  // A dismissed question isn't a second, independent result. A newer user
  // message supersedes the previous turn even before thinking is reported.
  if (text?.trim() && (live || !turn?.endedWithQuestion)) {
    return { group: "review", key: key("turn", stamp, text), text };
  }
  if (live?.mine) {
    const disconnected = meta.machineId && offline.has(meta.machineId);
    if (disconnected || v.status === "idle" || now - live.at >= 10 * 60_000) {
      const reason = disconnected ? "Machine offline" : v.status === "idle" ? "Session offline" : "No recent reply";
      return { group: "needs", key: key("waiting", live.at, live.text), flag: "Check status", text: `${reason} · ${statusLine}` };
    }
  }
  // Online presence by itself is not evidence that work is progressing.
  if (v.status === "active" && (!turn?.endedWithQuestion || live)) {
    return { group: "online", key: "", text: statusLine || "Online" };
  }
}

export function homeRows(views: readonly SessionView[], states: States, now: number, expanded: ReadonlySet<string>, offline: ReadonlySet<string>) {
  const groups: Record<Group, SessionView[]> = { needs: [], review: [], more: [], working: [], online: [], later: [], done: [] };
  const events = new Map<string, HomeEvent>();
  for (const view of views) {
    const event = currentEvent(view, states, now, offline);
    if (!event) continue;
    const state = states.get(event.key);
    if (state?.done) event.group = "done";
    else if (state?.laterUntil && state.laterUntil > now) {
      event.group = "later";
      event.until = state.laterUntil;
    }
    events.set(view.id, event);
    groups[event.group].push(view);
  }
  // Long histories should not push background work hundreds of rows down.
  // Keep every outstanding result reachable and counted until acknowledged.
  groups.review.sort(byRank);
  groups.more = groups.review.splice(5);
  const rows: ListRow[] = [];
  for (const group of Object.keys(labels) as Group[]) {
    const items = groups[group];
    if (!items.length) continue;
    const collapsible = group !== "needs" && group !== "review";
    const open = !collapsible || expanded.has(group);
    rows.push({ type: "header", key: group, label: labels[group], count: items.length, collapsible, open });
    if (open) {
      if (group === "later") items.sort((a, b) => events.get(a.id)!.until! - events.get(b.id)!.until!);
      else if (group !== "review" && group !== "more") items.sort(byRank);
      for (const view of items) rows.push({ type: "session", view, depth: 0, inProject: false });
    }
  }
  return { rows, events, caughtUp: !groups.needs.length && !groups.review.length };
}
