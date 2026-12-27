// In-session model and permission-mode switching: picker catalogs per agent,
// selection strings and the user-message meta that carries a switch. Pure.
//
// Selection grammar (happy-cli-go splitClaudeModelSelection /
// SplitCodexModelSelection): `<model>[:<effort>][<context marker>]`, e.g.
// `opus`, `opus:high`, `opus:high[1m]`. Only a terminal known effort counts.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

export type AgentKind = "claude" | "codex" | "prime" | "opencode" | "agy" | "perplexity" | "other";

export function agentKind(flavor: string | undefined): AgentKind {
  switch (flavor) {
    case undefined:
    case "":
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "prime-agent":
      return "prime";
    case "opencode":
      return "opencode";
    case "agy":
    case "antigravity":
      return "agy";
    case "perplexity":
      return "perplexity";
    default:
      return "other";
  }
}

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const EFFORTS = [...CLAUDE_EFFORTS, "ultra", "persistent"] as const;
export type Effort = (typeof EFFORTS)[number];
const isEffort = (v: string): v is Effort => (EFFORTS as readonly string[]).includes(v);
const EFFORT_LABEL: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra", persistent: "Persistent" };
export const effortLabel = (e: string) => (isEffort(e) ? EFFORT_LABEL[e] : e);

/** "default" means "no change": it is sent as `model: null`. */
export const DEFAULT_MODEL = "default";

export function parseSelection(sel: string, kind: AgentKind = "codex"): { base: string; effort?: Effort } {
  let s = sel.trim();
  let marker = "";
  if (s.endsWith("]")) {
    const i = s.lastIndexOf("[");
    if (i > 0) {
      marker = s.slice(i);
      s = s.slice(0, i);
    }
  }
  const c = s.lastIndexOf(":");
  if (c > 0) {
    const effort = s.slice(c + 1);
    if (isEffort(effort) && effortsFor(kind).includes(effort)) return { base: s.slice(0, c) + marker, effort };
  }
  return { base: s + marker };
}

/** `withEffort("opus[1m]", "high")` → `opus:high[1m]`. */
export function withEffort(id: string, effort: string, kind: AgentKind = "codex"): string {
  const { base } = parseSelection(id, kind);
  if (base.endsWith("]")) {
    const i = base.lastIndexOf("[");
    if (i > 0) return `${base.slice(0, i)}:${effort}${base.slice(i)}`;
  }
  return `${base}:${effort}`;
}

export interface ModelChoice {
  /** Selection string (Claude/Codex) or model id (Prime, OpenCode, Antigravity). */
  value: string;
  label: string;
}

export interface ModelGroup {
  /** The base selection (no effort). */
  id: string;
  label: string;
  description?: string | undefined;
  /** Claude/Codex: the efforts this model takes, lowest first. */
  efforts: Effort[];
}

export interface Catalog {
  groups: ModelGroup[];
  /** Prime Agent only: efforts are chosen separately from the model. */
  efforts?: ModelChoice[];
  /** Non-fatal notice from the catalog source (Codex). */
  notice?: string | undefined;
}

const effortsFor = (kind: AgentKind): readonly Effort[] => kind === "codex" ? EFFORTS : CLAUDE_EFFORTS;
const sortEfforts = (kind: AgentKind, raw: unknown[]): Effort[] => effortsFor(kind).filter((e) => raw.includes(e));

const defaultGroup = (): ModelGroup => ({ id: DEFAULT_MODEL, label: "Default", efforts: [] });

const CLAUDE_TIERS: [string, string][] = [
  ["opus", "Opus"],
  ["sonnet", "Sonnet"],
  ["haiku", "Haiku"],
  ["fable", "Fable"],
];

/** `metadata.claudeModels` = `[{id, name, description?, efforts}]`; without a
 * catalog, the built-in tiers. Default never takes an effort: happy-cli-go
 * rewrites `default:<effort>` to a fixed model (`NormalizeClaudeModel`). */
export function claudeCatalog(raw: unknown[] | undefined): Catalog {
  const groups = [defaultGroup()];
  const seen = new Set([DEFAULT_MODEL]);
  const entries = Array.isArray(raw) ? raw.filter(isObj) : [];
  for (const m of entries) {
    const id = str(m.id);
    // The CLI's own "default" says what it resolves to ("Opus 5.5 · …").
    if (id === DEFAULT_MODEL) groups[0]!.description ??= str(m.description);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    groups.push({ id, label: str(m.name) ?? id, description: str(m.description), efforts: sortEfforts("claude", Array.isArray(m.efforts) ? m.efforts : []) });
  }
  if (groups.length === 1) for (const [id, label] of CLAUDE_TIERS) groups.push({ id, label, efforts: [] });
  return { groups };
}

const HIDDEN = new Set(["hide", "hidden", "none"]);

/** `get-codex-models` → `{success, models, error?}`; `error` may be a notice
 * while `success` is true. */
export function codexCatalog(res: unknown): Catalog | null {
  if (!isObj(res) || res.success !== true || !Array.isArray(res.models)) return null;
  const groups = [defaultGroup()];
  const seen = new Set([DEFAULT_MODEL]);
  for (const m of res.models) {
    if (!isObj(m)) continue;
    const slug = str(m.slug);
    if (!slug || seen.has(slug)) continue;
    if (m.showInPicker === false || m.show_in_picker === false || m.hidden === true || HIDDEN.has(String(m.visibility ?? "").toLowerCase())) continue;
    seen.add(slug);
    const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
    const efforts = sortEfforts("codex", levels.map((l) => (typeof l === "string" ? l : isObj(l) ? str(l.effort) : undefined)));
    const def = str(m.default_reasoning_level) ?? str(m.defaultReasoningEffort);
    const label = str(m.display_name) ?? str(m.displayName) ?? slug;
    groups.push({ id: slug, label, efforts, description: def && isEffort(def) ? `Default effort: ${effortLabel(def)}` : str(m.description) });
  }
  return { groups, notice: str(res.error) };
}

function idNameList(raw: unknown[] | undefined): ModelChoice[] {
  const out: ModelChoice[] = [];
  const seen = new Set<string>();
  for (const m of Array.isArray(raw) ? raw : []) {
    if (!isObj(m)) continue;
    const id = str(m.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ value: id, label: str(m.name) ?? id });
  }
  return out;
}

const plainGroups = (list: ModelChoice[]): ModelGroup[] => list.map((c) => ({ id: c.value, label: c.label, efforts: [] }));

/** Prime Agent: model ids may contain colons, so efforts never ride in the
 * selection string; they are sent as `meta.reasoning_effort`. */
export function primeCatalog(models: unknown[] | undefined, efforts: unknown[] | undefined): Catalog {
  return { groups: plainGroups(idNameList(models)), efforts: idNameList(efforts) };
}

/** OpenCode (`metadata.opencodeModels`) and Antigravity (`agyModels`): the
 * `{id, name}` list the agent advertises over ACP. */
export function listedCatalog(models: unknown[] | undefined): Catalog {
  return { groups: plainGroups(idNameList(models)) };
}

/** `get-agy-models` → `{success, models: [{id, name}], error?}`; fetched from
 * the daemon so Antigravity models appear in New session and while a Pod is
 * still starting (before `metadata.agyModels` is written). */
export function agyCatalog(res: unknown): Catalog | null {
  if (!isObj(res) || res.success !== true || !Array.isArray(res.models)) return null;
  return { ...listedCatalog(res.models), notice: str(res.error) };
}

export const findGroup = (catalog: Catalog, id: string): ModelGroup | undefined => catalog.groups.find((g) => g.id === id);

/** Claude and Codex carry the effort inside the model selection. */
export const effortInSelection = (kind: AgentKind) => kind === "claude" || kind === "codex";

/** A selection split into model and effort, per the agent's grammar. */
export function splitSelection(kind: AgentKind, sel: string): { base: string; effort?: string | undefined } {
  return effortInSelection(kind) ? parseSelection(sel, kind) : { base: sel };
}

/** The effort steps (lowest first) for a model, or none. A model the user
 * typed in (`picked`) that the catalog does not know gets every step: the
 * daemon parses them all. An unlisted *active* id gets none: it may be a stale
 * guess (`chipLabel`), and an effort-only switch would pin it. */
export function effortScale(kind: AgentKind, catalog: Catalog, base: string, picked = false): ModelChoice[] {
  if (kind === "prime") return catalog.efforts ?? [];
  if (!effortInSelection(kind) || base === DEFAULT_MODEL) return [];
  const efforts = findGroup(catalog, base)?.efforts ?? (picked ? effortsFor(kind) : []);
  return efforts.map((e) => ({ value: e, label: effortLabel(e) }));
}

/** Human label for a selection, even one the catalog does not list. */
export function selectionLabel(catalog: Catalog, sel: string | undefined): string {
  if (!sel || sel === DEFAULT_MODEL) return "Default";
  const hit = findGroup(catalog, sel);
  if (hit) return hit.label;
  const { base, effort } = parseSelection(sel);
  const baseLabel = findGroup(catalog, base)?.label ?? base;
  return effort ? `${baseLabel} · ${effortLabel(effort)}` : baseLabel;
}

/** The model chip (`base`: no effort): the selection, except where the
 * transcript knows better. "Default" shows the model that answers (`running`,
 * the newest main-thread `message.model`), and so does a concrete id the
 * catalog does not offer: such ids may be a stale guess (older daemons
 * recorded `claude-sonnet-5-5` for every Default spawn) and `running` is what
 * actually answers. */
export function chipLabel(catalog: Catalog, base: string, running: string | undefined): string {
  const actual = running && running !== "<synthetic>" ? (findGroup(catalog, running)?.label ?? modelLabel(running)) : undefined;
  if (!actual || (base !== DEFAULT_MODEL && findGroup(catalog, base))) return selectionLabel(catalog, base);
  return actual;
}

// ---- permission modes ---------------------------------------------------------

export interface PermissionModeOption {
  value: string;
  label: string;
  description: string;
  /** Rendered in red: the agent acts without asking. */
  danger?: boolean;
}

const CLAUDE_MODES: PermissionModeOption[] = [
  { value: "default", label: "Ask", description: "Ask before edits and commands" },
  { value: "acceptEdits", label: "Accept edits", description: "Apply file edits without asking" },
  { value: "plan", label: "Plan", description: "Read-only planning, no changes" },
  { value: "bypassPermissions", label: "Bypass", description: "Never ask; run everything", danger: true },
];

const CODEX_MODES: PermissionModeOption[] = [
  { value: "default", label: "Ask", description: "Ask before commands and edits" },
  { value: "read-only", label: "Read only", description: "Read-only sandbox, asks for more" },
  { value: "safe-yolo", label: "Safe YOLO", description: "Read-only sandbox, approvals off" },
  { value: "yolo", label: "YOLO", description: "Full access, approvals off", danger: true },
];

export function permissionModes(kind: AgentKind): PermissionModeOption[] {
  // The Perplexity CLI has no approval mode: never offer one it would ignore.
  if (kind === "perplexity") return CLAUDE_MODES.filter((m) => m.value === "bypassPermissions");
  return kind === "codex" ? CODEX_MODES : CLAUDE_MODES;
}

/** The session's mode from metadata, falling back to `default` when it is
 * missing or not one this agent understands. */
export function currentPermissionMode(kind: AgentKind, mode: string | undefined): string {
  return mode && permissionModes(kind).some((m) => m.value === mode) ? mode : defaultPermissionMode(kind);
}

/** Bypass is the house default for every agent (Codex: YOLO). Other modes stay
 * selectable in the New session modal and the session toolbar. */
export function defaultPermissionMode(kind: string): string {
  return kind === "codex" ? "yolo" : "bypassPermissions";
}

// ---- send ---------------------------------------------------------------------

export const CODEX_CYBER_PROGRAMS = {
  machine: "Machine default",
  auto: "Automatic (Daybreak off)",
  standard: "Standard",
  daybreak_blue: "Daybreak Blue",
  daybreak_red: "Daybreak Red",
} as const;

export type CodexCyberProgram = keyof typeof CODEX_CYBER_PROGRAMS;

export function codexCyberProgram(value: string | undefined): CodexCyberProgram | undefined {
  return value !== undefined && Object.hasOwn(CODEX_CYBER_PROGRAMS, value) ? value as CodexCyberProgram : undefined;
}

/** A model/effort pick not sent yet, over what the session runs. */
export interface Pick {
  /** Base selection (no effort). */
  model?: string | undefined;
  /** "" = the model's own default (no effort). */
  effort?: string | undefined;
}

export interface Switch extends Pick {
  codexCyberAccessProgram?: CodexCyberProgram | undefined;
  /** The selection the session runs (Claude/Codex: may carry an effort). */
  activeModel: string;
  /** Prime Agent: the effort the session reports. */
  activeEffort?: string | undefined;
  permissionMode: string;
}

/** What the pickers show: the pick over the active selection. A model switch
 * keeps the effort (picked or carried) only if the new model takes it. */
export function resolvePick(kind: AgentKind, catalog: Catalog, sw: Switch): { model: string; effort: string | undefined; efforts: ModelChoice[]; droppedEffort?: string } {
  const active = splitSelection(kind, sw.activeModel);
  const model = sw.model ?? active.base;
  const efforts = effortScale(kind, catalog, model, sw.model !== undefined);
  const effort = sw.effort !== undefined ? sw.effort || undefined : effortInSelection(kind) ? active.effort : sw.activeEffort;
  if (sw.model !== undefined && effort && !efforts.some((e) => e.value === effort)) {
    return { model, efforts, effort: undefined, droppedEffort: effort };
  }
  return { model, effort, efforts };
}

/** What `ChatStore.send` puts on the user message. `model: null` = no change. */
export interface SendOptions {
  codexCyberAccessProgram?: CodexCyberProgram | undefined;
  model: string | null;
  permissionMode: string;
  reasoningEffort?: string | undefined;
}

/** Resolves a switch for sending. Picks that change nothing, `default` and
 * models the agent cannot take become `model: null` ("no change"). */
export function sendOptions(kind: AgentKind, catalog: Catalog, sw: Switch): SendOptions {
  let model: string | null = null;
  if (effortInSelection(kind) && (sw.model !== undefined || sw.effort !== undefined)) {
    const r = resolvePick(kind, catalog, sw);
    const sel = r.effort && r.model !== DEFAULT_MODEL ? withEffort(r.model, r.effort, kind) : r.model;
    model = sel === DEFAULT_MODEL || sel === sw.activeModel ? null : sel;
  } else if (sw.model && sw.model !== DEFAULT_MODEL && (kind === "opencode" || kind === "agy" || kind === "prime") && findGroup(catalog, sw.model)) {
    model = sw.model;
  }
  const out: SendOptions = { model, permissionMode: sw.permissionMode };
  if (kind === "codex" && sw.codexCyberAccessProgram) out.codexCyberAccessProgram = sw.codexCyberAccessProgram;
  if (kind === "prime" && sw.effort && catalog.efforts?.some((e) => e.value === sw.effort)) out.reasoningEffort = sw.effort;
  return out;
}

const CLAUDE_FAMILY = "(opus|sonnet|haiku|fable)";
const CLAUDE_NEW = new RegExp(`^claude-${CLAUDE_FAMILY}-(\\d+)(?:-(\\d))?(?:-\\d{8})?$`);
const CLAUDE_OLD = new RegExp(`^claude-(\\d+)(?:-(\\d))?-${CLAUDE_FAMILY}(?:-\\d{8})?$`);
const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

/** A short name for a reported model id: `claude-opus-4-8-20260101` →
 * `Opus 4.8`. Anything else (GPT, provider/model ids) is shown as is. */
export function modelLabel(id: string): string {
  const raw = id.trim();
  const m = raw.toLowerCase().replace(/\[[^\]]*\]$/, "");
  let hit = CLAUDE_NEW.exec(m);
  if (hit) return `${cap(hit[1]!)} ${hit[2]}${hit[3] ? `.${hit[3]}` : ""}`;
  hit = CLAUDE_OLD.exec(m);
  if (hit) return `${cap(hit[3]!)} ${hit[1]}${hit[2] ? `.${hit[2]}` : ""}`;
  return raw;
}
