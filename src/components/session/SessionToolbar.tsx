import type { ReactNode } from "react";
import { useId, useMemo, useState } from "react";
import { Ellipsis } from "lucide-react";
import { effortLabel } from "@/lib/sync/models";
import { useAccountSettings, useStore } from "@/app/hooks";
import type { SessionItem } from "@/lib/sync/account";
import type { ChatStore } from "@/lib/sync/chatStore";
import { contextWindowFor, findProfile, sessionProfileId } from "@/lib/sync/profiles";
import { canSwitchProvider } from "@/lib/sync/spawn";
import { ContextMeter } from "./ContextMeter";
import { DaybreakPicker } from "./DaybreakPicker";
import { EffortPicker } from "./EffortPicker";
import { useUsageLimits, type SessionSwitch } from "./hooks";
import { ModelPicker } from "./ModelPicker";
import { PermissionPicker } from "./PermissionPicker";
import { ProviderPicker } from "./ProviderPicker";
import { ResetNotice, UsageMeter } from "./UsageMeter";
import classes from "./session.module.css";
import styles from "./selection.module.css";

function Context({ session, store, model }: { session: SessionItem; store: ChatStore; model: string }) {
  const ctx = useStore(store.context);
  const reported = useStore(store.windows);
  const profiles = useAccountSettings().data?.profiles;
  const profile = findProfile(profiles ?? [], sessionProfileId(session.meta));
  const hints = useMemo(() => ({ reported, profile: profile ? contextWindowFor(profile, model) : undefined }), [reported, profile, model]);
  return ctx ? <ContextMeter usage={ctx} model={model} hints={hints} /> : null;
}

function Model({ sw, store }: { sw: SessionSwitch; store: ChatStore }) {
  return <ModelPicker sw={sw} running={useStore(store.context)?.model} />;
}

function PendingSelection({ sw }: { sw: SessionSwitch }) {
  if (!sw.pendingLabel && !sw.unconfirmed) return null;
  return (
    <div className={styles.change}>
      <span role="status">
        {sw.pendingLabel ? `Next message · ${sw.pendingLabel}` : `Awaiting confirmation · ${sw.unconfirmed}`}
        {sw.droppedEffort && <span className={styles.reason}>{effortLabel(sw.droppedEffort)} unavailable</span>}
      </span>
      {sw.pendingLabel ? (
        <button className={styles.action} type="button" onClick={sw.undoPick}>Undo</button>
      ) : (
        <button className={styles.action} type="button" onClick={sw.dismissSent}>Dismiss</button>
      )}
    </div>
  );
}

/** Compact toolbars reveal secondary controls on demand. */
export function SessionToolbar({ session, sw, store, children }: { session: SessionItem; sw: SessionSwitch; store: ChatStore | null; children?: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const secondaryId = useId();
  const usage = useUsageLimits(session);
  const provider = canSwitchProvider(session);
  const cyber = sw.kind === "codex" && session.meta.codexCyberAccess;
  return (
    <div className={styles.controls}>
      <ResetNotice usage={usage} />
      <PendingSelection sw={sw} />
      <div className={`${classes.toolbar} ${styles.row}`}>
        <PermissionPicker sw={sw} />
        <div className={styles.selection}>
          {store ? <Model sw={sw} store={store} /> : <ModelPicker sw={sw} />}
          <EffortPicker sw={sw} />
        </div>
        {(provider || cyber) && (
          <>
            <button
              type="button"
              className={`${classes.chip} ${styles.more}`}
              aria-label="More session controls"
              aria-controls={secondaryId}
              aria-expanded={expanded}
              data-open={expanded || undefined}
              data-pending={sw.cyberProgram || undefined}
              onClick={() => setExpanded((open) => !open)}
            >
              <Ellipsis size={16} />
            </button>
            <div id={secondaryId} className={styles.secondary} data-expanded={expanded}>
              {provider && <ProviderPicker session={session} sw={sw} />}
              {cyber && <DaybreakPicker status={cyber} sw={sw} />}
            </div>
          </>
        )}
        <span className={`${classes.spacer} ${styles.spacer}`} />
        <div className={styles.plan}>{children}</div>
        {store && sw.kind !== "opencode" && <Context session={session} store={store} model={sw.activeModel} />}
        <UsageMeter usage={usage} />
      </div>
    </div>
  );
}
