import { Tooltip } from "@mantine/core";
import { cloneElement, useEffect, useState, type PointerEvent, type ReactElement } from "react";

/** A tooltip for an icon button that is only set up once the mouse is over it:
 * every message has a few of these, and most are never pointed at. */
export function Tip({ label, children }: { label: string; children: ReactElement<{ onPointerEnter?: (e: PointerEvent<HTMLElement>) => void; onPointerLeave?: () => void }> }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!target) return;
    const t = setTimeout(() => setOpened(true), 300);
    return () => clearTimeout(t);
  }, [target]);
  return (
    <>
      {cloneElement(children, {
        onPointerEnter: (e) => e.pointerType === "mouse" && setTarget(e.currentTarget),
        onPointerLeave: () => {
          setTarget(null);
          setOpened(false);
        },
      })}
      {target && <Tooltip target={target} label={label} opened={opened} />}
    </>
  );
}
