import { Button, Code, CopyButton } from "@mantine/core";
import { useNavigate } from "@tanstack/react-router";
import { Check, Copy, Laptop, Plus, Rocket } from "lucide-react";
import { useMemo } from "react";
import { useAccount } from "@/app/auth";
import { useMachines, useNow } from "@/app/hooks";
import { openLinkDevice } from "@/components/account/open";
import { openSpawnModal } from "@/components/shell/spawn";
import { isMachineOnline } from "@/lib/sync/sessionList";
import { EmptyState } from "@/ui/EmptyState";

/** Shared by the desktop overview and the phone session list. */
export function FirstSession() {
  const account = useAccount();
  const navigate = useNavigate();
  const now = useNow();
  const machines = useMachines();
  const online = useMemo(() => machines.data?.filter((m) => isMachineOnline(m, now)) ?? [], [machines.data, now]);
  if (!machines.data) return (
    <EmptyState
      title="No sessions yet"
      message={machines.isError ? "Couldn't load your machines." : "Checking your machines…"}
      action={machines.isError && <Button variant="light" onClick={() => void machines.refetch()}>Retry</Button>}
    />
  );
  if (online.length) return (
    <EmptyState
      title="No sessions yet"
      icon={<Rocket />}
      message="Start an agent on one of your computers to follow its work here."
      action={
        <Button radius="xl" leftSection={<Plus size={16} />} onClick={() => openSpawnModal(account, online, (sessionId) => void navigate({ to: "/s/$sessionId", params: { sessionId } }))}>
          Start your first session
        </Button>
      }
    />
  );
  const linked = machines.data.length > 0;
  return (
    <EmptyState
      title="No sessions yet"
      icon={<Laptop />}
      message={linked
        ? <>Run <Code>happy daemon start</Code> on a linked machine to bring it online.</>
        : "Link your computer to run an agent and follow its progress here."}
      action={linked ? (
        <CopyButton value="happy daemon start">
          {({ copied, copy }) => (
            <Button variant="light" onClick={copy} leftSection={copied ? <Check size={15} /> : <Copy size={15} />}>
              {copied ? "Copied" : "Copy command"}
            </Button>
          )}
        </CopyButton>
      ) : <Button radius="xl" onClick={() => openLinkDevice(account)}>Link a machine</Button>}
    />
  );
}
