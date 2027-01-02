import { Menu, Text } from "@mantine/core";
import { Archive, ArchiveRestore, CircleCheck, Copy, Ellipsis, FolderInput, FolderOpen, FolderTree, GitCompare, Hourglass, Pencil, RotateCw, Server, Square, Trash2 } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import type { HTMLAttributes, ReactElement } from "react";
import { useAccount } from "@/app/auth";
import { useStore } from "@/app/hooks";
import { openMachine } from "@/components/account/open";
import type { SessionItem } from "@/lib/sync/account";
import { sessionTitle } from "@/lib/sync/decode";
import { canBrowseFiles } from "@/lib/sync/files";
import { continuesOnLimitReset } from "@/lib/sync/limitResume";
import { isLiveSession as isLive } from "@/lib/sync/sessionList";
import { startupResume } from "@/lib/sync/startupResume";
import { IconButton } from "@/ui/IconButton";
import { OnDemandMenu } from "@/ui/OnDemandMenu";
import { useSessionActions } from "./actions";
import { filing, useFolderActions } from "./folderActions";

interface Props {
  session: SessionItem;
  /** Controlled open state (e.g. right-click on a row); uncontrolled when omitted. */
  opened?: boolean | undefined;
  onChange?: ((opened: boolean) => void) | undefined;
  /** Custom trigger; defaults to a "…" icon button. */
  target?: ReactElement<HTMLAttributes<HTMLElement>>;
  /** Starts multi-selection with this session (session list only). */
  onSelect?: (() => void) | undefined;
  /** Archives the row's closed fleet instead; false if it has none (session list only). */
  onArchive?: ((id: string) => boolean) | undefined;
}

/** Per-session actions: rename, move to folder, stop, archive/unarchive, copy, delete. */
export function SessionMenu({ session, opened, onChange, target, onSelect, onArchive }: Props) {
  return (
    <OnDemandMenu
      position="bottom-end"
      width={200}
      shadow="md"
      opened={opened}
      onChange={onChange}
      target={target ?? <IconButton size="sm" label="Session actions" icon={<Ellipsis size={16} strokeWidth={2} />} onClick={(e) => e.stopPropagation()} />}
    >
      <SessionMenuItems session={session} onSelect={onSelect} onArchive={onArchive} />
    </OnDemandMenu>
  );
}

function SessionMenuItems({ session: s, onSelect, onArchive }: Pick<Props, "session" | "onSelect" | "onArchive">) {
  const a = useSessionActions();
  const folders = useFolderActions();
  const account = useAccount();
  const folderStatus = useStore(account.folders.state).status;
  const live = isLive(s);
  const navigate = useNavigate();
  return (
    <>
      <Menu.Item leftSection={<Pencil size={14} />} onClick={() => a.rename(s)} disabled={s.undecryptable}>
        Rename
      </Menu.Item>
      {(folderStatus === "ready" || folderStatus === "error") && (
        <Menu.Item leftSection={<FolderInput size={14} />} onClick={() => folders.move([filing(s)], sessionTitle(s.meta, s.id))}>
          Move to folder…
        </Menu.Item>
      )}
      {canBrowseFiles(s) && (
        <Menu.Item leftSection={<FolderTree size={14} />} onClick={() => void navigate({ to: "/s/$sessionId/files", params: { sessionId: s.id }, search: { path: "" } })}>
          Browse files
        </Menu.Item>
      )}
      {canBrowseFiles(s) && (
        <Menu.Item leftSection={<GitCompare size={14} />} onClick={() => void navigate({ to: "/s/$sessionId/review", params: { sessionId: s.id } })}>
          Review Git changes
        </Menu.Item>
      )}
      {s.meta.machineId && !s.undecryptable && (
        <Menu.Item
          leftSection={<RotateCw size={14} />}
          rightSection={startupResume(s.meta).enabled ? <Text size="xs" c="dimmed">On</Text> : undefined}
          onClick={() => a.startupResume(s)}
        >
          After restart…
        </Menu.Item>
      )}
      {s.meta.machineId && !s.undecryptable && (
        <Menu.Item
          leftSection={<Hourglass size={14} />}
          rightSection={continuesOnLimitReset(s.meta) ? <Text size="xs" c="dimmed">On</Text> : undefined}
          onClick={() => a.limitResume(s)}
        >
          After limit reset…
        </Menu.Item>
      )}
      {s.meta.machineId && (
        <Menu.Item leftSection={<Server size={14} />} onClick={() => openMachine(account, s.meta.machineId!)}>
          Machine…
        </Menu.Item>
      )}
      {onSelect && (
        <Menu.Item leftSection={<CircleCheck size={14} />} onClick={onSelect}>
          Select
        </Menu.Item>
      )}
      {live && (
        <Menu.Item leftSection={<Square size={14} />} onClick={() => a.stop(s)}>
          Stop
        </Menu.Item>
      )}
      {s.archived ? (
        <Menu.Item leftSection={<ArchiveRestore size={14} />} onClick={() => a.unarchive(s)}>
          Unarchive
        </Menu.Item>
      ) : (
        <Menu.Item leftSection={<Archive size={14} />} onClick={() => onArchive?.(s.id) || a.archive(s)}>
          {live ? "Stop and archive" : "Archive"}
        </Menu.Item>
      )}
      <Menu.Divider />
      <Menu.Item leftSection={<Copy size={14} />} onClick={() => a.copyId(s)}>
        Copy session ID
      </Menu.Item>
      {s.meta.path && (
        <Menu.Item leftSection={<FolderOpen size={14} />} onClick={() => a.copyPath(s)}>
          Copy path
        </Menu.Item>
      )}
      <Menu.Divider />
      <Menu.Item color="red" leftSection={<Trash2 size={14} />} onClick={() => a.remove(s)}>
        Delete…
      </Menu.Item>
    </>
  );
}
