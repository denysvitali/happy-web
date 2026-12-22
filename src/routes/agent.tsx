// A sub-agent's own page: its prompt, its transcript (same block views as the
// chat, nested agents link deeper) and its answer. Workflow agents read their own
// transcript, other agents live in the parent chat store.
import { Link, useParams } from "@tanstack/react-router";
import { UnstyledButton } from "@mantine/core";
import { ChevronLeft, ExternalLink, LoaderCircle } from "lucide-react";
import { memo, startTransition, useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "@/app/auth";
import { useSession } from "@/app/hooks";
import { BlockView, type PermissionHandler } from "@/components/chat/blocks";
import { Markdown } from "@/components/chat/markdown";
import { AgentGlyph, AgentStatusLabel, AgentTime } from "@/components/chat/tools/agent";
import { AgentSession, ImageSession } from "@/components/chat/tools/agent-session";
import { agentInfo, agentMeta, agentStatus } from "@/components/chat/tools/format";
import { columns, gapOf, rowHeight, sameControls, useChat, useChatView, useKept } from "@/components/chat/transcript";
import { useWorkflowTranscript } from "@/components/chat/workflowTranscript";
import chat from "@/components/chat/chat.module.css";
import { findTool, type Block, type ToolBlock } from "@/lib/sync/chat";
import classes from "./agent.module.css";

/** Agent anchors from the top of the view down to (not including) `id`. */
function ancestors(blocks: readonly Block[], id: string, path: ToolBlock[] = []): ToolBlock[] | undefined {
  for (const b of blocks) {
    if (b.type !== "tool") continue; // runs of steps never hold agents
    if (b.id === id) return path;
    const hit = ancestors(b.children, id, [...path, b]);
    if (hit) return hit;
  }
  return undefined;
}

/** Long prompts start clamped. */
function Prompt({ text }: { text: string }) {
  const long = text.length > 600 || text.split("\n").length > 12;
  const [open, setOpen] = useState(!long);
  return (
    <section className={classes.section}>
      <h2 className={classes.label}>Prompt</h2>
      <div className={classes.prompt} data-clamped={!open || undefined}>
        <Markdown text={text} />
      </div>
      {long && (
        <UnstyledButton className={chat.more} onClick={() => setOpen((o) => !o)}>
          {open ? "Show less" : "Show all"}
        </UnstyledButton>
      )}
    </section>
  );
}

/** Memoized: an agent's page lists every step it took, and only the newest changes. */
const Row = memo(function Row({ b, gap, onPermission }: { b: Block; gap: ReturnType<typeof gapOf>; onPermission: PermissionHandler }) {
  return (
    <div className={chat.row} data-gap={gap}>
      <BlockView b={b} onPermission={onPermission} />
    </div>
  );
});

/** Rows mounted at once, then at a time. */
const FIRST_ROWS = 16;
const MORE_ROWS = 24;

/** Everything the agent did. The first rows show at once and the others follow
 * in short steps: all of them end up on the page, so the browser's own find works. */
const Activity = memo(function Activity({ blocks, onPermission }: { blocks: readonly Block[]; onPermission: PermissionHandler }) {
  const [shown, setShown] = useState(FIRST_ROWS);
  const [cols] = useState(columns);
  const missing = blocks.length > shown;
  useEffect(() => {
    if (!missing) return;
    const t = setTimeout(() => startTransition(() => setShown((n) => n + MORE_ROWS)), 30);
    return () => clearTimeout(t);
  }, [missing, shown]);
  const room = missing ? blocks.slice(shown).reduce((sum, b) => sum + rowHeight(b, cols), 0) : 0;
  return (
    <div>
      {blocks.slice(0, shown).map((b, i) => (
        <Row key={b.key} b={b} gap={gapOf(blocks[i - 1], b)} onPermission={onPermission} />
      ))}
      {missing && <div style={{ height: room }} />}
    </div>
  );
});

export function AgentScreen() {
  const { sessionId, toolId } = useParams({ from: "/authed/s/$sessionId/agent/$toolId" });
  const account = useAccount();
  const { data: listed, isPending } = useSession(sessionId);
  const session = useKept(listed, sameControls);
  const store = useChat(session);
  const view = useChatView(store, session);
  const agent = useMemo(() => (view ? findTool(view.blocks, toolId) : undefined), [view, toolId]);
  const parent = useMemo(() => (view ? ancestors(view.blocks, toolId)?.at(-1) : undefined), [view, toolId]);

  const running = !!agent && agentStatus(agent) === "running";
  const transcript = useWorkflowTranscript(sessionId, agent?.transcript, running);

  const onPermission = useCallback<PermissionHandler>(
    async (id, approved, decision, updatedInput) => {
      await account.answerPermission(sessionId, id, approved, decision, updatedInput);
    },
    [account, sessionId],
  );
  const imageSession = useMemo(() => session && { account, session }, [account, session]);
  const back = parent ? (
    <Link to="/s/$sessionId/agent/$toolId" params={{ sessionId, toolId: parent.id }} className={classes.back} aria-label={`Back to ${agentInfo(parent).title}`}>
      <ChevronLeft size={22} strokeWidth={2.4} />
      <span>Agent</span>
    </Link>
  ) : (
    <Link to="/s/$sessionId" params={{ sessionId }} className={classes.back} aria-label="Back to the chat">
      <ChevronLeft size={22} strokeWidth={2.4} />
      <span>Chat</span>
    </Link>
  );

  if (!agent) {
    const loading = isPending || !view;
    return (
      <>
        <header className={chat.header}>{back}</header>
        <div className={chat.empty}>{loading ? <LoaderCircle size={18} className={chat.spinner} aria-label="Loading" /> : "Sub-agent not found."}</div>
      </>
    );
  }

  const info = agentInfo(agent);
  const status = agentStatus(agent);
  const history = transcript.blocks;
  const first = history?.[0];
  const last = history?.at(-1);
  const prompt = first?.type === "user" ? first.text : info.prompt;
  const answer = status === "completed" && last?.type === "text" ? last.text : info.resultText;
  const blocks = history?.length
    ? history.slice(first?.type === "user" ? 1 : 0, last?.type === "text" && last.text === answer ? -1 : undefined)
    : agent.children.flatMap<Block>((b) => b.type === "steps" ? b.items : [b]);
  const meta = agentMeta(info, blocks);
  return (
    <ImageSession value={imageSession}>
      <header className={chat.header}>
        {back}
        <AgentGlyph info={info} kind={status === "failed" ? "error" : "agent"} size={15} />
        <div className={chat.headerMain}>
          <div className={classes.title}>{info.title}</div>
          <div className={classes.sub}>
            <AgentStatusLabel status={status} />
            {meta.map((m) => (
              <span key={m} className={chat.agentMetaItem}>
                {m}
              </span>
            ))}
          </div>
        </div>
        <span className={chat.agentTime}>
          <AgentTime b={agent} status={status} />
        </span>
      </header>
      <div className={chat.scroller}>
        <div className={`${chat.column} ${chat.transcript} ${classes.body}`}>
          {prompt && <Prompt key={agent.id} text={prompt} />}
          {info.settings.length > 0 && (
            <div className={classes.settings}>
              {info.settings.map(([k, v]) => (
                <span key={k} className={chat.chip}>
                  {k}: {v}
                </span>
              ))}
            </div>
          )}
          {blocks.length > 0 && (
            <section className={classes.section}>
              <h2 className={classes.label}>Activity</h2>
              <AgentSession.Provider value={agent.transcript ? undefined : sessionId}>
                <Activity key={agent.id} blocks={blocks} onPermission={onPermission} />
              </AgentSession.Provider>
            </section>
          )}
          {transcript.error && (
            <div className={classes.note}>
              Couldn’t load the full transcript.
              <UnstyledButton className={chat.more} onClick={() => void transcript.retry()}>Retry</UnstyledButton>
            </div>
          )}
          {transcript.loading ? (
            <div className={classes.note}><LoaderCircle size={14} className={chat.spinner} aria-hidden />Loading transcript…</div>
          ) : running && (
            <div className={classes.note}>
              <LoaderCircle size={14} className={chat.spinner} aria-hidden />
              {blocks.length > 0
                ? "Still working…"
                : agent.task?.activity
                  ? `Now: ${agent.task.activity}`
                  : "Started; waiting for its first step."}
            </div>
          )}
          {answer && (
            <section className={classes.section}>
              <h2 className={classes.label}>{status === "failed" ? "Error" : "Answer"}</h2>
              <div className={classes.answer} data-status={status}>
                <Markdown text={answer} replyKey={agent.key} />
              </div>
            </section>
          )}
          {info.session && (
            <Link to="/s/$sessionId" params={{ sessionId: info.session }} className={classes.session}>
              <ExternalLink size={13} /> Open its Happy session
            </Link>
          )}
        </div>
      </div>
    </ImageSession>
  );
}
