import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_DECODED_JSON_BYTES } from "@/lib/crypto/primitives";
import { tracer } from "@/lib/trace/tracer";
import { absPath, CHUNK_BYTES, chunkCommand, browsePath, listOutsideDirectory, sessionRelative, DOWNLOAD_LIMIT, checkFile, fetchAnyFile, fetchFile, MEMORY_DOWNLOAD_LIMIT, SPOOL_FROM, sweepSpool, formatSize, imageType, retryTransient, makeDir, parentPath, removePath, UPLOAD_CHUNK, uploadFile, validName, type FileRpc } from "./files";

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

const ok = (stdout: string) => ({ success: true, stdout, stderr: "", error: "", exitCode: 0, stdoutTruncated: false });
/** The size and identity a download asks for before and after its chunks. */
const isStat = (command: string) => command.includes("stat -L");

/** A fake daemon serving `file` through readFile and the dd chunk command;
 * `stat` replaces what it says about the file. Stats aren't in `calls`. */
function daemon(file: Uint8Array, opts: { truncate?: boolean; stat?: () => string } = {}) {
  const calls: string[] = [];
  const rpc: FileRpc = {
    readFile: async () => {
      calls.push("readFile");
      return { success: true, content: b64(file), error: "" };
    },
    writeFile: async () => ({ success: true, error: "" }),
    bash: async (command, stdin) => {
      if (isStat(command)) return ok(opts.stat?.() ?? `${file.length} 1 then\n`);
      if (command.includes("wc -c")) {
        calls.push(`size ${stdin.trim()}`);
        return { success: true, stdout: `${file.length}\n`, stderr: "", error: "", exitCode: 0, stdoutTruncated: false };
      }
      const i = Number(/skip=(\d+)/.exec(command)![1]);
      calls.push(`chunk ${i} ${stdin.trim()}`);
      const part = file.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
      let s = "";
      for (let k = 0; k < part.length; k += 8192) s += String.fromCharCode(...part.subarray(k, k + 8192));
      return { success: true, stdout: btoa(s), stderr: "", error: "", exitCode: 0, stdoutTruncated: !!opts.truncate };
    },
  };
  return { rpc, calls };
}

/** The real thing: commands run by this machine's `sh`. */
const shell: FileRpc = {
  writeFile: () => Promise.reject(new Error("unused")),
  bash: async (command, stdin) => {
    const r = spawnSync("sh", ["-c", command], { input: stdin, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    return { ...ok(r.stdout), success: r.status === 0, stderr: r.stderr, exitCode: r.status ?? 1 };
  },
};

async function inTemp(run: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "happy-files-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** toEqual walks a multi-MB array element by element, for seconds. */
const same = (a: Uint8Array | ArrayBuffer | undefined, b: Uint8Array) => a !== undefined && Buffer.compare(new Uint8Array(a), b) === 0;

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31) & 255);

describe("paths", () => {
  it("anchors relative paths at the session root and drops traversal", () => {
    expect(absPath("/home/u/app/", "")).toBe("/home/u/app");
    expect(absPath("/home/u/app", "dist/./x")).toBe("/home/u/app/dist/x");
    expect(absPath("/home/u/app", "../../etc")).toBe("/home/u/app/etc");
    expect(absPath("/", "tmp")).toBe("/tmp");
  });

  it("uses absolute paths beyond the working directory and stops at /", () => {
    expect(browsePath("/app", "dist")).toBe("/app/dist");
    expect(browsePath("/app", "/etc")).toBe("/etc");
    expect(parentPath("/app")).toBe("/");
    expect(parentPath("/")).toBe("/");
    expect(sessionRelative("/app", "/app")).toBe("");
    expect(sessionRelative("/app", "/app/dist")).toBe("dist");
    expect(sessionRelative("/", "/etc")).toBe("etc");
    expect(sessionRelative("/app", "/app2")).toBeUndefined();
  });

  it("lists hidden and spaced names outside the cwd and rejects truncated results", async () => {
    const result = { success: true, error: "", stdout: "f 4 12.5 .a b\0d 0 1 foo\0p 0 1 pipe\0", stderr: "", exitCode: 0, stdoutTruncated: false };
    const bash = vi.fn(async (_command: string, _stdin: string) => result);
    expect(await listOutsideDirectory(bash, "/a $b")).toEqual([
      { name: "foo", type: "directory", size: 0, modified: 1000 },
      { name: ".a b", type: "file", size: 4, modified: 12500 },
      { name: "pipe", type: "other", size: 0, modified: 1000 },
    ]);
    expect(bash.mock.calls[0]?.[0]).not.toContain("/a $b");
    expect(bash.mock.calls[0]?.[1]).toBe("/a $b\n");
    result.stdoutTruncated = true;
    await expect(listOutsideDirectory(bash, "/")).rejects.toThrow(/output limit/);
    await expect(listOutsideDirectory(bash, "/x\ny")).rejects.toThrow(/Unsupported/);
  });

  it("never puts the file name in the shell source", () => {
    expect(chunkCommand(3)).toContain("skip=3");
    expect(chunkCommand(3)).toContain('if="$f"');
  });

  it("formats sizes", () => {
    expect(formatSize(12)).toBe("12 B");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(DOWNLOAD_LIMIT)).toBe("8 GB");
  });
});

describe("fetchFile", () => {
  it("reads small files in one confined readFile", async () => {
    const f = bytes(1000);
    const d = daemon(f);
    const blob = await fetchFile(d.rpc, "/r/a.txt");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(f);
    expect(d.calls).toEqual(["readFile"]);
  });

  it("streams large files in ordered chunks with progress", async () => {
    const f = bytes(CHUNK_BYTES * 5 + 123);
    const d = daemon(f);
    const progress: number[] = [];
    const blob = await fetchFile(d.rpc, "/r/app.apk", (n) => progress.push(n));
    expect(same(await blob.arrayBuffer(), f)).toBe(true);
    expect(d.calls).toHaveLength(6);
    expect(d.calls.every((c) => c.endsWith("/r/app.apk"))).toBe(true);
    expect(progress.at(-1)).toBe(f.length);
  });

  it("fails when the file changes meanwhile, or a chunk was truncated", async () => {
    const f = bytes(CHUNK_BYTES * 2 + 5);
    await expect(fetchFile(daemon(f, { stat: () => `${f.length + 10} 1 then` }).rpc, "/r/x")).rejects.toThrow(/changed/);
    await expect(fetchFile(daemon(f, { truncate: true }).rpc, "/r/x")).rejects.toThrow(/cap/);
    // Every chunk is full, so only the second look shows that it grew.
    const whole = bytes(CHUNK_BYTES * 2);
    const stats = [`${whole.length} 1 then`, `${whole.length + 9} 1 now`];
    await expect(fetchFile(daemon(whole, { stat: () => stats.shift()! }).rpc, "/r/x")).rejects.toThrow(/changed/);
  });

  it("reads real files at their current size, through links, and notices a rewrite", async () => {
    await inTemp(async (dir) => {
      const path = join(dir, "a $b.bin");
      const link = join(dir, "link");
      symlinkSync(path, link);
      for (const f of [bytes(CHUNK_BYTES + 7), bytes(CHUNK_BYTES * 2 + 1), bytes(0)]) {
        writeFileSync(path, f);
        expect(same(await (await fetchFile(shell, link)).arrayBuffer(), f)).toBe(true);
      }
      writeFileSync(path, bytes(CHUNK_BYTES * 2));
      const rewriting: FileRpc = { ...shell, bash: (c, stdin) => (c.includes("skip=1") && writeFileSync(path, bytes(CHUNK_BYTES * 2)), shell.bash(c, stdin)) };
      await expect(fetchFile(rewriting, path)).rejects.toThrow(/changed/);
      await expect(fetchFile(shell, join(dir, "gone"))).rejects.toThrow(/not found/);
    });
  });

  it("refuses files over the limit and stops when cancelled", async () => {
    await expect(fetchFile(daemon(bytes(1), { stat: () => `${DOWNLOAD_LIMIT + 1} 1 then` }).rpc, "/r/x")).rejects.toThrow(/over/);
    const a = new AbortController();
    a.abort();
    await expect(fetchFile(daemon(bytes(CHUNK_BYTES * 3)).rpc, "/r/x", undefined, a.signal)).rejects.toThrow(/cancelled/);
  });
});

/** A session process: which RPCs it advertises, and how long each call takes.
 * Like the real server, a method it lacks reads as `handler_offline`. */
function agentOf(file: Uint8Array, methods: string[] | "none", opts: { refuse?: boolean } = {}) {
  const d = daemon(file);
  const calls: string[] = [];
  const key = crypto.randomUUID();
  const agent: NonNullable<FileRpc["agent"]> = {
    key,
    call: async (method, params) => {
      calls.push(method);
      if (methods === "none" || (method !== "rpc-capabilities" && !methods.includes(method))) throw Object.assign(new Error(method), { code: "handler_offline" });
      if (method === "rpc-capabilities") return { protocolVersion: 2, methods };
      if (opts.refuse) return { success: false, error: "not a regular file" };
      const { path, offset, length } = params as { path: string; offset: number; length: number };
      expect(path).toBe("/r/x");
      return { success: true, content: Buffer.from(file.subarray(offset, offset + length)).toString("base64") };
    },
  };
  return { rpc: { ...d.rpc, agent }, calls, bash: d.calls, agent };
}

describe("chunk reads", () => {
  const f = bytes(CHUNK_BYTES * 12 + 99);
  const get = async (rpc: FileRpc) => same(await (await fetchFile(rpc, "/r/x")).arrayBuffer(), f);

  it("use readFileRange once the session says it has it", async () => {
    const a = agentOf(f, ["bash", "readFileRange"]);
    expect(await get(a.rpc)).toBe(true);
    // The first ones don't wait for the answer.
    expect(a.bash.length).toBeGreaterThan(0);
    expect(a.bash.length + a.calls.filter((c) => c === "readFileRange").length).toBe(13);
    expect(await get(a.rpc)).toBe(true);
    expect(a.calls.filter((c) => c === "rpc-capabilities")).toHaveLength(1);
    expect(a.calls.filter((c) => c === "readFileRange").length).toBeGreaterThan(13);
  });

  it.each([["without readFileRange", ["bash", "readFile"]], ["without rpc-capabilities", "none"]] as const)("never send it to an agent %s, nor ask twice", async (_, methods) => {
    const a = agentOf(f, methods === "none" ? "none" : [...methods]);
    expect(await get(a.rpc)).toBe(true);
    expect(await get(a.rpc)).toBe(true);
    expect(a.calls).toEqual(["rpc-capabilities"]);
    expect(a.bash).toHaveLength(26);
  });

  it("don't wait for a capability answer that never comes", async () => {
    const a = agentOf(f, "none");
    a.rpc.agent = { ...a.agent, call: () => new Promise(() => undefined) };
    expect(await get(a.rpc)).toBe(true);
  });

  it("ask again after the session dropped", async () => {
    vi.useFakeTimers();
    try {
      const a = agentOf(f, ["bash", "readFile"]);
      await get(a.rpc);
      const bash = a.rpc.bash;
      let drop = true;
      a.rpc.bash = async (c, stdin) => {
        if (drop && !isStat(c)) {
          drop = false;
          throw Object.assign(new Error("gone"), { code: "handler_offline" });
        }
        return bash(c, stdin);
      };
      const done = get(a.rpc);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await done).toBe(true);
      expect(a.calls).toEqual(["rpc-capabilities", "rpc-capabilities"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finish through bash when the call itself keeps failing", async () => {
    vi.useFakeTimers();
    try {
      const a = agentOf(f, ["bash", "readFileRange"]);
      await get(a.rpc); // learns the capability
      const call = a.agent.call;
      let sent = 0;
      a.agent.call = async (method, params, ms) => {
        if (method === "rpc-capabilities") return call(method, params, ms);
        sent++;
        throw Object.assign(new Error("not registered"), { code: "handler_offline" });
      };
      const done = get(a.rpc);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await done).toBe(true);
      expect(sent).toBeLessThanOrEqual(4); // the ones already in flight
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes native ranges after a sleeping tab loses the in-flight reads", async () => {
    vi.useFakeTimers();
    try {
      const a = agentOf(f, ["bash", "readFileRange"]);
      await get(a.rpc);
      const call = a.agent.call;
      let asleep = true;
      a.agent.call = async (method, params, ms) => {
        if (method === "readFileRange" && asleep) throw Object.assign(new Error("dropped"), { code: "timeout" });
        return call(method, params, ms);
      };
      a.bash.length = 0;
      const done = get(a.rpc);
      await vi.advanceTimersByTimeAsync(100);
      asleep = false;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await done).toBe(true);
      expect(a.bash.length).toBeLessThan(13);
      expect(a.calls.filter((c) => c === "rpc-capabilities")).toHaveLength(2);
      const span = tracer.recentSpans().at(-1)!;
      expect(span.name).toBe("files.download");
      expect(span.attributes).toMatchObject({ "happy.file.bytes": f.length, "happy.file.chunks": 13, "happy.file.retries": 4 });
      expect(JSON.stringify(span)).not.toContain("/r/x");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fall back to bash for the rest of a file the agent refuses", async () => {
    const a = agentOf(f, ["bash", "readFileRange"], { refuse: true });
    await get(a.rpc); // learns the capability
    a.bash.length = 0;
    expect(await get(a.rpc)).toBe(true);
    expect(a.bash).toHaveLength(13);
    expect(a.calls.filter((c) => c === "readFileRange").length).toBeLessThanOrEqual(16);
  });

  it.each([[20, 8], [3_000, 2]])("taking %i ms settle at %i in flight", async (ms, want) => {
    vi.useFakeTimers();
    try {
      let running = 0;
      const seen: number[] = [];
      const d = daemon(bytes(1));
      const chunk = btoa("\0".repeat(CHUNK_BYTES));
      const rpc: FileRpc = {
        ...d.rpc,
        bash: async (command) => {
          if (isStat(command)) return ok(`${CHUNK_BYTES * 40} 1 then`);
          seen.push(++running);
          await new Promise((r) => setTimeout(r, ms));
          running--;
          return { success: true, stdout: chunk, stderr: "", error: "", exitCode: 0, stdoutTruncated: false };
        },
      };
      const done = fetchFile(rpc, "/r/x");
      await vi.advanceTimersByTimeAsync(ms * 40);
      expect((await done).size).toBe(CHUNK_BYTES * 40);
      expect(Math.max(...seen)).toBe(Math.max(4, want));
      expect(Math.max(...seen.slice(20, 32))).toBe(want);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("fetchAnyFile", () => {
  it("never uses the cwd-confined readFile", async () => {
    const f = bytes(1000);
    const d = daemon(f);
    const blob = await fetchAnyFile(d.rpc, "/home/u/.gemini/x.png", (await checkFile(d.rpc, "/home/u/.gemini/x.png", 10_000)).size);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(f);
    expect(d.calls).toEqual(["size /home/u/.gemini/x.png", "chunk 0 /home/u/.gemini/x.png"]);
    expect(await checkFile(d.rpc, "/x", 999)).toEqual({ size: 1000 });
  });
});

describe("checkFile", () => {
  it("versions by content, even at the same size and mtime", async () => {
    await inTemp(async (dir) => {
      const path = join(dir, "a $b.txt");
      const write = (text: string) => {
        writeFileSync(path, text);
        utimesSync(path, 1, 1);
        return checkFile(shell, path, 10);
      };
      const first = await write("one");
      expect(first.size).toBe(3);
      expect(await write("one")).toEqual(first);
      expect((await write("two")).version).not.toBe(first.version);
      expect((await write("")).size).toBe(0);
      expect(await write("x".repeat(11))).toEqual({ size: 11 }); // too big to sum
      await expect(checkFile(shell, join(dir, "gone"), 10)).rejects.toThrow(/not found/);
    });
  });
});

/** A fake session filesystem that runs the upload shell commands. */
function fs(initial: Record<string, Uint8Array> = {}) {
  const files = new Map(Object.entries(initial));
  const ok = { success: true, stdout: "", stderr: "", error: "", exitCode: 0, stdoutTruncated: false };
  const fail = (exitCode: number) => ({ ...ok, success: false, error: `exit status ${exitCode}`, exitCode });
  const rpc: FileRpc = {
    readFile: async () => ({ success: false, content: "", error: "unused" }),
    writeFile: async (path, content, mustBeNew) => {
      if (mustBeNew && files.has(path)) return { success: false, error: "File already exists but was expected to be new" };
      files.set(path, Uint8Array.from(atob(content), (c) => c.charCodeAt(0)));
      return { success: true, error: "" };
    },
    bash: async (command, stdin) => {
      const [a = "", b = ""] = stdin.split("\n");
      const seek = /seek=(\d+)/.exec(command);
      if (seek) {
        const data = Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
        const at = Number(seek[1]) * UPLOAD_CHUNK;
        const cur = files.get(a) ?? new Uint8Array(0);
        const next = new Uint8Array(Math.max(cur.length, at + data.length));
        next.set(cur);
        next.set(data, at);
        files.set(a, next);
        return ok;
      }
      if (command.includes("mv -f")) {
        const size = Number(/-eq (\d+)/.exec(command)![1]);
        if (files.get(a)?.length !== size) return files.delete(a), fail(18);
        if (command.includes('[ ! -e "$d" ]') && files.has(b)) return files.delete(a), fail(17);
        files.set(b, files.get(a)!);
        files.delete(a);
        return ok;
      }
      if (command.includes("rm -f")) return files.delete(a), ok;
      throw new Error(`unexpected ${command}`);
    },
  };
  return { rpc, files };
}

describe("uploadFile", () => {
  it("writes small files with writeFile and refuses to clobber unless asked", async () => {
    const f = fs({ "/r/old.txt": bytes(3) });
    await uploadFile(f.rpc, new Blob([bytes(10)]), "/r/new.txt");
    expect(f.files.get("/r/new.txt")).toEqual(bytes(10));
    await expect(uploadFile(f.rpc, new Blob([bytes(5)]), "/r/old.txt")).rejects.toThrow(/already exists/);
    await uploadFile(f.rpc, new Blob([bytes(5)]), "/r/old.txt", { replace: true });
    expect(f.files.get("/r/old.txt")).toEqual(bytes(5));
  });

  it("streams large files through a temp file that only appears when complete", async () => {
    const f = fs();
    const data = bytes(UPLOAD_CHUNK * 3 + 77);
    const progress: number[] = [];
    await uploadFile(f.rpc, new Blob([data]), "/r/dist/app.apk", { onProgress: (n) => progress.push(n) });
    expect(same(f.files.get("/r/dist/app.apk"), data)).toBe(true);
    expect([...f.files.keys()]).toEqual(["/r/dist/app.apk"]);
    expect(progress.at(-1)).toBe(data.length);
  }, 20_000); // megabytes through base64 in a fake shell: slow on a busy machine

  it("cleans up the temp file when the name is taken or the upload is cancelled", async () => {
    const f = fs({ "/r/big.bin": bytes(1) });
    await expect(uploadFile(f.rpc, new Blob([bytes(UPLOAD_CHUNK + 1)]), "/r/big.bin")).rejects.toThrow(/already exists/);
    expect([...f.files.keys()]).toEqual(["/r/big.bin"]);
    const a = new AbortController();
    a.abort();
    await expect(uploadFile(f.rpc, new Blob([bytes(UPLOAD_CHUNK + 1)]), "/r/x.bin", { signal: a.signal })).rejects.toThrow(/cancelled/);
    expect([...f.files.keys()]).toEqual(["/r/big.bin"]);
  });

  it("keeps every request under the daemon's cap, even with the longest path", async () => {
    const f = fs();
    const sizes: number[] = [];
    const seen = (params: unknown) => void sizes.push(new TextEncoder().encode(JSON.stringify(params)).length);
    const rpc: FileRpc = {
      ...f.rpc,
      bash: (command, stdin) => (seen({ command, stdin, timeout: 60_000 }), f.rpc.bash(command, stdin)),
      writeFile: (path, content, mustBeNew) => (seen({ path, content, expectedHash: "" }), f.rpc.writeFile(path, content, mustBeNew)),
    };
    const path = `/${"\u{1f4c1}/".repeat(4096 / 5)}`; // PATH_MAX bytes
    await uploadFile(rpc, new Blob([bytes(UPLOAD_CHUNK)]), `${path}small`);
    await uploadFile(rpc, new Blob([bytes(UPLOAD_CHUNK + 1)]), `${path}big`);
    expect(sizes.length).toBeGreaterThan(3);
    expect(Math.max(...sizes)).toBeLessThan(MAX_DECODED_JSON_BYTES);
  }, 20_000);

  it.each(["before", "after"])("survives calls that drop %s the machine ran them", async (when) => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      await inTemp(async (dir) => {
        const seen = new Set<string>();
        const flaky: FileRpc = {
          ...shell,
          bash: async (command, stdin) => {
            // The first try of every step loses its connection.
            const step = command.includes("mv -f") ? "commit" : command;
            const first = !seen.has(step);
            seen.add(step);
            if (!first || when === "after") {
              const r = await shell.bash(command, stdin);
              if (!first) return r;
            }
            throw Object.assign(new Error("dropped"), { code: "timeout" });
          },
        };
        const data = bytes(UPLOAD_CHUNK + 5);
        const done = uploadFile(flaky, new Blob([data]), join(dir, "a $b.bin"));
        let settled = false;
        void done.catch(() => undefined).finally(() => (settled = true));
        while (!settled) {
          await vi.advanceTimersByTimeAsync(1000);
          await new Promise((r) => setImmediate(r));
        }
        await done;
        expect(readdirSync(dir)).toEqual(["a $b.bin"]);
        expect(same(readFileSync(join(dir, "a $b.bin")), data)).toBe(true);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("only accepts single path segments", () => {
    expect(validName("app.apk")).toBe(true);
    expect(validName("..")).toBe(false);
    expect(validName("a/b")).toBe(false);
    expect(validName("a\nb")).toBe(false);
  });
});

describe("makeDir / removePath", () => {
  const shell = (exit = 0, stderr = "") => {
    const calls: [string, string][] = [];
    const rpc = {
      bash: async (c: string, stdin: string) => (calls.push([c, stdin]), { success: !exit, stdout: "", stderr, error: exit ? `exit status ${exit}` : "", exitCode: exit, stdoutTruncated: false }),
    } as unknown as FileRpc;
    return { rpc, calls };
  };

  it("passes the path on stdin and surfaces the shell's error", async () => {
    const ok = shell();
    await makeDir(ok.rpc, "/r/new dir");
    await removePath(ok.rpc, "/r/old");
    expect(ok.calls).toEqual([
      ['IFS= read -r p && mkdir -- "$p"', "/r/new dir\n"],
      ['IFS= read -r p && rm -rf -- "$p"', "/r/old\n"],
    ]);
    await expect(makeDir(shell(1, "mkdir: cannot create directory '/r/x': File exists\n").rpc, "/r/x")).rejects.toThrow(/File exists/);
  });

  it("never deletes / or relative paths", async () => {
    await expect(removePath(shell().rpc, "/")).rejects.toThrow(/refusing/);
    await expect(removePath(shell().rpc, "r/x")).rejects.toThrow(/refusing/);
  });
});

describe("imageType", () => {
  it("types images by extension, case-insensitively", () => {
    expect(imageType("shot.PNG")).toBe("image/png");
    expect(imageType("a.b.jpeg")).toBe("image/jpeg");
    expect(imageType("logo.svg")).toBe("image/svg+xml");
  });
  it("leaves everything else alone", () => {
    expect(imageType("png")).toBeUndefined();
    expect(imageType(".png/x")).toBeUndefined();
    expect(imageType("notes.txt")).toBeUndefined();
  });
});

/** A fake daemon for big files: every chunk is zeros, served from two
 * precomputed base64 strings so a 128 MiB test stays fast. */
function bigDaemon(size: number, failAt = -1): FileRpc {
  const count = Math.ceil(size / CHUNK_BYTES);
  const full = btoa("\0".repeat(CHUNK_BYTES));
  const last = btoa("\0".repeat(size - (count - 1) * CHUNK_BYTES));
  return {
    readFile: async () => ({ success: false, content: "", error: "unused" }),
    writeFile: async () => ({ success: true, error: "" }),
    bash: async (command) => {
      if (isStat(command)) return ok(`${size} 1 then`);
      const i = Number(/skip=(\d+)/.exec(command)![1]);
      if (i === failAt) return { success: false, stdout: "", stderr: "", error: "boom", exitCode: 1, stdoutTruncated: false };
      return { success: true, stdout: i === count - 1 ? last : full, stderr: "", error: "", exitCode: 0, stdoutTruncated: false };
    },
  };
}

/** Just enough OPFS: records positioned writes instead of storing bytes. */
function fakeOpfs(free = Infinity) {
  const files = new Map<string, { writes: [number, number][]; closed: boolean; aborted: boolean }>();
  const dir = {
    getFileHandle: async (name: string) => {
      const f = { writes: [] as [number, number][], closed: false, aborted: false };
      files.set(name, f);
      return {
        createWritable: async () => ({
          write: async (w: { position: number; data: Uint8Array }) => void f.writes.push([w.position, w.data.length]),
          close: async () => void (f.closed = true),
          abort: async () => void (f.aborted = true),
        }),
        getFile: async () => new Blob([`spooled ${name}`]),
      };
    },
    removeEntry: async (name: string) => void files.delete(name),
    keys: async function* () {
      yield* [...files.keys()];
    },
  };
  vi.stubGlobal("navigator", {
    storage: {
      getDirectory: async () => ({ getDirectoryHandle: async () => dir }),
      estimate: async () => ({ quota: free, usage: 0 }),
    },
  });
  return files;
}

describe("big downloads", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("spool into an OPFS temp file at each chunk's offset", async () => {
    const files = fakeOpfs();
    const size = SPOOL_FROM + 5;
    const blob = await fetchFile(bigDaemon(size), "/r/foo.bin");
    expect(await blob.text()).toMatch(/^spooled /);
    const [f] = [...files.values()];
    expect(f!.closed).toBe(true);
    const writes = f!.writes.toSorted((a, b) => a[0] - b[0]);
    expect(writes).toHaveLength(Math.ceil(size / CHUNK_BYTES));
    expect(writes.every(([pos], i) => pos === i * CHUNK_BYTES)).toBe(true);
    expect(writes.reduce((n, [, len]) => n + len, 0)).toBe(size);
  });

  it("delete the temp file when a chunk fails", async () => {
    const files = fakeOpfs();
    await expect(fetchFile(bigDaemon(SPOOL_FROM, 7), "/r/foo.bin")).rejects.toThrow(/boom/);
    expect(files.size).toBe(0);
  });

  it("check the browser's storage quota first", async () => {
    fakeOpfs(SPOOL_FROM - 1);
    await expect(fetchFile(bigDaemon(SPOOL_FROM), "/r/foo.bin")).rejects.toThrow(/not enough browser storage/);
  });

  it("without OPFS, are refused over the in-memory cap", async () => {
    vi.stubGlobal("navigator", {});
    await expect(fetchFile(bigDaemon(MEMORY_DOWNLOAD_LIMIT + 1), "/r/foo.bin")).rejects.toThrow(/this browser can't save files over 512 MB/);
  });

  it("sweep only stale spooled files", async () => {
    const files = fakeOpfs();
    const now = Date.now();
    files.set(`${now - 60 * 60_000}-old`, { writes: [], closed: true, aborted: false });
    files.set(`${now - 60_000}-fresh`, { writes: [], closed: true, aborted: false });
    files.set("junk", { writes: [], closed: true, aborted: false });
    await sweepSpool(now);
    expect([...files.keys()]).toEqual([`${now - 60_000}-fresh`]);
  });
});

describe("retryTransient", () => {
  const err = (code?: string) => Object.assign(new Error(code ?? "boom"), { code });
  const noWait = async () => undefined;

  it("retries dropped connections, then succeeds", async () => {
    let n = 0;
    const r = await retryTransient(async () => (++n < 4 ? Promise.reject(err(["timeout", "offline", "handler_offline"][n - 1])) : "ok"), undefined, noWait);
    expect([r, n]).toEqual(["ok", 4]);
  });

  it("fails at once on other errors, after the attempts run out, or when cancelled", async () => {
    let n = 0;
    const failWith = (code: string) => async () => {
      n++;
      throw err(code);
    };
    await expect(retryTransient(failWith("method_unsupported"), undefined, noWait)).rejects.toThrow();
    expect(n).toBe(1);
    n = 0;
    await expect(retryTransient(failWith("timeout"), undefined, noWait)).rejects.toThrow("timeout");
    expect(n).toBe(11);
    const a = new AbortController();
    a.abort();
    n = 0;
    await expect(retryTransient(failWith("offline"), a.signal, noWait)).rejects.toThrow();
    expect(n).toBe(1);
  });
});
