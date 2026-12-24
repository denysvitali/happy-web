import { Menu, type MenuProps } from "@mantine/core";
import { useUncontrolled } from "@mantine/hooks";
import { cloneElement, useEffect, useRef, useState, type HTMLAttributes, type ReactElement, type ReactNode, type RefAttributes } from "react";

interface Props extends Omit<MenuProps, "children" | "opened" | "defaultOpened" | "onChange"> {
  /** The button that opens the menu; must take a ref and button props. */
  target: ReactElement<HTMLAttributes<HTMLElement> & RefAttributes<HTMLElement>>;
  opened?: boolean | undefined;
  onChange?: ((opened: boolean) => void) | undefined;
  /** The target is a plain button for now, without a menu. */
  disabled?: boolean;
  /** The dropdown's content; rendered only while the menu is open. */
  children: ReactNode;
}

/**
 * A Mantine Menu that is only its trigger until it is first opened. A closed
 * Menu still mounts a popover, a portal, a transition and floating-ui, which
 * together cost more than the list row they sit in, so menus that repeat per
 * row use this.
 */
export function OnDemandMenu({ target, opened, onChange, disabled = false, children, ...menu }: Props) {
  const [open, setOpen] = useUncontrolled({ value: opened, defaultValue: false, onChange });
  const [clicked, setClicked] = useState(false);
  const [mounted, setMounted] = useState(open);
  if (disabled && (mounted || clicked)) {
    setMounted(false);
    setClicked(false);
  }
  if (disabled) return target;
  if (open && !mounted) setMounted(true);
  if (!mounted)
    return cloneElement(target, {
      "aria-haspopup": "menu",
      "aria-expanded": false,
      onClick: (e) => {
        target.props.onClick?.(e);
        setClicked(true);
        setOpen(true);
      },
    });
  return (
    <MountedMenu {...menu} open={open} setOpen={setOpen} target={target} takeFocus={clicked}>
      {children}
    </MountedMenu>
  );
}

function MountedMenu({ open, setOpen, target, takeFocus, children, ...menu }: Omit<Props, "opened" | "onChange"> & { open: boolean; setOpen: (open: boolean) => void; takeFocus: boolean }) {
  // Mounts closed and opens right after, so the first opening animates and
  // moves focus like any later one.
  const [ready, setReady] = useState(false);
  const button = useRef<HTMLElement>(null);
  useEffect(() => {
    // This button replaced the one that was clicked: take its focus over, so
    // closing the menu returns it here.
    if (takeFocus) button.current?.focus({ preventScroll: true });
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, [takeFocus]);
  return (
    <Menu {...menu} opened={open && ready} onChange={setOpen}>
      <Menu.Target>{cloneElement(target, { ref: button })}</Menu.Target>
      <Menu.Dropdown>{children}</Menu.Dropdown>
    </Menu>
  );
}
