// Workflow progress carries previews. Read the agent's own Claude JSONL
// through the session RPC, keeping the byte cursor with the cached rows.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { z } from "zod/mini";
import { useAccount } from "@/app/auth";
import { addMessages, buildView, emptyChat, type ChatMessage, type ChatState, type ToolBlock } from "@/lib/sync/chat";
import { normalizeRecord } from "@/lib/sync/normalize";

const pageSchema = z.object({
  ok: z.literal(true),
  entries: z.array(z.record(z.string(), z.unknown())),
  nextOffset: z.int().check(z.nonnegative()),
  hasMore: z.boolean(),
});

interface Transcript {
  state: ChatState;
  offset: number;
  finished: boolean;
}

export function useWorkflowTranscript(sessionId: string, ref: ToolBlock["transcript"], running: boolean) {
  const account = useAccount();
  const client = useQueryClient();
  const queryKey = ["workflow-transcript", sessionId, ref?.runId, ref?.agentId];
  const query = useQuery<Transcript>({
    queryKey,
    enabled: !!ref,
    structuralSharing: false,
    retry: 1,
    // Always do one final read when the progress stream reports completion.
    refetchInterval: ({ state }) => running ? 3000 : state.status === "success" && !state.data?.finished ? 250 : false,
    queryFn: async ({ signal }): Promise<Transcript> => {
      const previous = client.getQueryData<Transcript>(queryKey);
      let state = previous?.state ?? emptyChat;
      let offset = previous?.offset ?? 0;
      for (;;) {
        signal.throwIfAborted();
        const page = pageSchema.parse(await account.rpcJson(sessionId, "transcript-read", { ...ref, offset }));
        if (page.nextOffset < offset || (page.nextOffset === offset && (page.hasMore || page.entries.length))) {
          throw new Error("Transcript cursor did not advance");
        }
        const rows: ChatMessage[] = [];
        for (const [index, entry] of page.entries.entries()) {
          if (entry.type !== "assistant" && entry.type !== "user") continue;
          // This file already scopes the thread, regardless of parent ids.
          const data = { type: entry.type, message: entry.message };
          const norm = normalizeRecord({ role: "agent", content: { type: "output", data } });
          const id = typeof entry.uuid === "string" ? entry.uuid : `${offset}:${index}`;
          const createdAt = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : 0;
          rows.push({ id, seq: state.maxSeq + index + 1, createdAt: createdAt || 0, norm });
        }
        state = addMessages(state, rows);
        offset = page.nextOffset;
        if (!page.hasMore) return { state, offset, finished: !running };
      }
    },
  });
  const state = query.data?.state;
  const blocks = useMemo(() => state && buildView(state, {}, !running, "agent").blocks, [state, running]);
  return { blocks, loading: query.isLoading, error: query.isError, retry: query.refetch };
}
