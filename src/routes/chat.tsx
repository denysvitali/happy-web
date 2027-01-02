import { Link, useParams } from "@tanstack/react-router";
import { useVirtualizer, type Range, type Virtualizer } from "@tanstack/react-virtual";
import { Button, UnstyledButton, VisuallyHidden } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { Archive, ArrowDown, CircleAlert, History, LoaderCircle, MessageSquare, RotateCcw, SearchX, WifiOff } from "lucide-react";
import { createContext, memo, startTransition, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useAccount } from "@/app/auth";
import { useNow, useSession, useStore } from "@/app/hooks";
import { statusOf } from "@/app/status";
import { isBusy } from "@/lib/sync/decode";
import { BlockView, type PermissionHandler } from "@/components/chat/blocks";
import { AgentSession, ImageSession } from "@/components/chat/tools/agent-session";
import { columns, gapOf, rowHeight, sameControls, sameItems, useChat, useChatView, useKept, usePresenceOf } from "@/components/chat/transcript";
import { Composer } from "@/components/chat/composer";
import { useSessionSwitch } from "@/components/session/hooks";
import { SessionToolbar } from "@/components/session/SessionToolbar";
import { SessionHeader, SessionHeaderEmpty } from "@/components/sessions/SessionHeader";
import { prefill, ResendContext, sentHistory } from "@/components/chat/draft";
import { atBottom, jumpLabel, keepsFollowing, messageCount, unseenCount } from "@/components/chat/scroll";
import { parseAhead } from "@/components/chat/markdown";
import { WorkingRow } from "@/components/chat/working";
import { FindBar } from "@/components/chat/find";
import { isFindChord, RevealProvider, useFindHighlight } from "@/components/chat/reveal";
import { findHits, keepHit, matcher } from "@/components/chat/search";
import { EmptyState } from "@/ui/EmptyState";
import classes from "@/components/chat/chat.module.css";
import type { Block, ChatView, ToolBlock } from "@/lib/sync/chat";
import type { ChatStore, OutgoingImage } from "@/lib/sync/chatStore";
import { PlanChip } from "@/components/chat/plan";
import { backgroundJobs, latestPlan, liveActivity, runningAgents, type RunningAgent } from "@/components/chat/tools/steps";
import { AgentsButton } from "@/components/chat/agents";
import { useLink } from "@/components/shell/connection";
import { sessionTodos } from "@/lib/sync/todos";
import { continuesOnLimitReset, limitResetLabel, pendingLimitReset } from "@/lib/sync/limitResume";
import { agentOf, blockedStart, lifecycleNotice, type LifecycleNotice } from "@/lib/sync/sessionList";
import { CopyButton } from "@/ui/CopyButton";
import { Callout } from "@/ui/Callout";
import type { SessionItem } from "@/lib/sync/account";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Room reserved under the last block for the working row. */
const WORKING_ROOM = 32;

/** Rows are mounted this far (px) past the edges of the view, and at most this many. */
const OVERSCAN_PX = 700;
const OVERSCAN_ROWS = 12;
/** Newest replies parsed before the reader scrolls up to them. */
const AHEAD = 24;

function Skeleton() {
  return (
    <div className={classes.skel} role="status" aria-busy>
      <VisuallyHidden>Loading messages</VisuallyHidden>
      <i data-user />
      <i data-gap style={{ width: "92%" }} />
      <i style={{ width: "86%" }} />
      <i style={{ width: "60%" }} />
      <i data-user data-gap />
      <i data-gap style={{ width: "88%" }} />
      <i style={{ width: "70%" }} />
    </div>
  );
}

/** Find-in-session state owned by the screen (the header toggles it). */
interface Find {
  query: string;
  setQuery: (q: string) => void;
  close: () => void;
}

/** The rows in view, and those within `px` of them. */
function mountedRows({ startIndex, endIndex, count }: Range, px: number, v: Virtualizer<HTMLDivElement, HTMLElement>): number[] {
  const at = v.measurementsCache;
  let from = startIndex;
  let to = endIndex;
  while (from > 0 && startIndex - from < OVERSCAN_ROWS && at[startIndex]!.start - at[from]!.start < px) from--;
  while (to < count - 1 && to - endIndex < OVERSCAN_ROWS && at[to]!.end - at[endIndex]!.end < px) to++;
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

const NO_REVEAL: ReadonlySet<string> = new Set();

/** A row and how far its bottom is below the scroller's top edge. Its top
 * would not do: the space above a row depends on the row before it. */
type RowAnchor = { key: string; index: number; bottom: number };

/** One positioned transcript row. Memoized: a new message or a growing reply
 * moves or changes a row or two, not everything on screen. */
const Row = memo(function Row({ b, index, start, gap, reveal, measure, onPermission }: {
  b: Block;
  index: number;
  start: number;
  gap: ReturnType<typeof gapOf>;
  reveal: ReadonlySet<string>;
  measure: (el: HTMLElement | null) => void;
  onPermission: PermissionHandler;
}) {
  return (
    <div
      data-index={index}
      data-key={b.key}
      ref={measure}
      className={classes.row}
      data-gap={gap}
      style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${start}px)` }}
    >
      <RevealProvider value={reveal}>
        <BlockView b={b} onPermission={onPermission} />
      </RevealProvider>
    </div>
  );
});

const Messages = memo(function Messages({
  store,
  view,
  onPermission,
  working,
  online,
  offline,
  blocked,
  notice,
  limit,
  find,
}: {
  store: ChatStore;
  view: ChatView;
  onPermission: PermissionHandler;
  working: boolean;
  /** The session is up (its background jobs can still be running). */
  online: boolean;
  offline: boolean;
  blocked: boolean;
  /** Why the daemon stopped/is restarting the session (`lifecycleStateError`). */
  notice: LifecycleNotice | null;
  /** The usage limit that stopped the last turn, until it resets. */
  limit: LifecycleNotice | null;
  find: Find | null;
}) {
  const meta = useStore(store.meta);
  const parentRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const blocks = view.blocks;
  // A new function makes the virtualizer re-measure every row, so only with new rows.
  const getItemKey = useCallback((i: number) => blocks[i]!.key, [blocks]);
  // The first paint is for the rows in view and the next one; the others follow.
  const filled = blocks.length > 0;
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (!filled) return;
    const t = setTimeout(() => startTransition(() => setWide(true)), 60);
    return () => clearTimeout(t);
  }, [filled]);
  const list = useRef<Virtualizer<HTMLDivElement, HTMLElement> | null>(null);
  const rangeExtractor = useCallback((r: Range) => mountedRows(r, wide ? OVERSCAN_PX : 100, list.current!), [wide]);
  const [cols] = useState(columns);
  const estimateSize = (i: number) => rowHeight(blocks[i]!, cols);
  const v = useVirtualizer<HTMLDivElement, HTMLElement>({
    // Off until there are rows, so that the first ones mount at the end.
    enabled: filled,
    count: blocks.length,
    getScrollElement: () => parentRef.current,
    estimateSize,
    rangeExtractor,
    initialRect: { width: 0, height: window.innerHeight },
    initialOffset: () => blocks.reduce((sum, _, i) => sum + estimateSize(i), WORKING_ROOM - window.innerHeight),
    // Older rows put above the view move it along with them in the same
    // render. Following the end is up to `stick`, not the library.
    anchorTo: "end",
    scrollEndThreshold: -Infinity,
    paddingEnd: WORKING_ROOM,
    scrollPaddingEnd: WORKING_ROOM,
    getItemKey,
  });
  list.current = v;

  useEffect(() => {
    if (!wide || meta.loading) return;
    const replies = blocks.flatMap((b) => (b.type === "text" && !b.streaming ? [b.text] : []));
    return parseAhead(replies.slice(-AHEAD).reverse());
  }, [wide, meta.loading, blocks]);

  // Reading position: `away` once scrolled off the bottom; `read` is how many
  // messages the reader had seen there.
  const [away, setAway] = useState(false);
  const read = useRef(0);
  const latest = useRef(blocks);
  latest.current = blocks;
  const lastOwn = useRef<string | undefined>(undefined);
  const anchor = useRef<RowAnchor | null>(null);
  /** The top visible row as of the last scroll; null while stuck to the bottom. */
  const topRow = useRef<RowAnchor | null>(null);
  const counted = useRef(0);

  useLayoutEffect(() => {
    const count = messageCount(blocks);
    const prev = counted.current;
    counted.current = count;
    const last = blocks.at(-1);
    // Sending from further up brings you to your own message.
    if (last?.type === "user" && last.pending === "sending" && last.key !== lastOwn.current) {
      lastOwn.current = last.key;
      stick.current = true;
    }
    // Older history prepended above a reader who scrolled up ("Load earlier",
    // the open backfill): keep the row they were reading in place.
    const explicit = anchor.current;
    const a = explicit ?? (stick.current ? null : topRow.current);
    if (a) {
      const at = blocks.findIndex((b) => b.key === a.key);
      if (at > a.index) {
        restore(a.key, at, a.bottom);
        read.current += count - prev; // older history is not "new"
      }
      if (!explicit) {
        if (at >= 0) topRow.current = { ...a, index: at };
      } else if (at >= 0 && at !== a.index) anchor.current = null;
      return;
    }
    if (stick.current && blocks.length > 0) {
      v.scrollToIndex(blocks.length - 1, { align: "end" });
      read.current = messageCount(blocks);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks, v]);

  // Rows also grow without new blocks: stay at the bottom then, too.
  const total = v.getTotalSize();
  useLayoutEffect(() => {
    if (stick.current && latest.current.length > 0) v.scrollToIndex(latest.current.length - 1, { align: "end" });
  }, [total, v]);
  // So does what lies below the transcript (a long draft, attachments, the
  // on-screen keyboard), which takes its room from the bottom of the view.
  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** Puts row `key` (now at `index`) back where it was: at once, and again
   * after rows around it got their real height. */
  function restore(key: string, index: number, bottom: number) {
    const el = parentRef.current;
    if (!el) return;
    const fix = (left: number) => {
      const row = el.querySelector(`[data-key="${CSS.escape(key)}"]`);
      const now = row ? row.getBoundingClientRect().bottom - el.getBoundingClientRect().top : rowsRef.current!.offsetTop + v.measurementsCache[index]!.end - el.scrollTop;
      el.scrollTop += now - bottom;
      if (left > 0) requestAnimationFrame(() => el.isConnected && fix(left - 1));
    };
    fix(2);
  }

  /** The first row whose bottom is below the scroller's top edge. A day line
   * does not count: it moves up once older rows of that day arrive. */
  function visibleTop(): RowAnchor | null {
    const el = parentRef.current;
    if (!el || !rowsRef.current) return null;
    const top = el.scrollTop - rowsRef.current.offsetTop;
    const at = v.getVirtualItemForOffset(Math.max(0, top + 1));
    const item = at && (blocks[at.index]?.type === "day" ? v.measurementsCache[at.index + 1] : at);
    return item ? { key: String(item.key), index: item.index, bottom: item.end - top } : null;
  }

  const loadOlder = (): Promise<void> => {
    anchor.current = visibleTop();
    stick.current = false;
    return store.loadOlder().finally(() => {
      // Nothing was prepended (error, or already complete): drop the anchor.
      setTimeout(() => (anchor.current = null), 1000);
    });
  };

  // ---- find in session: hits are leaf blocks in transcript order; the
  // current one is tracked by key so new messages or older pages keep it.
  const query = find?.query ?? "";
  const re = useMemo(() => matcher(query), [query]);
  const hits = useMemo(() => findHits(blocks, re), [blocks, re]);
  // Picks and seeks belong to the query they were made for.
  const [picked, setPicked] = useState<{ query: string; key: string }>();
  const hitKey = picked?.query === query ? picked.key : undefined;
  const setHitKey = (key: string) => setPicked({ query, key });
  const cur = keepHit(hits, hitKey);
  const hit = hits[cur];
  const path = hit?.path;
  const reveal = useMemo(() => (path ? new Set(path) : NO_REVEAL), [path]);
  useFindHighlight(parentRef, re, hit?.key);
  useEffect(() => {
    if (!hit) return;
    stick.current = false;
    v.scrollToIndex(hit.row, { align: "center" });
    // Folds open and rows re-measure over the next frames; settle on the leaf.
    let n = 3;
    const settle = () => {
      parentRef.current?.querySelector(`[data-bkey="${CSS.escape(hit.key)}"]`)?.scrollIntoView({ block: "center" });
      if (--n > 0) requestAnimationFrame(settle);
    };
    requestAnimationFrame(settle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hit?.key, v]);
  // "Earlier": page older history in until a match older than `from` shows up.
  const [seeking, setSeek] = useState<{ query: string; from: string | undefined } | null>(null);
  const seek = seeking?.query === query ? seeking : null;
  const [pages, setPages] = useState(0);
  const paging = useRef(false);
  useEffect(() => {
    if (!seek || paging.current) return;
    const at = seek.from ? hits.findIndex((h) => h.key === seek.from) : hits.length;
    if (at > 0) {
      setHitKey(hits[at - 1]!.key);
      setSeek(null);
    } else if (meta.firstSeq <= 1 || meta.error) setSeek(null);
    else {
      paging.current = true;
      void loadOlder().finally(() => {
        paging.current = false;
        setPages((p) => p + 1);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seek, hits, pages, meta.firstSeq, meta.error]);

  const jump = useCallback(() => {
    stick.current = true;
    const last = latest.current.length - 1;
    if (last >= 0) v.scrollToIndex(last, { align: "end", behavior: reducedMotion() ? "auto" : "smooth" });
  }, [v]);

  const onScroll = (el: HTMLDivElement) => {
    const at = keepsFollowing(stick.current, lastTop.current, el);
    lastTop.current = el.scrollTop;
    stick.current = at;
    topRow.current = at ? null : visibleTop();
    if (at) read.current = messageCount(latest.current);
    setAway(!at);
  };
  /** Opening a fold grows its row too, but the reader wants to see that spot,
   * not the end: decide again once it has its new size. */
  const onToggle = (e: MouseEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (!stick.current || !(e.target as HTMLElement).closest("[aria-expanded]")) return;
    stick.current = false;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        stick.current = atBottom(el);
        setAway(!stick.current);
      }),
    );
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, select, [contenteditable='true']")) return;
    if ((e.key === "End" && !e.shiftKey && !e.altKey) || ((e.metaKey || e.ctrlKey) && e.key === "ArrowDown")) {
      e.preventDefault();
      jump();
    }
  };

  const unseen = away ? unseenCount(blocks, read.current) : 0;
  const since = useMemo(() => {
    const u = blocks.findLast((b) => b.type === "user" && !b.pending);
    return u?.type === "user" ? u.at : undefined;
  }, [blocks]);
  const mountedAt = useRef(Date.now());
  const activity = useMemo(() => (working ? liveActivity(blocks) : undefined), [working, blocks]);
  // Background shell jobs outlive their turn, but not their session.
  const jobs = useMemo(() => (online ? backgroundJobs(blocks) : []), [online, blocks]);
  const failed = blocks.some((b) => b.type === "user" && b.pending === "failed");
  const showSkeleton = meta.loading && blocks.length === 0;
  return (
    <div className={classes.scrollWrap}>
      <div
        ref={parentRef}
        className={classes.scroller}
        tabIndex={0}
        role="region"
        aria-label="Conversation"
        aria-busy={meta.loading || undefined}
        onKeyDown={onKeyDown}
        onClick={onToggle}
        onScroll={(e) => onScroll(e.currentTarget)}
      >
        <div className={`${classes.column} ${classes.transcript}`}>
          {find && <div className={classes.findRoom} />}
          {meta.firstSeq > 1 && !meta.loading && (
            <div className={classes.center}>
              <UnstyledButton className={classes.pillButton} onClick={loadOlder}>
                <History size={13} /> Load earlier messages
              </UnstyledButton>
            </div>
          )}
          {showSkeleton && <Skeleton />}
          {meta.loading && blocks.length > 0 && (
            <div className={classes.center}>
              <LoaderCircle size={18} className={classes.spinner} aria-label="Loading" />
            </div>
          )}
          {meta.error && (
            <div className={classes.callout} role="alert">
              <CircleAlert size={15} />
              <span>{meta.error}</span>
            </div>
          )}
          {!meta.loading && !meta.error && !blocked && blocks.length === 0 && (
            <div className={classes.emptyHint}>
              <EmptyState icon={<MessageSquare size={22} />} tone="gray" title="No messages yet" message="Say what you want done below; the agent's work shows up here." />
            </div>
          )}
          <div ref={rowsRef} style={{ height: total, position: "relative" }}>
            {v.getVirtualItems().map((item) => {
              const b = blocks[item.index]!;
              return (
                <Row
                  key={item.key}
                  b={b}
                  index={item.index}
                  start={item.start}
                  gap={gapOf(blocks[item.index - 1], b)}
                  reveal={hit?.row === item.index ? reveal : NO_REVEAL}
                  measure={v.measureElement}
                  onPermission={onPermission}
                />
              );
            })}
            {working && blocks.length > 0 && <WorkingRow since={since ?? mountedAt.current} activity={activity} jobs={jobs} />}
            {!working && jobs.length > 0 && <WorkingRow jobs={jobs} />}
          </div>
          {failed && (
            <div className={classes.center}>
              <UnstyledButton
                className={classes.pillButton}
                data-tone="danger"
                onClick={() => store.state.get().pending.filter((p) => p.failed).forEach((p) => void store.retry(p.localId))}
              >
                <RotateCcw size={13} /> Retry failed messages
              </UnstyledButton>
            </div>
          )}
          {notice && (
            <Callout tone={notice.tone} title={notice.title}>
              {notice.text}
            </Callout>
          )}
          {limit && (
            <Callout tone={limit.tone} title={limit.title}>
              {limit.text}
            </Callout>
          )}
        </div>
      </div>
      {(find || offline || meta.unconfirmed) && (
        <div className={classes.floatTop}>
          {find && (
            <FindBar
              query={find.query}
              onQuery={find.setQuery}
              index={hit ? hits.length - 1 - cur : -1}
              total={hits.length}
              more={meta.firstSeq > 1}
              loading={!!seek}
              onOlder={() => cur > 0 && setHitKey(hits[cur - 1]!.key)}
              onNewer={() => cur < hits.length - 1 && setHitKey(hits[cur + 1]!.key)}
              onLoadMore={() => !seek && setSeek({ query, from: hits[0]?.key })}
              onClose={() => {
                find.close();
                parentRef.current?.focus();
              }}
            />
          )}
          {offline && (
            <div className={classes.notice} role="status">
              <WifiOff size={13} /> Offline · reconnecting…
            </div>
          )}
          {meta.unconfirmed && !offline && (
            <div className={classes.notice} data-late role="status">
              <LoaderCircle size={13} className={classes.spinner} /> Checking for new messages…
            </div>
          )}
        </div>
      )}
      {away && (
        <div className={classes.floatBottom}>
          <UnstyledButton className={classes.jump} data-new={unseen > 0 || undefined} onClick={jump} aria-label={jumpLabel(unseen)}>
            <ArrowDown size={15} strokeWidth={2.25} />
            {unseen > 0 && jumpLabel(unseen)}
          </UnstyledButton>
        </div>
      )}
      <VisuallyHidden role="status" aria-live="polite">
        {unseen > 0 ? jumpLabel(unseen) : ""}
      </VisuallyHidden>
    </div>
  );
});

/** Agents whose input is text only. */
const TEXT_ONLY = new Set(["har"]);

/** Composer plus the model/permission/context toolbar; the switch rides on
 * the next message. */
const ComposerArea = memo(function ComposerArea({
  session,
  store,
  plan,
  canAbort,
  history,
  run,
}: {
  session: SessionItem;
  store: ChatStore | null;
  plan: ToolBlock | undefined;
  canAbort: boolean;
  history: string[];
  run: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const account = useAccount();
  const todos = useMemo(() => sessionTodos(session.meta.todos), [session.meta.todos]);
  const sw = useSessionSwitch(session);
  const send = async (text: string, images: OutgoingImage[]) => {
    if (!store) return;
    const opts = sw.options();
    await store.send(text, opts, images);
    sw.markSent(opts);
  };
  if (session.archived) {
    // Nothing runs it: say so instead of offering a composer that goes nowhere.
    return (
      <div className={classes.composer}>
        <div className={`${classes.column} ${classes.archivedBand}`}>
          <Archive size={15} className={classes.archivedIcon} />
          <span className={classes.archivedText}>Archived · read-only</span>
          <Button size="compact-sm" variant="light" onClick={() => void run(() => account.unarchive(session))}>
            Unarchive
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className={classes.composer}>
      <div className={classes.column}>
        <Composer
          key={session.id}
          draftKey={session.id}
          history={history}
          tools={
            <SessionToolbar session={session} sw={sw} store={store}>
              <PlanChip plan={plan} todos={todos} />
            </SessionToolbar>
          }
          canAbort={canAbort}
          onAbort={() => void run(() => account.abort(session.id))}
          onSend={(t, images) => void run(() => send(t, images))}
          canAttach={!TEXT_ONLY.has(agentOf(session.meta.flavor))}
          disabled={!store}
        />
      </div>
    </div>
  );
});

const Header = memo(SessionHeader);

/** Running agents change with every step they take; read through a context
 * they re-render their button, not the header around it. */
const Agents = createContext<readonly RunningAgent[]>([]);
const HeaderAgents = ({ sessionId }: { sessionId: string }) => <AgentsButton sessionId={sessionId} agents={use(Agents)} />;

export function ChatScreen() {
  const { sessionId } = useParams({ from: "/authed/s/$sessionId" });
  const account = useAccount();
  const { data: listed, isPending } = useSession(sessionId);
  const presence = usePresenceOf(sessionId);
  const now = useNow();
  const session = useKept(listed, sameControls);
  const store = useChat(session);
  const view = useChatView(store, session);
  const plan = useMemo(() => (view ? latestPlan(view.blocks) : undefined), [view]);
  const status = session ? statusOf(session, presence, now) : "idle";
  const online = isBusy(status) || status === "active";
  // A stopped session's agents are not running, whatever their last row said.
  const agents = useMemo(() => (view && online ? runningAgents(view.blocks) : []), [view, online]);
  const offline = useLink(account) === "offline";
  const problem = session && blockedStart(session);
  const notice = useMemo(() => (session ? lifecycleNotice(session.meta) : null), [session]);
  // `listed`, not `session`: a newer message, which the kept row ignores, ends the wait.
  const resetAt = listed && status !== "thinking" ? pendingLimitReset(listed, now) : undefined;
  const resetTitle = resetAt === undefined ? undefined : limitResetLabel(resetAt, now);
  const { data: root } = useSession(session?.meta.rootSessionId || sessionId);
  const continues = !!session && continuesOnLimitReset(session.meta, root?.meta);
  const limit = useMemo<LifecycleNotice | null>(
    () =>
      resetTitle === undefined
        ? null
        : { tone: "info", title: resetTitle, text: continues ? "The session continues on its own then." : "To continue automatically, turn on “After limit reset…” in the session menu." },
    [resetTitle, continues],
  );
  const history = useKept(useMemo(() => (view ? sentHistory(view.blocks) : []), [view]), sameItems);
  const starting = useStore(account.spawning).get(sessionId);
  // The list is a cache that refreshes on socket events: ask the server
  // before saying a session it lacks does not exist.
  const [lookup, setLookup] = useState<{ id: string; missing: boolean } | null>(null);
  const looking = !isPending && !session && !starting && lookup?.id !== sessionId;
  useEffect(() => {
    if (!looking) return;
    let live = true;
    account.lookupSession(sessionId).then(
      (found) => live && setLookup({ id: sessionId, missing: !found }),
      () => live && setLookup({ id: sessionId, missing: true }),
    );
    return () => {
      live = false;
    };
  }, [account, looking, sessionId]);
  const sid = session?.id;
  const resend = useCallback((text: string) => sid && prefill(sid, text), [sid]);
  // Find stays with the session it was opened in.
  const [findIn, setFindIn] = useState<{ sid: string; query: string } | null>(null);
  const findQuery = findIn?.sid === sessionId ? findIn.query : null;
  const setFindQuery = useCallback(
    (next: (q: string | null) => string | null) =>
      setFindIn((f) => {
        const q = next(f?.sid === sessionId ? f.query : null);
        return q === null ? null : { sid: sessionId, query: q };
      }),
    [sessionId],
  );
  const find = useMemo<Find | null>(
    () => (findQuery === null ? null : { query: findQuery, setQuery: (q) => setFindQuery(() => q), close: () => setFindQuery(() => null) }),
    [findQuery, setFindQuery],
  );
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!isFindChord(e) || document.querySelector('[role="dialog"], [role="menu"]')) return;
      // The transcript is virtualized, so the browser's own find misses most of it.
      e.preventDefault();
      setFindQuery((q) => q ?? "");
      requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[role="search"] input')?.select());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setFindQuery]);

  const run = useCallback(async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      notifications.show({ color: "red", title: "Request failed", message: e instanceof Error ? e.message : String(e) });
    }
  }, []);
  const onFind = useCallback(() => setFindQuery((q) => (q === null ? "" : null)), [setFindQuery]);
  const onPermission = useCallback<PermissionHandler>(
    async (id, approved, decision, updatedInput) => {
      await account.answerPermission(sessionId, id, approved, decision, updatedInput);
    },
    [account, sessionId],
  );
  const actions = useMemo(() => <HeaderAgents sessionId={sessionId} />, [sessionId]);
  const imageSession = useMemo(() => session && { account, session }, [account, session]);

  if (isPending || !session) {
    return (
      <>
        <SessionHeaderEmpty />
        <div className={classes.empty}>
          {isPending || looking ? (
            <LoaderCircle size={18} className={classes.spinner} aria-label="Loading" />
          ) : starting ? (
            <EmptyState
              icon={<LoaderCircle size={22} className={classes.spinner} />}
              title="Starting session…"
              message={starting.kubernetes ? "Waiting for the Pod to schedule, pull its image and clone the repository. This can take a minute." : "Waiting for the agent to connect."}
            />
          ) : (
            <EmptyState
              icon={<SearchX size={22} />}
              tone="gray"
              title="Session not found"
              message="It may have been deleted, or it belongs to another account."
              action={
                <Button component={Link} to="/" variant="light">
                  Back to sessions
                </Button>
              }
            />
          )}
        </div>
      </>
    );
  }
  return (
    <>
      <Agents value={agents}>
        <Header session={session} status={status} onFind={onFind} actions={actions} />
      </Agents>
      {problem && (
        <div className={`${classes.column} ${classes.startProblem}`}>
          <Callout tone="danger" title={problem.title}
            action={problem.message && <CopyButton value={problem.message} label="Copy Pod error" />}>
            Kubernetes is still retrying.
            {problem.message && <div className={classes.podMessage} aria-live="off">{problem.message}</div>}
          </Callout>
        </div>
      )}
      <ResendContext.Provider value={session.archived ? null : resend}>
        {store && view ? (
          <AgentSession.Provider value={session.id}>
            <ImageSession value={imageSession}>
              <Messages store={store} view={view} onPermission={onPermission} working={status === "thinking"} online={online} offline={offline} blocked={!!problem} notice={problem ? null : notice} limit={problem ? null : limit} find={find} />
            </ImageSession>
          </AgentSession.Provider>
        ) : (
          <div className={classes.scroller}>
            <div className={`${classes.column} ${classes.transcript}`}>
              <Skeleton />
            </div>
          </div>
        )}
      </ResendContext.Provider>
      <ComposerArea session={session} store={store} plan={plan} canAbort={status === "thinking"} history={history} run={run} />
    </>
  );
}
