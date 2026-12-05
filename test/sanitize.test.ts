import { describe, expect, it } from 'vitest';
import { htmlToText, prepareBody, safeUrl, sanitizeHtml } from '../src/lib/sanitize';

describe('sanitizeHtml', () => {
  it('removes scripts, styles and dangerous containers with their content', async () => {
    const out = await sanitizeHtml(
      '<p>a</p><script>alert(1)</script><style>p{}</style><iframe src="x"></iframe><svg><g onload="x"/></svg><b>b</b>',
    );
    expect(out).toBe('<p>a</p><b>b</b>');
  });

  it('drops event handlers and unknown attributes', async () => {
    const out = await sanitizeHtml(
      '<p onclick="x()" style="color:red" id="a">t</p><img src="https://e.com/a.png" onerror="alert(1)">',
    );
    expect(out).toBe('<p>t</p><img src="https://e.com/a.png">');
  });

  it('blocks javascript: and data: links, including entity-encoded schemes', async () => {
    const out = await sanitizeHtml(
      '<a href="javascript:alert(1)">1</a><a href="jav&#x61;script:alert(1)">2</a><a href=" JaVaScRiPt:alert(1)">3</a><a href="data:text/html,x">4</a><img src="data:image/png;base64,AAAA">',
    );
    expect(out).not.toMatch(/javascript|data:/i);
    expect(out).toContain('<a>1</a>');
  });

  it('keeps safe links and forces rel on them', async () => {
    const out = await sanitizeHtml(
      '<a href="https://example.com/a?b=1" target="_blank">x</a><a href="/local">y</a><a href="mailto:a@b.c" target="_top">z</a>',
    );
    expect(out).toContain('href="https://example.com/a?b=1"');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer nofollow"');
    expect(out).toContain('href="/local"');
    expect(out).not.toContain('_top');
  });

  it('unwraps unknown tags but keeps their text', async () => {
    expect(await sanitizeHtml('<div><custom>hi</custom> <font color="red">there</font></div>')).toBe('hi there');
  });

  it('keeps formatting, Quill list markers, RTL direction and ql- classes only', async () => {
    const html =
      '<ol><li data-list="bullet" class="ql-indent-1 evil">x</li></ol><p dir="rtl" class="ql-align-right ql-direction-rtl x">سلام</p>';
    const out = await sanitizeHtml(html);
    expect(out).toBe(
      '<ol><li data-list="bullet" class="ql-indent-1">x</li></ol><p dir="rtl" class="ql-align-right ql-direction-rtl">سلام</p>',
    );
  });

  it('removes comments', async () => {
    expect(await sanitizeHtml('a<!-- <script>x</script> -->b')).toBe('ab');
  });
});

describe('safeUrl', () => {
  it('accepts http(s), mailto, tel and same-site links', () => {
    expect(safeUrl('https://x.com', 'link')).toBe('https://x.com');
    expect(safeUrl('tel:+46700000000', 'link')).toBe('tel:+46700000000');
    expect(safeUrl('#top', 'link')).toBe('#top');
  });
  it('rejects protocol-relative, scheme-less and unknown schemes', () => {
    expect(safeUrl('//evil.com', 'link')).toBeNull();
    expect(safeUrl('evil.com', 'link')).toBeNull();
    expect(safeUrl('vbscript:x', 'link')).toBeNull();
    expect(safeUrl('/a.png', 'image')).toBeNull();
  });
});

describe('plain text', () => {
  it('extracts readable text with list bullets and decoded entities', async () => {
    const text = await htmlToText('<p>Order &amp; invoice</p><ul><li>One</li><li>Two</li></ul><p>a<br>b&nbsp;c</p>');
    expect(text).toBe('Order & invoice\n\n• One\n• Two\n\na\nb c');
  });

  it('format=text escapes HTML and keeps newlines', async () => {
    const out = await prepareBody('5 < 6 & <b>not bold</b>\nnext line', 'text');
    expect(out.body).toBe('5 &lt; 6 &amp; &lt;b&gt;not bold&lt;/b&gt;<br>next line');
    expect(out.bodyText).toBe('5 < 6 & <b>not bold</b>\nnext line');
  });
});
