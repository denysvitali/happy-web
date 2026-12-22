import { afterEach, expect, it, vi } from "vitest";
import { LISTED_KEY } from "@/app/login";
import { LAYOUT_KEY } from "@/components/shell/sidebarLayout";

const SERVER = "https://happy.test";
/** localStorageColorSchemeManager's default key (Mantine). */
const SCHEME_KEY = "mantine-color-scheme-value";

/** Runs the boot script on a page; what it left on <html> and in <head>. */
async function boot(page: { hash?: string; stored?: Record<string, string>; systemDark?: boolean; storageDenied?: boolean }) {
  const dataset: Record<string, string> = {};
  const vars: Record<string, string> = {};
  const head: { rel?: string; href?: string }[] = [];
  let scheme = "";
  vi.stubGlobal("document", {
    documentElement: { dataset, setAttribute: (_: string, v: string) => (scheme = v), style: { setProperty: (k: string, v: string) => (vars[k] = v) } },
    createElement: () => ({}),
    head: { append: (el: object) => head.push(el) },
  });
  vi.stubGlobal("location", { hash: page.hash ?? "" });
  vi.stubGlobal("matchMedia", () => ({ matches: page.systemDark ?? false }));
  vi.stubGlobal("localStorage", {
    getItem(key: string) {
      if (page.storageDenied) throw new DOMException("denied", "SecurityError");
      return page.stored?.[key] ?? null;
    },
  });
  vi.resetModules();
  await import("./boot");
  return { ...(dataset as { boot?: string; bootRail?: string }), scheme, width: vars["--boot-sidebar"], preconnect: head.map((l) => `${l.rel} ${l.href}`) };
}

const linked = { [LISTED_KEY]: SERVER };

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["the list", "", "list"],
  ["the list", "#/", "list"],
  ["a chat", "#/s/s1", "page"],
  ["the files page", "#/s/s1/files?path=%2Ftmp", "page"],
  ["the inbox", "#/inbox", "page"],
  ["a terminal's link (/terminal/connect)", "#key=c2VjcmV0", "page"],
  ["the demo, which has no sidebar", "#/components-demo", undefined],
])("outlines %s (%s)", async (_, hash, want) => {
  expect((await boot({ hash, stored: linked })).boot).toBe(want);
});

it("shows a signed-out visit the splash and opens no connection", async () => {
  for (const hash of ["", "#/s/s1", "#key=c2VjcmV0"]) {
    expect(await boot({ hash })).toEqual({ scheme: "light", width: undefined, preconnect: [] });
  }
  expect((await boot({ storageDenied: true, systemDark: true })).scheme).toBe("dark");
});

it("connects ahead to the account's own server only", async () => {
  expect((await boot({ stored: linked })).preconnect).toEqual([`preconnect ${SERVER}`]);
});

it("follows the sidebar's saved width and rail", async () => {
  const saved = (v: unknown) => boot({ stored: { ...linked, [LAYOUT_KEY]: JSON.stringify(v) } });
  expect((await saved({ width: 420, collapsed: false })).width).toBe("420px");
  expect(await saved({ width: 420, collapsed: true })).toMatchObject({ boot: "list", bootRail: "" });
  expect(await boot({ stored: { ...linked, [LAYOUT_KEY]: "{broken" } })).toMatchObject({ boot: "list", width: undefined });
});

it("prefers the colour scheme picked in Settings over the system's", async () => {
  const scheme = async (picked: string | undefined, systemDark: boolean) => (await boot({ systemDark, stored: picked ? { [SCHEME_KEY]: picked } : {} })).scheme;
  expect(await scheme("dark", false)).toBe("dark");
  expect(await scheme("light", true)).toBe("light");
  expect(await scheme("auto", true)).toBe("dark");
  expect(await scheme(undefined, true)).toBe("dark");
  expect(await scheme(undefined, false)).toBe("light");
});
