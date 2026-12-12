// Render locally. The generated SVG stays in an image, so it can't add
// elements, scripts or styles to the document. No external assets or links.
import { useComputedColorScheme } from "@mantine/core";
import { useEffect, useState, type ReactElement } from "react";
import { ImageStrip } from "./images";
import classes from "./chat.module.css";

async function diagramUrl(text: string) {
  const { renderAsync } = await import("pele/lazy");
  const { svg } = await renderAsync(text, { links: false, images: false });
  // An image doesn't inherit our CSS variables. Supply the current palette
  // in the SVG so the same picture also works in the lightbox and on disk.
  const style = getComputedStyle(document.body);
  const palette = {
    bg: "bg-grouped", fg: "label", muted: "label-2", line: "label-2",
    surface: "surface", "surface-alt": "bg-grouped", border: "label-3", accent: "accent",
  };
  const colors = Object.entries(palette).map(([key, token]) => `--pele-${key}:${style.getPropertyValue(`--happy-${token}`)};`).join("");
  const themed = svg.replace('style="', `style="${colors}background:var(--pele-bg);`);
  return `data:image/svg+xml,${encodeURIComponent(themed)}`;
}

/** Keyed by the completed fence's text. While loading, or on any parse or
 * image error, the normal code block remains readable and copyable. */
export function Mermaid({ text, children }: { text: string; children: ReactElement }) {
  const scheme = useComputedColorScheme("light");
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let current = true;
    void diagramUrl(text).then(
      (url) => { if (current) setSrc(url); },
      () => { if (current) setSrc(undefined); },
    );
    return () => { current = false; };
  }, [text, scheme]);

  if (!src) return children;
  return (
    <div className={classes.diagram}>
      <ImageStrip images={[src]} inline={{ alt: "Mermaid diagram", name: "diagram.svg", onError: () => setSrc(undefined) }} />
      <details>
        <summary>Mermaid source</summary>
        {children}
      </details>
    </div>
  );
}
