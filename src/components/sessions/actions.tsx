// Session actions shared by the sidebar rows, the overview and (later) the
// chat header: optimistic patches on the sessions cache, server call, revert
// and notify on failure.
import { Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { openModal } from "@/ui/modal";
import { notifications } from "@mantine/notifications";
import { useRouter } from "@tanstack/react-router";
import { useMemo } from "react";
import { useAccount } from "@/app/auth";
import type { Account, SessionItem } from "@/lib/sync/account";
import { sessionTitle } from "@/lib/sync/decode";
import { fleetState, startedBy } from "@/lib/sync/fleet";
import { isLiveSession as isLive, type SessionView } from "@/lib/sync/sessionList";
import { showUndo } from "@/ui/undoToast";
import { continuesOnLimitReset } from "@/lib/sync/limitResume";
import { isUnsupported } from "@/lib/sync/machineUpdates";
import { startupResume } from "@/lib/sync/startupResume";
import { RenameForm } from "./RenameForm";

function fail(title: string, e: unknown): void {
  notifications.show({ color: "red", title, message: e instanceof Error ? e.message : String(e) });
}

/** Apply `apply` now; on failure `revert` the same fields and notify (unless `errTitle` is null). Resolves to success. */
async function optimistic(account: Account, id: string, apply: (s: SessionItem) => SessionItem, revert: (s: SessionItem) => SessionItem, call: () => Promise<unknown>, errTitle: string | null): Promise<boolean> {
  await account.editSession(id, apply);
  try {
    await call();
    return true;
  } catch (e) {
    account.patchSession(id, revert);
    if (errTitle !== null) fail(errTitle, e);
    return false;
  }
}

const plural = (n: number) => `${n} session${n === 1 ? "" : "s"}`;

/** Undo unarchives; a stopped process stays stopped until the next message. */
const NO_RESTART = "Undo only unarchives.";

/** Deleting a parent leaves what it started. */
const staying = (n: number) => (n === 0 ? "" : ` ${n} child session${n === 1 ? " stays" : "s stay"}.`);

/** Runs `one` over every session at once; one notice for all the failures. */
async function each(list: SessionItem[], one: (s: SessionItem) => Promise<boolean>, errVerb: string): Promise<void> {
  const ok = await Promise.all(list.map(one));
  const failed = ok.filter((x) => !x).length;
  if (failed > 0) notifications.show({ color: "red", message: `Couldn't ${errVerb} ${failed === list.length ? plural(failed) : `${failed} of ${plural(list.length)}`}` });
}

export interface SessionActions {
  rename(s: SessionItem): void;
  /** "Continue after restart" opt-in (startupResume.ts); needs the session's machine. */
  startupResume(s: SessionItem): void;
  /** "Continue when the usage limit resets" opt-in (limitResume.ts); needs the session's machine. */
  limitResume(s: SessionItem): void;
  stop(s: SessionItem): void;
  archive(s: SessionItem): void;
  /** Swipe-to-archive: no confirm (the gesture is deliberate), Undo in the toast instead. */
  swipeArchive(s: SessionItem): void;
  unarchive(s: SessionItem): void;
  remove(s: SessionItem): void;
  copyId(s: SessionItem): void;
  copyPath(s: SessionItem): void;
  // Bulk (multi-selection); each skips the sessions it doesn't apply to.
  stopMany(list: SessionItem[], done?: () => void): void;
  /** No confirm: Undo in the toast, like a swipe. */
  archiveMany(list: SessionItem[]): void;
  /** With closed fleets in it: asks first if hidden or listed members are running or waiting. */
  archiveFleet(list: SessionView[], done?: () => void): void;
  unarchiveMany(list: SessionItem[]): void;
  removeMany(list: SessionItem[], done?: () => void): void;
}

function copy(text: string, what: string): void {
  void navigator.clipboard.writeText(text).then(
    () => notifications.show({ message: `${what} copied`, autoClose: 1500 }),
    (e: unknown) => fail(`Couldn't copy ${what.toLowerCase()}`, e),
  );
}

function createActions(account: Account, isViewing: (id: string) => boolean, goHome: () => void): SessionActions {
  const doArchive = (s: SessionItem, errTitle: string | null = "Couldn't archive session") =>
    optimistic(
      account,
      s.id,
      (x) => ({ ...x, archived: true, active: false }),
      (x) => ({ ...x, archived: s.archived, active: s.active }),
      () => account.archive(s),
      errTitle,
    );
  const doUnarchive = (s: SessionItem, errTitle: string | null = "Couldn't unarchive session") =>
    optimistic(account, s.id, (x) => ({ ...x, archived: false }), (x) => ({ ...x, archived: true }), () => account.unarchive(s), errTitle);
  // One stop per session at a time. A stop can take a while (the daemon
  // waits until the Pod is gone); a repeated Stop joins the running one
  // instead of racing it into a confusing second result.
  const stopping = new Map<string, Promise<{ message: string }>>();
  const doStop = (s: SessionItem) => {
    const running = stopping.get(s.id);
    if (running) return running;
    const p = account.stopSession(s.meta.machineId!, s.id).finally(() => stopping.delete(s.id));
    stopping.set(s.id, p);
    return p;
  };
  const doDelete = async (s: SessionItem, errTitle: string | null = "Couldn't delete session"): Promise<boolean> => {
    if (isViewing(s.id)) goHome();
    const putBack = await account.unlistSession(s.id);
    try {
      await account.deleteSession(s);
      return true;
    } catch (e) {
      putBack();
      if (errTitle !== null) fail(errTitle, e);
      return false;
    }
  };

  const childrenOf = (list: SessionItem[]) => startedBy(new Set(list.map((s) => s.id)), account.knownSessions());

  const actions: SessionActions = {
    rename(s) {
      const id = `rename-${s.id}`;
      const initial = sessionTitle(s.meta, s.id);
      openModal({
        modalId: id,
        title: "Rename session",
        children: (
          <RenameForm
            initial={initial}
            onCancel={() => modals.close(id)}
            onSubmit={(name) => {
              modals.close(id);
              const prevMeta = s.meta;
              void optimistic(
                account,
                s.id,
                (x) => ({ ...x, meta: { ...x.meta, name, summary: { text: name, updatedAt: Date.now() } } }),
                (x) => ({ ...x, meta: prevMeta }),
                () => account.rename(s.id, name),
                "Couldn't rename session",
              );
            }}
          />
        ),
      });
    },

    startupResume(s) {
      const machineId = s.meta.machineId;
      if (!machineId) return;
      const id = `startup-resume-${s.id}`;
      void import("./StartupResumeForm").then(({ StartupResumeForm }) =>
        openModal({
          modalId: id,
          title: "Continue after restart",
          children: (
            <StartupResumeForm
              initial={startupResume(s.meta)}
              onCancel={() => modals.close(id)}
              onSubmit={({ enabled, message }) => {
                modals.close(id);
                void account.setStartupResume(machineId, s.id, enabled, message).then(
                  () => notifications.show({ message: enabled ? "Will continue after restart" : "Won't continue after restart", autoClose: 2000 }),
                  (e: unknown) => fail("Couldn't change restart behaviour", e),
                );
              }}
            />
          ),
        }),
      );
    },

    limitResume(s) {
      const machineId = s.meta.machineId;
      if (!machineId) return;
      const id = `limit-resume-${s.id}`;
      void import("./LimitResumeForm").then(({ LimitResumeForm }) =>
        openModal({
          modalId: id,
          title: "Continue when the usage limit resets",
          children: (
            <LimitResumeForm
              initial={continuesOnLimitReset(s.meta)}
              onCancel={() => modals.close(id)}
              onSubmit={(enabled) => {
                modals.close(id);
                void account.setLimitResume(machineId, s.id, enabled).then(
                  () => notifications.show({ message: enabled ? "Will continue when the limit resets" : "Won't continue when the limit resets", autoClose: 2000 }),
                  (e: unknown) => fail("Couldn't change limit behaviour", isUnsupported(e) ? "The machine is offline, or its Happy daemon is too old for this." : e),
                );
              }}
            />
          ),
        }),
      );
    },

    stop(s) {
      const machineId = s.meta.machineId;
      if (!machineId) return;
      if (stopping.has(s.id)) {
        notifications.show({ message: "Already stopping this session…", autoClose: 2000 });
        return;
      }
      modals.openConfirmModal({
        title: "Stop this session?",
        children: <Text size="sm">The agent process is stopped. The conversation is kept; send a message later to continue it.</Text>,
        labels: { confirm: "Stop", cancel: "Cancel" },
        confirmProps: { color: "red" },
        onConfirm: () => {
          const id = notifications.show({ loading: true, autoClose: false, withCloseButton: false, message: "Stopping session…" });
          void doStop(s).then(
            (res) => notifications.update({ id, loading: false, autoClose: 2000, withCloseButton: true, message: res.message || "Session stopped" }),
            (e: unknown) =>
              notifications.update({ id, loading: false, autoClose: false, withCloseButton: true, color: "red", title: "Couldn't stop session", message: e instanceof Error ? e.message : String(e) }),
          );
        },
      });
    },

    archive(s) {
      if (!isLive(s)) return void doArchive(s);
      modals.openConfirmModal({
        title: "Stop and archive?",
        children: <Text size="sm">The session's process is stopped first, then the session is archived.</Text>,
        labels: { confirm: "Stop and archive", cancel: "Cancel" },
        confirmProps: { color: "red" },
        onConfirm: () => void doArchive(s),
      });
    },

    swipeArchive(s) {
      // Undo waits for the archive to land, so the two calls can't race. The
      // stopped process stays stopped until the next message.
      const archived = doArchive(s);
      showUndo(isLive(s) ? `Stopped and archived. ${NO_RESTART}` : "Archived", () => void archived.then(() => actions.unarchive(s)));
    },

    unarchive(s) {
      void doUnarchive(s);
    },

    remove(s) {
      modals.openConfirmModal({
        title: "Delete this session?",
        children: (
          <Text size="sm">
            <b>{sessionTitle(s.meta, s.id)}</b> and all its messages are permanently deleted. This cannot be undone.{staying(childrenOf([s]))}
          </Text>
        ),
        labels: { confirm: "Delete", cancel: "Cancel" },
        confirmProps: { color: "red" },
        onConfirm: () => void doDelete(s),
      });
    },

    copyId: (s) => copy(s.id, "Session ID"),
    copyPath: (s) => copy(s.meta.path ?? "", "Path"),

    stopMany(all, done) {
      const list = all.filter((s) => isLive(s) && s.meta.machineId);
      if (list.length === 0) return;
      modals.openConfirmModal({
        title: `Stop ${plural(list.length)}?`,
        children: <Text size="sm">Their agent processes are stopped. The conversations are kept; send a message later to continue one.</Text>,
        labels: { confirm: "Stop", cancel: "Cancel" },
        confirmProps: { color: "red" },
        onConfirm: () => {
          done?.();
          void each(list, (s) => doStop(s).then(() => true, () => false), "stop").then(() => notifications.show({ message: `Stopped ${plural(list.length)}`, autoClose: 2000 }));
        },
      });
    },

    archiveMany(all) {
      const list = all.filter((s) => !s.archived);
      if (list.length === 0) return;
      const archived = each(list, (s) => doArchive(s, null), "archive");
      const stopped = list.filter(isLive).length;
      showUndo(stopped ? `Stopped ${stopped} and archived ${plural(list.length)}. ${NO_RESTART}` : `Archived ${plural(list.length)}`, () => void archived.then(() => each(list, (s) => doUnarchive(s, null), "unarchive")));
    },

    archiveFleet(all, done) {
      const list = all.filter((v) => !v.item.archived);
      const go = () => {
        done?.();
        actions.archiveMany(list.map((v) => v.item));
      };
      const busy = list.filter((v) => ["working", "needs"].includes(fleetState(v))).length;
      if (busy === 0) return go();
      modals.openConfirmModal({
        title: `Stop and archive ${plural(list.length)}?`,
        children: <Text size="sm">{busy} of them {busy === 1 ? "is" : "are"} still running or waiting for you. Running processes are stopped first.</Text>,
        labels: { confirm: "Stop and archive", cancel: "Cancel" },
        confirmProps: { color: "red" },
        onConfirm: go,
      });
    },

    unarchiveMany(all) {
      void each(all.filter((s) => s.archived), (s) => doUnarchive(s, null), "unarchive");
    },

    removeMany(list, done) {
      if (list.length === 0) return;
      modals.openConfirmModal({
        title: `Delete ${plural(list.length)}?`,
        children: <Text size="sm">They and all their messages are permanently deleted. This cannot be undone.{staying(childrenOf(list))}</Text>,
        labels: { confirm: "Delete", cancel: "Cancel" },
        confirmProps: { color: "red" },
        onConfirm: () => {
          done?.();
          void each(list, (s) => doDelete(s, null), "delete");
        },
      });
    },
  };
  return actions;
}

export function useSessionActions(): SessionActions {
  const account = useAccount();
  const router = useRouter();
  return useMemo(
    () =>
      createActions(
        account,
        (id) => router.state.location.pathname === `/s/${encodeURIComponent(id)}` || router.state.location.pathname === `/s/${id}`,
        () => void router.navigate({ to: "/" }),
      ),
    [account, router],
  );
}
