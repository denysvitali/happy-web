import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown";

const html = (t: string) => renderToStaticMarkup(<Markdown text={t} />);

describe("GitHub alerts", () => {
  it("renders each kind with its title, marker removed", () => {
    for (const [k, title] of [["NOTE", "Note"], ["tip", "Tip"], ["Important", "Important"], ["WARNING", "Warning"], ["CAUTION", "Caution"]] as const) {
      const out = html(`> [!${k}]\n> Body **bold**`);
      expect(out).toContain(`data-alert="${k.toLowerCase()}"`);
      expect(out).toContain(`${title}</p>`);
      expect(out).toContain("<p>Body <strong>bold</strong></p>");
      expect(out).not.toContain("[!");
      expect(out).not.toContain("<blockquote");
    }
  });

  it("keeps text on the marker line and multiple paragraphs", () => {
    const out = html("> [!NOTE] Same line\n> more\n>\n> Second");
    expect(out).toContain("<p>Same line\nmore</p>");
    expect(out).toContain("<p>Second</p>");
  });

  it("leaves plain, unknown and nested quotes alone", () => {
    expect(html("> [!FOO]\n> x")).toContain("<blockquote>");
    expect(html("> [!NOTE]x")).toContain("<blockquote>");
    expect(html("> hi [!NOTE]")).toContain("<blockquote>");
    expect(html("- > [!NOTE]\n  > x")).not.toContain("data-alert");
  });
});
