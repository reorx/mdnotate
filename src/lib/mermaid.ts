/**
 * The pure rules around drawing mermaid code blocks.
 *
 * A diagram is drawn *beside* its source, never instead of it: the code block's
 * text stays in the document, hidden while the picture shows. Annotation
 * offsets count that text (see `reanchor.ts`), so removing it would strand
 * every annotation after the block, and would leave nothing to quote.
 */
import type { Element } from 'hast';
import type { MermaidConfig } from 'mermaid';
import type { ResolvedTheme } from './theme';

const MERMAID_CLASS = 'language-mermaid';

/** The source of a `<pre>` that holds a mermaid block; null for any other. */
export function mermaidSource(pre: Element | undefined): string | null {
  const code = pre?.children[0];
  if (code?.type !== 'element' || code.tagName !== 'code') return null;
  const classes = code.properties.className;
  if (!Array.isArray(classes) || !classes.some((name) => String(name).toLowerCase() === MERMAID_CLASS)) return null;
  const text = code.children[0];
  return text?.type === 'text' && text.value.trim() !== '' ? text.value : null;
}

/** System fonts: they are what both the measuring page and the <img> can use. */
const FONT = 'system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", sans-serif';

/**
 * A gantt chart takes its width from its surroundings, which here are off
 * screen. A fixed one makes it the same chart in every window.
 */
const GANTT_WIDTH = 800;

/**
 * Documents come from ssh, the clipboard and links, and the webview they render
 * in can call the app's commands. `strict` keeps scripts and click handlers
 * out; `secure` lists what a document's own `%%{init}%%` or front matter may not
 * change — the security level itself, anything that is free-form CSS (mermaid
 * lays a diagram out inside the live page before handing it back), HTML labels,
 * and the theme, which is the reader's to choose.
 */
export function mermaidConfig(theme: ResolvedTheme): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    // No error picture appended to the page: the block says what went wrong.
    suppressErrorRendering: true,
    secure: [
      'secure',
      'securityLevel',
      'startOnLoad',
      'maxTextSize',
      'maxEdges',
      'suppressErrorRendering',
      'dompurifyConfig',
      'themeCSS',
      'fontFamily',
      'altFontFamily',
      'htmlLabels',
      'theme',
      'darkMode',
    ],
    theme: theme === 'dark' ? 'dark' : 'default',
    // Plain SVG text. HTML labels need <foreignObject>, which WebKit draws
    // unreliably inside an <img>.
    htmlLabels: false,
    fontFamily: FONT,
    themeVariables: { fontFamily: FONT },
    gantt: { useWidth: GANTT_WIDTH },
  };
}

/** Below this share of its natural size a diagram's text stops being readable. */
const MIN_SCALE = 0.6;

/** Fit the column, shrinking as far as `MIN_SCALE`; past that its box scrolls. */
export function diagramStyle(width: number) {
  return { width, maxWidth: '100%', minWidth: Math.round(width * MIN_SCALE) };
}

/** Whether any annotation covers some of the text between `start` and `end`. */
export function annotationsTouch(
  annotations: readonly { start: number; end: number }[],
  start: number,
  end: number,
): boolean {
  return annotations.some((annotation) => annotation.start < end && annotation.end > start);
}

const MAX_ERROR = 120;

/** One short line out of whatever was thrown. Mermaid's parse errors are essays. */
export function errorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split('\n')[0].replace(/:\s*$/, '');
  return line.length > MAX_ERROR ? `${line.slice(0, MAX_ERROR)}…` : line;
}
