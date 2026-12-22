import { MantineProvider } from "@mantine/core";
import { renderToStaticMarkup } from "react-dom/server";
import renderMarkdown from "react-markdown";
import { afterEach, expect, it, vi } from "vitest";
import { Markdown, parseAhead } from "./markdown";

vi.mock("react-markdown", async (original) => {
  const real = await original<typeof import("react-markdown")>();
  return { ...real, default: vi.fn(real.default) };
});
const parses = vi.mocked(renderMarkdown);

/** Idle periods, run by hand; each lasts for `n` parses. */
const idle: IdleRequestCallback[] = [];
const rest = (n: number) => idle.splice(0).forEach((step) => step({ didTimeout: false, timeRemaining: () => (n-- > 0 ? 50 : 0) }));

afterEach(() => {
  vi.unstubAllGlobals();
  parses.mockClear();
  idle.length = 0;
});

it("parses replies in idle periods, and showing them parses nothing", () => {
  vi.stubGlobal("requestIdleCallback", (step: IdleRequestCallback) => idle.push(step));
  vi.stubGlobal("cancelIdleCallback", () => (idle.length = 0));
  const stop = parseAhead(["one", "two", "three", "four"]);
  expect(parses).not.toHaveBeenCalled();
  rest(2);
  expect(parses.mock.calls.map(([o]) => o.children)).toEqual(["one", "two"]);
  rest(1);
  stop();
  rest(9);
  expect(parses).toHaveBeenCalledTimes(3);
  const html = renderToStaticMarkup(<MantineProvider env="test"><Markdown text="two" /></MantineProvider>);
  expect(html).toContain("<p>two</p>");
  expect(parses).toHaveBeenCalledTimes(3);
});

it("does nothing where there are no idle callbacks", () => {
  parseAhead(["five"])();
  expect(parses).not.toHaveBeenCalled();
});
