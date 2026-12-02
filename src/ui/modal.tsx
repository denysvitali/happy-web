import { modals, type ModalSettings } from "@mantine/modals";
import { Fragment } from "react";

let opened = 0;

/**
 * `modals.open` with fresh state. ModalsProvider renders every modal in one
 * <Modal> and keeps the last one as `current` after closing, so reopening
 * during the exit transition would reuse the old children and their state
 * (a form showing its stale draft). A new key per open prevents that.
 */
export function openModal(settings: ModalSettings): string {
  // eslint-disable-next-line no-restricted-properties -- the one sanctioned call
  return modals.open({ ...settings, children: <Fragment key={++opened}>{settings.children}</Fragment> });
}
