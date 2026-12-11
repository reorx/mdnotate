import { describe, expect, it } from 'vitest';
import { annotationsTouch, diagramStyle, errorSummary, mermaidConfig, mermaidSource } from '../src/lib/mermaid';

function pre(className: string[] | undefined, value = 'graph TD\n  A-->B\n') {
  return {
    type: 'element' as const,
    tagName: 'pre',
    properties: {},
    children: [
      {
        type: 'element' as const,
        tagName: 'code',
        properties: className ? { className } : {},
        children: value ? [{ type: 'text' as const, value }] : [],
      },
    ],
  };
}

describe('which code blocks are diagrams', () => {
  it('takes a fenced block whose language is mermaid, whatever its case', () => {
    expect(mermaidSource(pre(['language-mermaid']))).toBe('graph TD\n  A-->B\n');
    expect(mermaidSource(pre(['language-Mermaid']))).toBe('graph TD\n  A-->B\n');
  });

  it('leaves every other block alone', () => {
    expect(mermaidSource(pre(['language-js']))).toBeNull();
    expect(mermaidSource(pre(['language-mermaidx']))).toBeNull();
    expect(mermaidSource(pre(undefined))).toBeNull();
    expect(mermaidSource(pre(['language-mermaid'], ''))).toBeNull();
    expect(mermaidSource(pre(['language-mermaid'], '  \n'))).toBeNull();
    expect(mermaidSource(undefined)).toBeNull();
  });
});

describe('how a diagram is drawn', () => {
  it('follows the reader theme', () => {
    expect(mermaidConfig('light').theme).toBe('default');
    expect(mermaidConfig('dark').theme).toBe('dark');
  });

  it('treats the document as untrusted', () => {
    const config = mermaidConfig('light');
    expect(config.securityLevel).toBe('strict');
    expect(config.startOnLoad).toBe(false);
    expect(config.suppressErrorRendering).toBe(true);
    expect(config.htmlLabels).toBe(false);
    for (const key of ['securityLevel', 'secure', 'theme', 'themeCSS', 'fontFamily', 'htmlLabels', 'dompurifyConfig']) {
      expect(config.secure).toContain(key);
    }
  });
});

describe('fitting a diagram into the column', () => {
  it('shrinks a wide diagram only so far, then lets its box scroll', () => {
    expect(diagramStyle(2000)).toEqual({ width: 2000, maxWidth: '100%', minWidth: 1200 });
  });
});

describe('annotations inside a block', () => {
  const at = (start: number, end: number) => [{ start, end }];

  it('counts any overlap, and not mere adjacency', () => {
    expect(annotationsTouch(at(5, 8), 6, 20)).toBe(true);
    expect(annotationsTouch(at(0, 100), 6, 20)).toBe(true);
    expect(annotationsTouch(at(0, 6), 6, 20)).toBe(false);
    expect(annotationsTouch(at(20, 24), 6, 20)).toBe(false);
    expect(annotationsTouch([], 6, 20)).toBe(false);
  });
});

describe('what an error says', () => {
  it('keeps one short line', () => {
    expect(errorSummary(new Error('Parse error on line 2:\n...A-->\n---^\nExpecting'))).toBe('Parse error on line 2');
    expect(errorSummary('Importing a module script failed.')).toBe('Importing a module script failed.');
    expect(errorSummary(new Error('x'.repeat(500))).length).toBeLessThanOrEqual(121);
  });
});
