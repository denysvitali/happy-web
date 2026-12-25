// The disk space stopped Kubernetes sessions still hold, by node, with when
// the daemon will delete each workspace, and deleting them sooner
// (src/lib/sync/workspaces.ts). Opened from the machine sheet.
import { Button, Checkbox, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { HardDrive } from "lucide-react";
import { useMemo, useState } from "react";
import { useNow } from "@/app/hooks";
import { sessionsQuery } from "@/app/queries";
import type { Account } from "@/lib/sync/account";
import { formatSize } from "@/lib/sync/files";
import { isUnsupported } from "@/lib/sync/machineUpdates";
import { formatAgo } from "@/lib/sync/sessionList";
import { cleanupText, LOW_DISK, totalBytes, unsavedText, workspacesByNode, workspacesKey, type WorkspaceRow, type Workspaces } from "@/lib/sync/workspaces";
import { Callout } from "@/ui/Callout";
import { EmptyState } from "@/ui/EmptyState";
import { FormRow, FormSection } from "@/ui/FormSection";
import { ListSkeleton } from "@/ui/List";
import { openSheet, SheetBody, SheetFooter } from "@/ui/Sheet";
import classes from "./WorkspacesSheet.module.css";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const plural = (n: number) => `${n} workspace${n === 1 ? "" : "s"}`;
/** Deletes in flight at once: each is a few Kubernetes calls on the daemon. */
const PARALLEL = 4;
const NAMED = 5;

function confirmDelete(rows: WorkspaceRow[], go: () => void) {
  const unsaved = rows.filter((r) => r.unsaved);
  const size = totalBytes(rows);
  modals.openConfirmModal({
    title: `Delete ${plural(rows.length)}?`,
    children: (
      <>
        <Text size="sm">
          {size > 0 && `Frees at least ${formatSize(size)}. `}
          The files and the agent's memory of the conversation are gone for good. The chats stay, but a session you message again starts over in a fresh checkout.
        </Text>
        {unsaved.length > 0 && (
          <Text size="sm" component="div" mt="sm">
            {unsaved.length === 1 ? "This one may hold" : `${unsaved.length} may hold`} work that was never pushed:
            <ul className={classes.names}>
              {unsaved.slice(0, NAMED).map((r) => (
                <li key={r.claim}>
                  {r.title} ({unsavedText(r.unsaved).toLowerCase()})
                </li>
              ))}
              {unsaved.length > NAMED && <li>and {unsaved.length - NAMED} more</li>}
            </ul>
          </Text>
        )}
      </>
    ),
    labels: { confirm: "Delete", cancel: "Cancel" },
    confirmProps: { color: "red" },
    onConfirm: go,
  });
}

function WorkspacesContent({ account, machineId }: { account: Account; machineId: string }) {
  const qc = useQueryClient();
  const now = useNow();
  const key = workspacesKey(machineId);
  const list = useQuery({ queryKey: key, queryFn: () => account.workspaces(machineId), retry: false, staleTime: 0 });
  const sessions = useQuery(sessionsQuery(account));
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const groups = useMemo(() => workspacesByNode(list.data ?? { workspaces: [], nodes: [] }, sessions.data ?? []), [list.data, sessions.data]);
  // Only what is still listed counts: a refresh may drop a picked row.
  const selected = groups.flatMap((g) => g.rows).filter((r) => picked.has(r.claim));

  const remove = useMutation({
    mutationFn: async (rows: WorkspaceRow[]) => {
      const queue = [...rows];
      const failed: string[] = [];
      const work = async () => {
        for (let r = queue.shift(); r; r = queue.shift()) {
          const { claim, sessionId, title } = r;
          try {
            await account.deleteWorkspace(machineId, sessionId, claim);
            qc.setQueryData<Workspaces>(key, (old) => old && { ...old, workspaces: old.workspaces.filter((w) => w.claim !== claim) });
          } catch (e) {
            failed.push(`${title}: ${errText(e)}`);
          }
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, work));
      return { failed, deleted: rows.length - failed.length };
    },
    onSuccess: ({ failed, deleted }) => {
      if (deleted > 0) notifications.show({ message: `Deleted ${plural(deleted)}. The disk space frees up within a minute or so.` });
      if (failed.length > 0) {
        notifications.show({ color: "red", title: `Couldn't delete ${plural(failed.length)}`, message: failed.slice(0, 3).join("\n") });
        void qc.invalidateQueries({ queryKey: key });
      }
    },
  });

  if (list.isPending || (sessions.isPending && !sessions.isError)) return <SheetBody><ListSkeleton rows={5} /></SheetBody>;
  if (list.error && !list.data) {
    return (
      <SheetBody>
        {isUnsupported(list.error) ? (
          <Callout title="Update the Happy daemon">This machine's daemon is too old to list its workspaces.</Callout>
        ) : (
          <Callout tone="danger" title="Couldn't list the workspaces" action={<Button size="compact-sm" variant="light" loading={list.isFetching} onClick={() => void list.refetch()}>Retry</Button>}>
            {errText(list.error)}
          </Callout>
        )}
      </SheetBody>
    );
  }
  const { unidentified = 0 } = list.data ?? {};
  const toggle = (claims: readonly string[], on: boolean) =>
    setPicked((old) => {
      const next = new Set(old);
      for (const c of claims) if (on) next.add(c); else next.delete(c);
      return next;
    });

  return (
    <>
      <SheetBody>
        {groups.length === 0 && <EmptyState icon={<HardDrive size={24} />} title="Nothing to free up" message="Only running sessions have a workspace here." />}
        {groups.length > 0 && (
          <Text size="sm" c="dimmed">
            Stopped sessions keep their files until the daemon cleans them up. Unpushed work is as of each session's last turn.
          </Text>
        )}
        {groups.map((g) => {
          const pushed = g.rows.filter((r) => !r.unsaved);
          const clean = pushed.map((r) => r.claim);
          const low = g.freeBytes !== undefined && g.freeBytes < LOW_DISK;
          const allClean = clean.length > 0 && clean.every((c) => picked.has(c));
          const node = g.node || "Unknown node";
          return (
            <FormSection key={g.node} title={node}>
              <FormRow label={g.bytes > 0 ? `${formatSize(g.bytes)} in ${plural(g.rows.length)}` : plural(g.rows.length)} trailing>
                {g.freeBytes !== undefined && <span className={classes.free} data-low={low || undefined}>{formatSize(g.freeBytes)} free</span>}
              </FormRow>
              {clean.length > 0 && (
                <FormRow label="Nothing unpushed" hint={[plural(clean.length), totalBytes(pushed) > 0 && formatSize(totalBytes(pushed))].filter(Boolean).join(" · ")} trailing>
                  <Button size="compact-sm" variant="light" disabled={remove.isPending} aria-label={`${allClean ? "Deselect" : "Select"} pushed on ${node}`} onClick={() => toggle(clean, !allClean)}>
                    {allClean ? "Deselect" : "Select"}
                  </Button>
                </FormRow>
              )}
              {g.rows.map((r) => (
                <FormRow key={r.claim} layout="bare">
                  <div className={classes.row}>
                    <Checkbox
                      className={classes.check}
                      checked={picked.has(r.claim)}
                      disabled={remove.isPending}
                      onChange={(e) => toggle([r.claim], e.currentTarget.checked)}
                      label={<span className={classes.title}>{r.title}</span>}
                      description={
                        <>
                          {[cleanupText(r.deleteAt, now), r.lastActiveAt && `active ${formatAgo(r.lastActiveAt, now)}`].filter(Boolean).join(" · ")}
                          {r.unsaved && <span className={classes.unsaved}> · {unsavedText(r.unsaved)}</span>}
                        </>
                      }
                    />
                    <span className={classes.size}>{r.sizeBytes ? formatSize(r.sizeBytes) : "Not measured"}</span>
                  </div>
                </FormRow>
              ))}
            </FormSection>
          );
        })}
        {unidentified > 0 && (
          <Text size="sm" c="dimmed">
            {unidentified} more {unidentified === 1 ? "workspace" : "workspaces"} couldn't be tied to this machine, so {unidentified === 1 ? "it isn't" : "they aren't"} listed.
          </Text>
        )}
      </SheetBody>
      {groups.length > 0 && (
        <SheetFooter note={selected.length > 0 ? [`${selected.length} selected`, totalBytes(selected) > 0 && formatSize(totalBytes(selected))].filter(Boolean).join(" · ") : undefined}>
          <Button color="red" disabled={selected.length === 0} loading={remove.isPending} onClick={() => confirmDelete(selected, () => remove.mutate(selected))}>
            Delete…
          </Button>
        </SheetFooter>
      )}
    </>
  );
}

export function openWorkspaces(account: Account, machineId: string): void {
  openSheet({ title: "Session workspaces", size: 560, children: () => <WorkspacesContent account={account} machineId={machineId} /> });
}
