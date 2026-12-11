/**
 * Getting to text that is hidden behind its diagram.
 *
 * ⌘F and the annotation list both point into the document's text, and some of
 * that text is a mermaid block's source, not on screen while the diagram is. A
 * block marks itself with `data-source-hidden`; whoever needs the text asks it
 * to show it, with a DOM event, and the block answers *synchronously* so the
 * caller can measure and scroll straight away.
 */
import { NOT_ANNOTATABLE_CLASS } from '@recogito/text-annotator';

export const REVEAL_EVENT = 'mdnotate:reveal-source';
export const SOURCE_HIDDEN_ATTRIBUTE = 'data-source-hidden';

function hiddenBlockOf(node: Node): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest(`[${SOURCE_HIDDEN_ATTRIBUTE}]`) ?? null;
}

/** Show the source `node` is part of; whether it had to be shown. */
export function revealSource(node: Node): boolean {
  const block = hiddenBlockOf(node);
  block?.dispatchEvent(new CustomEvent(REVEAL_EVENT));
  return !!block;
}

/** Where a range is on the page: hidden text has no rectangle, its block does. */
export function rectOfRange(range: Range): DOMRect {
  return (hiddenBlockOf(range.startContainer) ?? range).getBoundingClientRect();
}

/** The text nodes annotation offsets are counted over (see `reanchor.ts`). */
function* annotatableNodes(root: Node): Generator<Text> {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, (node) =>
    node.parentElement?.closest(`.${NOT_ANNOTATABLE_CLASS}`) ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT,
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) yield node as Text;
}

/** The annotation offsets `element`'s text spans within `root`. */
export function annotatableRangeOf(root: Node, element: Node): [number, number] {
  let start = 0;
  let length = 0;
  for (const node of annotatableNodes(root)) {
    if (element.contains(node)) length += node.length;
    else if (length > 0) break;
    else start += node.length;
  }
  return [start, start + length];
}

/**
 * Show every hidden source an annotation reaches into. Returns the range of the
 * annotation's first text if anything had to be shown, null if nothing did.
 *
 * The caller scrolls to that range itself: the annotator has no rectangle for
 * text that was hidden until a moment ago, and its own `scrollIntoView` throws
 * for such an annotation until it has measured again.
 */
export function revealAnnotation(root: Node, start: number, end: number): Range | null {
  let offset = 0;
  let revealed = false;
  let first: Range | null = null;
  for (const node of annotatableNodes(root)) {
    if (offset >= end) break;
    if (offset + node.length > start) {
      if (!first) {
        first = document.createRange();
        first.setStart(node, Math.max(start - offset, 0));
        first.setEnd(node, Math.min(end - offset, node.length));
      }
      revealed = revealSource(node) || revealed;
    }
    offset += node.length;
  }
  return revealed ? first : null;
}
