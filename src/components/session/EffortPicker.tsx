import { Popover, Slider, Text } from "@mantine/core";
import { ChevronDown, Gauge } from "lucide-react";
import { useState } from "react";
import { DEFAULT_MODEL, effortInSelection, effortLabel, type ModelChoice } from "@/lib/sync/models";
import type { SessionSwitch } from "./hooks";
import classes from "./session.module.css";

const AUTO: ModelChoice = { value: "", label: "Auto" };

/** Reasoning effort as a slider over the steps the shown model takes. Claude
 * and Codex add "Auto" (the model's own default) and carry the effort in the
 * model selection; Prime Agent sends it separately and cannot clear it. Rides
 * on the next user message, like the model. */
export function EffortPicker({ sw }: { sw: SessionSwitch }) {
  const [opened, setOpened] = useState(false);
  const joined = effortInSelection(sw.kind);
  // Offer the chip wherever this agent has any effort control, so a model
  // without one can say so instead of the control vanishing.
  const any = sw.efforts.length > 0 || (joined && sw.catalog.groups.some((g) => g.efforts.length > 0));
  if (!any) return null;

  const steps = sw.efforts.length > 0 && joined ? [AUTO, ...sw.efforts] : sw.efforts;
  const index = steps.findIndex((s) => s.value === (sw.effort ?? ""));
  const current = index >= 0 ? steps[index]! : sw.effort ? { value: sw.effort, label: effortLabel(sw.effort) } : AUTO;
  const none = sw.efforts.length === 0;

  return (
    <Popover opened={opened} onChange={setOpened} position="top" width="min(352px, calc(100vw - 16px))" withinPortal trapFocus>
      <Popover.Target>
        <button
          type="button"
          className={classes.chip}
          data-open={opened || undefined}
          data-pending={sw.effortPending || undefined}
          onClick={() => setOpened((o) => !o)}
          aria-label={`Reasoning effort: ${current.label}`}
          title={sw.effortPending ? "Switches with your next message" : "Reasoning effort"}
        >
          <Gauge size={14} className={classes.chipIcon} />
          <span className={`${classes.chipLabel} ${classes.wideOnly}`}>{none && !sw.effort ? "Effort" : current.label}</span>
          <ChevronDown size={12} className={classes.chevron} />
        </button>
      </Popover.Target>
      <Popover.Dropdown className={classes.effortPanel}>
        <div className={classes.effortHead}>
          {none && !sw.effort ? "Reasoning" : <span>{current.label}</span>} effort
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
            vars={() => ({ root: { "--slider-size": "40px", "--slider-thumb-size": "34px" } })}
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
      </Popover.Dropdown>
    </Popover>
  );
}
