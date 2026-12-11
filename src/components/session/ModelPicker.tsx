import { Combobox, Loader, Text, useCombobox } from "@mantine/core";
import { Check, ChevronDown, PencilLine, Sparkles } from "lucide-react";
import { useAccount } from "@/app/auth";
import { useAccountSettings } from "@/app/hooks";
import { chipLabel, DEFAULT_MODEL, effortInSelection, findGroup, splitSelection, withEffort } from "@/lib/sync/models";
import { allowsCustomModel, openCustomModel } from "./CustomModel";
import type { SessionSwitch } from "./hooks";
import classes from "./session.module.css";

const CUSTOM = "\u0000custom";

/** Model picker; effort has its own chip (`EffortPicker`). The pick rides on
 * the next user message. `running`: the model that answered last
 * (`chipLabel`). */
export function ModelPicker({ sw, running }: { sw: SessionSwitch; running?: string | undefined }) {
  const combobox = useCombobox({ onDropdownClose: () => combobox.resetSelectedOption() });
  const account = useAccount();
  const settings = useAccountSettings();
  const { catalog } = sw;
  const custom = allowsCustomModel(sw.kind);
  const listed = (m: string) => !!findGroup(catalog, m) || !!findGroup(catalog, splitSelection(sw.kind, m).base);
  const allRecent = custom ? (settings.data?.customModelModes ?? []) : [];
  // Recent typed-in ids the catalog does not offer anyway, plus the current
  // pick when it is one of those (so it shows checked).
  const current = sw.effort && effortInSelection(sw.kind) ? withEffort(sw.model, sw.effort, sw.kind) : sw.model;
  const recent = [...new Set([...(custom && sw.model !== DEFAULT_MODEL && !listed(current) ? [current] : []), ...allRecent.filter((m) => !listed(m))])].slice(0, 5);
  const label = chipLabel(catalog, sw.model, sw.pending ? undefined : running);
  // "Default" cannot be restored through message meta once another model is
  // active (the agent keeps its model); only a respawn resets it.
  const defaultLocked = sw.activeModel !== DEFAULT_MODEL;

  if (catalog.groups.length === 0 && !sw.catalogLoading && !custom) {
    if (sw.model === DEFAULT_MODEL) return null;
    return (
      <span className={classes.chip} style={{ cursor: "default" }} title="This agent does not advertise a model list">
        <Sparkles size={14} className={classes.chipIcon} />
        <span className={classes.chipLabel}>{label}</span>
      </span>
    );
  }

  return (
    <Combobox
      store={combobox}
      withinPortal
      position="top-start"
      width={300}
      shadow="md"
      radius="md"
      onOptionSubmit={(v) => {
        combobox.closeDropdown();
        if (v === CUSTOM) openCustomModel({ account, kind: sw.kind, recent: allRecent, onPick: sw.setModel });
        else sw.setModel(v);
      }}
    >
      <Combobox.Target targetType="button">
        <button
          type="button"
          className={classes.chip}
          data-open={combobox.dropdownOpened || undefined}
          data-pending={sw.pending || undefined}
          onClick={() => combobox.toggleDropdown()}
          aria-label={`Model: ${label}`}
          title={sw.pending ? "Switches with your next message" : undefined}
        >
          <Sparkles size={14} className={classes.chipIcon} />
          <span className={classes.chipLabel}>{label}</span>
          <ChevronDown size={12} className={classes.chevron} />
        </button>
      </Combobox.Target>
      <Combobox.Dropdown p={0}>
        <Combobox.Options className={classes.options} aria-label="Models">
          {sw.pending && <div className={classes.optionsNote}>Switches with your next message</div>}
          {sw.catalogLoading && catalog.groups.length === 0 && (
            <Combobox.Empty>
              <Loader size="xs" />
            </Combobox.Empty>
          )}
          {catalog.groups.map((g) => {
            const isDefault = g.id === DEFAULT_MODEL;
            const disabled = isDefault && defaultLocked;
            const active = sw.model === g.id;
            const hint = disabled ? "Restart the session to go back to the default" : g.description;
            return (
              <Combobox.Option key={g.id} value={g.id} disabled={disabled} active={active}>
                <div className={classes.option}>
                  {active ? <Check size={14} className={classes.check} /> : <span className={classes.checkSlot} />}
                  <div className={classes.optionText}>
                    <span className={classes.optionLabel}>{g.label}</span>
                    {hint && <span className={classes.optionHint}>{hint}</span>}
                  </div>
                </div>
              </Combobox.Option>
            );
          })}
          {recent.length > 0 && (
            <Text size="xs" c="dimmed" fw={600} px="sm" pt="xs">
              Custom
            </Text>
          )}
          {recent.map((m) => (
            <Combobox.Option key={m} value={m} active={current === m}>
              <div className={classes.option}>
                {current === m ? <Check size={14} className={classes.check} /> : <span className={classes.checkSlot} />}
                <span className={`${classes.optionLabel} ${classes.modelInput}`}>{m}</span>
              </div>
            </Combobox.Option>
          ))}
          {custom && (
            <Combobox.Option value={CUSTOM} className={classes.footerOption}>
              <div className={classes.option}>
                <PencilLine size={14} className={classes.checkSlot} />
                <span className={classes.optionLabel}>Custom model…</span>
              </div>
            </Combobox.Option>
          )}
          {catalog.notice && (
            <Text size="xs" c="dimmed" px="sm" py={6}>
              {catalog.notice}
            </Text>
          )}
        </Combobox.Options>
      </Combobox.Dropdown>
    </Combobox>
  );
}
