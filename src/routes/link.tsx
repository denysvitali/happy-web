import { Button, PasswordInput, TextInput, UnstyledButton } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { Check, RefreshCw, Server, WifiOff } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useAuth } from "@/app/auth";
import { BrandMark } from "@/components/brand";
import { QrCode } from "@/components/qr";
import { useBrowserOnline } from "@/components/shell/connection";
import { startLink, type LinkRequest } from "@/lib/auth/link";
import { parseRecoveryKey, restoreAccount } from "@/lib/auth/recovery";
import { defaultServerUrl, getServerUrl, isAllowedServerUrl, normalizeServerUrl, setServerUrl } from "@/lib/config";
import { Callout } from "@/ui/Callout";
import { CopyButton } from "@/ui/CopyButton";
import { Disclosure } from "@/ui/Disclosure";
import classes from "./link.module.css";

function ServerStep({ onDone }: { onDone: () => void }) {
  const current = getServerUrl();
  const [value, setValue] = useState(current || defaultServerUrl());
  const [error, setError] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!isAllowedServerUrl(value.trim())) {
      setError("Enter an https:// URL without credentials, query or fragment.");
      return;
    }
    const next = normalizeServerUrl(value);
    if (next === current) return onDone();
    setServerUrl(next);
    // Reload so the CSP narrows connect-src to the new origin.
    location.reload();
  };
  return (
    <form onSubmit={submit} className={classes.stack}>
      <TextInput
        label="Happy server URL"
        description="Saved in this browser. Only this origin will be reachable."
        type="url"
        inputMode="url"
        autoComplete="url"
        placeholder="https://happy.example.com"
        leftSection={<Server size={16} />}
        value={value}
        onChange={(e) => {
          setValue(e.currentTarget.value);
          setError("");
        }}
        error={error || undefined}
        data-autofocus
        autoFocus
      />
      <Button type="submit" size="md" fullWidth>
        Continue
      </Button>
    </form>
  );
}

const EXPIRED = /expired/i;

function LinkAttempt({ server, onRetry }: { server: string; onRetry: () => void }) {
  const { completeLink } = useAuth();
  const [req] = useState<LinkRequest>(() => startLink(server));
  const [error, setError] = useState("");
  const [approved, setApproved] = useState(false);
  const online = useBrowserOnline();

  useEffect(() => {
    const ctrl = new AbortController();
    req
      .wait(ctrl.signal)
      .then((res) => {
        setApproved(true);
        return completeLink(res);
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) {
          setApproved(false);
          setError(e instanceof Error ? e.message : "Linking failed");
        }
      });
    return () => ctrl.abort();
  }, [req, completeLink]);

  if (approved) {
    return (
      <div className={classes.stack}>
        <div className={classes.done} role="status">
          <span className={classes.doneMark} aria-hidden>
            <Check size={30} strokeWidth={2.5} />
          </span>
          <div className={classes.doneTitle}>Approved</div>
          <div className={classes.doneText}>Opening your sessions…</div>
        </div>
      </div>
    );
  }
  if (error) {
    const expired = EXPIRED.test(error);
    return (
      <div className={classes.stack}>
        <Callout tone={expired ? "info" : "danger"} title={expired ? "This code expired" : "Linking failed"}>
          {expired ? "Codes are only valid for a few minutes. Generate a new one to continue." : error}
        </Callout>
        <Button size="md" fullWidth variant={expired ? "filled" : "default"} leftSection={<RefreshCw size={16} />} onClick={onRetry}>
          {expired ? "Get a new code" : "Try again"}
        </Button>
      </div>
    );
  }
  return (
    <div className={classes.stack}>
      <ol className={classes.steps}>
        <li>
          In a browser that is already linked, open <strong>Settings → Link a device…</strong>
        </li>
        <li>Paste this link there and approve it.</li>
      </ol>
      <div className={classes.linkRow}>
        <code className={classes.link}>{req.qrUrl}</code>
        <CopyButton value={req.qrUrl} label="Copy link" />
      </div>
      <div className={classes.waiting} role="status" data-offline={!online || undefined}>
        {online ? (
          <>
            <span className={classes.dots} aria-hidden>
              <i />
              <i />
              <i />
            </span>
            Waiting for approval…
          </>
        ) : (
          <>
            <WifiOff size={14} aria-hidden />
            You&apos;re offline. We&apos;ll pick up when you&apos;re back.
          </>
        )}
      </div>
      <Disclosure header="Scan with the Happy app">
        <div className={classes.scan}>
          <div className={classes.qr}>
            <QrCode value={req.qrUrl} size={200} />
          </div>
          <p className={classes.help}>On your phone: Settings → Account → Link New Device.</p>
        </div>
      </Disclosure>
    </div>
  );
}

/** Signs in with the account's recovery key, when no linked device is at hand. */
function RecoveryForm({ server }: { server: string }) {
  const { completeLink } = useAuth();
  const [text, setText] = useState("");
  const [malformed, setMalformed] = useState(false);
  const restore = useMutation({ mutationFn: async (secret: Uint8Array) => completeLink(await restoreAccount(server, secret)) });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const secret = parseRecoveryKey(text);
    setMalformed(!secret);
    if (secret) restore.mutate(secret);
  };
  const error = malformed ? "That isn't a complete recovery key." : restore.isError ? (restore.error instanceof Error ? restore.error.message : "Signing in failed") : undefined;
  return (
    <form onSubmit={submit} className={classes.recovery}>
      <PasswordInput
        label="Recovery key"
        description="From Settings → Recovery key in a linked browser."
        placeholder="ABCDE-FGHIJ-…"
        autoComplete="current-password"
        autoCapitalize="characters"
        spellCheck={false}
        value={text}
        onChange={(e) => {
          setText(e.currentTarget.value);
          setMalformed(false);
          restore.reset();
        }}
        error={error}
      />
      <Button type="submit" fullWidth variant="default" disabled={!text.trim()} loading={restore.isPending}>
        Sign in
      </Button>
    </form>
  );
}

/** Two-step progress: where this browser's server is chosen, then the account link. */
function Progress({ step }: { step: 1 | 2 }) {
  return (
    <ol className={classes.progress} aria-label="Setup progress">
      <li data-state={step === 1 ? "current" : "done"} aria-current={step === 1 ? "step" : undefined}>
        <span className={classes.pip}>{step === 1 ? "1" : <Check size={11} strokeWidth={3} aria-hidden />}</span>
        Server
      </li>
      <li className={classes.bridge} aria-hidden />
      <li data-state={step === 2 ? "current" : "todo"} aria-current={step === 2 ? "step" : undefined}>
        <span className={classes.pip}>2</span>
        Link
      </li>
    </ol>
  );
}

export function LinkScreen({ note }: { note?: string | undefined }) {
  const server = getServerUrl();
  const [editing, setEditing] = useState(!server);
  const [attempt, setAttempt] = useState(0);
  const linking = !editing && !!server;
  return (
    <main className={classes.screen}>
      <div className={classes.column}>
        <header className={classes.hero}>
          <span className={classes.mark}>
            <BrandMark size={56} />
          </span>
          <h1 className={classes.title}>Welcome to Happy</h1>
          <p className={classes.subtitle}>Link this browser to your account to see and drive your sessions.</p>
        </header>
        <Progress step={linking ? 2 : 1} />
        {note && <Callout tone="warning">{note}</Callout>}
        <section className={classes.card}>
          {linking ? (
            <>
              <div className={classes.server}>
                <Server size={14} aria-hidden />
                <span className={classes.serverHost} title={server}>
                  {new URL(server).host}
                </span>
                <UnstyledButton className={classes.change} onClick={() => setEditing(true)}>
                  Change
                </UnstyledButton>
              </div>
              <LinkAttempt key={attempt} server={server} onRetry={() => setAttempt((a) => a + 1)} />
              <div className={classes.other}>
                <Disclosure header="Use your recovery key">
                  <RecoveryForm server={server} />
                </Disclosure>
              </div>
            </>
          ) : (
            <ServerStep onDone={() => setEditing(false)} />
          )}
        </section>
        <p className={classes.foot}>Your account key is stored only in this browser.</p>
      </div>
    </main>
  );
}
