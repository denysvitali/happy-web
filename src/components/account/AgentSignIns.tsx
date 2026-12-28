// Agent sign-ins for a machine (src/lib/sync/agentAuth.ts): the daemon runs
// each CLI's own login; this opens its link and relays the code. Claude and
// Antigravity show a code to paste back; Codex shows a device code to enter
// on OpenAI's page, Perplexity one to compare, and both finish by themselves.
// A row is hidden where the daemon cannot sign that agent in (old daemons, agy
// and Perplexity off Kubernetes, Claude on macOS).
import { Anchor, Button, Group, Loader, Stack, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { openModal } from "@/ui/modal";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Account, MachineItem } from "@/lib/sync/account";
import { AUTH_AGENT_ORDER, AUTH_AGENTS, authStatusLine, isFlowOver, type AgentAuthFlow, type AgentAuthState, type AuthAgent } from "@/lib/sync/agentAuth";
import { isUnsupported } from "@/lib/sync/machineUpdates";
import { Callout } from "@/ui/Callout";
import { CopyButton } from "@/ui/CopyButton";
import { FormSection } from "@/ui/FormSection";
import { ListRow } from "@/ui/List";
import classes from "./AgentSignIns.module.css";

const POLL_MS = 2000;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const statusKey = (agent: AuthAgent, machineId: string) => ["agent-auth", agent, machineId] as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sends the code, then follows an exchange that outlasts the call
 * ("completing") until it settles, within the daemon's 90 s Submit bound. */
async function completeSignIn(account: Account, agent: AuthAgent, machineId: string, flowId: string, code: string): Promise<AgentAuthState> {
  let s = await account.agentAuthComplete(agent, machineId, flowId, code);
  for (let i = 0; i < 60 && !isFlowOver(s); i++) {
    await sleep(POLL_MS);
    s = await account.agentAuthStatus(agent, machineId, flowId);
  }
  return s;
}

const failure = (s: AgentAuthState) =>
  s.error || (s.status === "not_found" || s.status === "expired" ? "This sign-in expired; start again." : "Sign-in did not finish; start again.");

interface DialogProps {
  account: Account;
  agent: AuthAgent;
  machineId: string;
  close: () => void;
}

function SignInDialog({ account, agent, machineId, close }: DialogProps) {
  const qc = useQueryClient();
  const spec = AUTH_AGENTS[agent];
  const [flow, setFlow] = useState<AgentAuthFlow>();
  const [error, setError] = useState<string>();
  // For the unmount cleanup only: the flow to cancel unless it finished.
  const pending = useRef<string | undefined>(undefined);

  const done = () => {
    pending.current = undefined;
    void qc.invalidateQueries({ queryKey: statusKey(agent, machineId) });
    void qc.invalidateQueries({ queryKey: ["usage-limits", agent, machineId] });
    if (agent === "codex") void qc.invalidateQueries({ queryKey: ["codex-models", machineId] });
    notifications.show({ color: "green", title: `Signed in to ${spec.label}`, message: `${spec.label} sessions on this machine use this login.` });
    close();
  };
  const fail = (message: string) => {
    setError(message);
    setFlow(undefined);
  };

  const begin = useMutation({
    mutationFn: () => account.agentAuthBegin(agent, machineId),
    onMutate: () => {
      setError(undefined);
      setFlow(undefined);
    },
    onSuccess: (f) => {
      pending.current = f.flowId;
      setFlow(f);
    },
    onError: (e) => setError(errText(e)),
  });

  // A fresh flow per open; an unfinished one is cancelled on close.
  const { mutate: start } = begin;
  useEffect(() => {
    start();
    return () => {
      if (pending.current) void account.agentAuthCancel(agent, machineId, pending.current).catch(() => {});
    };
  }, [account, agent, machineId, start]);

  if (begin.isPending) {
    return (
      <Group gap="sm">
        <Loader size={16} />
        <Text size="sm">Starting {spec.label} on the machine…</Text>
      </Group>
    );
  }
  if (!flow) {
    return (
      <Stack gap="md">
        <Callout tone="danger" title="Not signed in">
          {error ?? "The sign-in did not start."}
        </Callout>
        <Group justify="flex-end" gap="xs">
          <Button variant="default" onClick={close}>
            Close
          </Button>
          <Button onClick={() => start()}>Start again</Button>
        </Group>
      </Stack>
    );
  }
  const props = { account, agent, machineId, flow, close, done, fail };
  return spec.flow === "code" ? <PasteCodeStep {...props} /> : <DeviceCodeStep {...props} />;
}

interface StepProps extends DialogProps {
  flow: AgentAuthFlow;
  done: () => void;
  fail: (message: string) => void;
}

function PasteCodeStep({ account, agent, machineId, flow, close, done, fail }: StepProps) {
  const spec = AUTH_AGENTS[agent];
  const [code, setCode] = useState("");
  const complete = useMutation({
    mutationFn: () => completeSignIn(account, agent, machineId, flow.flowId, code.trim()),
    onSuccess: (s) => (s.status === "authenticated" ? done() : fail(failure(s))),
    onError: (e) => fail(errText(e)),
  });
  const busy = complete.isPending;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (code.trim() && !busy) complete.mutate();
      }}
    >
      <Stack gap="md">
        <Text size="sm">1. Open {spec.site}'s sign-in and allow access.</Text>
        <Button component="a" href={flow.url} target="_blank" rel="noopener noreferrer" variant="light">
          Open {spec.site} sign-in
        </Button>
        <TextInput
          label={`2. Paste the code ${spec.site} shows`}
          value={code}
          onChange={(e) => setCode(e.currentTarget.value)}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
        <Group justify="flex-end" gap="xs">
          <Button variant="default" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" loading={busy} disabled={!code.trim()}>
            Sign in
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/** Codex: the user types the code on OpenAI's page. Perplexity: they compare it
 * with the one its page shows. The daemon's flow ends by itself. */
function DeviceCodeStep({ account, agent, machineId, flow, close, done, fail }: StepProps) {
  const spec = AUTH_AGENTS[agent];
  const compare = spec.flow === "approve";
  const status = useQuery({
    queryKey: ["agent-auth-flow", agent, machineId, flow.flowId],
    queryFn: () => account.agentAuthStatus(agent, machineId, flow.flowId),
    refetchInterval: (q) => (q.state.data && isFlowOver(q.state.data) ? false : POLL_MS),
    gcTime: 0,
  });
  const s = status.data;
  // done/fail are fresh each render; settle once.
  const settled = useRef(false);
  useEffect(() => {
    if (!s || !isFlowOver(s) || settled.current) return;
    settled.current = true;
    if (s.status === "authenticated") done();
    else fail(failure(s));
  }, [s, done, fail]);
  return (
    <Stack gap="md">
      <Text size="sm">1. Open {spec.site}'s sign-in page.</Text>
      <Button component="a" href={flow.url} target="_blank" rel="noopener noreferrer" variant="light">
        Open {spec.site} sign-in
      </Button>
      <Text size="sm">{compare ? "2. Approve only if it shows this code:" : "2. Enter this code there:"}</Text>
      <Group gap="xs" justify="center">
        <span className={classes.code} aria-label="Sign-in code">
          {flow.userCode}
        </span>
        {!compare && <CopyButton value={flow.userCode ?? ""} label="Copy code" />}
      </Group>
      {agent === "perplexity" && <PerplexityConsent />}
      <Group gap="sm" justify="center">
        <Loader size={14} />
        <Text size="sm" c="dimmed">
          Waiting for you to finish on {spec.site}…
        </Text>
      </Group>
      <Group justify="flex-end">
        <Button variant="default" onClick={close}>
          Cancel
        </Button>
      </Group>
    </Stack>
  );
}

/** What the CLI prints with its link, which the app stands in for. */
function PerplexityConsent() {
  return (
    <Text size="xs" c="dimmed">
      Approving lets Perplexity run commands and read files in your Perplexity sessions here, and accepts its{" "}
      <Anchor inherit href="https://www.perplexity.ai/hub/legal/terms-of-service" target="_blank" rel="noopener noreferrer">
        terms
      </Anchor>{" "}
      and{" "}
      <Anchor inherit href="https://www.perplexity.ai/hub/legal/privacy-notice" target="_blank" rel="noopener noreferrer">
        privacy notice
      </Anchor>
      . Prompts use your account's Computer credits.
    </Text>
  );
}

export function openSignIn(account: Account, agent: AuthAgent, machineId: string) {
  const modalId = `${agent}-sign-in-${machineId}`;
  openModal({
    modalId,
    title: `Sign in to ${AUTH_AGENTS[agent].label}`,
    children: <SignInDialog account={account} agent={agent} machineId={machineId} close={() => modals.close(modalId)} />,
  });
}

function useAuthStatus(account: Account, agent: AuthAgent, machineId: string, online: boolean) {
  return useQuery({
    queryKey: statusKey(agent, machineId),
    queryFn: () => account.agentAuthStatus(agent, machineId),
    enabled: online,
    staleTime: 30_000,
    retry: (n, e) => !isUnsupported(e) && n < 1,
  });
}

function SignInRow({ account, agent, machineId, q }: { account: Account; agent: AuthAgent; machineId: string; q: ReturnType<typeof useAuthStatus> }) {
  const line = q.data ? authStatusLine(agent, q.data) : q.isError ? "Couldn't check the sign-in" : "Checking…";
  if (line === null) return null;
  return (
    <ListRow
      title={AUTH_AGENTS[agent].label}
      subtitle={line}
      dimmed={!q.data}
      trailing={
        q.data && q.data.status !== "unavailable" ? (
          <Button size="compact-sm" variant="light" aria-label={`Sign in to ${AUTH_AGENTS[agent].label}`} onClick={() => openSignIn(account, agent, machineId)}>
            {q.data.authenticated ? "Sign in again" : "Sign in"}
          </Button>
        ) : undefined
      }
    />
  );
}

/** The machine's agent logins; hidden when none of them can be signed in here. */
export function AgentSignIns({ account, machine, online }: { account: Account; machine: MachineItem; online: boolean }) {
  const queries = {
    claude: useAuthStatus(account, "claude", machine.id, online),
    codex: useAuthStatus(account, "codex", machine.id, online),
    agy: useAuthStatus(account, "agy", machine.id, online),
    perplexity: useAuthStatus(account, "perplexity", machine.id, online),
  };
  if (!online) return null;
  const shown = AUTH_AGENT_ORDER.filter((a) => {
    const q = queries[a];
    return !(q.isError && isUnsupported(q.error)) && q.data?.status !== "unsupported";
  });
  if (shown.length === 0) return null;
  return (
    <FormSection title="Sign-ins">
      {shown.map((a) => (
        <SignInRow key={a} account={account} agent={a} machineId={machine.id} q={queries[a]} />
      ))}
    </FormSection>
  );
}
