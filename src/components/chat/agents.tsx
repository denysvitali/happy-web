// Header button listing the sub-agents running right now, each a jump to its
// own page, so finding them never means scrolling back to where they were
// spawned. Built from the chat already in memory: no extra requests (agents
// spawned before the loaded history still show up through their Claude
// progress ticks, see buildView).
import { Link } from "@tanstack/react-router";
import { Popover } from "@mantine/core";
import { Bot } from "lucide-react";
import { useState } from "react";
import { IconButton } from "@/ui/IconButton";
import { Activity, AgentGlyph, AgentTime } from "./tools/agent";
import { agentInfo } from "./tools/format";
import { agentGroup, type RunningAgent } from "./tools/steps";
import classes from "./chat.module.css";

export function AgentsButton({ sessionId, agents }: { sessionId: string; agents: readonly RunningAgent[] }) {
  const [open, setOpen] = useState(false);
  if (agents.length === 0) return null;
  const n = agents.filter((a) => !agentGroup(a.b)).length;
  return (
    <Popover opened={open} onChange={setOpen} position="bottom-end" width={340} offset={6} shadow="md" radius="md" withinPortal>
      <Popover.Target>
        <span className={classes.agentsBtn}>
          <IconButton
            label={`${n} running ${n === 1 ? "agent" : "agents"}`}
            title="Running agents"
            icon={<Bot size={18} />}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          />
          <span className={classes.agentsCount} aria-hidden>
            {n}
          </span>
        </span>
      </Popover.Target>
      <Popover.Dropdown className={classes.agentsPop}>
        <div className={classes.agentsHead}>Running agents</div>
        <ul className={classes.agentsList}>
          {agents.map((a) => (
            <Row key={a.b.id} sessionId={sessionId} agent={a} onOpen={() => setOpen(false)} />
          ))}
        </ul>
      </Popover.Dropdown>
    </Popover>
  );
}

function Row({ sessionId, agent: { b, depth }, onOpen }: { sessionId: string; agent: RunningAgent; onOpen: () => void }) {
  const info = agentInfo(b);
  return (
    <li style={depth ? { paddingLeft: Math.min(depth, 3) * 16 } : undefined}>
      <Link to="/s/$sessionId/agent/$toolId" params={{ sessionId, toolId: b.id }} className={classes.agentsRow} onClick={onOpen}>
        <AgentGlyph info={info} kind={b.permission?.status === "pending" ? "attention" : "agent"} />
        <span className={classes.agentsMain}>
          <span className={classes.agentTop}>
            <span className={classes.agentTitle}>{info.title}</span>
            <span className={classes.agentTime}>
              <AgentTime b={b} status="running" />
            </span>
          </span>
          <Activity now={b.task?.activity}>{b.children}</Activity>
        </span>
      </Link>
    </li>
  );
}
