// @vitest-environment jsdom
// A flowchart image node is an <image href="https://…"> inside the SVG. An SVG
// shown through <img> loads nothing it points at, so the address is replaced by
// the picture's own bytes — and only ever by bytes that are really a picture.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { embedDiagramImages, loadImageAsDataUrl, toDiagramImage } from '../src/lib/mermaid-render';

const svgWith = (...images: string[]) =>
  `<svg viewBox="0 0 100 100"><g>${images.map((href) => `<image href="${href}" width="10" height="10"></image>`).join('')}<text>label</text></g></svg>`;
const hrefsOf = (markup: string) =>
  [...new DOMParser().parseFromString(markup, 'text/html').querySelectorAll('image')].map((i) => i.getAttribute('href'));

describe('embedDiagramImages', () => {
  it('replaces a web address with what the loader returns', async () => {
    const load = vi.fn(async () => 'data:image/png;base64,AAAA');
    const out = await embedDiagramImages(svgWith('https://example.com/a.png'), load);
    expect(load).toHaveBeenCalledWith('https://example.com/a.png');
    expect(hrefsOf(out)).toEqual(['data:image/png;base64,AAAA']);
  });

  it('takes the address off an image that cannot be loaded, whether it says so or throws', async () => {
    const load = async (url: string) => {
      if (url.endsWith('throws.png')) throw new Error('CORS');
      return null;
    };
    const out = await embedDiagramImages(svgWith('http://x.test/none.png', 'http://x.test/throws.png'), load);
    expect(hrefsOf(out)).toEqual([null, null]);
  });

  it('leaves data: images and diagrams without images alone, and asks for nothing', async () => {
    const load = vi.fn(async () => 'data:image/png;base64,ZZZZ');
    const plain = svgWith('data:image/png;base64,AAAA', 'javascript:alert(1)', 'file:///etc/passwd');
    expect(await embedDiagramImages(plain, load)).toBe(plain);
    const none = '<svg viewBox="0 0 1 1"></svg>';
    expect(await embedDiagramImages(none, load)).toBe(none);
    expect(load).not.toHaveBeenCalled();
  });

  it('gives toDiagramImage an SVG whose picture survives serialization', async () => {
    const out = await embedDiagramImages(svgWith('https://example.com/a.png'), async () => 'data:image/png;base64,AAAA');
    const { url } = toDiagramImage(out);
    expect(decodeURIComponent(url)).toContain('href="data:image/png;base64,AAAA"');
  });
});

describe('loadImageAsDataUrl', () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (body: BodyInit, type: string | null, status = 200) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status, headers: type ? { 'content-type': type } : {} })),
    );

  it('returns the bytes as a data URL and sends nothing of the app along', async () => {
    reply(new Uint8Array([1, 2, 3]), 'image/PNG; charset=binary');
    expect(await loadImageAsDataUrl('https://example.com/a.png')).toBe('data:image/png;base64,AQID');
    const init = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
  });

  it('refuses what is not a picture, a failed reply and an oversized one', async () => {
    reply('<html></html>', 'text/html');
    expect(await loadImageAsDataUrl('https://example.com/a')).toBeNull();
    reply(new Uint8Array([1]), null);
    expect(await loadImageAsDataUrl('https://example.com/a')).toBeNull();
    reply(new Uint8Array([1]), 'image/png', 404);
    expect(await loadImageAsDataUrl('https://example.com/a')).toBeNull();
    reply(new Uint8Array(5 * 1024 * 1024 + 1), 'image/png');
    expect(await loadImageAsDataUrl('https://example.com/a')).toBeNull();
  });
});
