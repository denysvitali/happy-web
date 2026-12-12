import { Autocomplete, Select, UnstyledButton } from "@mantine/core";
import { Folder, FolderOpen, Laptop } from "lucide-react";
import { useId, useMemo } from "react";
import { useNow } from "@/app/hooks";
import type { MachineItem, SessionItem } from "@/lib/sync/account";
import { machineName, sessionTitle } from "@/lib/sync/decode";
import { abbreviateHome, resolveHome, sessionsInDirectory } from "@/lib/sync/spawn";
import { Callout } from "@/ui/Callout";
import { FormRow, FormSection } from "@/ui/FormSection";
import classes from "./new-session.module.css";
import { autofocus } from "@/ui/autofocus";

const within = { withinPortal: false } as const;

export function LocalFields(p: {
  sessions: SessionItem[];
  machines: MachineItem[];
  machine: MachineItem;
  onMachine: (id: string) => void;
  folders: string[];
  directory: string;
  onDirectory: (d: string) => void;
}) {
  const uid = useId();
  const now = useNow();
  const home = p.machine.meta.homeDir;
  const options = useMemo(() => p.folders.map((f) => abbreviateHome(f, home)), [p.folders, home]);
  const resolved = resolveHome(p.directory, home);
  const neighbors = useMemo(() => sessionsInDirectory(p.sessions, p.machine, resolved, now), [p.sessions, p.machine, resolved, now]);
  return (
    <FormSection title="Workspace">
      {p.machines.length > 1 && (
        <FormRow label="Computer" labelFor={`${uid}-machine`}>
          <Select
            id={`${uid}-machine`}
            leftSection={<Laptop size={16} />}
            data={p.machines.map((m) => ({ value: m.id, label: machineName(m.meta, m.id) }))}
            value={p.machine.id}
            onChange={(v) => v && p.onMachine(v)}
            allowDeselect={false}
            comboboxProps={within}
          />
        </FormRow>
      )}
      <FormRow label="Directory" labelFor={`${uid}-dir`}>
        <Autocomplete
          id={`${uid}-dir`}
          placeholder={home ? "~/src/project" : "/path/to/project"}
          leftSection={<FolderOpen size={16} />}
          data={options}
          limit={8}
          value={p.directory}
          onChange={p.onDirectory}
          description={resolved !== p.directory.trim() && resolved ? <span className={classes.mono}>{resolved}</span> : undefined}
          classNames={{ input: classes.monoInput }}
          required
          data-autofocus={autofocus()}
          openOnFocus={false}
          autoComplete="off"
          spellCheck={false}
          comboboxProps={within}
        />
        {options.length > 0 && (
          <div className={classes.chips} aria-label="Recent folders">
            {options.slice(0, 3).map((f) => (
              <UnstyledButton key={f} className={classes.chip} data-active={resolveHome(f, home) === resolved || undefined} onClick={() => p.onDirectory(f)} title={f}>
                <Folder size={12} strokeWidth={2} />
                <span>{f}</span>
              </UnstyledButton>
            ))}
          </div>
        )}
        {neighbors.length > 0 && (
          <div className={classes.neighbors}>
            <Callout title={`${neighbors.length} active ${neighbors.length === 1 ? "session uses" : "sessions use"} this directory`}>
              {neighbors.slice(0, 3).map((s) => (
                <div key={s.id}>{sessionTitle(s.meta, s.id)}{s.meta.gitBranch && ` · ${s.meta.gitBranch}`}</div>
              ))}
              {neighbors.length > 3 && `and ${neighbors.length - 3} more`}
            </Callout>
          </div>
        )}
      </FormRow>
    </FormSection>
  );
}
