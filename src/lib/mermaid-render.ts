/**
 * Mermaid source in, a picture for an `<img>` out.
 *
 * The picture is an image rather than inline SVG on purpose: inside an `<img>`
 * no script runs, no style reaches the page, nothing is fetched, and the SVG's
 * labels are not text nodes the annotator would count.
 *
 * Mermaid is imported on the first diagram only — it is far bigger than the
 * rest of the app put together.
 */
import { mermaidConfig } from './mermaid';
import type { ResolvedTheme } from './theme';

export interface DiagramImage {
  url: string;
  /** Natural size in CSS pixels. */
  width: number;
  height: number;
}

/**
 * Mermaid returns SVG as the browser's HTML serializer wrote it, which is not
 * always XML (`&nbsp;`, `<br>`) and is sized to fill whatever holds it. An
 * `<img>` needs well-formed XML with a size of its own.
 */
export function toDiagramImage(markup: string): DiagramImage {
  const svg = new DOMParser().parseFromString(markup, 'text/html').querySelector('svg');
  const box = svg
    ?.getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (!svg || box?.length !== 4 || !(box[2] > 0) || !(box[3] > 0)) throw new Error('Mermaid produced no diagram');
  const width = Math.ceil(box[2]);
  const height = Math.ceil(box[3]);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.style.removeProperty('max-width');
  // The HTML parser keeps the `xmlns` of a label's <div> as a plain attribute,
  // which the XML serializer would write a second time next to its own.
  for (const element of svg.querySelectorAll('foreignObject *')) element.removeAttribute('xmlns');
  const xml = new XMLSerializer().serializeToString(svg);
  return { url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`, width, height };
}

let drawn = 0;

async function draw(source: string, theme: ResolvedTheme): Promise<DiagramImage> {
  const { default: mermaid } = await import('mermaid');
  // Mermaid lays text out in the live page to measure it. Give it a box of its
  // own, out of sight, and take the box away whatever happens: it is where a
  // failed render leaves its remains.
  const host = document.createElement('div');
  host.className = 'mermaid-render-host';
  host.setAttribute('aria-hidden', 'true');
  document.body.appendChild(host);
  try {
    mermaid.initialize(mermaidConfig(theme));
    drawn += 1;
    const { svg } = await mermaid.render(`mdnotate-mermaid-${drawn}`, source, host);
    return toDiagramImage(svg);
  } finally {
    host.remove();
  }
}

/** Mermaid's configuration is global, so one diagram is drawn at a time. */
let queue: Promise<unknown> = Promise.resolve();

export function renderDiagram(source: string, theme: ResolvedTheme): Promise<DiagramImage> {
  const job = queue.then(() => draw(source, theme));
  queue = job.catch(() => {});
  return job;
}
