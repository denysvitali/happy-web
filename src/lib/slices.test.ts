import { expect, it } from "vitest";
import { mapSliced } from "./slices";

it("keeps order and lets other tasks in during long work", async () => {
  let turns = 0;
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    turns++;
    port2.postMessage(null);
  };
  port2.postMessage(null);
  const busy = (n: number) => {
    const end = performance.now() + 0.5;
    while (performance.now() < end);
    return n * 2;
  };
  const items = Array.from({ length: 200 }, (_, i) => i);
  expect(await mapSliced(items, busy)).toEqual(items.map((n) => n * 2));
  port1.close();
  expect(turns).toBeGreaterThan(0);
});

it("rejects when an item does", async () => {
  await expect(mapSliced([1], () => Promise.reject(new Error("no")))).rejects.toThrow("no");
});
