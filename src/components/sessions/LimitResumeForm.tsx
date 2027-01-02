import { Button, Group, Stack, Switch, Text } from "@mantine/core";
import { useState } from "react";

interface Props {
  initial: boolean;
  onSubmit: (enabled: boolean) => void;
  onCancel: () => void;
}

/** "Continue when the usage limit resets": on/off; the daemon words the message. */
export function LimitResumeForm({ initial, onSubmit, onCancel }: Props) {
  const [enabled, setEnabled] = useState(initial);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(enabled);
      }}
    >
      <Stack gap="md">
        <Text size="sm" c="dimmed">
          When a usage limit stops this session, it is told to continue once the limit resets. This uses your quota while you're away, and also covers the sessions this one starts.
        </Text>
        <Switch label="Continue when the usage limit resets" checked={enabled} onChange={(e) => setEnabled(e.currentTarget.checked)} data-autofocus />
        <Group justify="flex-end" gap="xs">
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={enabled === initial}>
            Save
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
