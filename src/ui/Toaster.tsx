import { Notifications } from "@mantine/notifications";

/** Where toasts appear; a file of its own so that it can load after the first render. */
export default function Toaster() {
  return <Notifications position="top-center" autoClose={4000} containerWidth={400} />;
}
