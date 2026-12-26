import { z } from "zod/mini";
import type { SpanContext } from "../trace/tracer";
import { DEFAULT_HTTP_TIMEOUT_MS, HttpError, READ_RETRY_AFTER_MS, requestBytes, requestJson, type RequestOptions } from "./http";
import {
  accountSettingsResponse,
  activeSessionsResponse,
  kvEntryResponse,
  machinesResponse,
  messagesQueryResponse,
  messagesV3Response,
  sendMessagesV3Response,
  sessionResponse,
  sessionsV2Response,
  successResponse,
  updateAccountSettingsResponse,
  usageQueryResponse,
  type SessionRow,
  type UsageQueryResponse,
} from "./schemas";

/** Byte budget per message page (server `max_bytes`): a long chat arrives as
 * several small responses that each finish quickly on a slow link and render
 * as they land, instead of one multi-MB body. */
export const MESSAGE_PAGE_BYTES = 256 * 1024;

/** Pages per batched read: a slow link still shows the first ones early. */
const QUERY_BATCH = 25;
// The unread pass can otherwise pull 25 large histories together on startup.
// A single oversized row is always returned so the cursor advances.
const UNREAD_PAGE_BYTES = 48 * 1024;
const UNREAD_BATCH = 4;
/** How long a server without the /v3/query or blob routes is not asked again. */
const QUERY_RETRY_MS = 60 * 60_000;

/** One GET /v3 page: messages strictly after `afterSeq`. */
export interface MessageQuery {
  sessionId: string;
  afterSeq: number;
  limit: number;
}
/** By session id, the versions whose ciphertext the caller holds: the server
 * sends those fields as "" (`fillKnown` in lib/sync/listCache.ts puts them back). */
export type KnownVersions = Record<string, { metadataVersion?: number; agentStateVersion?: number }>;
export type MessagePage = z.output<typeof messagesV3Response>;

export interface UsageQueryParams {
  sessionId?: string;
  startTime?: number;
  endTime?: number;
  groupBy?: "hour" | "day";
}

/** Authenticated client for the server's compat (non-gateway) routes. */
export class ApiClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: NonNullable<RequestOptions["token"]>,
  ) {}

  /** Whether the server has answered a /v3/query route; background reads find out. */
  private queryKnown = false;
  private queryOffUntil = 0;
  private activeOffUntil = 0;
  private blobsOffUntil = 0;

  /** A read with its parameters in the body (POST /v3/query/…): browsers cache
   * a CORS preflight per URL, so a cursor in the URL would cost a round trip
   * each time. Null when the server lacks the route; callers then use the GET. */
  private async query<S extends z.ZodMiniType>(schema: S, name: "messages" | "sessions", body: unknown, opts: RequestOptions = {}): Promise<z.output<S> | null> {
    if (Date.now() < this.queryOffUntil) return null;
    try {
      const res = await this.get(schema, `/v3/query/${name}`, { ...opts, method: "POST", body, retries: 1 });
      this.queryKnown = true;
      return res;
    } catch (e) {
      if (!(e instanceof HttpError) || ![404, 405, 501].includes(e.status)) throw e;
      this.queryKnown = false;
      this.queryOffUntil = Date.now() + QUERY_RETRY_MS;
      return null;
    }
  }

  private async get<S extends z.ZodMiniType>(schema: S, path: string, opts: RequestOptions = {}): Promise<z.output<S>> {
    return schema.parse(await requestJson(this.baseUrl, path, { ...opts, token: this.token }));
  }

  /** Pages through the lite GET /v2/sessions: no lastMessage or agentState
   * (servers without `omit` send them anyway). `changedSince` (server ms)
   * returns only rows whose updatedAt is newer; it never reports deletions,
   * and new messages do not move updatedAt. */
  async listSessions(opts: { changedSince?: number | undefined; known?: KnownVersions; signal?: AbortSignal | undefined; traceParent?: SpanContext | undefined } = {}): Promise<SessionRow[]> {
    const out: SessionRow[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 40; page++) {
      const query = { limit: 200, cursor, changedSince: opts.changedSince, omit: "lastMessage,agentState" };
      const init = { signal: opts.signal, traceParent: opts.traceParent };
      const res = (await this.query(sessionsV2Response, "sessions", { ...query, known: opts.known }, init)) ?? (await this.get(sessionsV2Response, "/v2/sessions", { ...init, query }));
      out.push(...res.sessions);
      if (!res.hasNext || !res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return out;
  }

  /** Every session's cheap columns (id, seq, versions, flags, lastSeq), no
   * ciphertext: GET /v2/sessions?omit=metadata,…. Null when the server does
   * not know omit=metadata (it answers 400). One request on servers that page
   * these bare rows by thousands; others clamp the limit to 200. */
  async listSessionIds(signal?: AbortSignal, traceParent?: SpanContext): Promise<SessionRow[] | null> {
    const out: SessionRow[] = [];
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 40; page++) {
        const query = { limit: 5000, cursor, omit: "metadata,agentState,lastMessage" };
        const res = await this.get(sessionsV2Response, "/v2/sessions", { query, signal, traceParent, priority: "low" });
        out.push(...res.sessions);
        if (!res.hasNext || !res.nextCursor) return out;
        cursor = res.nextCursor;
      }
    } catch (e) {
      if (e instanceof HttpError && e.status === 400 && out.length === 0) return null;
      throw e;
    }
    return out;
  }

  /** Rows with agentState of the sessions alive in the last 15 minutes, less
   * what is `known`. Servers without the route send full rows. */
  async listActiveSessions(known: KnownVersions, signal?: AbortSignal, traceParent?: SpanContext): Promise<SessionRow[]> {
    if (Date.now() >= this.activeOffUntil) {
      try {
        const body = { limit: 200, omit: "lastMessage", known };
        return (await this.get(activeSessionsResponse, "/v3/query/sessions/active", { method: "POST", body, retries: 1, signal, traceParent })).sessions;
      } catch (e) {
        if (!(e instanceof HttpError) || ![404, 405, 501].includes(e.status)) throw e;
        this.activeOffUntil = Date.now() + QUERY_RETRY_MS;
      }
    }
    return (await this.get(activeSessionsResponse, "/v2/sessions/active", { query: { limit: 200 }, signal, traceParent })).sessions;
  }

  async getSession(id: string, signal?: AbortSignal, traceParent?: SpanContext): Promise<SessionRow> {
    return (await this.get(sessionResponse, `/v1/sessions/${encodeURIComponent(id)}`, { signal, traceParent })).session;
  }

  listMachines(signal?: AbortSignal, traceParent?: SpanContext) {
    return this.get(machinesResponse, "/v1/machines", { signal, traceParent, priority: "low" });
  }

  /** Unlists a machine (its sessions stay). A running daemon registers it again. */
  async deleteMachine(machineId: string): Promise<void> {
    await requestJson(this.baseUrl, `/v1/machines/${encodeURIComponent(machineId)}`, { method: "DELETE", token: this.token });
  }

  /** Answers a device's link request (POST /v1/auth/response or
   * /v1/auth/account/response, grpc-gateway). Lazy: keeps protobuf-es out of
   * the initial bundle. */
  async approveLink(kind: "terminal" | "account", publicKey: string, response: string): Promise<void> {
    const [{ callGateway }, { AuthService }] = await Promise.all([import("./gateway"), import("@/gen/auth_pb")]);
    const init = { publicKey, response };
    const opts = { token: this.token };
    const res =
      kind === "terminal"
        ? await callGateway(this.baseUrl, AuthService.method.approveTerminalAuth, init, opts)
        : await callGateway(this.baseUrl, AuthService.method.approveAccountAuth, init, opts);
    if (!res.success) throw new Error("The server did not accept the approval");
  }

  /** The encrypted account settings blob (provider profiles live here). */
  getAccountSettings(signal?: AbortSignal) {
    return this.get(accountSettingsResponse, "/v1/account/settings", { signal, priority: "low" });
  }

  /** Replaces the blob if it is still at `expectedVersion`. */
  updateAccountSettings(settings: string, expectedVersion: number) {
    return this.get(updateAccountSettingsResponse, "/v1/account/settings", { method: "POST", body: { settings, expectedVersion } });
  }

  /** Aggregated token and cost usage reports across sessions (POST /v1/usage/query). */
  queryUsage(params: UsageQueryParams = {}, signal?: AbortSignal): Promise<UsageQueryResponse> {
    return this.get(usageQueryResponse, "/v1/usage/query", { method: "POST", body: params, signal });
  }

  /** GET /v3 messages strictly after `afterSeq` (server caps limit at 500).
   * Pages are also cut at MESSAGE_PAGE_BYTES, so `hasMore` can be true with
   * fewer than `limit` rows: callers page on `hasMore`, never on the count. */
  getMessages(sessionId: string, afterSeq: number, limit = 200, signal?: AbortSignal, traceParent?: SpanContext, priority: RequestPriority = "auto"): Promise<MessagePage> {
    return this.messagePage({ sessionId, afterSeq, limit }, MESSAGE_PAGE_BYTES, { signal, traceParent, priority });
  }

  private async messagePage({ sessionId, afterSeq, limit }: MessageQuery, maxBytes: number, opts: RequestOptions): Promise<MessagePage> {
    const query = { sessionId, afterSeq: Math.max(0, afterSeq), limit, maxBytes };
    // An open chat waits for this: never make it find out about an old server.
    const res = this.queryKnown ? await this.query(messagesQueryResponse, "messages", { queries: [query] }, { ...opts, retryAfterMs: READ_RETRY_AFTER_MS }) : null;
    const page = res?.results[0];
    if (page?.status === 200) return page;
    // Not known to have the route, or a failed page: the GET retries it or says why.
    return this.get(messagesV3Response, `/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
      ...opts,
      query: { after_seq: query.afterSeq, limit, max_bytes: maxBytes },
      retryAfterMs: READ_RETRY_AFTER_MS,
    });
  }

  /** Many pages in few requests, for background passes: each goes to `onPage`
   * as its batch lands. Best effort: pages that fail are left out. */
  async readPages<Q extends MessageQuery>(queries: readonly Q[], onPage: (query: Q, page: MessagePage) => Promise<void>, purpose: "unread" | "preview" = "preview"): Promise<void> {
    const maxBytes = purpose === "unread" ? UNREAD_PAGE_BYTES : MESSAGE_PAGE_BYTES;
    const batchSize = purpose === "unread" ? UNREAD_BATCH : QUERY_BATCH;
    let todo = queries.map((q) => ({ ...q, afterSeq: Math.max(0, q.afterSeq) }));
    while (todo.length) {
      const batch = todo.slice(0, batchSize);
      const body = { queries: batch.map(({ sessionId, afterSeq, limit }) => ({ sessionId, afterSeq, limit, maxBytes })) };
      const res = await this.query(messagesQueryResponse, "messages", body, { priority: "low", retryAfterMs: READ_RETRY_AFTER_MS });
      if (!res) break;
      // The server skips what no longer fits its answer; the first always does.
      const skipped = batch.filter((_, i) => i > 0 && res.results[i]?.skipped);
      todo = [...skipped, ...todo.slice(batch.length)];
      for (const [i, q] of batch.entries()) {
        const page = res.results[i];
        if (page?.status === 200 && !page.skipped) await onPage(q, page);
      }
    }
    // Servers without the batch route: one GET per page, a few at a time.
    let next = 0;
    const worker = async () => {
      for (let q = todo[next++]; q; q = todo[next++]) {
        const page = await this.messagePage(q, maxBytes, { priority: "low" }).catch(() => null);
        if (page) await onPage(q, page);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  /** Idempotent per localId: retries return the already-committed row. */
  sendMessage(sessionId: string, content: string, localId: string, traceParent?: SpanContext) {
    return this.get(sendMessagesV3Response, `/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: { messages: [{ content, localId }] },
      priority: "high",
      traceParent,
    });
  }

  /** One image blob's ciphertext (lib/sync/blobs.ts). A fixed URL, so
   * browsers reuse one CORS preflight for all of them. */
  async getBlob(sessionId: string, id: string, signal?: AbortSignal): Promise<Uint8Array> {
    const blob = await requestBytes(this.baseUrl, "/v3/query/blob", { method: "POST", token: this.token, body: { sessionId, id }, signal, retries: 1 });
    return blob ?? new Uint8Array();
  }

  /** Stores an image blob under its hash; idempotent. Throws at once while the
   * server is known to lack the route. */
  async putBlob(sessionId: string, id: string, blob: Uint8Array): Promise<void> {
    if (Date.now() < this.blobsOffUntil) throw new Error("This server does not store images");
    try {
      await requestBytes(this.baseUrl, `/v3/sessions/${encodeURIComponent(sessionId)}/blobs/${id}`, {
        method: "PUT",
        token: this.token,
        body: blob,
        retries: 1,
        // No answer comes before the last byte is up: allow for ~200 kbit/s.
        timeoutMs: DEFAULT_HTTP_TIMEOUT_MS + blob.length / 25,
      });
    } catch (e) {
      if (e instanceof HttpError && [404, 405, 501].includes(e.status)) this.blobsOffUntil = Date.now() + QUERY_RETRY_MS;
      throw e;
    }
  }

  archiveSession(sessionId: string, archived: boolean) {
    return this.get(successResponse, `/v1/sessions/${encodeURIComponent(sessionId)}/archive`, {
      method: "POST",
      body: { archived },
    });
  }

  /** DELETE /v1/sessions/:id (gateway): removes the row and its messages. */
  async deleteSession(sessionId: string): Promise<void> {
    await requestJson(this.baseUrl, `/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", token: this.token });
  }

  /** Optimistic-concurrency metadata write; `version-mismatch` carries the current version. */
  updateSessionMetadata(sessionId: string, metadata: string, expectedVersion: number) {
    return this.get(metadataUpdateResponse, `/v1/sessions/${encodeURIComponent(sessionId)}/metadata`, {
      method: "POST",
      body: { metadata, expectedVersion },
    });
  }

  /** null means absent. undefined means the supplied version is still current. */
  async getKv(key: string, signal?: AbortSignal, knownVersion = -1): Promise<{ value: string; version: number } | null | undefined> {
    try {
      const result = await requestJson(this.baseUrl, `/v1/kv/${encodeURIComponent(key)}`, {
        token: this.token,
        signal,
        priority: key === "read-state" ? "low" : "auto",
        query: { knownVersion: knownVersion >= 0 ? knownVersion : undefined },
      });
      if (result === null && knownVersion >= 0) return undefined;
      const e = kvEntryResponse.parse(result);
      return e.value ? { value: e.value, version: e.version } : null;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Version-checked write (-1: must not exist). On a lost race returns the
   * winning entry from the 409 body: a deleted key keeps its version but
   * answers GET with 404, so callers must retry from this, not a re-read.
   */
  async putKv(key: string, value: string, version: number, opts: Pick<RequestOptions, "keepalive"> = {}): Promise<KvWrite> {
    try {
      const res = kvMutateResponse.parse(
        await requestJson(this.baseUrl, "/v1/kv", { ...opts, method: "POST", token: this.token, body: { mutations: [{ key, value, version }] } }),
      );
      return { ok: true, version: res.results?.find((r) => r.key === key)?.version ?? version + 1 };
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 409) throw err;
      const winner = kvConflictResponse.safeParse(err.body).data?.errors?.find((e) => e.key === key);
      if (!winner) throw err;
      return { ok: false, value: winner.value ?? null, version: winner.version };
    }
  }
}

export type KvWrite = { ok: true; version: number } | { ok: false; value: string | null; version: number };

const kvConflictResponse = z.object({ errors: z.optional(z.array(z.object({ key: z.string(), version: z.number(), value: z.nullish(z.string()) }))) });
const kvMutateResponse = z.object({ results: z.optional(z.array(z.object({ key: z.string(), version: z.number() }))) });

const metadataUpdateResponse = z.object({ result: z.string(), version: z.optional(z.number()) });
