// Long main-thread work (decoding thousands of rows) in short slices, so input
// and rendering get a turn in between.

/** Longest stretch of work before the main thread is handed back. */
const BUDGET_MS = 12;
const SLICE = 32;

/** A macrotask turn. Not setTimeout: hidden tabs throttle that to one per
 * second. Not scheduler.yield: it resumes ahead of timers and other tasks, so a
 * long decode would hold back the first render it is meant to make room for. */
function yieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

/** `Promise.all(items.map(fn))`, a slice at a time. */
export async function mapSliced<T, R>(items: readonly T[], fn: (item: T) => R | Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let since = performance.now();
  for (let i = 0; i < items.length; i += SLICE) {
    out.push(...(await Promise.all(items.slice(i, i + SLICE).map(fn))));
    if (performance.now() - since < BUDGET_MS) continue;
    await yieldToMain();
    since = performance.now();
  }
  return out;
}
