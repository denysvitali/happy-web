// Session file browser: the session process's `listDirectory` / `readFile` /
// `bash` RPCs (happy-cli-go internal/rpc/common_handlers.go), registered by
// runRemoteSession for every agent (inside the Pod for Kubernetes sessions).
// Outside the working directory, listings and reads use bash. `readFile` stops at 1 MiB, so larger files stream in
// 768 KiB chunks: `readFileRange` where the session has it, else `bash` + `dd`,
// whose 1 MiB stdout cap sets the size. Big ones stream to the
// browser's download manager (streamDownload.ts), else an OPFS temp file, not RAM. Uploads mirror it:
// `writeFile` for small files, else `dd seek` chunks into a hidden temp file
// that is size-checked and renamed into place.
import { decodeBase64, encodeBase64 } from "@/lib/crypto/base64";
import { tracer } from "@/lib/trace/tracer";
import { streamSink } from "./streamDownload";
import type { SessionItem } from "./account";

export interface FileEntry {
  name: string;
  type: "file" | "directory" | "other";
  size: number;
  modified: number;
}

export function fileType(t: string): FileEntry["type"] {
  return t === "file" || t === "directory" ? t : "other";
}

/** What the download needs from the account (injected for tests). */
export interface FileRpc {
  /** Only available within the session working directory. */
  readFile?(path: string): Promise<{ success: boolean; content: string; error: string }>;
  bash(command: string, stdin: string): Promise<{ success: boolean; stdout: string; stderr: string; error: string; exitCode: number; stdoutTruncated: boolean }>;
  /** `mustBeNew`: fail if the file exists (daemon `expected_hash: ""`). */
  writeFile(path: string, content: string, mustBeNew: boolean): Promise<{ success: boolean; error: string }>;
  /** The session process itself, for RPCs only newer ones serve (`readFileRange`). */
  agent?: {
    /** Session id plus when its process started: a restart may bring another build. */
    key: string;
    call(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
  };
}

/** Daemon `readFile` cap (fileReadLimitBytes). */
export const READ_FILE_LIMIT = 1024 * 1024;
/** 768 KiB encodes to exactly 1 MiB of base64, the bash stdout cap. */
export const CHUNK_BYTES = 768 * 1024;
export const DOWNLOAD_LIMIT = 8 * 1024 ** 3;
/** Downloads at least this big spool chunks into a temp file in the origin
 * private file system (OPFS) instead of RAM; the saved Blob is disk-backed. */
export const SPOOL_FROM = 128 * 1024 * 1024;
/** Without a writable OPFS, chunks are held in memory: this is the cap. */
export const MEMORY_DOWNLOAD_LIMIT = 512 * 1024 * 1024;
/** Chunks in flight. They share one socket with the chat, so a slow link gets
 * fewer (its queue would delay everything else) and a fast one more (or it
 * would sit idle for a round trip). */
const PARALLEL = { min: 2, start: 4, max: 8 };
const FAST_CHUNK_MS = 1_000;
const SLOW_CHUNK_MS = 2_000;
/** Upload chunk; files up to this size use `writeFile`. The daemon refuses a
 * request that decrypts to over 4 MiB (cryptoutil.maxDecodedJSONBytes): as
 * base64 this leaves 64 KiB of that for the path, command and JSON around it. */
export const UPLOAD_CHUNK = (3 * 1024 - 48) * 1024;
export const UPLOAD_LIMIT = 512 * 1024 * 1024;
const UPLOAD_PARALLEL = 3;

/** Images bigger than this download instead of opening in the viewer. */
export const PREVIEW_LIMIT = 64 * 1024 * 1024;
/** Other files linked in a chat show as text up to this size. */
export const TEXT_PREVIEW_LIMIT = 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** MIME type of a file the browser can show as an image, by extension.
 * The Blob needs it: SVG only renders with its type. */
export function imageType(name: string): string | undefined {
  const ext = /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase();
  return ext ? IMAGE_TYPES[ext] : undefined;
}

/** The file RPCs live in the session process, so it must be running. */
export function canBrowseFiles(s: SessionItem): boolean {
  return !s.archived && s.active && !!s.meta.path;
}

/** Joins the session root with a relative path (`""` is the root). Absolute
 * paths always: the daemon's `listDirectory` resolves relative ones against
 * its own cwd, not the session's. */
export function absPath(root: string, rel: string): string {
  const base = root.replace(/\/+$/, "") || "/";
  const parts = splitRel(rel);
  if (!parts.length) return base;
  return `${base === "/" ? "" : base}/${parts.join("/")}`;
}

/** Normalises a relative path from the URL: no empty, `.` or `..` segments. */
export function splitRel(rel: string): string[] {
  return rel.split("/").filter((p) => p && p !== "." && p !== "..");
}

/** Preserve existing session-relative links, using absolute URLs elsewhere. */
export function browsePath(root: string, path: string): string {
  return absPath(path.startsWith("/") ? "/" : root, path);
}

export function sessionRelative(root: string, dir: string): string | undefined {
  if (dir === root) return "";
  const prefix = root === "/" ? "/" : root + "/";
  return dir.startsWith(prefix) ? dir.slice(prefix.length) : undefined;
}

export function parentPath(dir: string): string {
  return dir.slice(0, dir.lastIndexOf("/")) || "/";
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)} ${units[i]}`;
}

/** Reads the path from stdin so no file name ever reaches the shell source. */
export function chunkCommand(index: number): string {
  return `IFS= read -r f && dd if="$f" bs=${CHUNK_BYTES} skip=${index} count=1 2>/dev/null | base64 | tr -d '\\n'`;
}

const decode = (b64: string) => decodeBase64(b64) as Uint8Array<ArrayBuffer>;

export class FileError extends Error {}
const CHANGED = "the file changed while downloading";

/** The file RPC can't list outside the cwd. Follow links for browsing only.
 * NUL separates entries so whitespace in names can't create extra rows. */
export async function listOutsideDirectory(bash: FileRpc["bash"], dir: string): Promise<FileEntry[]> {
  if (!dir.startsWith("/") || /[\0\r\n]/.test(dir)) throw new FileError("Unsupported directory path");
  // Resolve links in batches at depth zero. Walking with -L from "." fails
  // on common self-referencing links such as /usr/bin/X11 -> .
  const command = String.raw`IFS= read -r dir && cd -- "$dir" &&
    LC_ALL=C find . -mindepth 1 -maxdepth 1 -exec sh -c 'find -L "$@" -maxdepth 0 -printf "%y %s %T@ %f\0"' sh {} +`;
  const r = await bash(command, `${dir}\n`);
  if (!r.success) throw new FileError(r.stderr.trim() || r.error || "Could not list directory");
  if (r.stdoutTruncated) throw new FileError("Directory listing exceeds the session output limit");
  const entries: FileEntry[] = [];
  for (const row of r.stdout.split("\0")) {
    if (!row) continue;
    const match = /^(.) (\d+) (-?[\d.]+) (.*)$/s.exec(row);
    if (!match) throw new FileError("Invalid directory listing");
    const [, kind, size, modified, name] = match;
    if (!name || !validName(name)) continue;
    entries.push({ name, type: kind === "d" ? "directory" : kind === "f" ? "file" : "other", size: Number(size), modified: Number(modified) * 1000 });
  }
  return entries.sort((a, b) => Number(b.type === "directory") - Number(a.type === "directory") || a.name.localeCompare(b.name));
}

/** A file as it is right now, never as a listing remembers it. */
interface FileStat {
  size: number;
  /** Size, inode and mtime: differs once the file is written or replaced. */
  stamp: string;
}

/** Cheap at any size, unlike `checkFile`. GNU and BusyBox `stat`, else BSD's. */
async function statFile(rpc: FileRpc, path: string): Promise<FileStat> {
  const r = await rpc.bash(`IFS= read -r f && [ -f "$f" ] && { stat -L -c '%s %i %y' "$f" 2>/dev/null || stat -L -f '%z %i %Fm' "$f"; }`, `${path}\n`);
  const stamp = r.stdout.trim();
  const size = Number(stamp.split(" ", 1)[0]);
  if (!r.success || !stamp || !Number.isFinite(size)) throw new FileError("file not found");
  if (size > DOWNLOAD_LIMIT) throw new FileError(`files over ${formatSize(DOWNLOAD_LIMIT)} can't be downloaded`);
  return { size, stamp };
}

type Progress = (done: number, size: number) => void;

/** Downloads `path` and hands it to the browser as `name`. From SPOOL_FROM
 * it streams into the browser's download manager (streamDownload.ts) where
 * it can, else it is assembled in memory or OPFS and saved as a Blob. */
export async function downloadFile(rpc: FileRpc, path: string, name: string, onProgress?: Progress, signal?: AbortSignal): Promise<void> {
  const file = await retryTransient(() => statFile(rpc, path), signal);
  if (signal?.aborted) return;
  const stream = file.size >= SPOOL_FROM ? await streamSink(name, file.size) : undefined;
  if (stream) return fetchChunks(rpc, path, file, stream, onProgress, signal);
  const blob = await fetchBlob(rpc, path, file, onProgress, signal);
  if (!signal?.aborted) saveBlob(blob, name);
}

export async function fetchFile(rpc: FileRpc, path: string, onProgress?: Progress, signal?: AbortSignal): Promise<Blob> {
  return fetchBlob(rpc, path, await statFile(rpc, path), onProgress, signal);
}

async function fetchBlob(rpc: FileRpc, path: string, file: FileStat, onProgress?: Progress, signal?: AbortSignal): Promise<Blob> {
  const { size } = file;
  if (rpc.readFile && size <= READ_FILE_LIMIT) {
    const r = await rpc.readFile(path);
    if (!r.success) throw new FileError(r.error || "read failed");
    const bytes = decode(r.content);
    onProgress?.(bytes.length, bytes.length);
    return new Blob([bytes]);
  }
  const spool = size >= SPOOL_FROM ? await spoolSink(size) : undefined;
  if (!spool && size > MEMORY_DOWNLOAD_LIMIT) throw new FileError(`this browser can't save files over ${formatSize(MEMORY_DOWNLOAD_LIMIT)}`);
  return fetchChunks(rpc, path, file, spool ?? memorySink(size), onProgress, signal);
}

/** Size and content checksum of any file, without transferring it: an equal
 * `version` means bytes already fetched are still current. `cksum` because
 * POSIX has it (macOS lacks `md5sum`). Files over `limit` aren't summed and
 * have no `version`. */
export async function checkFile(rpc: FileRpc, path: string, limit: number): Promise<{ size: number; version?: string }> {
  const r = await rpc.bash(`IFS= read -r f && [ -f "$f" ] && n=$(wc -c < "$f") && echo "$n" && { [ "$n" -gt ${limit} ] || cksum < "$f"; }`, `${path}\n`);
  const version = r.stdout.trim();
  const size = Number(version.split("\n", 1)[0]);
  if (!r.success || !version || !Number.isFinite(size)) throw new FileError("file not found");
  return size > limit ? { size } : { size, version };
}

/** Reads any file the session's user can, cwd or not: `readFile` and
 * `listDirectory` are confined to the session's cwd, `bash` (run from it) is
 * not. For what the agent itself read, e.g. Antigravity's brain dir.
 * `size` comes from a `checkFile` just before. */
export async function fetchAnyFile(rpc: FileRpc, path: string, size: number, signal?: AbortSignal): Promise<Blob> {
  if (size === 0) return new Blob([]);
  return fetchChunks(rpc, path, { size }, memorySink(size), undefined, signal);
}

/** Where downloaded chunks go; `write` resolving is the backpressure. */
export interface Sink<T = Blob> {
  write(index: number, bytes: Uint8Array<ArrayBuffer>): Promise<void> | void;
  /** First error: release writes still waiting (ordered sinks). */
  fail?(): void;
  finish(): Promise<T>;
  /** Drops what was written (failure or cancel). */
  discard(): Promise<void>;
}

function memorySink(size: number): Sink {
  const parts: Uint8Array<ArrayBuffer>[] = new Array(Math.ceil(size / CHUNK_BYTES));
  return {
    write: (i, bytes) => void (parts[i] = bytes),
    finish: async () => new Blob(parts),
    discard: async () => undefined,
  };
}

const SPOOL_DIR = "happy-downloads";
/** Spooled files outlive the download (the browser still copies from them),
 * so stale ones are swept when the next download or the page starts. */
const SPOOL_TTL = 15 * 60_000;

async function spoolDir(): Promise<FileSystemDirectoryHandle | undefined> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(SPOOL_DIR, { create: true });
  } catch {
    return undefined; // no OPFS (old browser, private mode, tests)
  }
}

/** Deletes spooled downloads older than the TTL. Never throws. */
export async function sweepSpool(now = Date.now()): Promise<void> {
  const dir = await spoolDir();
  if (!dir) return;
  try {
    for await (const name of dir.keys()) {
      const born = Number(name.split("-")[0]);
      if (!(now - born < SPOOL_TTL)) await dir.removeEntry(name).catch(() => undefined);
    }
  } catch {
    // best effort
  }
}

/** A sink writing each chunk at its offset in an OPFS temp file, or
 * undefined where OPFS can't be written from the page (older Safari). */
async function spoolSink(size: number): Promise<Sink | undefined> {
  const dir = await spoolDir();
  if (!dir) return undefined;
  await sweepSpool();
  const { quota, usage } = await navigator.storage.estimate().catch(() => ({ quota: undefined, usage: undefined }));
  if (quota !== undefined && usage !== undefined && quota - usage < size) {
    throw new FileError(`not enough browser storage (needs ${formatSize(size)}, ${formatSize(Math.max(0, quota - usage))} free)`);
  }
  const name = `${Date.now()}-${crypto.randomUUID()}`;
  const handle = await dir.getFileHandle(name, { create: true });
  if (typeof handle.createWritable !== "function") {
    await dir.removeEntry(name).catch(() => undefined);
    return undefined;
  }
  return writableSink(handle, () => dir.removeEntry(name));
}

/** Writes each chunk at its offset through a FileSystemWritableFileStream;
 * chunks land out of order, one write at a time. */
async function writableSink(handle: FileSystemFileHandle, remove: () => Promise<void>): Promise<Sink> {
  const out = await handle.createWritable();
  let queue: Promise<void> = Promise.resolve();
  return {
    write: (i, bytes) => (queue = queue.then(() => out.write({ type: "write", position: i * CHUNK_BYTES, data: bytes }))),
    finish: async () => {
      await queue;
      await out.close();
      return handle.getFile();
    },
    discard: async () => {
      await queue.catch(() => undefined);
      await out.abort().catch(() => undefined);
      await remove().catch(() => undefined);
    },
  };
}

/** RpcError codes worth retrying: the socket dropped (a phone froze the tab
 * in the background, or switched networks) or the session is reconnecting. */
const TRANSIENT = new Set(["timeout", "offline", "handler_offline"]);
const RETRIES = 10;

function isTransient(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && TRANSIENT.has(code);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs `f`, retrying transient RPC failures with backoff (1 s doubling to
 * 15 s, ~2 min in all) so a brief disconnect doesn't kill a long download.
 * Counted in attempts, not wall time: a frozen tab's clock jumps. */
export async function retryTransient<T>(f: () => Promise<T>, signal?: AbortSignal, wait = sleep): Promise<T> {
  for (let attempt = 0, delay = 1000; ; attempt++, delay = Math.min(delay * 2, 15_000)) {
    try {
      return await f();
    } catch (e) {
      if (attempt >= RETRIES || signal?.aborted || !isTransient(e)) throw e;
    }
    await wait(delay);
  }
}

/** Which session processes serve `readFileRange`, by `agent.key`. */
const ranged = new Map<string, boolean>();

/** Asks `rpc-capabilities` once per session process, in the background: until
 * it answers, and for good if it can't, chunks go through bash. Calling the
 * RPC blindly would cost an old agent's user 2 s, and the server reports it
 * just like a session that went offline. */
function servesRanges(agent: NonNullable<FileRpc["agent"]>): boolean {
  const known = ranged.get(agent.key);
  if (known !== undefined) return known;
  ranged.set(agent.key, false);
  agent.call("rpc-capabilities", {}, 15_000).then(
    (r) => {
      const methods = (r as { methods?: unknown } | null)?.methods;
      ranged.set(agent.key, Array.isArray(methods) && methods.includes("readFileRange"));
    },
    () => undefined,
  );
  return false;
}

/** A refused range falls back to bash for this file. After a dropped
 * connection rediscover capabilities so a single timeout doesn't turn
 * thousands of subsequent reads into shell invocations. */
function chunkReader(rpc: FileRpc, path: string, stats: { ranges: number; shell: number }): (index: number) => Promise<Uint8Array<ArrayBuffer>> {
  const { agent } = rpc;
  let useRange = true;
  const read = async (index: number) => {
    if (agent && useRange && servesRanges(agent)) {
      stats.ranges++;
      try {
        const r = (await agent.call("readFileRange", { path, offset: index * CHUNK_BYTES, length: CHUNK_BYTES }, 90_000)) as { success?: unknown; content?: unknown } | null;
        if (r?.success === true && typeof r.content === "string") return decode(r.content);
        useRange = false;
      } catch (e) {
        if ((e as { code?: string } | null)?.code === "handler_offline") useRange = false;
        throw e;
      }
    }
    stats.shell++;
    const r = await rpc.bash(chunkCommand(index), `${path}\n`);
    if (!r.success) throw new FileError(r.error || r.stderr || "read failed");
    if (r.stdoutTruncated) throw new FileError("chunk exceeded the daemon output cap");
    return decode(r.stdout);
  };
  return (index) =>
    read(index).catch((e: unknown) => {
      // The session may come back as another build: ask again.
      if (agent && isTransient(e)) ranged.delete(agent.key);
      throw e;
    });
}

/** With a `stamp`, fails unless the file is still the same one at the end: its
 * chunks could otherwise mix two versions, or stop short of a longer one. */
async function fetchChunks<T>(rpc: FileRpc, path: string, { size, stamp }: { size: number; stamp?: string }, sink: Sink<T>, onProgress?: Progress, signal?: AbortSignal): Promise<T> {
  const count = Math.ceil(size / CHUNK_BYTES);
  const span = tracer.startSpan("files.download");
  const stats = { ranges: 0, shell: 0 };
  const read = chunkReader(rpc, path, stats);
  let next = 0;
  let done = 0;
  let retries = 0;
  let running = 0;
  let limit = PARALLEL.start;
  let failure: { error: unknown } | undefined;
  const chunk = async (i: number) => {
    const asked = performance.now();
    let attempts = 0;
    const bytes = await retryTransient(() => {
      if (attempts++ > 0) retries++;
      return read(i);
    }, signal);
    const took = performance.now() - asked;
    if (took < FAST_CHUNK_MS) limit = Math.min(limit + 1, PARALLEL.max);
    else if (took > SLOW_CHUNK_MS) limit = Math.max(limit - 1, PARALLEL.min);
    const want = i === count - 1 ? size - i * CHUNK_BYTES : CHUNK_BYTES;
    if (bytes.length !== want) throw new FileError(CHANGED);
    await sink.write(i, bytes);
    done += want;
    onProgress?.(done, size);
  };
  // Resolves once nothing runs any more, so no write lands after the temp
  // file is gone. A chunk counts as running until the sink took it, which
  // bounds what is held in memory.
  await new Promise<void>((settled) => {
    const fail = (error: unknown) => {
      failure ??= { error };
      sink.fail?.();
    };
    const pump = () => {
      while (!failure && running < limit && next < count) {
        if (signal?.aborted) {
          fail(new FileError("cancelled"));
          break;
        }
        running++;
        void chunk(next++)
          .catch(fail)
          .finally(() => {
            running--;
            pump();
          });
      }
      if (running === 0) settled();
    };
    pump();
  });
  try {
    if (failure) throw failure.error;
    if (stamp && (await retryTransient(() => statFile(rpc, path), signal)).stamp !== stamp) throw new FileError(CHANGED);
    const result = await sink.finish();
    span.setOk();
    return result;
  } catch (e) {
    // File errors can contain a path or shell output.
    span.recordError(new Error(signal?.aborted ? "cancelled" : "download failed"));
    await sink.discard();
    throw e;
  } finally {
    span.end({
      "happy.file.bytes": size, "happy.file.completed_bytes": done, "happy.file.chunks": count,
      "happy.file.range_calls": stats.ranges, "happy.file.shell_calls": stats.shell, "happy.file.retries": retries,
    });
  }
}

/** A name `read -r` and the daemon accept as one path segment. */
export function validName(name: string): boolean {
  return !!name && name !== "." && name !== ".." && !/[/\0\n\r]/.test(name);
}

/** Writes chunk `index` of stdin's base64 at its offset; parallel-safe. */
export function uploadChunkCommand(index: number): string {
  return `IFS= read -r f && base64 -d | dd of="$f" obs=${UPLOAD_CHUNK} seek=${index} conv=notrunc 2>/dev/null`;
}

const EXISTS = 17;
const SHORT = 18;

/** Moves the finished temp file (stdin line 1) to its name (line 2). `again`:
 * an earlier try got no answer, so it may have moved the file already. */
export function commitCommand(size: number, replace: boolean, again = false): string {
  // A directory is never replaced (mv would move the file into it).
  const free = replace ? '[ ! -d "$d" ]' : '[ ! -e "$d" ]';
  const moved = again ? `{ [ -e "$t" ] || { [ -f "$d" ] && [ "$(wc -c < "$d")" -eq ${size} ] && exit 0; exit ${SHORT}; }; } && ` : "";
  return `IFS= read -r t && IFS= read -r d && ${moved}{ [ "$(wc -c < "$t")" -eq ${size} ] || { rm -f "$t"; exit ${SHORT}; }; } && { ${free} || { rm -f "$t"; exit ${EXISTS}; }; } && mv -f "$t" "$d"`;
}

async function base64Of(blob: Blob): Promise<string> {
  return encodeBase64(new Uint8Array(await blob.arrayBuffer()));
}

/** Uploads `file` to the absolute `dest`. Without `replace`, an existing
 * `dest` fails the upload instead of being overwritten. */
export async function uploadFile(
  rpc: FileRpc,
  file: Blob,
  dest: string,
  opts: { replace?: boolean; onProgress?: (done: number) => void; signal?: AbortSignal } = {},
): Promise<void> {
  const { replace = false, onProgress, signal } = opts;
  const size = file.size;
  if (size > UPLOAD_LIMIT) throw new FileError(`files over ${formatSize(UPLOAD_LIMIT)} can't be uploaded`);
  if (size <= UPLOAD_CHUNK) {
    try {
      const r = await rpc.writeFile(dest, await base64Of(file), !replace);
      if (!r.success) throw new FileError(r.error || "write failed");
    } catch (e) {
      throw /expected to be new/.test(String(e)) ? new FileError("a file with that name already exists") : e;
    }
    onProgress?.(size);
    return;
  }
  const slash = dest.lastIndexOf("/");
  const tmp = `${dest.slice(0, slash + 1)}.${dest.slice(slash + 1)}.happy-upload-${crypto.randomUUID().slice(0, 8)}`;
  const count = Math.ceil(size / UPLOAD_CHUNK);
  let next = 0;
  let done = 0;
  const chunk = async (i: number) => {
    const data = await base64Of(file.slice(i * UPLOAD_CHUNK, (i + 1) * UPLOAD_CHUNK));
    // Safe to repeat: a chunk always lands at the same offset.
    const r = await retryTransient(() => rpc.bash(uploadChunkCommand(i), `${tmp}\n${data}`), signal);
    if (!r.success) throw new FileError(r.error || r.stderr || "write failed");
    done += Math.min(UPLOAD_CHUNK, size - i * UPLOAD_CHUNK);
    onProgress?.(done);
  };
  const worker = async () => {
    while (next < count) {
      if (signal?.aborted) throw new FileError("cancelled");
      const i = next++;
      try {
        await chunk(i);
      } catch (e) {
        next = count;
        throw e;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(UPLOAD_PARALLEL, count) }, worker));
    if (signal?.aborted) throw new FileError("cancelled");
    let again = false;
    const r = await retryTransient(() => {
      const command = commitCommand(size, replace, again);
      again = true;
      return rpc.bash(command, `${tmp}\n${dest}\n`);
    }, signal);
    if (r.exitCode === EXISTS) throw new FileError("a file with that name already exists");
    if (r.exitCode === SHORT) throw new FileError("the upload arrived incomplete");
    if (!r.success) throw new FileError(r.error || r.stderr || "write failed");
  } catch (e) {
    await rpc.bash('IFS= read -r t && rm -f "$t"', `${tmp}\n`).catch(() => undefined);
    throw e;
  }
}

/** Runs a one-path command (path on stdin); throws with the shell's stderr. */
async function onPath(rpc: FileRpc, command: string, path: string, what: string): Promise<void> {
  const r = await rpc.bash(`IFS= read -r p && ${command}`, `${path}\n`);
  if (!r.success) throw new FileError(r.stderr.trim().split("\n").pop() || r.error || `${what} failed`);
}

/** Creates one folder; fails if the name is taken. */
export function makeDir(rpc: FileRpc, path: string): Promise<void> {
  return onPath(rpc, 'mkdir -- "$p"', path, "mkdir");
}

/** Deletes a file, or a folder with everything in it. A symlink is removed,
 * never followed. Refuses the root and relative paths. */
export async function removePath(rpc: FileRpc, path: string): Promise<void> {
  if (!path.startsWith("/") || splitRel(path).length === 0) throw new FileError("refusing to delete that path");
  return onPath(rpc, 'rm -rf -- "$p"', path, "delete");
}

/** Hands a Blob to the browser as a download. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
