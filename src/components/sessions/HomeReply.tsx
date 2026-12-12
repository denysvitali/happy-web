import { Textarea, UnstyledButton } from "@mantine/core";
import { SendHorizontal } from "lucide-react";
import { IconButton } from "@/ui/IconButton";
import { useHomeReply, type ReplyProps } from "./useHomeReply";
import classes from "./homeReply.module.css";

export function HomeReply(props: ReplyProps) {
  const reply = useHomeReply(props);
  if (!reply) return null;
  const { message, draft, edit, submit, busy } = reply;
  return (
    <div className={classes.reply}>
      {!!message?.options.length && !draft && (
        <div className={classes.options} role="group" aria-label="Suggested replies">
          {message.options.map((option, index) => (
            <UnstyledButton key={index} className={classes.option} onClick={() => edit(option)}>
              {option}
            </UnstyledButton>
          ))}
        </div>
      )}
      <div className={classes.compose}>
        <Textarea
          className={classes.input}
          aria-label="Quick reply"
          placeholder="Write a reply…"
          autosize
          maxRows={5}
          value={draft}
          readOnly={busy}
          onChange={(e) => edit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <IconButton label="Send reply" variant="filled" size="lg" icon={<SendHorizontal size={17} />} disabled={busy || !draft.trim()} onClick={submit} />
      </div>
    </div>
  );
}
