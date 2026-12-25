// Shows the account's recovery key (lib/auth/recovery.ts), after a tap, and
// checks with the server that it really opens this account.
import { Button } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { Eye } from "lucide-react";
import { useState } from "react";
import type { Account } from "@/lib/sync/account";
import { Callout } from "@/ui/Callout";
import { CopyButton } from "@/ui/CopyButton";
import { FormRow, FormSection } from "@/ui/FormSection";
import { openSheet, SheetBody } from "@/ui/Sheet";
import classes from "./link.module.css";

function Check({ account }: { account: Account }) {
  const q = useQuery({ queryKey: ["recovery-check"], queryFn: ({ signal }) => account.recoveryKeyWorks(signal), retry: false, staleTime: 0, gcTime: 0 });
  if (q.isPending) return <Callout title="Checking the key…">Asking the server whether it opens this account.</Callout>;
  if (q.isError)
    return (
      <Callout tone="warning" title="Couldn't check the key" action={<Button size="xs" variant="default" onClick={() => void q.refetch()}>Try again</Button>}>
        The server didn&apos;t answer, so don&apos;t rely on it yet.
      </Callout>
    );
  return q.data ? (
    <Callout tone="success" title="This key works">
      The server just confirmed that it opens your account.
    </Callout>
  ) : (
    <Callout tone="danger" title="This key doesn't open your account">
      Keep another device linked: it is your only way back in.
    </Callout>
  );
}

function Recovery({ account }: { account: Account }) {
  const [shown, setShown] = useState(false);
  const key = shown ? account.recoveryKey() : "";
  return (
    <SheetBody>
      <div className={classes.stack}>
        <FormSection footer="The only way back into your account when no device is linked any more. Keep it in a password manager: anyone who has it can read and control every session, and it can't be changed.">
          <FormRow layout="bare">
            {shown ? (
              <div className={classes.key}>
                <code className={classes.code} data-testid="recovery-key">
                  {key}
                </code>
                <CopyButton value={key} label="Copy recovery key" />
              </div>
            ) : (
              <Button variant="subtle" fullWidth size="md" leftSection={<Eye size={16} />} onClick={() => setShown(true)}>
                Show recovery key
              </Button>
            )}
          </FormRow>
        </FormSection>
        {shown && <Check account={account} />}
      </div>
    </SheetBody>
  );
}

export function openRecovery(account: Account): void {
  openSheet({ title: "Recovery key", size: 480, children: () => <Recovery account={account} /> });
}
