import type { TextAnnotation } from '@recogito/text-annotator';
import { renderAnnotationTemplate } from './template';

/**
 * One user annotation on the document. A highlight and a comment are the same
 * structure — a highlight is simply an annotation whose `comment` is null; the
 * UI distinguishes them, the data layer never does.
 */
export interface Annotation {
  id: string;
  quote: string;
  /** Character offsets over the rendered text of the reader container. */
  start: number;
  end: number;
  /** null = pure highlight; a string = highlighted with a comment. */
  comment: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * An annotation as it comes back from storage, tagged with the document content
 * it was anchored to.
 */
export interface StoredAnnotation extends Annotation {
  /** Hash of the document text the offsets were measured against. */
  docHash: string;
}

const COMMENT_PURPOSE = 'commenting';

export function toRecogitoAnnotation(annotation: Annotation): TextAnnotation {
  return {
    id: annotation.id,
    bodies:
      annotation.comment === null
        ? []
        : [
            {
              id: `${annotation.id}#comment`,
              annotation: annotation.id,
              purpose: COMMENT_PURPOSE,
              value: annotation.comment,
            },
          ],
    target: {
      annotation: annotation.id,
      selector: [{ quote: annotation.quote, start: annotation.start, end: annotation.end }],
    },
  };
}

type Passage = { quote: string; start: number; end: number };

/**
 * One passage out of what the library hands back. It cuts a selection at every
 * element that is not annotatable (an image, the switch and picture of a
 * mermaid block), one selector per piece. Those elements hold no counted text,
 * so the pieces are one passage whenever only whitespace lies between them;
 * pieces with words between them were picked separately, and the first stands.
 *
 * A piece of only whitespace (the line break beside a picture, where the mouse
 * was released) is not a passage of its own and must not lengthen the quote:
 * it is dropped unless nothing else is left.
 */
function passageOf(selectors: Passage[], text: string | undefined): Passage | null {
  const words = text === undefined ? selectors : selectors.filter((s) => text.slice(s.start, s.end).trim() !== '');
  const [first, ...rest] = [...(words.length > 0 ? words : selectors)].sort((a, b) => a.start - b.start);
  if (!first || text === undefined) return first ?? null;
  let end = first.end;
  for (const next of rest) {
    if (text.slice(end, next.start).trim() !== '') break;
    end = Math.max(end, next.end);
  }
  return end === first.end ? first : { quote: text.slice(first.start, end), start: first.start, end };
}

/**
 * The passage without the whitespace around it. Releasing the mouse on a
 * diagram or an image can leave the selection ending (or starting) on the line
 * break next to it, inside a single selector; the quote would then end in a
 * newline and the export gains an empty `> ` line. Offsets move with the quote.
 * A passage of nothing but whitespace is left alone.
 */
function trimmedPassage(passage: Passage): Passage {
  const lead = passage.quote.length - passage.quote.trimStart().length;
  const trail = passage.quote.length - passage.quote.trimEnd().length;
  if (lead + trail >= passage.quote.length) return passage;
  return {
    quote: passage.quote.slice(lead, passage.quote.length - trail),
    start: passage.start + lead,
    end: passage.end - trail,
  };
}

/** `text` is what offsets are counted in; without it only the first piece of a cut selection is kept. */
export function fromRecogitoAnnotation(annotation: TextAnnotation, now: number, text?: string): Annotation | null {
  const passage = passageOf(
    annotation.target.selector.filter((s) => typeof s.start === 'number' && typeof s.end === 'number'),
    text,
  );
  if (!passage) return null;
  const selector = trimmedPassage(passage);
  const comment = annotation.bodies.find((b) => b.purpose === COMMENT_PURPOSE)?.value ?? null;
  return {
    id: annotation.id,
    quote: selector.quote,
    start: selector.start,
    end: selector.end,
    comment,
    createdAt: now,
    updatedAt: now,
  };
}

export function sortAnnotations(annotations: Annotation[]): Annotation[] {
  return [...annotations].sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Sort stored annotations into the ones that still belong to this document and
 * the ones that no longer do.
 *
 * Offsets are measured over the rendered text, so an annotation made on
 * different content would point at whatever words now happen to sit at those
 * positions. Rather than highlight the wrong sentence, annotations whose hash
 * does not match are given up on.
 *
 * The exception is `legacyHash`: the same text under an earlier rendering, one
 * the reader can map onto the current rendering exactly (see `list-numbers`).
 * Those annotations are set aside to be moved. But only when none have moved
 * yet: a move the database only half-recorded leaves some at each hash, and
 * the two sets cannot be held together, each counting in a different text.
 */
export function splitStaleAnnotations(
  rows: StoredAnnotation[],
  docHash: string,
  legacyHash: string | null = null,
): { fresh: Annotation[]; legacy: Annotation[]; stale: StoredAnnotation[] } {
  const fresh: Annotation[] = [];
  const legacy: Annotation[] = [];
  const stale: StoredAnnotation[] = [];
  const movable = rows.every((row) => row.docHash !== docHash);
  for (const row of rows) {
    const { docHash: hash, ...annotation } = row;
    if (hash === docHash) fresh.push(annotation);
    else if (movable && legacyHash !== null && hash === legacyHash) legacy.push(annotation);
    else stale.push(row);
  }
  return { fresh: sortAnnotations(fresh), legacy: sortAnnotations(legacy), stale };
}

export function upsertAnnotation(annotations: Annotation[], annotation: Annotation): Annotation[] {
  const rest = annotations.filter((a) => a.id !== annotation.id);
  return sortAnnotations([...rest, annotation]);
}

export function removeAnnotation(annotations: Annotation[], id: string): Annotation[] {
  return annotations.filter((a) => a.id !== id);
}

export function setAnnotationComment(
  annotations: Annotation[],
  id: string,
  comment: string | null,
  now: number,
): Annotation[] {
  return annotations.map((a) => (a.id === id ? { ...a, comment, updatedAt: now } : a));
}

/**
 * One-line form of a quote or a comment, for the annotation sidebar: the line
 * breaks and indentation carried over from the rendered document would
 * otherwise blow a short quote up to the height of the panel.
 */
export function annotationPreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Serialize annotations to markdown: each one rendered with the annotation
 * template, in document order, joined with blank lines. Entries the template
 * renders to nothing are left out rather than joined as empty gaps.
 */
export function annotationsToMarkdown(annotations: Annotation[], template: string): string {
  return sortAnnotations(annotations)
    .map((a) => renderAnnotationTemplate(template, { highlight: a.quote, comment: a.comment ?? '' }))
    .filter((entry) => entry.trim() !== '')
    .join('\n\n');
}
