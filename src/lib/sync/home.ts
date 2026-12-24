import { needsReply, sessionInbox, type InboxEntryState } from "./inbox";
import { byRank, hashString, lifecycleNotice, type Attention, type ListRow, type SessionView } from "./sessionList";
import { sessionTodos } from "./todos";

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
  requestKind?: Attention["kind"];
  flag?: "Failed" | "Check status";
  until?: number;
  messageId?: string;
}

type States = ReadonlyMap<string, InboxEntryState>;

// Match daemon failure notices only at the start of an agent message.
const failedTurn = /^(?:Codex stopped because .*?turn failed\b|(?:Codex |Agent )?turn failed:)/i;

/** Current event before placing acknowledged and deferred items into Done and Later. */
export function currentEvent(v: SessionView, states: States, now: number, offline: ReadonlySet<string>): HomeEvent | undefined {
  const { item, attention, statusLine } = v;
  if (item.archived) return;
  const { meta, latestText } = item;
  const turn = meta.lastTurn;
  const live = latestText && latestText.at > (turn?.text?.trim() ? (turn.updatedAt ?? 0) : 0) ? latestText : undefined;
  const text = live ? (live.mine ? "" : live.text) : turn?.text;
  // Key actions to an event. Heartbeats and opening a chat must never reset them.
  const key = (kind: string, stamp: number | undefined, detail: string) =>
    `${v.id}/home:${kind}:${stamp ?? ""}:${hashString(detail)}`;
  const notice = lifecycleNotice(meta);
  const starting = meta.lifecycleState === "starting" || item.lifecycle === "starting";
  const stamp = live?.at ?? turn?.updatedAt;
  const messages = meta.inbox?.length ? sessionInbox(item) : [];
  // An Inbox goal can remain unread long after the next turn. Only let it
  // represent the session while it is still the latest result.
  const goal = messages.findLast((i) => i.message.kind === "goal_reached" && i.message.createdAt >= (stamp ?? 0));
  // An older, deferred Inbox question must not hide a newly failed run.
  if (!starting && !v.pending) {
    const failure = (notice && v.status !== "thinking") || v.pod === "failed" || item.lifecycle === "errored" || meta.lifecycleState === "errored";
    const turnFailed = (!goal || !stamp) && v.status !== "thinking" && text && failedTurn.test(text.trim());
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
    // Deferring the newest question must not hide a different unanswered
    // question from this session. Live permission prompts still take priority.
    if (attention.messageId && attention.triageKey && (states.get(attention.triageKey)?.laterUntil ?? 0) > now) {
      const other = messages.findLast((i) => {
        const state = states.get(i.key);
        return needsReply(i, state) && (state?.laterUntil ?? 0) <= now;
      });
      if (other) {
        const { id, kind, subject } = other.message;
        return { group: "needs", key: other.key, messageId: id, requestKind: kind === "blocked" ? "blocked" : "question", text: `${kind === "blocked" ? "Blocked" : "Waiting on you"}: ${subject}` };
      }
    }
    const request = Object.keys(item.agentState.requests ?? {}).sort().join(",");
    return {
      group: "needs", text: statusLine, requestKind: attention.kind,
      key: attention.triageKey ?? key("request", undefined, request),
      ...(attention.messageId && { messageId: attention.messageId }),
    };
  }
  if (starting) return { group: "working", key: "", text: notice?.title ?? "Starting" };
  if (v.status === "thinking") return { group: "working", key: "", text: sessionTodos(meta.todos)?.current || live?.text || "Thinking" };
  if (v.status === "background") return { group: "working", key: "", text: statusLine || "In background" };
  if (goal) {
    // Acknowledging a goal should not resurface the turn that preceded it.
    if (states.get(goal.key)?.done) return;
    return { group: "review", key: goal.key, text: goal.message.subject, messageId: goal.message.id };
  }

  // A dismissed question isn't a second, independent result. A newer user
  // message supersedes the previous turn even before thinking is reported.
  if (text?.trim() && (live || !turn?.endedWithQuestion)) {
    return { group: "review", key: key("turn", stamp, text), text };
  }
  if (live?.mine) {
    const disconnected = meta.machineId && offline.has(meta.machineId);
    if (disconnected || v.status === "idle" || now - live.at >= 10 * 60_000) {
      const reason = disconnected ? "Machine offline" : v.status === "idle" ? "Session offline" : "No recent reply";
      return { group: "needs", key: key("waiting", live.at, live.text), flag: "Check status", text: `${reason} · You: ${live.text}` };
    }
  }
  // Online presence by itself is not evidence that work is progressing.
  if (v.status === "active" && (!turn?.endedWithQuestion || live)) {
    return { group: "online", key: "", text: live?.mine ? `You: ${live.text}` : statusLine || "Online" };
  }
}

export function homeRows(views: readonly SessionView[], states: States, now: number, expanded: ReadonlySet<string>, offline: ReadonlySet<string>) {
  const groups: Record<Group, SessionView[]> = { needs: [], review: [], more: [], working: [], online: [], later: [], done: [] };
  const events = new Map<string, HomeEvent>();
  const returned = new Map<string, number>();
  for (const view of views) {
    const event = currentEvent(view, states, now, offline);
    if (!event) continue;
    const state = states.get(event.key);
    if (state?.done) event.group = "done";
    else if (state?.laterUntil && state.laterUntil > now) {
      event.group = "later";
      event.until = state.laterUntil;
    } else if (state?.laterUntil) returned.set(view.id, state.laterUntil);
    events.set(view.id, event);
    groups[event.group].push(view);
  }
  // When Later expires, order the item as of the reminder time so it can
  // return above the fold even if the session hasn't had any new activity.
  const rank = (v: SessionView) => Math.max(v.rank, returned.get(v.id) ?? 0);
  const byReturn = (a: SessionView, b: SessionView) => rank(b) - rank(a) || byRank(a, b);
  groups.review.sort(byReturn);
  // Keep long review histories accessible without burying background work.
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
      else if (group !== "review" && group !== "more") items.sort(byReturn);
      for (const view of items) rows.push({ type: "session", view, depth: 0, inProject: false });
    }
  }
  return { rows, events, caughtUp: !groups.needs.length && !groups.review.length };
}
