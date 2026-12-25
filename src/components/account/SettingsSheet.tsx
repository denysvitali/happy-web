import { SegmentedControl, Button, useMantineColorScheme } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { Gauge, KeyRound, Keyboard, LayoutGrid, Link2, Server } from "lucide-react";
import { useState } from "react";
import { useAccountSettingsOf, useNow } from "@/app/hooks";
import { useLink } from "@/components/shell/connection";
import { getServerUrl } from "@/lib/config";
import {
  machinesKey,
  type Account,
  type MachineItem,
} from "@/lib/sync/account";
import { daemonVersion, machineName } from "@/lib/sync/decode";
import { formatAgo, isMachineOnline } from "@/lib/sync/sessionList";
import { FormRow, FormSection } from "@/ui/FormSection";
import { ListRow, ListSkeleton } from "@/ui/List";
import { openSheet, SheetBody } from "@/ui/Sheet";
import { PresenceDot } from "@/ui/Status";
import { openMachine } from "./MachineSheet";
import { openLinkDevice, openProviders, openRecovery, openUsage } from "./open";
import classes from "./settings.module.css";

/** The sheet renders under ModalsProvider, outside the auth context: everything it needs comes in here. */
export interface SettingsContext {
  account: Account;
  /** Called after the sheet closed. */
  onDemo: () => void;
  onShortcuts: () => void;
  onForget: () => void;
}

const CONN = {
  online: "Connected",
  connecting: "Connecting…",
  offline: "Offline, reconnecting",
} as const;

/** Short build id: a commit hash is shortened; a dev/timestamp build is shown as is. */
function buildLabel(build: string, mode: string): string {
  const id = /^[0-9a-f]{40}$/.test(build) ? build.slice(0, 7) : build;
  return mode === "production" ? id : `${id} (${mode})`;
}

function Machines({ account, close }: { account: Account; close: () => void }) {
  const now = useNow();
  const q = useQuery<MachineItem[]>({
    queryKey: machinesKey,
    queryFn: ({ signal }) => account.fetchMachines(signal),
    staleTime: 60_000,
  });
  const [showOffline, setShowOffline] = useState(false);
  const list = q.data ?? [];
  const online = list.filter((m) => isMachineOnline(m, now));
  const offline = list.filter((m) => !isMachineOnline(m, now)).sort((a, b) => b.activeAt - a.activeAt);
  // With nothing online, hiding the rest would leave the section empty.
  const unfolded = showOffline || online.length === 0;
  const row = (m: MachineItem, up: boolean) => {
    const name = machineName(m.meta, m.id);
    const facts = [
      !up && m.activeAt > 0 && `Seen ${formatAgo(m.activeAt, now)}`,
      m.meta.host && !name.includes(m.meta.host) && m.meta.host,
      m.meta.spawnBackends?.includes("kubernetes") && "Kubernetes",
      daemonVersion(m.meta.happyCliVersion),
    ];
    return (
      <ListRow
        key={m.id}
        title={name}
        subtitle={facts.filter(Boolean).join(" · ")}
        dimmed={!up}
        trailing={<PresenceDot online={up} label={up ? "online" : "offline"} />}
        chevron
        onClick={() => {
          close();
          openMachine(account, m.id);
        }}
      />
    );
  };
  return (
    <FormSection title="Machines">
        {q.isPending && <ListSkeleton rows={2} />}
        {q.isError && <ListRow title="Couldn't load machines" />}
        {online.map((m) => row(m, true))}
        {offline.length > 0 && online.length > 0 && (
          <ListRow title={`${offline.length} offline`} dimmed expanded={unfolded} onClick={() => setShowOffline((v) => !v)} />
        )}
        {unfolded && offline.map((m) => row(m, false))}
        <ListRow
          title="Link a device…"
          subtitle="Approve a terminal or another browser"
          leading={<Link2 size={16} />}
          chevron
          onClick={() => {
            close();
            openLinkDevice(account);
          }}
        />
    </FormSection>
  );
}

function Providers({ account, close }: { account: Account; close: () => void }) {
  const q = useAccountSettingsOf(account);
  const n = q.data?.profiles.length;
  return (
    <FormSection title="Agents">
      <ListRow
        title="Providers"
        subtitle={q.isError ? "Couldn't load your profiles" : n ? `${n} profile${n === 1 ? "" : "s"} of your own` : "Built-ins, and your own gateways and keys"}
        leading={<Server size={16} />}
        chevron
        onClick={() => {
          close();
          openProviders(account);
        }}
      />
      <ListRow
        title="Usage"
        subtitle="Plan limits and token usage"
        leading={<Gauge size={16} />}
        chevron
        onClick={() => {
          close();
          openUsage(account);
        }}
      />
    </FormSection>
  );
}

function SettingsContent({
  ctx,
  close,
}: {
  ctx: SettingsContext;
  close: () => void;
}) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const conn = useLink(ctx.account);
  const server = getServerUrl();
  const then = (fn: () => void) => () => {
    close();
    fn();
  };
  return (
    <SheetBody>
      <Machines account={ctx.account} close={close} />

      <Providers account={ctx.account} close={close} />

      <FormSection title="Appearance">
        <FormRow layout="bare">
          <div className={classes.segment}>
            <SegmentedControl
              fullWidth
              aria-label="Appearance"
              value={colorScheme}
              onChange={(v) => setColorScheme(v as "light" | "dark" | "auto")}
              data={[
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
                { value: "auto", label: "Auto" },
              ]}
            />
          </div>
        </FormRow>
      </FormSection>

      <FormSection title="Account">
        <ListRow
          title="Recovery key"
          subtitle="Your way back in when no device is linked"
          leading={<KeyRound size={16} />}
          chevron
          onClick={then(() => openRecovery(ctx.account))}
        />
      </FormSection>

      <FormSection title="More">
          <ListRow
            title="Keyboard shortcuts"
            leading={<Keyboard size={16} />}
            chevron
            onClick={then(ctx.onShortcuts)}
          />
          <ListRow
            title="Components demo"
            leading={<LayoutGrid size={16} />}
            chevron
            onClick={then(ctx.onDemo)}
          />
      </FormSection>

      <FormSection title="About">
        <FormRow label="Server" hint={<span data-testid="settings-server">{server ? server.replace(/^https:\/\//, "") : "Not set"}</span>} trailing>
          <span className={classes.value}>
            <PresenceDot online={conn === "online"} label={CONN[conn]} /> {CONN[conn]}
          </span>
        </FormRow>
        <FormRow label="Build" trailing>
          <span className={classes.value}>
            {buildLabel(__HAPPY_BUILD__, import.meta.env.MODE)}
          </span>
        </FormRow>
      </FormSection>

      <FormSection footer="Deletes the stored account secret and token from this browser. Without another linked device, only your recovery key gets you back in.">
        <FormRow layout="bare">
          <Button
            className={classes.danger}
            color="red"
            variant="subtle"
            fullWidth
            onClick={then(ctx.onForget)}
          >
            Forget this device…
          </Button>
        </FormRow>
      </FormSection>
    </SheetBody>
  );
}

export function openSettings(ctx: SettingsContext): void {
  openSheet({
    title: "Settings",
    size: 480,
    children: (close) => <SettingsContent ctx={ctx} close={close} />,
  });
}
