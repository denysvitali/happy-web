// Which provider profiles this machine's agents may start child sessions on
// (src/lib/sync/sharedProviders.ts). Off by default: a switch copies the
// profile, keys included, to the machine's daemon.
import { Button, Switch } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccountSettingsOf } from "@/app/hooks";
import type { Account, MachineItem } from "@/lib/sync/account";
import { needsDeviceKey, profileEndpoint, type ProviderProfile } from "@/lib/sync/profiles";
import { providerCopy, sharedProvidersKey, type ProviderCopy } from "@/lib/sync/sharedProviders";
import { FormRow, FormSection } from "@/ui/FormSection";
import { failed } from "./ProfileEditor";
import classes from "./settings.module.css";

interface Row {
  id: string;
  name: string;
  copy: ProviderCopy | null;
  profile?: ProviderProfile;
}

const modelsOf = (c: ProviderCopy) => new Set(Object.values(c.agents).flatMap((a) => a.models.map((m) => m.id)));

function hint({ profile, copy }: Row, shared: boolean, stale: boolean): string {
  if (!profile) return "Deleted from your profiles";
  if (!copy) return "No agent can run on it";
  if (shared && stale) return "Changed since it was shared";
  if (needsDeviceKey(profile)) return "Its API key is only on your phone";
  const n = modelsOf(copy).size;
  return [profileEndpoint(profile) ?? "Account login", `${n} model${n === 1 ? "" : "s"}`].join(" · ");
}

export function SharedProviders({ account, machine, online }: { account: Account; machine: MachineItem; online: boolean }) {
  const qc = useQueryClient();
  const key = sharedProvidersKey(machine.id);
  const shared = useQuery({ queryKey: key, queryFn: () => account.sharedProviders(machine.id), enabled: online, retry: false });
  const mine = useAccountSettingsOf(account).data?.profiles;
  const rows = useQuery({
    queryKey: ["provider-copies", mine],
    queryFn: () => Promise.all((mine ?? []).map(async (p): Promise<Row> => ({ id: p.id, name: p.name, profile: p, copy: await providerCopy(p) }))),
    enabled: !!mine && !!shared.data?.supported,
    gcTime: 0,
  });
  const set = useMutation({
    mutationFn: ({ row, on }: { row: Row; on: boolean }) => (on && row.copy ? account.shareProvider(machine.id, row.copy) : account.unshareProvider(machine.id, row.id)),
    onSuccess: (r) => qc.setQueryData(key, r),
    onError: failed("Couldn't change what agents can use"),
  });
  if (!online || !shared.data?.supported || !rows.data) return null;
  const held = new Map(shared.data.providers.map((p) => [p.id, p]));
  const orphans = shared.data.providers.filter((p) => !rows.data.some((r) => r.id === p.id)).map((p): Row => ({ id: p.id, name: p.name, copy: null }));
  const all = [...rows.data, ...orphans];
  if (all.length === 0) return null;
  return (
    <FormSection
      title="Providers for agents"
      footer="Sessions here can start child sessions on these, with the models each profile lists. Switching one on stores its keys on this machine, and the sessions that run on it can read them."
    >
      {all.map((row) => {
        const copy = held.get(row.id);
        const stale = !!copy && !!row.copy && copy.revision !== row.copy.revision;
        const id = `share-${machine.id}-${row.id}`;
        return (
          <FormRow key={row.id} label={row.name} labelFor={id} hint={hint(row, !!copy, stale)} trailing>
            <span className={classes.actions}>
              {stale && (
                <Button size="compact-sm" variant="light" aria-label={`Update ${row.name}`} disabled={set.isPending} onClick={() => set.mutate({ row, on: true })}>
                  Update
                </Button>
              )}
              <Switch id={id} checked={!!copy} disabled={set.isPending || (!copy && !row.copy)} onChange={(e) => set.mutate({ row, on: e.currentTarget.checked })} />
            </span>
          </FormRow>
        );
      })}
    </FormSection>
  );
}
