// Private-input card (lib/sync/secretInput.ts): the exact command the agent
// wants to run and a box per value. Values live in this component's state
// until sent. Without a session (demo, tests) the card is inert.
import { Button, PasswordInput, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { KeyRound } from "lucide-react";
import { use, useState } from "react";
import { useAccount } from "@/app/auth";
import type { Account } from "@/lib/sync/account";
import type { Block } from "@/lib/sync/chat";
import { secretRequestOf, type SecretRequest } from "@/lib/sync/secretInput";
import { AgentSession } from "./tools/agent-session";
import { Glyph } from "./tools/tool-card";
import classes from "./chat.module.css";

type Respond = (secrets: Record<string, string> | null) => Promise<void>;

export function SecretCard({ b }: { b: Extract<Block, { type: "permission" }> }) {
  const sessionId = use(AgentSession);
  const request = secretRequestOf(b.input);
  return (
    <div className={classes.tool} data-attention data-bkey={b.key}>
      <div className={classes.permHead}>
        <Glyph icon={KeyRound} kind="attention" />
        <span className={classes.toolTitle}>Private input needed</span>
      </div>
      {sessionId ? <LiveForm sessionId={sessionId} id={b.id} request={request} /> : <SecretForm request={request} />}
    </div>
  );
}

function LiveForm({ sessionId, id, request }: { sessionId: string; id: string; request: SecretRequest | undefined }) {
  const account = useAccount();
  return <SecretForm request={request} respond={(secrets) => respond(account, sessionId, id, secrets)} />;
}

async function respond(account: Account, sessionId: string, id: string, secrets: Record<string, string> | null): Promise<void> {
  const { nudged } = await account.answerSecretRequest(sessionId, id, secrets);
  if (!nudged) notifications.show({ color: "orange", message: "The command is running, but the agent wasn't told. Send it any message to continue." });
}

function SecretForm({ request, respond }: { request: SecretRequest | undefined; respond?: Respond }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"run" | "decline" | null>(null);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const answer = async (key: "run" | "decline") => {
    if (!respond || busy || sent) return;
    setBusy(key);
    setError("");
    try {
      await respond(key === "run" ? values : null);
      setValues({});
      setSent(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "failed");
    } finally {
      setBusy(null);
    }
  };
  const locked = !!busy || sent;
  const complete = !!request && request.fields.every((f) => values[f.name]);
  return (
    <form
      className={classes.secretBody}
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (complete) void answer("run");
      }}
    >
      {request ? (
        <>
          {request.reason && <p>The agent says: “{request.reason}”</p>}
          <pre className={classes.secretCommand} aria-label="Command to run" tabIndex={0}>
            {request.command}
          </pre>
          {request.cwd && <span className={classes.signInNote}>Runs in {request.cwd}</span>}
          {request.fields.map((f) => {
            const props = {
              label: f.label,
              value: values[f.name] ?? "",
              onChange: (e: { currentTarget: { value: string } }) => {
                const { value } = e.currentTarget;
                setValues((v) => ({ ...v, [f.name]: value }));
              },
              autoComplete: "off",
              autoCapitalize: "none",
              spellCheck: false,
              disabled: locked,
              className: classes.secretField,
            };
            return f.visible ? <TextInput key={f.name} {...props} /> : <PasswordInput key={f.name} {...props} />;
          })}
          <span className={classes.signInNote}>
            What you type goes to this command, not into the chat, and is hidden from its output. The command itself can still read and save it, and the agent may have written it, so only run what you trust.
          </span>
        </>
      ) : (
        <p>This version of Happy can't show the request. Reload the page, or decline it.</p>
      )}
      <div className={classes.permActions}>
        <Button size="xs" variant="subtle" color="gray" loading={busy === "decline"} disabled={locked} onClick={() => void answer("decline")}>
          Decline
        </Button>
        {request && (
          <Button size="xs" type="submit" loading={busy === "run"} disabled={locked || !complete}>
            Run command
          </Button>
        )}
      </div>
      {error && (
        <span className={classes.permError} role="alert">
          {error}
        </span>
      )}
    </form>
  );
}
