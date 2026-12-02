import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import { remarkHtmlTables } from '../src/lib/html-tables';
import { annotationContentHash, hashText, preListNumbersHash } from '../src/lib/recent-docs';

function render(text: string) {
  return renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkGfm, remarkHtmlTables]}>{text}</ReactMarkdown>);
}

const table =
  '<table>\n<tr><th>类别</th><th colspan="2">内容</th></tr>\n' +
  '<tr><td rowspan="2">安全</td><td></td><td>甲 &amp; 乙</td></tr>\n<tr><td>丙</td><td>丁</td></tr>\n</table>';

describe('HTML tables in Markdown', () => {
  it('renders OCR headers, merged cells and empty cells in document order', () => {
    const html = render('# 指引\n\n' + table + '\n\n**下一节**');
    expect(html).toContain('<h1>指引</h1>');
    expect(html).toContain('<table>');
    expect(html).toContain('<th colSpan="2">内容</th>');
    expect(html).toContain('<td rowSpan="2">安全</td><td></td><td>甲 &amp; 乙</td>');
    expect(html).toContain('<strong>下一节</strong>');
  });

  it('supports caption, row groups, cell formatting and blank lines between rows', () => {
    const html = render(
      '<TABLE>\n<caption>记录</caption>\n<thead><tr><th>A</th></tr></thead>\n\n' +
        '<tbody><tr><td><strong>B</strong><br>C</td></tr></tbody>\n</TABLE>',
    );
    expect(html).toContain('<caption>记录</caption>');
    expect(html).toContain('<thead><tr><th>A</th></tr></thead>');
    expect(html).toContain('<tbody><tr><td><strong>B</strong><br/>C</td></tr></tbody>');
  });

  it('keeps surrounding raw HTML literal and creates only passive table content', () => {
    const html = render(
      '<table class="layout"><tr><td style="color:red" onclick="f()">' +
        '<span>Hello</span><script>hidden()</script><img src="external"><a href="external">there</a>' +
        '</td></tr></table><aside>after</aside>',
    );
    expect(html).toContain('<td>Hellothere</td>');
    expect(html).toContain('&lt;aside&gt;after&lt;/aside&gt;');
    expect(html).not.toMatch(/layout|color:red|onclick|hidden\(\)|external/);
  });

  it('versions only converted tables, including in quotes, alongside earlier revisions', () => {
    const quoted = table
      .split('\n')
      .map((line) => '> ' + line)
      .join('\n');
    const affected = '---\nx: 1\n---\n![[a.png]]\n\n' + quoted;
    expect(render(quoted)).toContain('<table>');
    const hash = annotationContentHash(affected, 'markdown');
    expect(hash).toBe(hashText(affected) + ':front-matter-v1:list-numbers-v1:obsidian-images-v1:html-tables-v1');
    expect(preListNumbersHash(hash)).toBeNull();
    expect(annotationContentHash(table, 'text')).toBe(hashText(table));
    for (const source of [
      '`<table>`',
      '```html\n' + table + '\n```',
      '    ' + table.replaceAll('\n', '\n    '),
      '<table>unfinished',
      '| A |\n|---|\n| B |',
    ]) {
      expect(annotationContentHash(source, 'markdown')).toBe(hashText(source) + ':list-numbers-v1');
    }
    expect(render('```html\n' + table + '\n```')).toContain('&lt;table&gt;');
    expect(render('| A |\n|---|\n| B |')).toContain('<td>B</td>');
    const yamlOnly = '---\nexample: "<table></table>"\n---\nplain';
    expect(annotationContentHash(yamlOnly, 'markdown')).toBe(hashText(yamlOnly) + ':front-matter-v1:list-numbers-v1');
  });

  it('preserves the order and spans of generated cell sequences (fixed seed)', () => {
    let seed = 412;
    for (let sample = 0; sample < 24; sample++) {
      const cells = Array.from({ length: sample + 1 }, (_, i) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return { span: (seed % 9) + 1, text: seed % 3 ? '内容' + i : '' };
      });
      const source = cells.map((c) => '<td colspan="' + c.span + '">' + c.text + '</td>').join('');
      const html = render('<table><tr>' + source + '</tr></table>');
      expect(
        [...html.matchAll(/<td colSpan="(\d+)">([^<]*)<\/td>/g)].map((m) => ({ span: Number(m[1]), text: m[2] })),
      ).toEqual(cells);
    }
  });
});
