/**
 * Convert block HTML tables to ordinary reader elements. Parse the fragment
 * off-DOM, then build HAST from an allowlist: source HTML never reaches the
 * webview as markup. CommonMark already distinguishes HTML blocks from code
 * samples and strips list / blockquote prefixes for us.
 */
import type { ElementContent, Properties } from 'hast';
import type { Parent, Root, RootContent } from 'mdast';
import { parseFragment, type DefaultTreeAdapterTypes as Html } from 'parse5';
import { convertBoxTables } from './box-table';
import { parseReaderMarkdown } from './obsidian-images';

const tableStart = /<table(?=[\s/>])/i;
const tableEnd = /<\/table\s*>/i;
const elements = new Set([
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'p',
  'br',
  'strong',
  'em',
  'b',
  'i',
  'code',
  'sub',
  'sup',
  's',
  'u',
]);
const omitContents = new Set(['script', 'style', 'template', 'iframe', 'noscript']);

function cellProperties(cell: Html.Element): Properties {
  const properties: Properties = {};
  for (const { name, value } of cell.attrs) {
    if (name === 'colspan' || name === 'rowspan') {
      const span = Number(value);
      if (/^\d+$/.test(value) && Number.isSafeInteger(span) && (name === 'rowspan' || span > 0)) {
        properties[name === 'colspan' ? 'colSpan' : 'rowSpan'] = span;
      }
    }
    if (name === 'scope' && /^(row|col|rowgroup|colgroup)$/.test(value)) properties.scope = value;
  }
  return properties;
}

function cellContent(node: Html.ChildNode): ElementContent[] {
  if ('value' in node) return [{ type: 'text', value: node.value }];
  if (!('tagName' in node) || omitContents.has(node.tagName)) return [];
  const children = node.childNodes.flatMap(cellContent);
  if (!elements.has(node.tagName)) return children;
  const properties = node.tagName === 'td' || node.tagName === 'th' ? cellProperties(node) : {};
  return [{ type: 'element', tagName: node.tagName, properties, children }];
}

/** Copy text outside each closed table verbatim, even within the same HTML block. */
function parseTables(source: string): RootContent[] {
  const result: RootContent[] = [];
  let offset = 0;
  for (const node of parseFragment(source, { sourceCodeLocationInfo: true }).childNodes) {
    if (!('tagName' in node) || node.tagName !== 'table') continue;
    const location = node.sourceCodeLocation;
    if (!location?.endTag) continue;
    if (location.startOffset > offset) result.push({ type: 'html', value: source.slice(offset, location.startOffset) });
    result.push({
      type: 'paragraph',
      children: [],
      data: { hName: 'table', hChildren: node.childNodes.flatMap(cellContent) },
    });
    offset = location.endOffset;
  }
  if (offset && offset < source.length) result.push({ type: 'html', value: source.slice(offset) });
  return result;
}

function convertTables(parent: Parent): boolean {
  let converted = false;
  for (let i = 0; i < parent.children.length; i++) {
    const node = parent.children[i];
    if (node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem') {
      if (convertTables(node)) converted = true;
    }
    if (node.type !== 'html' || !tableStart.test(node.value)) continue;

    // A blank line between rows ends a CommonMark HTML block. Reassemble
    // adjacent HTML blocks up to the closing tag, staying in this container.
    let end = i;
    let part = node;
    const parts = [node.value];
    while (!tableEnd.test(part.value)) {
      const next = parent.children[end + 1];
      if (next?.type !== 'html') break;
      end++;
      parts.push(next.value);
      part = next;
    }
    if (tableEnd.test(part.value)) {
      const tables = parseTables(parts.join('\n\n'));
      if (tables.length) {
        parent.children.splice(i, parts.length, ...tables);
        end = i + tables.length - 1;
        converted = true;
      }
    }
    i = end;
  }
  return converted;
}

export function remarkHtmlTables() {
  return (tree: Root) => {
    convertTables(tree);
  };
}

/** Only documents whose rendered text changes need to invalidate stored anchors. */
export function hasHtmlTables(body: string): boolean {
  return tableStart.test(body) && tableEnd.test(body) && convertTables(parseReaderMarkdown(convertBoxTables(body)));
}
