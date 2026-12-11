// @vitest-environment jsdom
// The invariants of drawing mermaid that only show up against a DOM: what the
// annotator can count, what a document's own directives can change, and what is
// handed to <img>.
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it, vi } from 'vitest';

// The block reads the store, which asks `matchMedia` for the system theme while
// it is being imported; jsdom has none.
vi.hoisted(() => {
  Object.defineProperty(globalThis, 'matchMedia', {
    writable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
});
import { MarkdownPre } from '../src/components/MermaidBlock';
import { rehypeListNumbers } from '../src/lib/list-numbers';
import { mermaidConfig } from '../src/lib/mermaid';
import { toDiagramImage } from '../src/lib/mermaid-render';
import {
  annotatableRangeOf,
  rectOfRange,
  REVEAL_EVENT,
  revealAnnotation,
  revealSource,
} from '../src/lib/mermaid-reveal';
import { collectAnnotatableText } from '../src/lib/reanchor';
import { annotationContentHash, hashText } from '../src/lib/recent-docs';

function article(markdown: string, drawDiagrams: boolean): HTMLElement {
  const el = document.createElement('article');
  el.innerHTML = renderToStaticMarkup(
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeListNumbers]}
      components={drawDiagrams ? { pre: MarkdownPre } : {}}
    >
      {markdown}
    </ReactMarkdown>,
  );
  return el;
}

/** Small seeded generator: the invariant must hold for any arrangement of blocks. */
function documents(count: number): string[] {
  let seed = 20261211;
  const next = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 16) % n;
  };
  const pick = <T,>(items: T[]) => items[next(items.length)];
  const fence = () =>
    '```' +
    pick(['mermaid', 'Mermaid', 'js', '']) +
    '\n' +
    pick(['graph TD\n  A-->B', 'a < b && c', '中文 😀', '']) +
    '\n```';
  const block = () =>
    pick([
      () => pick(['# Title', '段落 **bold** text', '| a |\n|---|\n| b |']),
      fence,
      () => fence().replace(/^/gm, '> '),
      () => '1. item\n\n   ' + fence().replace(/\n/g, '\n   '),
    ])();
  return Array.from({ length: count }, () => Array.from({ length: 1 + next(5) }, block).join('\n\n'));
}

const doc = '前文\n\n```mermaid\ngraph TD\n  A[开始] --> B\n```\n\n后文';

describe('annotation offsets in a document with diagrams', () => {
  it('counts exactly the text it counted before diagrams were drawn', () => {
    for (const markdown of [doc, ...documents(200)]) {
      expect(collectAnnotatableText(article(markdown, true))).toBe(collectAnnotatableText(article(markdown, false)));
    }
  });

  it('adds no text nodes at all: the annotator paints any a highlight runs past', () => {
    const el = article(doc, true);
    const added = [...el.querySelectorAll('.not-annotatable')];
    expect(added.length).toBeGreaterThan(0);
    expect(added.map((node) => node.textContent).join('')).toBe('');
    expect(el.querySelector('button')?.getAttribute('aria-label')).toBe('Diagram');
  });

  it('keeps the same content hash', () => {
    expect(annotationContentHash(doc, 'markdown')).toBe(hashText(doc) + ':list-numbers-v1');
  });

  it('draws only mermaid blocks, keeping their source in the page', () => {
    const drawn = article(doc + '\n\n```js\nx\n```', true);
    expect(drawn.querySelectorAll('.mermaid-block')).toHaveLength(1);
    expect(drawn.querySelector('.mermaid-block pre code')?.textContent).toBe('graph TD\n  A[开始] --> B\n');
  });
});

describe('reaching source that is hidden behind its diagram', () => {
  function page() {
    const el = article(doc, true);
    const block = el.querySelector<HTMLElement>('.mermaid-block')!;
    block.setAttribute('data-source-hidden', '');
    let asked = 0;
    block.addEventListener(REVEAL_EVENT, () => {
      asked += 1;
      block.removeAttribute('data-source-hidden');
    });
    const code = block.querySelector('code')!;
    return { el, block, code, asked: () => asked };
  }

  it('asks the block a node sits in to show its source, once', () => {
    const { el, code, asked } = page();
    expect(revealSource(el.querySelector('p')!.firstChild!)).toBe(false);
    expect(revealSource(code.firstChild!)).toBe(true);
    expect(revealSource(code.firstChild!)).toBe(false);
    expect(asked()).toBe(1);
  });

  it('finds the block an annotation reaches into by its offsets', () => {
    const { el, code, asked } = page();
    const [start, end] = annotatableRangeOf(el, code);
    expect(collectAnnotatableText(el).slice(start, end)).toBe(code.textContent);
    expect(revealAnnotation(el, 0, start)).toBeNull();
    // The range is the annotation's start, here in the prose before the block.
    expect(revealAnnotation(el, start - 3, start + 2)?.startContainer.textContent).toBe('前文');
    expect(asked()).toBe(1);
  });

  it('measures a hidden match where its block is', () => {
    const { block, code } = page();
    const rect = { top: 300 } as DOMRect;
    block.getBoundingClientRect = () => rect;
    const range = document.createRange();
    range.setStart(code.firstChild!, 0);
    expect(rectOfRange(range)).toBe(rect);
  });
});

describe('what a document can configure', () => {
  it('cannot loosen security or inject styles through its own directives', async () => {
    const { default: mermaid } = await import('mermaid');
    mermaid.initialize(mermaidConfig('light'));
    const directive =
      '%%{init: {"securityLevel":"loose","themeCSS":"body{display:none}","theme":"forest",' +
      '"fontFamily":"x}body{color:red","htmlLabels":true,"flowchart":{"htmlLabels":true}}}%%';
    const frontMatter = '---\nconfig:\n  securityLevel: loose\n  themeCSS: "* { color: red }"\n---';
    for (const source of [`${directive}\nflowchart TD\n  A-->B`, `${frontMatter}\nflowchart TD\n  A-->B`]) {
      const parsed = await mermaid.parse(source);
      expect(parsed && parsed.config).toBeTruthy();
      const config = JSON.stringify(parsed && parsed.config);
      expect(config).not.toMatch(/securityLevel|themeCSS|fontFamily|htmlLabels|"theme"/);
    }
  });
});

describe('the picture handed to <img>', () => {
  const svg =
    '<svg id="m" width="100%" style="max-width: 420px;" viewBox="-8 -8 420 130" xmlns="http://www.w3.org/2000/svg">' +
    '<style>#m g > rect{fill:red}</style><g><text>甲&nbsp;乙</text>' +
    '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">a<br>b</div></foreignObject></g></svg>';

  it('is well-formed XML at its natural size', () => {
    const image = toDiagramImage(svg);
    expect(image.width).toBe(420);
    expect(image.url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    const xml = decodeURIComponent(image.url.slice(image.url.indexOf(',') + 1));
    const parsed = new DOMParser().parseFromString(xml, 'image/svg+xml');
    expect(parsed.querySelector('parsererror')).toBeNull();
    expect(parsed.documentElement.getAttribute('width')).toBe('420');
    expect(parsed.documentElement.getAttribute('height')).toBe('130');
    expect(parsed.documentElement.getAttribute('style') ?? '').not.toContain('max-width');
  });

  it('refuses output that has no size', () => {
    expect(() => toDiagramImage('<svg xmlns="http://www.w3.org/2000/svg"></svg>')).toThrow();
    expect(() => toDiagramImage('<p>no</p>')).toThrow();
  });
});
