/**
 * A mermaid code block: the diagram, with the source one click away.
 *
 * The `<pre>` is the one Markdown would have rendered anyway, in the same place
 * and with the same text, only hidden while the diagram shows. Everything added
 * around it is `not-annotatable`, so annotation offsets are what they were.
 */
import type { Element } from 'hast';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import type { ExtraProps } from 'react-markdown';
import { annotationsTouch, diagramStyle, errorSummary, mermaidSource } from '../lib/mermaid';
import { renderDiagram, type DiagramImage } from '../lib/mermaid-render';
import { annotatableRangeOf, REVEAL_EVENT, SOURCE_HIDDEN_ATTRIBUTE } from '../lib/mermaid-reveal';
import { useAppStore } from '../store';

type PreProps = ComponentProps<'pre'>;

/**
 * The reader's `<pre>`. Defined here, at module level, rather than inside the
 * reader's `components` memo: a new function identity there would remount every
 * code block, replacing the text nodes highlights are anchored to.
 */
export function MarkdownPre({ node, ...props }: PreProps & ExtraProps) {
  const source = mermaidSource(node as Element | undefined);
  return source === null ? <pre {...props} /> : <MermaidBlock source={source} preProps={props} />;
}

/** A line of the block's own words, kept out of the document's text nodes. */
function Label({ className, text }: { className: string; text: string }) {
  return <span role="status" aria-label={text} data-label={text} className={`mermaid-label ${className}`} />;
}

const SOURCE_MODES = [
  { label: 'Diagram', source: false },
  { label: 'Source', source: true },
];

function MermaidBlock({ source, preProps }: { source: string; preProps: PreProps }) {
  // Read here and not passed down: the reader must not rebuild its Markdown on
  // a theme change.
  const theme = useAppStore((s) => s.resolvedTheme);
  const annotationsReady = useAppStore((s) => s.annotationsHash === s.doc?.contentHash);
  const [wantsSource, setWantsSource] = useState(false);
  const [image, setImage] = useState<DiagramImage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const blockRef = useRef<HTMLDivElement | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const diagramRef = useRef<HTMLDivElement | null>(null);
  const showingSource = wantsSource || error !== null;

  // The old picture stays up while the new one is drawn, so a theme change does
  // not flash the page.
  useEffect(() => {
    let active = true;
    renderDiagram(source, theme).then(
      (next) => {
        if (!active) return;
        setImage(next);
        setError(null);
      },
      (failure) => {
        if (!active) return;
        setImage(null);
        setError(errorSummary(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [source, theme]);

  // A block that already carries annotations opens on its source: highlights
  // cannot be drawn on the picture. Decided when the annotations arrive, not on
  // every change to them — highlighting across a diagram does not flip it.
  useLayoutEffect(() => {
    const block = blockRef.current;
    const root = block?.closest('article');
    if (!annotationsReady || !root || !preRef.current) return;
    const { annotations } = useAppStore.getState();
    if (annotations.length === 0) return;
    const [start, end] = annotatableRangeOf(root, preRef.current);
    if (annotationsTouch(annotations, start, end)) setWantsSource(true);
  }, [annotationsReady, source]);

  useEffect(() => {
    const block = blockRef.current;
    if (!block) return;
    // The DOM is changed here as well as the state: whoever asked is about to
    // measure the text, and cannot wait for a render.
    const reveal = () => {
      block.removeAttribute(SOURCE_HIDDEN_ATTRIBUTE);
      if (preRef.current) preRef.current.hidden = false;
      // Gone too, or what is measured now moves once it leaves: WebKit does
      // not anchor the scroll position across such a change.
      if (diagramRef.current) diagramRef.current.hidden = true;
      setWantsSource(true);
    };
    block.addEventListener(REVEAL_EVENT, reveal);
    return () => block.removeEventListener(REVEAL_EVENT, reveal);
  }, []);

  // Highlights are painted from measured rectangles. The annotator re-measures
  // when the document changes size, which a switch between two things of the
  // same height does not; a resize event covers that.
  const shownBefore = useRef(showingSource);
  useEffect(() => {
    if (shownBefore.current === showingSource) return;
    shownBefore.current = showingSource;
    window.dispatchEvent(new Event('resize'));
  }, [showingSource]);

  return (
    <div ref={blockRef} className="mermaid-block" {...(showingSource ? {} : { [SOURCE_HIDDEN_ATTRIBUTE]: '' })}>
      {/* No text nodes in here: the annotator paints a rectangle for every one a
        highlight runs past, not-annotatable or not. Words are drawn by the
        stylesheet from `data-label`. */}
      <div className="not-annotatable mermaid-bar" contentEditable={false}>
        {error !== null ? (
          <Label className="mermaid-error" text={`Diagram unavailable: ${error}`} />
        ) : (
          <div className="mermaid-modes" role="group" aria-label="Diagram or source">
            {SOURCE_MODES.map((mode) => (
              <button
                key={mode.label}
                type="button"
                aria-label={mode.label}
                aria-pressed={showingSource === mode.source}
                data-label={mode.label}
                onClick={() => setWantsSource(mode.source)}
              />
            ))}
          </div>
        )}
      </div>
      <div ref={diagramRef} className="not-annotatable mermaid-diagram" contentEditable={false} hidden={showingSource}>
        {image ? (
          <img
            src={image.url}
            alt="Mermaid diagram"
            width={image.width}
            height={image.height}
            style={diagramStyle(image.width)}
            draggable={false}
            onError={() => setError('The diagram image cannot be displayed')}
          />
        ) : (
          <Label className="text-neutral-500" text="Drawing diagram…" />
        )}
      </div>
      <pre {...preProps} ref={preRef} hidden={!showingSource} />
    </div>
  );
}
