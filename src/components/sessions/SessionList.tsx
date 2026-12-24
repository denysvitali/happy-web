import { Button, Menu, Tooltip, VisuallyHidden } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Archive, ArchiveRestore, BookOpenText, Check, CircleAlert, CircleCheckBig, Command, Ellipsis, FolderInput, FolderPlus, House, MessagesSquare, SearchX, SlidersHorizontal, Square, SquarePen, Trash2, X } from "lucide-react";
import { memo, startTransition, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { useAccount } from "@/app/auth";
import { useStore } from "@/app/hooks";
import { useLink } from "@/components/shell/connection";
import { homeRows } from "@/lib/sync/home";
import { useCompact } from "@/components/shell/nav";
import { openNewSession } from "@/components/shell/spawn";
import { ProjectSwatch } from "@/components/status";
import { folderRows, hasFolders } from "@/lib/sync/folderList";
import type { Filing } from "@/lib/sync/folders";
import { agentLabel, byRank, facets, matches, queryTokens, flattenSections, groupViews, isLiveSession, isMachineOnline, projectSections, statusSections, withoutArchive, type Grouping, type ListRow, type Runtime, type SessionView } from "@/lib/sync/sessionList";
import { machinesFor } from "@/lib/sync/spawn";
import { Callout } from "@/ui/Callout";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { OnDemandMenu } from "@/ui/OnDemandMenu";
import { SearchField } from "@/ui/SearchField";
import { SectionHeader } from "@/ui/SectionHeader";
import { useSessionActions } from "./actions";
import { filing, useFolderActions } from "./folderActions";
import { HomeRow, HOME_ROW_HEIGHT } from "./HomeRow";
import { FirstSession } from "./FirstSession";
import { FleetStrip, STRIP_HEIGHT, STRIP_HEIGHT_COMPACT } from "./FleetStrip";
import { FOLDER_HEIGHT, FOLDER_HEIGHT_COMPACT, FolderRow } from "./FolderRow";
import { HEADER_HEIGHT, HEADER_HEIGHT_COMPACT, ROW_HEIGHT, ROW_HEIGHT_COMPACT, SessionRow, SLIM_HEIGHT, SLIM_HEIGHT_COMPACT, type RowSelect } from "./SessionRow";
import classes from "./sessions.module.css";
import { useFolderDrop, type FolderDrop } from "./folderDrop";
import { useTouchDrag, type TouchPress } from "./touchDrag";
import { useOrderHold } from "./useOrderHold";
import { rowsOf, useReadViews, useSessionViews } from "./useSessionViews";

const PALETTE_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";
const RUNTIME_LABEL: Record<Runtime, string> = { local: "Local", kubernetes: "Kubernetes" };
const GROUPING_LABEL: Record<Grouping, string> = { project: "Project", status: "Status" };
const GROUPING_KEY = "happy.sessionGrouping";
const ARCHIVED_KEY = "happy.sessions.archived";
/** Where archived sessions go: nowhere, their own section, or their folders and parents. Search always finds them. */
type ArchivedMode = "hide" | "section" | "inline";
const ARCHIVED_LABEL: Record<ArchivedMode, string> = { hide: "Hide", section: "In one section", inline: "In their folders" };
const EMPTY_FOLDERS_KEY = "happy.folders.showEmpty";

function loadGrouping(): Grouping {
  try {
    return localStorage.getItem(GROUPING_KEY) === "status" ? "status" : "project";
  } catch {
    return "project";
  }
}

function loadArchivedMode(): ArchivedMode {
  try {
    const v = localStorage.getItem(ARCHIVED_KEY);
    if (v === "hide" || v === "section" || v === "inline") return v;
    // The folders-only switch this replaced.
    return localStorage.getItem("happy.folders.showArchived") === "1" ? "inline" : "section";
  } catch {
    return "section";
  }
}

function loadShowEmptyFolders(): boolean {
  try {
    return localStorage.getItem(EMPTY_FOLDERS_KEY) === "1";
  } catch {
    return false;
  }
}

function rowKey(r: ListRow): string {
  switch (r.type) {
    case "header":
      return `h:${r.key}`;
    case "folders":
      return "h:folders";
    case "folder":
      return `f:${r.id}`;
    case "fleet":
      return `t:${r.parent.id}`;
    case "session":
      return r.view.id;
  }
}

const isItem = (r: ListRow | undefined) => r?.type === "session" || r?.type === "folder" || r?.type === "fleet";
const NONE: ReadonlySet<string> = new Set();

// Collapsed folders survive reloads (per browser; the tree itself is synced).
const COLLAPSED_KEY = "happy.folders.collapsed";
function loadCollapsed(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

// Open fleets survive reloads and a trip into a chat; the oldest are forgotten.
const FLEETS_KEY = "happy.fleets.open";
const FLEETS_KEPT = 50;
function loadFleets(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(FLEETS_KEY) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

type Fleets = ReadonlyMap<string, Extract<ListRow, { type: "fleet" }>>;
/** `ids` and the unarchived members of the closed fleets among them. */
function withFleets(ids: Iterable<string>, fleets: Fleets): Set<string> {
  const all = new Set(ids);
  for (const id of [...all]) {
    const row = fleets.get(id);
    if (row && !row.open) for (const m of row.members) if (!m.item.archived) all.add(m.id);
  }
  return all;
}

type DragSource = { kind: "session" | "folder"; id: string };
type DragItem = { kind: "session"; items: Filing[]; selection: boolean } | { kind: "folder"; id: string };

export interface ListNavigation {
  search: () => void;
  step: (delta: number) => void;
}

const HOME_KEY = "happy.sessions.home";
function initialScope(): Scope {
  try {
    return localStorage.getItem(HOME_KEY) === "1" ? "home" : "all";
  } catch {
    return "all";
  }
}

type Scope = "home" | "all" | "attention" | "unread";

interface Props {
  ref?: Ref<ListNavigation>;
  error: Error | null;
  activeId: string | undefined;
  onOpen: (id: string, messageId?: string) => void;
  onPalette: () => void;
  onRetry?: (() => void) | undefined;
}

/** Grouped, searchable, virtualized session list with keyboard navigation. */
export const SessionList = memo(function SessionList({ ref, error, activeId, onOpen, onPalette, onRetry }: Props) {
  const account = useAccount();
  const [preferredScope, setScope] = useState<Scope>(initialScope);
  const link = useLink(account);
  const states = useStore(account.inbox.states);
  const [expanded, setExpanded] = useState(NONE);
  const toggleSection = (key: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const [query, setQuery] = useState("");
  const [agent, setAgent] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [grouping, setGroupingState] = useState<Grouping>(loadGrouping);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedMode, setArchivedModeState] = useState(loadArchivedMode);
  const [showEmptyFolders, setShowEmptyFoldersState] = useState(loadShowEmptyFolders);
  const [keepEmptyFolders, setKeepEmptyFolders] = useState<ReadonlySet<string>>(NONE);
  const knownFoldersRef = useRef<Set<string> | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const orderHold = useOrderHold();

  const searching = query.trim() !== "";
  // Search reaches the entire library. Clearing it returns to Home.
  const scope = preferredScope === "home" && searching ? "all" : preferredScope;
  // Home and search read every session's latest text. The other lists only
  // arrange rows, and each row follows its own session.
  const readsText = searching || scope === "home";
  // Until every session is decrypted, the ones that are not archived.
  const views = useSessionViews((s) => (readsText ? rowsOf(s).views : rowsOf(s).layout));
  const complete = useSessionViews((s) => s.loaded);
  const now = useSessionViews((s) => (scope === "home" ? s.now : 0));
  const allMachines = useSessionViews((s) => s.machines);
  const machines = useSessionViews((s) => s.onlineMachines);
  const readViews = useReadViews();
  const options = useMemo(() => facets(views), [views]);
  // Only badge avatars whose agent differs from the usual one (of all sessions).
  const usualAgent = complete && options.agents.length > 1 ? options.agents[0] : undefined;
  const folders = useStore(account.folders.state);
  const folderActions = useFolderActions();
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const toggleFolder = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // Private mode: the state just doesn't persist.
      }
      return next;
    });
  }, []);
  const [openFleets, setOpenFleets] = useState(loadFleets);
  const canEditFolders = folders.status === "ready" || folders.status === "error";
  // Keep folders created during this tab visible even while empty so filing into them works smoothly.
  useEffect(() => {
    if (folders.status === "loading") return;
    const ids = Object.keys(folders.doc.folders);
    const prev = knownFoldersRef.current;
    if (!prev) {
      knownFoldersRef.current = new Set(ids);
      return;
    }
    const added = ids.filter((id) => !prev.has(id));
    knownFoldersRef.current = new Set(ids);
    if (added.length > 0) {
      setKeepEmptyFolders((cur) => {
        const next = new Set(cur);
        for (const id of added) next.add(id);
        return next;
      });
    }
  }, [folders.status, folders.doc]);
  // Searching is flat (and reaches into the archive); folders shape the list otherwise.
  const foldered = scope === "all" && !searching && hasFolders(folders.doc);
  const archivedInFolders = foldered && archivedMode === "inline";
  const hideArchived = archivedMode === "hide" && !searching;
  // Folders that list archived sessions too cannot be laid out without them.
  const rowsKnown = useSessionViews((s) => s.loaded || !!s.early) && (complete || !archivedInFolders);
  const loading = !rowsKnown && !error;
  // Focused lists reach through collapsed folders without changing the tree.
  const queues = useMemo(() => {
    const attention: SessionView[] = [];
    const unread: SessionView[] = [];
    const tokens = queryTokens(query);
    for (const v of views) {
      if (v.item.archived || (!v.attention && !v.unread) || !matches(v, tokens, { agent, runtime })) continue;
      if (v.attention) attention.push(v);
      if (v.unread) unread.push(v);
    }
    return { attention, unread };
  }, [views, query, agent, runtime]);
  const home = useMemo(() => {
    if (scope !== "home") return null;
    const offline = new Set(allMachines.filter((m) => !isMachineOnline(m, now)).map((m) => m.id));
    return homeRows(views, states, now, expanded, offline);
  }, [scope, views, states, now, expanded, allMachines]);
  const rows = useMemo(() => {
    if (!rowsKnown) return [];
    if (scope === "home") return home!.rows;
    if (scope !== "all")
      return [...queues[scope]].sort(byRank).map((view): ListRow => ({ type: "session", view, depth: 0, inProject: false }));
    const known = (all: ListRow[]) => (complete && !hideArchived ? all : withoutArchive(all));
    // With or without folders, so that fleets work the same; search is flat.
    if (!searching)
      return known(folderRows(views, folders.doc, { agent, runtime }, { collapsed, archivedOpen, grouping, archivedInFolders, showEmptyFolders, keepEmptyFolders, openFleets, activeId }));
    const grouped = groupViews(views, { query, agent, runtime });
    return known(flattenSections(grouping === "project" ? projectSections(grouped) : statusSections(grouped), { archivedOpen: true }));
  }, [complete, hideArchived, rowsKnown, scope, home, queues, openFleets, activeId, views, folders.doc, query, agent, runtime, collapsed, archivedOpen, searching, grouping, archivedInFolders, showEmptyFolders, keepEmptyFolders]);
  const setGrouping = (g: Grouping) => {
    setGroupingState(g);
    try {
      localStorage.setItem(GROUPING_KEY, g);
    } catch {
      // Private mode: the choice just doesn't persist.
    }
  };
  const setArchivedMode = (next: ArchivedMode) => {
    setArchivedModeState(next);
    // Bulk actions must not reach rows this just hid.
    clearSelection();
    try {
      localStorage.setItem(ARCHIVED_KEY, next);
    } catch {
      // Private mode: the choice just doesn't persist.
    }
  };
  const toggleShowEmptyFolders = () => {
    const next = !showEmptyFolders;
    setShowEmptyFoldersState(next);
    try {
      localStorage.setItem(EMPTY_FOLDERS_KEY, next ? "1" : "0");
    } catch {
      // Private mode: the choice just doesn't persist.
    }
  };
  const sessionIndex = useMemo(() => {
    const ids: string[] = [];
    const at = new Map<string, number>();
    rows.forEach((r, i) => {
      if (r.type !== "session") return;
      ids.push(r.view.id);
      at.set(r.view.id, i);
    });
    return { ids, at };
  }, [rows]);

  // A closed fleet counts as one unit: archiving or stopping its parent takes its members along.
  const fleets = useMemo(() => new Map(rows.flatMap((r) => (r.type === "fleet" ? [[r.parent.id, r] as const] : []))), [rows]);

  // Multi-selection for bulk actions and filing; selecting = anything selected.
  const [selected, setSelected] = useState(NONE);
  const selecting = selected.size > 0;
  const clearSelection = useCallback(() => setSelected(NONE), []);
  const byId = useMemo(() => new Map(views.map((v) => [v.id, v])), [views]);
  // Sessions deleted elsewhere drop out of the selection.
  useEffect(() => {
    setSelected((prev) => (prev.size === 0 || [...prev].every((id) => byId.has(id)) ? prev : new Set([...prev].filter((id) => byId.has(id)))));
  }, [byId]);
  const sessionActions = useSessionActions();
  const filings = (ids: Iterable<string>): Filing[] => [...ids].flatMap((id) => (byId.has(id) ? [filing(byId.get(id)!.item)] : []));
  // Row callbacks stay stable (rows are memoized), so they read the latest state through a ref.
  const live = useRef({ ids: sessionIndex.ids, selected, filings, fleets });
  useEffect(() => {
    live.current = { ids: sessionIndex.ids, selected, filings, fleets };
  });
  const toggleFleet = useCallback((id: string) => {
    const row = live.current.fleets.get(id);
    // Bulk actions must not reach rows this hides.
    if (row?.open) {
      const members = new Set(row.members.map((m) => m.id));
      setSelected((prev) => ([...prev].some((x) => members.has(x)) ? new Set([...prev].filter((x) => !members.has(x))) : prev));
    }
    setOpenFleets((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      const kept = new Set([...next].slice(-FLEETS_KEPT));
      try {
        localStorage.setItem(FLEETS_KEY, JSON.stringify([...kept]));
      } catch {
        // Private mode: the state just doesn't persist.
      }
      return kept;
    });
  }, []);
  /** Archives `ids` with their closed fleets; false if there is none among them. */
  const archiveFleets = useCallback(
    (ids: Iterable<string>, done?: () => void) => {
      const { fleets: at } = live.current;
      const all = [...ids];
      if (!all.some((id) => at.get(id)?.open === false)) return false;
      const { views: now, at: place } = rowsOf(readViews());
      sessionActions.archiveFleet([...withFleets(all, at)].flatMap((id) => now[place.get(id) ?? -1] ?? []), done);
      return true;
    },
    [readViews, sessionActions],
  );
  const archiveRow = useCallback((id: string) => archiveFleets([id]), [archiveFleets]);
  const lastToggled = useRef<string | null>(null);
  const dragging = useRef<DragItem | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const finePointer = useMediaQuery("(pointer: fine)", false, { getInitialValueInEffect: false });
  const pickUp = (id: string): Filing[] => {
    const { selected: sel, filings: toFilings } = live.current;
    const selection = sel.has(id);
    const items = toFilings(selection ? sel : [id]);
    dragging.current = { kind: "session", items, selection };
    return items;
  };
  // Touch: long-press and drag (HTML5 drag-and-drop is mouse/pen only).
  const [touchOver, setTouchOver] = useState<string | null>(null);
  const folderDoc = useRef(folders.doc);
  useEffect(() => {
    folderDoc.current = folders.doc;
  }, [folders.doc]);
  const folderDrop = useMemo<FolderDrop | undefined>(() => {
    if (!canEditFolders) return undefined;
    const accepts = (key: string) => {
      const d = dragging.current;
      if (!d) return false;
      const isRoot = key.startsWith("r:");
      const id = key.slice(2);
      if (isRoot) return d.kind === "folder" && folderActions.canReparent(d.id, null, id || null);
      const folder = folderDoc.current.folders[id];
      if (!folder) return false;
      if (d.kind === "folder") return folderActions.canReparent(d.id, id, folder.anchor);
      return d.items.length > 0 && d.items.every((it) => it.parent === folder.anchor);
    };
    return {
      accepts,
      drop(key) {
        if (!accepts(key)) return;
        const d = dragging.current!;
        dragging.current = null;
        const folderId = key.startsWith("r:") ? null : key.slice(2);
        if (d.kind === "folder") folderActions.reparent(d.id, folderId);
        else if (folderActions.assign(d.items, folderId) && d.selection) setSelected(NONE);
      },
    };
  }, [canEditFolders, folderActions]);
  const endDrag = useCallback(() => {
    dragging.current = null;
  }, []);
  const touchPress = useTouchDrag<DragSource>({
    scrollRef,
    ghostRef,
    begin({ kind, id }) {
      if (kind === "folder") {
        const folder = folders.doc.folders[id];
        if (!foldered || !folder) return null;
        dragging.current = { kind, id };
        return folder.name;
      }
      // Holding a session selects it; dragging on moves the whole selection.
      const sel = live.current.selected;
      if (!sel.has(id)) {
        const next = new Set(sel).add(id);
        live.current.selected = next;
        lastToggled.current = id;
        setSelected(next);
      }
      if (!foldered || !canEditFolders) return null;
      const items = pickUp(id);
      return items.length > 1 ? `${items.length} sessions` : (byId.get(id)?.title ?? "1 session");
    },
    accepts: (key) => !!folderDrop?.accepts(key),
    hover: setTouchOver,
    drop: (key) => folderDrop?.drop(key),
    end: endDrag,
  });
  const sessionPress = useCallback<TouchPress>((id, e, onHold) => touchPress({ kind: "session", id }, e, onHold), [touchPress]);
  const folderPress = useCallback<TouchPress>((id, e, openMenu) => touchPress({ kind: "folder", id }, e, openMenu), [touchPress]);
  const dragFolder = useCallback((id: string, e: React.DragEvent) => {
    dragging.current = { kind: "folder", id };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("application/x-happy-folder", id);
  }, []);
  const rowSelect = useMemo<RowSelect>(() => {
    return {
      toggle(id, how) {
        const from = lastToggled.current;
        lastToggled.current = id;
        setSelected((prev) => {
          const next = new Set(prev);
          const { ids } = live.current;
          const [a, b] = [from ? ids.indexOf(from) : -1, ids.indexOf(id)];
          if (how === "range" && a >= 0 && b >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(ids[i]!);
          else if (!next.delete(id)) next.add(id);
          return next;
        });
      },
      press: sessionPress,
      dragStart: finePointer && canEditFolders
        ? (id, e) => {
            const items = pickUp(id);
            if (items.length > 1 && ghostRef.current) {
              ghostRef.current.textContent = `${items.length} sessions`;
              e.dataTransfer.setDragImage(ghostRef.current, 14, 14);
            }
          }
        : undefined,
      dragEnd: endDrag,
    };
  }, [canEditFolders, finePointer, sessionPress, endDrag]);
  const folderAnchors = useMemo(() => new Set(Object.values(folders.doc.folders).map((f) => f.anchor)), [folders.doc]);
  const moveSelected = () => {
    const items = filings(selected);
    folderActions.move(items, items.map((it) => byId.get(it.id)!.title).join(", "), clearSelection);
  };
  const selectedItems = [...selected].flatMap((id) => byId.get(id)?.item ?? []);
  const affected = withFleets(selected, fleets);
  const affectedItems = [...affected].flatMap((id) => byId.get(id)?.item ?? []);
  const anyLive = affectedItems.some(isLiveSession);
  const anyArchived = selectedItems.some((s) => s.archived);
  const anyUnarchived = affectedItems.some((s) => !s.archived);
  const openRecapSheet = useCallback(
    (project?: string) => {
      void import("./RecapSheet").then((m) =>
        m.openRecap({
          views: readViews().views,
          project,
          onOpen,
          onArchive: (list) => sessionActions.archiveMany(list.map((v) => v.item)),
        }),
      );
    },
    [readViews, onOpen, sessionActions],
  );
  // "New session in this directory…": the New session modal with the project's
  // directory preselected, on its machine when that's still online.
  const directoryHosts = useMemo(() => {
    const local = new Set(machinesFor(machines, "local").map((m) => m.id));
    const hosts = new Map<string, { machineId: string; directory: string }>();
    for (const v of views) {
      const id = v.item.meta.machineId;
      if (v.runtime === "local" && !v.item.archived && id && local.has(id) && !hosts.has(v.project)) {
        hosts.set(v.project, { machineId: id, directory: v.item.meta.path || v.project });
      }
    }
    return hosts;
  }, [views, machines]);
  const newSessionIn = (project: string) => {
    openNewSession(account, { machines, ...directoryHosts.get(project) }, onOpen);
  };

  const compact = useCompact();
  const [standardH, headerH, folderH] = compact ? [ROW_HEIGHT_COMPACT, HEADER_HEIGHT_COMPACT, FOLDER_HEIGHT_COMPACT] : [ROW_HEIGHT, HEADER_HEIGHT, FOLDER_HEIGHT];
  const rowH = home ? HOME_ROW_HEIGHT : standardH;
  // Off-screen rows follow once the first ones are up, so they don't hold up the paint.
  const [overscan, setOverscan] = useState(1);
  const painted = rows.length > 0;
  useEffect(() => {
    if (!painted) return;
    const frame = requestAnimationFrame(() => startTransition(() => setOverscan(10)));
    return () => cancelAnimationFrame(frame);
  }, [painted]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => {
      const r = rows[i];
      const t = r?.type;
      if (t === "fleet") return compact ? STRIP_HEIGHT_COMPACT : STRIP_HEIGHT;
      if (r?.type === "session" && r.slim) return compact ? SLIM_HEIGHT_COMPACT : SLIM_HEIGHT;
      return t === "header" || t === "folders" ? headerH : t === "folder" ? folderH : rowH;
    },
    getItemKey: (i) => (rows[i] ? rowKey(rows[i]) : i),
    overscan,
  });

  // Slot sizes are fixed per layout; re-measure when the layout flips.
  useEffect(() => {
    virtualizer.measure();
  }, [virtualizer, compact, rowH]);

  const openResult = useCallback((id: string) => {
    const { views, at } = rowsOf(readViews());
    onOpen(id, scope === "attention" ? views[at.get(id) ?? -1]?.attention?.messageId : home?.events.get(id)?.messageId);
  }, [onOpen, scope, readViews, home]);

  useImperativeHandle(ref, () => ({
    search() {
      searchRef.current?.focus();
      searchRef.current?.select();
    },
    step(delta) {
      const { ids, at } = sessionIndex;
      const from = activeId ? ids.indexOf(activeId) : -1;
      const id = ids[from < 0 ? (delta > 0 ? 0 : ids.length - 1) : from + delta];
      if (!id) return;
      virtualizer.scrollToIndex(at.get(id)!, { align: "auto" });
      openResult(id);
    },
  }), [sessionIndex, virtualizer, activeId, openResult]);

  const move = useCallback(
    (delta: number, focusRow: boolean, fromId?: string) => {
      const { ids, at } = sessionIndex;
      if (ids.length === 0) return;
      const start = [fromId, cursor, activeId].find((id) => id && at.has(id));
      const from = start ? ids.indexOf(start) : -1;
      const next = from < 0 ? (delta > 0 ? 0 : ids.length - 1) : Math.min(ids.length - 1, Math.max(0, from + delta));
      const id = ids[next]!;
      setCursor(id);
      const index = at.get(id)!;
      virtualizer.scrollToIndex(index, { align: "auto" });
      if (focusRow) {
        requestAnimationFrame(() => scrollRef.current?.querySelector<HTMLAnchorElement>(`[data-index="${index}"] a`)?.focus({ preventScroll: true }));
      }
    },
    [sessionIndex, cursor, activeId, virtualizer],
  );

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      move(e.key === "ArrowDown" ? 1 : -1, false);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const id = cursor && sessionIndex.at.has(cursor) ? cursor : sessionIndex.ids[0];
      if (id) openResult(id);
    } else if (e.key === "Escape") {
      if (query) setQuery("");
      else e.currentTarget.blur();
    }
  };

  const onListKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // A row's open menu is a portal: its keys bubble here through React only.
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      // Start from the focused row (Tab/click), not a stale cursor.
      const at = (e.target as HTMLElement).closest<HTMLElement>("[data-index]")?.dataset.index;
      const r = at === undefined ? undefined : rows[Number(at)];
      move(e.key === "ArrowDown" ? 1 : -1, true, r?.type === "session" ? r.view.id : undefined);
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      // Like a tree: Right opens the fleet, Left closes it, from any row in it.
      const at = (e.target as HTMLElement).closest<HTMLElement>("[data-index]")?.dataset.index;
      let i = at === undefined ? -1 : Number(at);
      const from = rows[i];
      if (from?.type !== "session") return;
      const own = fleets.get(from.view.id);
      if (e.key === "ArrowRight" ? own && !own.open : own?.open) toggleFleet(from.view.id);
      else if (e.key === "ArrowLeft" && from.depth > 0) {
        for (i--; i >= 0; i--) {
          const r = rows[i]!;
          if (r.type === "session" && r.depth < from.depth) return move(0, true, r.view.id);
        }
      } else return;
      e.preventDefault();
    } else if (e.key === "Escape" && selecting) {
      clearSelection();
    } else if (e.key === "Enter" && e.target === e.currentTarget) {
      const id = cursor && sessionIndex.at.has(cursor) ? cursor : undefined;
      if (id) openResult(id);
    }
  };

  const switchScope = (next: Scope) => {
    if (preferredScope === next && scope === next) return;
    setScope(next);
    setCursor(null);
    clearSelection();
    virtualizer.scrollToOffset(0);
    if (next === "home") {
      setQuery("");
      setAgent(null);
      setRuntime(null);
    }
    try {
      localStorage.setItem(HOME_KEY, next === "home" ? "1" : "0");
    } catch {
      // Private mode keeps the choice in memory.
    }
  };

  // Without folders there is no "in their folders": those sessions are in the section.
  const archivedShown = archivedMode === "inline" && !hasFolders(folders.doc) ? "section" : archivedMode;
  const onlyArchived = hideArchived && scope === "all" && !agent && !runtime && views.length > 0;
  const filtered = !home && (!!agent || !!runtime);
  const cursorVisible = cursor && sessionIndex.at.has(cursor) ? cursor : null;

  return (
    <>
      <div className={classes.toolbar}>
        <div className={classes.search}>
          <SearchField
            ref={searchRef}
            placeholder="Search"
            label="Search sessions"
            hint="/"
            value={query}
            onChange={(q) => {
              if (preferredScope === "home") {
                clearSelection();
                virtualizer.scrollToOffset(0);
              }
              setQuery(q);
              setCursor(null);
            }}
            onKeyDown={onSearchKey}
          />
        </div>
        {preferredScope !== "home" && (canEditFolders || folders.status === "loading") && (
          <Tooltip label="New folder" openDelay={400}>
            <IconButton className={classes.filterButton} disabled={!canEditFolders} label="New folder" icon={<FolderPlus size={15} strokeWidth={2} />} onClick={() => void folderActions.create(null)} />
          </Tooltip>
        )}
        <Tooltip label="Catch me up" openDelay={400}>
          <IconButton className={classes.filterButton} disabled={!complete} label="Catch me up" icon={<BookOpenText size={15} strokeWidth={2} />} onClick={() => openRecapSheet()} />
        </Tooltip>
        <Tooltip label={`Command palette (${PALETTE_KEY})`} openDelay={400}>
          <IconButton className={classes.filterButton} label="Command palette" icon={<Command size={15} strokeWidth={2} />} onClick={onPalette} />
        </Tooltip>
        {preferredScope !== "home" && (
          <OnDemandMenu
            position="bottom-end"
            width={200}
            closeOnItemClick={false}
            shadow="md"
            target={
              <IconButton
                className={classes.filterButton}
                variant={filtered ? "tinted" : "plain"}
                tone={filtered ? "accent" : "neutral"}
                label="Filter sessions"
                title="Filter"
                icon={<SlidersHorizontal size={15} strokeWidth={2} />}
              />
            }
          >
            <Menu.Label>Group by</Menu.Label>
            {(["project", "status"] as const).map((g) => (
              <Menu.Item key={g} rightSection={grouping === g ? <Check size={14} /> : null} onClick={() => setGrouping(g)}>
                {GROUPING_LABEL[g]}
              </Menu.Item>
            ))}
            {hasFolders(folders.doc) && (
              <>
                <Menu.Label>Folders</Menu.Label>
                <Menu.Item rightSection={showEmptyFolders ? <Check size={14} /> : null} onClick={toggleShowEmptyFolders}>
                  Show empty folders
                </Menu.Item>
              </>
            )}
            <Menu.Label>Archived</Menu.Label>
            {(hasFolders(folders.doc) ? (["section", "inline", "hide"] as const) : (["section", "hide"] as const)).map((m) => (
              <Menu.Item key={m} rightSection={archivedShown === m ? <Check size={14} /> : null} onClick={() => setArchivedMode(m)}>
                {ARCHIVED_LABEL[m]}
              </Menu.Item>
            ))}
            <Menu.Label>Agent</Menu.Label>
            {options.agents.map((a) => (
              <Menu.Item key={a} rightSection={agent === a ? <Check size={14} /> : null} onClick={() => setAgent((cur) => (cur === a ? null : a))}>
                {agentLabel(a)}
              </Menu.Item>
            ))}
            <Menu.Label>Runtime</Menu.Label>
            {options.runtimes.map((r) => (
              <Menu.Item key={r} rightSection={runtime === r ? <Check size={14} /> : null} onClick={() => setRuntime((cur) => (cur === r ? null : r))}>
                {RUNTIME_LABEL[r]}
              </Menu.Item>
            ))}
            {filtered && (
              <>
                <Menu.Divider />
                <Menu.Item
                  onClick={() => {
                    setAgent(null);
                    setRuntime(null);
                  }}
                >
                  Clear filters
                </Menu.Item>
              </>
            )}
          </OnDemandMenu>
        )}
      </div>
      {(loading || views.length > 0 || scope !== "all") && (
        <div className={classes.scopes} role="group" aria-label="Session views">
          {(["home", "all", "attention", "unread"] as const).map((key) => (
            <button
              key={key}
              type="button"
              data-scope={key}
              aria-pressed={key === scope}
              onClick={() => switchScope(key)}
            >
              {key === "home" && <House className={classes.homeIcon} size={14} aria-hidden />}
              {key === "home" ? "Home" : key === "all" ? "All" : key === "attention" ? "Needs you" : "Unread"}
              {key !== "all" && key !== "home" && <span>{!complete ? "\u00a0" : queues[key].length > 99 ? "99+" : queues[key].length}</span>}
            </button>
          ))}
        </div>
      )}
      <VisuallyHidden role="status">
        {cursorVisible && `${byId.get(cursorVisible)?.title}, ${sessionIndex.ids.indexOf(cursorVisible) + 1} of ${sessionIndex.ids.length}`}
      </VisuallyHidden>
      {filtered && (
        <div className={classes.chips}>
          {agent && (
            <button type="button" className={classes.filterChip} onClick={() => setAgent(null)} aria-label={`Remove ${agentLabel(agent)} filter`}>
              {agentLabel(agent)} <X size={11} strokeWidth={2.5} />
            </button>
          )}
          {runtime && (
            <button type="button" className={classes.filterChip} onClick={() => setRuntime(null)} aria-label={`Remove ${RUNTIME_LABEL[runtime]} filter`}>
              {RUNTIME_LABEL[runtime]} <X size={11} strokeWidth={2.5} />
            </button>
          )}
        </div>
      )}

      <div ref={scrollRef} className={classes.list} onKeyDown={onListKey} {...orderHold} role="navigation" aria-label="Sessions">
        {loading && <Placeholder />}
        {error && (
          <div className={classes.errorBox}>
            <Callout
              tone="danger"
              title="Couldn't load sessions"
              action={
                onRetry && (
                  <Button size="xs" variant="default" onClick={onRetry}>
                    Retry
                  </Button>
                )
              }
            >
              {error.message}
            </Callout>
          </div>
        )}
        {complete && !error && views.length === 0 && compact && <FirstSession />}
        {complete && !error && !home && rows.length === 0 && views.length > 0 && (
          <EmptyState
            action={scope !== "all" ? <Button variant="light" size="xs" onClick={() => setScope("all")}>All sessions</Button> : onlyArchived && <Button variant="light" size="xs" onClick={() => setArchivedMode("section")}>Show archived</Button>}
            size="sm"
            tone="gray"
            icon={searching || filtered ? <SearchX size={18} strokeWidth={1.75} /> : <MessagesSquare size={18} strokeWidth={1.75} />}
            title={searching || filtered ? "No matching sessions" : scope === "attention" ? "Nothing needs your attention" : scope === "unread" ? "All caught up" : onlyArchived ? "Everything is archived" : "No sessions yet"}
            message={searching || filtered ? "Try a different search or clear the filters." : scope === "all" && machines.length ? "Start one with the compose button." : undefined}
          />
        )}
        {!loading && !error && home?.caughtUp && views.length > 0 && (
          <EmptyState
            size="sm"
            tone={link === "online" ? "green" : "gray"}
            icon={<CircleCheckBig size={20} />}
            title={link === "online" ? "You're caught up" : "Waiting for updates"}
            message={link === "online" ? "No requests or results to review right now." : "Home will refresh when you reconnect."}
          />
        )}
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {virtualizer.getVirtualItems().map((vi) => {
            const r = rows[vi.index]!;
            const rootKey = r.type === "folders" ? "r:" : r.type === "session" && foldered && folderAnchors.has(r.view.id) ? `r:${r.view.id}` : undefined;
            const content = r.type === "header" ? (
              <GroupHeader row={r} searching={searching} onToggle={() => home ? toggleSection(r.key) : setArchivedOpen((o) => !o)} onNewSessionInDir={r.project && directoryHosts.has(r.project) ? newSessionIn : undefined} />
            ) : r.type === "folders" ? (
              <div className={classes.groupHeader}>
                <SectionHeader label="Folders" count={r.count} level={3} />
              </div>
            ) : r.type === "folder" ? (
              <FolderRow
                row={r}
                readOnly={!canEditFolders}
                onToggle={toggleFolder}
                drop={folderDrop}
                target={touchOver === `f:${r.id}`}
                press={canEditFolders ? folderPress : undefined}
                dragStart={canEditFolders && finePointer ? dragFolder : undefined}
                dragEnd={endDrag}
                first={!isItem(rows[vi.index - 1])}
                last={!isItem(rows[vi.index + 1])}
              />
            ) : r.type === "fleet" ? (
              <FleetStrip row={r} onToggle={toggleFleet} last={!isItem(rows[vi.index + 1])} />
            ) : home ? (
              <HomeRow view={r.view} event={home.events.get(r.view.id)!} onOpen={() => openResult(r.view.id)} active={r.view.id === activeId || r.view.id === cursorVisible} />
            ) : (
              <SessionRow
                view={r.view}
                depth={r.depth}
                inProject={r.inProject}
                member={r.member}
                slim={r.slim}
                vague={r.vague}
                parentTitle={r.depth === 0 && r.view.parentId ? byId.get(r.view.parentId)?.title : undefined}
                onArchive={archiveRow}
                badgeAgent={usualAgent !== undefined && r.view.agent !== usualAgent}
                active={r.view.id === activeId}
                followRequest={scope === "attention"}
                cursor={r.view.id === cursorVisible}
                first={!isItem(rows[vi.index - 1])}
                last={!isItem(rows[vi.index + 1])}
                select={rowSelect}
                selecting={selecting}
                selected={selected.has(r.view.id)}
              />
            );
            return (
              <div
                key={vi.key}
                data-index={vi.index}
                className={classes.slot}
                style={{ position: "absolute", top: 0, left: 0, width: "100%", height: vi.size, transform: `translateY(${vi.start}px)` }}
              >
                {rootKey !== undefined && folderDrop ? (
                  <FolderRoot dropKey={rootKey} drop={folderDrop} target={touchOver === rootKey}>{content}</FolderRoot>
                ) : content}
              </div>
            );
          })}
        </div>
        {rowsKnown && !complete && !error && !hideArchived && (
          <div className={classes.more} role="status">{searching ? "Still loading: more sessions may match…" : "Loading older sessions…"}</div>
        )}
      </div>
      {selecting && (
        <div className={classes.selectionBar} role="toolbar" aria-label="Selected sessions">
          <IconButton size="sm" label="Clear selection" icon={<X size={16} strokeWidth={2} />} onClick={clearSelection} />
          <span className={classes.selectionCount}>{affected.size} selected</span>
          {canEditFolders && (
            <Button size="xs" leftSection={<FolderInput size={14} />} onClick={moveSelected}>
              Move to…
            </Button>
          )}
          {anyUnarchived && (
            <IconButton
              size="sm"
              label={anyLive ? "Stop and archive" : "Archive"}
              icon={<Archive size={16} strokeWidth={2} />}
              onClick={() => {
                if (archiveFleets(selected, clearSelection)) return;
                sessionActions.archiveMany(selectedItems);
                clearSelection();
              }}
            />
          )}
          <Menu position="top-end" width={200} shadow="md">
            <Menu.Target>
              <IconButton size="sm" label="More actions" icon={<Ellipsis size={16} strokeWidth={2} />} />
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item leftSection={<CircleCheckBig size={14} />} onClick={() => setSelected(new Set(sessionIndex.ids))}>
                Select all
              </Menu.Item>
              {anyLive && (
                <Menu.Item leftSection={<Square size={14} />} onClick={() => sessionActions.stopMany(affectedItems, clearSelection)}>
                  Stop
                </Menu.Item>
              )}
              {anyArchived && (
                <Menu.Item
                  leftSection={<ArchiveRestore size={14} />}
                  onClick={() => {
                    sessionActions.unarchiveMany(selectedItems);
                    clearSelection();
                  }}
                >
                  Unarchive
                </Menu.Item>
              )}
              <Menu.Divider />
              <Menu.Item color="red" leftSection={<Trash2 size={14} />} onClick={() => sessionActions.removeMany(selectedItems, clearSelection)}>
                Delete…
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </div>
      )}
      {/* Drag image for several sessions (rendered to be snapshotted); follows the finger on touch. */}
      <div ref={ghostRef} className={classes.dragGhost} aria-hidden />
    </>
  );
});

/** The rows of the static shell (src/boot/boot.css), so that nothing moves when this takes over from it. */
function Placeholder() {
  return (
    <div className={classes.placeholder} role="status" aria-busy="true" aria-label="Loading">
      {Array.from({ length: 8 }, (_, i) => <div key={i} className="boot-row" />)}
    </div>
  );
}

function FolderRoot({ children, dropKey, drop, target }: { children: ReactNode; dropKey: string; drop: FolderDrop; target: boolean }) {
  const props = useFolderDrop(dropKey, drop, target);
  return <div className={classes.folderRoot} {...props}>{children}</div>;
}

function GroupHeader({ row, searching, onToggle, onNewSessionInDir }: { row: Extract<ListRow, { type: "header" }>; searching: boolean; onToggle: () => void; onNewSessionInDir?: ((project: string) => void) | undefined }) {
  const attention = row.group === "attention";
  const toggle = row.collapsible && !searching;
  const icon = attention ? <CircleAlert size={12} strokeWidth={2.5} /> : row.project !== undefined ? <ProjectSwatch project={row.project} /> : undefined;
  // A local-directory project (vs. a repo slug) offers "New session in this directory…".
  const dir = row.project && !searching && (row.project.startsWith("/") || row.project.startsWith("~")) ? row.project : undefined;
  const canNewSessionInDir = dir !== undefined && onNewSessionInDir !== undefined;
  return (
    <div
      className={classes.groupHeader}
      title={row.project || undefined}
      onContextMenu={canNewSessionInDir ? (e) => {
        e.preventDefault();
        onNewSessionInDir(dir);
      } : undefined}
    >
      <SectionHeader
        label={row.label}
        count={row.count}
        icon={icon}
        tone={attention ? "warning" : undefined}
        level={toggle ? undefined : 3}
        open={toggle ? row.open : undefined}
        onToggle={toggle ? onToggle : undefined}
      />
      {canNewSessionInDir && (
        <Tooltip label="New session in this directory" openDelay={400}>
          <IconButton
            className={classes.headerActions}
            label="New session in this directory"
            icon={<SquarePen size={14} strokeWidth={2} />}
            onClick={() => onNewSessionInDir(dir)}
          />
        </Tooltip>
      )}
    </div>
  );
}
