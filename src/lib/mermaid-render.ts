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

/** What an image node in a diagram may be turned into: its bytes as a `data:` URL, or null for nothing. */
export type ImageLoader = (url: string) => Promise<string | null>;

const IMAGE_TYPE = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)\s*(;|$)/i;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10_000;

/**
 * Fetch one image of a diagram for embedding. Mermaid has already requested the
 * same URL once, to measure it, so this adds no new place the document can
 * reach — but it sends nothing of the app's along: no cookies, no referrer. A
 * server that does not allow cross-origin reads, a reply that is not a picture
 * and one that is too big all come back as null, and the node stays an empty
 * frame as it was.
 */
export async function loadImageAsDataUrl(url: string): Promise<string | null> {
  const response = await fetch(url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  });
  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || !IMAGE_TYPE.test(type)) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) return null;
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type.split(';')[0].trim().toLowerCase()};base64,${btoa(binary)}`;
}

/**
 * An `<img>` that holds an SVG will not load anything the SVG points at, so the
 * picture of a flowchart image node (`A@{ img: "https://…" }`) would be an
 * empty frame. Replace each web address with the bytes themselves; what cannot
 * be loaded loses its address, so nothing is left to be asked for. `data:`
 * images already work and are not touched.
 */
export async function embedDiagramImages(markup: string, load: ImageLoader): Promise<string> {
  const svg = new DOMParser().parseFromString(markup, 'text/html').querySelector('svg');
  if (!svg) return markup;
  const images = [...svg.querySelectorAll('image')].filter((image) => /^https?:/i.test(image.getAttribute('href') ?? ''));
  if (images.length === 0) return markup;
  await Promise.all(
    images.map(async (image) => {
      const data = await load(image.getAttribute('href') ?? '').catch(() => null);
      if (data) image.setAttribute('href', data);
      else image.removeAttribute('href');
    }),
  );
  return svg.outerHTML;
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
    return toDiagramImage(await embedDiagramImages(svg, loadImageAsDataUrl));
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
