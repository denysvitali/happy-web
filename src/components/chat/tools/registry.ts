// Tool view registry: header metadata (icon, title, one-line summary, badge)
// plus the expanded body for every specialised tool. Unknown tools and MCP
// calls fall back to an arguments/result view.
import type { LucideIcon } from "lucide-react";
import {
  Bot,
  CircleHelp,
  ClipboardList,
  FilePen,
  FilePlus2,
  FileSearch,
  FileText,
  FolderTree,
  Globe,
  ListChecks,
  Plug,
  Search,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import type { ComponentType } from "react";
import type { ToolBlock } from "@/lib/sync/chat";
import {
  baseName,
  commandOf,
  computerReadLabel,
  remoteShellInput,
  diffStats,
  editDiffs,
  field,
  firstLine,
  humanize,
  inlineValue,
  isObj,
  parseMcpName,
  patchChanges,
  questionsOf,
  readRange,
  shellOutput,
  shellReadPaths,
  shortPath,
  str,
  todosOf,
  toolPath,
  writeContent,
} from "./format";
import {
  BashBody,
  EditBody,
  GenericBody,
  MultiEditBody,
  PatchBody,
  PlanBody,
  QuestionBody,
  ReadBody,
  RemoteShellBody,
  SearchBody,
  TodoBody,
  WebFetchBody,
  WriteBody,
  type ToolViewProps,
} from "./views";

/** Hue of the tinted glyph square (chat.module.css `.glyph[data-kind]`). */
export type ToolKind = "shell" | "edit" | "read" | "search" | "web" | "mcp" | "plan" | "other";

export interface ToolView {
  icon: LucideIcon;
  kind: ToolKind;
  fileCount?: number;
  title: string | ((b: ToolBlock) => string);
  /** One line for the collapsed header. */
  summary?: (b: ToolBlock) => string;
  /** Short trailing badge (`+3 −1`, `exit 1`, `2/5`). */
  badge?: (b: ToolBlock) => string | undefined;
  /** MCP server (or other origin) chip; "background" on background shell jobs. */
  chip?: (b: ToolBlock) => string | undefined;
  Body: ComponentType<ToolViewProps>;
  /** Expanded by default. */
  open?: (b: ToolBlock) => boolean;
  /** The body answers a pending request itself (gets `onPermission`), so
   * the card shows no Allow/Deny bar. */
  answers?: boolean;
}

const inp = (b: ToolBlock) => (isObj(b.input) ? b.input : {});
const pathOf = (b: ToolBlock) => toolPath(b.input);

const shell: ToolView = {
  icon: SquareTerminal,
  kind: "shell",
  title: "Bash",
  summary: (b) => field(inp(b), "description", "toolSummary") ?? firstLine(commandOf(b.input) ?? ""),
  chip: (b) => (b.result?.async ? "background" : undefined),
  badge: (b) => {
    if (!b.result) return undefined;
    const code = shellOutput(b.result.output).exitCode;
    return code !== undefined && code !== 0 ? `exit ${code}` : undefined;
  },
  Body: BashBody,
};

const codexShell: ToolView = { ...shell, title: "Shell" };

const read: ToolView = {
  icon: FileText,
  kind: "read",
  title: "Read",
  summary: (b) => {
    const p = pathOf(b);
    return p ? `${shortPath(p)}${readRange(b.input)}` : computerReadLabel(b) ?? "";
  },
  Body: ReadBody,
};

const diffBadge = (b: ToolBlock) => {
  const { added, removed } = diffStats(editDiffs(b).flatMap((d) => d.rows));
  return added || removed ? `+${added} −${removed}` : undefined;
};

const edit: ToolView = {
  icon: FilePen,
  kind: "edit",
  title: "Edit",
  summary: (b) => shortPath(pathOf(b) ?? ""),
  badge: diffBadge,
  Body: EditBody,
};

const multiEdit: ToolView = {
  icon: FilePen,
  kind: "edit",
  title: "Edit",
  summary: (b) => shortPath(pathOf(b) ?? ""),
  badge: (b) => {
    const n = Array.isArray(inp(b).edits) ? (inp(b).edits as unknown[]).length : 0;
    return n ? `${n} edits` : undefined;
  },
  Body: MultiEditBody,
};

const write: ToolView = {
  icon: FilePlus2,
  kind: "edit",
  title: "Write",
  summary: (b) => shortPath(pathOf(b) ?? ""),
  badge: (b) => {
    const c = writeContent(b);
    return c ? `${c.split("\n").length} lines` : undefined;
  },
  Body: WriteBody,
};

const patch: ToolView = {
  icon: FilePen,
  kind: "edit",
  title: "Patch",
  summary: (b) => {
    const p = str(inp(b).patch) ?? str(inp(b).input) ?? (typeof b.input === "string" ? b.input : "");
    const files = [...p.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => baseName(m[1]!));
    if (files.length) return files.join(", ");
    const changes = patchChanges(b.input);
    return changes.length ? changes.map((c) => baseName(c.path)).join(", ") : "";
  },
  Body: PatchBody,
};

const grep: ToolView = {
  icon: FileSearch,
  kind: "search",
  title: "Grep",
  summary: (b) => {
    const i = inp(b);
    const where = field(i, "path", "glob", "type");
    return [field(i, "pattern", "query") && `"${field(i, "pattern", "query")}"`, where && `in ${shortPath(where)}`].filter(Boolean).join(" ");
  },
  Body: SearchBody,
};

const glob: ToolView = {
  icon: FolderTree,
  kind: "search",
  title: "Glob",
  summary: (b) => [field(inp(b), "pattern"), field(inp(b), "path") && `in ${shortPath(field(inp(b), "path")!)}`].filter(Boolean).join(" "),
  Body: SearchBody,
};

const ls: ToolView = { icon: FolderTree, kind: "search", title: "List", summary: (b) => shortPath(pathOf(b) ?? "."), Body: SearchBody };

const webFetch: ToolView = {
  icon: Globe,
  kind: "web",
  title: "Fetch",
  summary: (b) => {
    const u = field(inp(b), "url") ?? "";
    try {
      const url = new URL(u);
      return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
    } catch {
      return u;
    }
  },
  Body: WebFetchBody,
};

const webSearch: ToolView = { icon: Search, kind: "web", title: "Web search", summary: (b) => field(inp(b), "query") ?? "", Body: SearchBody };

const todo: ToolView = {
  icon: ListChecks,
  kind: "plan",
  title: "Todos",
  summary: (b) => {
    const t = todosOf(b.input);
    return t.find((x) => x.status === "in_progress")?.content ?? "";
  },
  badge: (b) => {
    const t = todosOf(b.input);
    return t.length ? `${t.filter((x) => x.status === "completed").length}/${t.length}` : undefined;
  },
  Body: TodoBody,
};

const question: ToolView = {
  icon: CircleHelp,
  kind: "plan",
  title: "Question",
  summary: (b) => questionsOf(b.input)[0]?.question ?? "",
  Body: QuestionBody,
  open: (b) => !b.result,
  answers: true,
};

const plan: ToolView = { icon: ClipboardList, kind: "plan", title: "Plan", summary: () => "Ready to code?", Body: PlanBody, open: (b) => !b.result };

/** Sub-agents render as cards (./agent.tsx); this is their one-line label. */
const agent: ToolView = { icon: Bot, kind: "other", title: "Agent", summary: (b) => field(inp(b), "description", "prompt") ?? "", Body: GenericBody };

export const toolViews: Record<string, ToolView> = {
  Task: agent,
  Agent: agent,
  Bash: shell,
  BashOutput: { ...shell, title: "Shell output", summary: (b) => field(inp(b), "bash_id", "shell_id") ?? "" },
  shell: codexShell,
  exec_command: codexShell,
  CodexBash: codexShell,
  command: shell,
  run_command: shell,
  run_terminal_command: shell,
  Read: read,
  NotebookRead: read,
  read_file: read,
  view_file: read,
  view_image: read,
  Edit: edit,
  edit_file: edit,
  replace_file_content: edit,
  MultiEdit: multiEdit,
  multi_replace_file_content: multiEdit,
  Write: write,
  write_file: write,
  write_to_file: write,
  NotebookEdit: { ...write, title: "Edit notebook", badge: () => undefined, Body: GenericBody },
  apply_patch: patch,
  CodexPatch: patch,
  Grep: grep,
  grep_search: grep,
  Glob: glob,
  find_by_name: glob,
  LS: ls,
  list_dir: ls,
  WebFetch: webFetch,
  web_fetch: webFetch,
  read_url_content: webFetch,
  WebSearch: webSearch,
  web_search: webSearch,
  search_web: webSearch,
  TodoWrite: todo,
  todo_write: todo,
  update_steps: todo,
  update_plan: todo,
  AskUserQuestion: question,
  ask_question: question,
  ExitPlanMode: plan,
  exit_plan_mode: plan,
};

const fallback: ToolView = {
  icon: Wrench,
  kind: "other",
  title: (b) => b.name,
  summary: (b) => {
    const i = inp(b);
    const k = ["description", "command", "file_path", "path", "pattern", "url", "query", "prompt", "title", "name"].find((x) => str(i[x]));
    return k ? firstLine(String(i[k])) : "";
  },
  Body: GenericBody,
};

/** Inputs that best say what a call does, before falling back to the first one. */
const SUMMARY_KEYS = ["command", "cmd", "query", "q", "pattern", "url", "path", "file_path", "title", "name"];

const mcp: ToolView = {
  icon: Plug,
  kind: "mcp",
  title: (b) => {
    const m = parseMcpName(b.name);
    if (!m) return humanize(b.name);
    // `loki_query` on server `loki`: the chip already names the server.
    const prefix = new RegExp(`^${m.server.replace(/[^a-z0-9]/gi, "[-_]?")}[-_]`, "i");
    return humanize(m.tool.replace(prefix, "") || m.tool);
  },
  chip: (b) => parseMcpName(b.name)?.server,
  summary: (b) => {
    const i = inp(b);
    const key = SUMMARY_KEYS.find((k) => str(i[k]));
    const first = key ? i[key] : Object.values(i).find((v) => typeof v === "string" || typeof v === "number");
    return first === undefined ? "" : firstLine(inlineValue(first));
  },
  Body: GenericBody,
};

/** MCP tools that run a command (ssh_execute, run_command, …) read as shell. */
const MCP_SHELL = /(^|_)(exec|execute|run_command|shell|bash|command)($|_)/i;
const mcpShell: ToolView = {
  ...mcp,
  icon: SquareTerminal,
  kind: "shell",
  summary: (b) => firstLine(commandOf(remoteShellInput(b.input)) ?? "") || (mcp.summary?.(b) ?? ""),
  badge: shell.badge,
  Body: RemoteShellBody,
};

const ssh: ToolView = {
  ...mcpShell,
  title: "SSH",
  chip: (b) => {
    const server = parseMcpName(b.name)?.server;
    return server?.toLowerCase() === "ssh" ? undefined : server;
  },
};

const lower = new Map(Object.entries(toolViews).map(([k, v]) => [k.toLowerCase(), v]));

export function viewFor(name: string): ToolView {
  const m = parseMcpName(name);
  if ((m?.tool ?? name).toLowerCase() === "ssh_execute") return ssh;
  if (m) return MCP_SHELL.test(m.tool) ? mcpShell : mcp;
  return toolViews[name] ?? lower.get(name.toLowerCase()) ?? fallback;
}

export const titleOf = (v: ToolView, b: ToolBlock) => (typeof v.title === "string" ? v.title : v.title(b));

/** Keep the shell body and exit badge so the exact command and output remain
 * inspectable. Permission prompts always show the original shell command. */
export function viewForCall(b: ToolBlock): ToolView {
  if (b.synthetic && b.name === "Tool result") {
    const output = b.result?.output;
    if (isObj(output) && (typeof output.stdout === "string" || typeof output.stderr === "string")) {
      const { stdout, stderr } = shellOutput(output);
      return { ...shell, title: "Shell output", summary: () => firstLine(stdout || stderr) };
    }
  }
  const view = viewFor(b.name);
  if (view === shell && b.computerTitle) {
    const command = commandOf(b.input) || b.computerTitle.replace(/^(Running|Ran)\s+/i, "");
    return { ...shell, title: b.result ? "Ran" : "Running", summary: () => firstLine(command) };
  }
  if ((view !== codexShell && b.name !== "Bash") || b.permission?.status === "pending") return view;
  const paths = shellReadPaths(b.input);
  if (!paths) return view;
  return {
    ...view,
    kind: read.kind,
    icon: read.icon,
    title: read.title,
    fileCount: paths.length,
    summary: () => paths.map((p) => shortPath(p)).join(", "),
  };
}
