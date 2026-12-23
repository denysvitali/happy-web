import { afterEach, expect, it, vi } from "vitest";
import { login } from "@/app/login";
import type { Account } from "@/lib/sync/account";
import type { FileRpc } from "@/lib/sync/files";
import { startUploads } from "./uploads";

afterEach(() => vi.unstubAllGlobals());

it("forgetting this device ends every upload, waiting ones included", async () => {
  const guards = new Set<unknown>();
  vi.stubGlobal("window", {
    addEventListener: (type: string, l: unknown) => type === "beforeunload" && guards.add(l),
    removeEventListener: (_: string, l: unknown) => guards.delete(l),
  });
  login.state.set({ status: "linked", account: {} as Account });
  const written: string[] = [];
  let answer!: () => void;
  const rpc: FileRpc = {
    bash: () => Promise.reject(new Error("unused")),
    writeFile: async (path) => {
      written.push(path);
      await new Promise<void>((r) => (answer = r));
      return { success: true, error: "" };
    },
  };
  const done = startUploads(rpc, "s", [new File(["a"], "a.txt"), new File(["b"], "b.txt")], "/r", new Set());
  await vi.waitFor(() => expect(written).toEqual(["/r/a.txt"]));
  expect(guards.size).toBe(1);
  login.state.set({ status: "unlinked" });
  expect(guards.size).toBe(0);
  answer();
  await done;
  expect(written).toEqual(["/r/a.txt"]);
});
