import { describe, expect, it } from 'vitest';
import { posix } from 'node:path';
import { formatLocator, isRelativeDocumentLink, resolveDocumentLink } from '../src/lib/doc-locator';

describe('following a link in rendered Markdown', () => {
  const file = { kind: 'file', source: '/notes/主题/index.md' } as const;

  it.each([
    ['sibling.md', '/notes/主题/sibling.md'],
    ['../ref/./%E4%B8%AD%20%23%3F%25.txt?q=1#section', '/notes/ref/中 #?%.txt'],
    ['./index.md', file.source],
  ])('resolves %s against the source document', (href, expected) => {
    expect(isRelativeDocumentLink(href)).toBe(true);
    expect(formatLocator(resolveDocumentLink(file, href))).toBe(expected);
  });

  it.each([
    ['server:notes/index.md', '../api.md', 'server:api.md'],
    ['server:index.md', '../api.md', 'server:../api.md'],
    ['user@server:/notes/index.md', '../../api.md', 'user@server:/api.md'],
  ])('resolves links on the same SSH host as %s', (source, href, expected) => {
    expect(formatLocator(resolveDocumentLink({ kind: 'ssh', source }, href))).toBe(expected);
  });

  it('leaves other URL forms and in-page links to the existing link handler', () => {
    for (const href of [
      '',
      '#heading',
      '?q=1',
      'https://host/a.md',
      '//host/a.md',
      '/a.md',
      'mailto:a@b.test',
      'file:///a.md',
      'mdnotate://open?path=/a.md',
    ]) {
      expect(isRelativeDocumentLink(href)).toBe(false);
    }
  });

  it('uses the directory even if the source was opened through a Markdown symlink', () => {
    const canonicalSource = { kind: 'file', source: '/notes/current' } as const;
    expect(formatLocator(resolveDocumentLink(canonicalSource, 'related.md'))).toBe('/notes/related.md');
  });

  it('reports an unavailable base, unsupported document or malformed escape', () => {
    expect(() => resolveDocumentLink({ kind: 'clipboard', source: 'Title' }, 'a.md')).toThrow(/clipboard/i);
    expect(() => resolveDocumentLink(file, 'pic.png')).toThrow(/png/);
    expect(() => resolveDocumentLink(file, '%FF.md')).toThrow();
  });

  it('agrees with POSIX resolution for generated relative paths with a fixed seed', () => {
    let seed = 307;
    function next() {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return seed;
    }
    const choices = ['.', '..', 'docs', 'a b', '笔记', '#100%'];
    for (let i = 0; i < 100; i++) {
      const segments = Array.from({ length: next() % 9 }, () => choices[next() % choices.length]);
      segments.push('related.md');
      const href = segments.map(encodeURIComponent).join('/');
      expect(formatLocator(resolveDocumentLink(file, href))).toBe(
        posix.resolve(posix.dirname(file.source), ...segments),
      );
    }
  });
});
