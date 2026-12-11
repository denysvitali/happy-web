import { Popover, Slider, Text } from "@mantine/core";
import { useState } from "react";
import { DEFAULT_MODEL, effortInSelection, effortLabel, type ModelChoice } from "@/lib/sync/models";
import type { SessionSwitch } from "./hooks";
import classes from "./session.module.css";
import styles from "./selection.module.css";

const AUTO: ModelChoice = { value: "", label: "Auto" };

function currentLabel(sw: SessionSwitch) {
  return sw.effort ? (sw.efforts.find((s) => s.value === sw.effort)?.label ?? effortLabel(sw.effort)) : AUTO.label;
}

/** Shared between the model list and the direct effort shortcut. */
export function EffortControl({ sw }: { sw: SessionSwitch }) {
  const steps = effortInSelection(sw.kind) ? [AUTO, ...sw.efforts] : sw.efforts;
  const index = steps.findIndex((s) => s.value === (sw.effort ?? ""));
  const none = sw.efforts.length === 0;
  return (
    <>
      <div className={classes.effortHead}>
        {none && !sw.effort ? "Reasoning" : <span>{currentLabel(sw)}</span>} effort
      </div>
      {none ? (
        <Text size="xs" c="dimmed">
          {sw.model === DEFAULT_MODEL
            ? "Default picks its own effort. Choose a model to set one."
            : sw.effort
              ? "Set in the model id. Pick the model again to change it."
              : "This model has no effort setting."}
        </Text>
      ) : (
        <Slider
          vars={() => ({ root: { "--slider-size": "28px", "--slider-thumb-size": "24px" } })}
          color="#00a5ea"
          classNames={{
            root: classes.effortSlider,
            track: classes.effortTrack,
            trackContainer: classes.effortContainer,
            bar: classes.effortBar,
            mark: classes.effortDot,
            thumb: classes.effortThumb,
          }}
          min={0}
          max={Math.max(steps.length - 1, 1)}
          step={1}
          value={Math.max(index, 0)}
          onChange={(v) => sw.setEffort(steps[v]!.value)}
          label={null}
          disabled={steps.length < 2}
          marks={steps.map((_, value) => ({ value }))}
          thumbLabel="Reasoning effort"
          thumbValueText={(v) => steps[v]?.label ?? ""}
        />
      )}
    </>
  );
}

export function EffortPicker({ sw }: { sw: SessionSwitch }) {
  const [opened, setOpened] = useState(false);
  const available = sw.efforts.length > 0 || (effortInSelection(sw.kind) && sw.catalog.groups.some((g) => g.efforts.length > 0));
  if (!available && !sw.effort) return null;
  const label = currentLabel(sw);

  return (
    <Popover opened={opened} onChange={setOpened} position="top" width="min(352px, calc(100vw - 16px))" withinPortal trapFocus>
      <Popover.Target>
        <button
          type="button"
          className={`${classes.chip} ${styles.effort}`}
          data-open={opened || undefined}
          data-pending={sw.effortPending || !!sw.droppedEffort || undefined}
          onClick={() => setOpened((o) => !o)}
          aria-label={`Reasoning effort: ${label}`}
          title={sw.effortPending ? "Switches with your next message" : "Reasoning effort"}
        >
          <span>{!sw.efforts.length && !sw.effort ? "Effort" : label}</span>
        </button>
      </Popover.Target>
      <Popover.Dropdown className={classes.effortPanel}>
        <EffortControl sw={sw} />
      </Popover.Dropdown>
    </Popover>
  );
}
