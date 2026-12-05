/**
 * HTML sanitizer built on the Workers-native HTMLRewriter (no dependencies).
 *
 * Allow-list based: unknown tags are unwrapped (their text is kept), dangerous
 * tags are removed with their content, and every attribute that is not
 * explicitly allowed is dropped. Links are limited to http(s), mailto and tel.
 */

const ALLOWED_TAGS = new Set([
  'a',
  'b',
  'blockquote',
  'br',
  'code',
  'del',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'ins',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  's',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'u',
  'ul',
]);

const DROP_WITH_CONTENT = new Set([
  'applet',
  'audio',
  'base',
  'button',
  'canvas',
  'dialog',
  'embed',
  'form',
  'frame',
  'frameset',
  'head',
  'iframe',
  'input',
  'link',
  'math',
  'meta',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'option',
  'plaintext',
  'portal',
  'script',
  'select',
  'source',
  'style',
  'svg',
  'template',
  'textarea',
  'title',
  'track',
  'video',
  'xmp',
]);

const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'target', 'title']),
  img: new Set(['src', 'alt', 'width', 'height', 'title']),
  li: new Set(['data-list']),
  ol: new Set(['start']),
};

const GLOBAL_ATTRS = new Set(['dir', 'lang', 'class']);

const BLOCK_TAGS = new Set([
  'p',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'hr',
  'ul',
  'ol',
  'div',
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  laquo: '«',
  raquo: '»',
  copy: '©',
  reg: '®',
  trade: '™',
  zwnj: '‌',
  zwj: '‍',
  rlm: '‏',
  lrm: '‎',
};

export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (match, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? match;
  });
}

export function escapeHtml(input: string): string {
  return input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Converts plain text into safe HTML, keeping line breaks. */
export function textToHtml(text: string): string {
  return escapeHtml(text).replace(/\r\n|\r|\n/g, '<br>');
}

/** Returns a cleaned URL, or null when the URL is not safe to keep. */
export function safeUrl(raw: string, kind: 'link' | 'image'): string | null {
  // eslint-disable-next-line no-control-regex
  const value = decodeEntities(raw)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!value) return null;
  const encode = (v: string) =>
    v.replace(/"/g, '%22').replace(/'/g, '%27').replace(/</g, '%3C').replace(/>/g, '%3E').replace(/\s/g, '%20');

  const compact = value.replace(/\s+/g, '');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  if (scheme) {
    const allowed = kind === 'image' ? ['http', 'https'] : ['http', 'https', 'mailto', 'tel'];
    return allowed.includes(scheme) ? encode(value) : null;
  }
  // Without a scheme only same-site links are kept: "/path", "?query", "#anchor".
  if (kind === 'link' && /^[/#?]/.test(value) && !value.startsWith('//')) return encode(value);
  return null;
}

function cleanAttributes(el: Element): void {
  const tag = el.tagName;
  const allowed = TAG_ATTRS[tag];
  const names: string[] = [];
  for (const attr of el.attributes) {
    const name = attr[0];
    if (name) names.push(name.toLowerCase());
  }

  for (const name of names) {
    const value = el.getAttribute(name) ?? '';
    if (!(allowed?.has(name) || GLOBAL_ATTRS.has(name))) {
      el.removeAttribute(name);
      continue;
    }
    switch (name) {
      case 'href': {
        const url = safeUrl(value, 'link');
        if (url === null) el.removeAttribute(name);
        else el.setAttribute(name, url);
        break;
      }
      case 'src': {
        const url = safeUrl(value, 'image');
        if (url === null) el.removeAttribute(name);
        else el.setAttribute(name, url);
        break;
      }
      case 'target':
        if (value !== '_blank') el.removeAttribute(name);
        break;
      case 'dir':
        if (!['ltr', 'rtl', 'auto'].includes(value.toLowerCase())) el.removeAttribute(name);
        break;
      case 'lang':
        if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(value)) el.removeAttribute(name);
        break;
      case 'class': {
        const classes = value.split(/\s+/).filter((c) => /^ql-[a-z0-9-]{1,40}$/.test(c));
        if (classes.length === 0) el.removeAttribute(name);
        else el.setAttribute(name, classes.join(' '));
        break;
      }
      case 'width':
      case 'height':
      case 'start':
        if (!/^\d{1,5}$/.test(value)) el.removeAttribute(name);
        break;
      case 'data-list':
        if (!['bullet', 'ordered', 'checked', 'unchecked'].includes(value)) el.removeAttribute(name);
        break;
      default:
        break;
    }
  }

  if (tag === 'a') {
    if (el.getAttribute('target') === '_blank' || el.hasAttribute('href')) {
      el.setAttribute('rel', 'noopener noreferrer nofollow');
    }
  }
}

async function rewrite(html: string, rewriter: HTMLRewriter): Promise<string> {
  const res = rewriter.transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  return res.text();
}

export async function sanitizeHtml(html: string): Promise<string> {
  const rewriter = new HTMLRewriter()
    .onDocument({
      comments(c) {
        c.remove();
      },
      doctype() {
        /* doctype is dropped by the fragment output below */
      },
    })
    .on('*', {
      element(el) {
        const tag = el.tagName;
        if (DROP_WITH_CONTENT.has(tag)) {
          el.remove();
          return;
        }
        if (!ALLOWED_TAGS.has(tag)) {
          el.removeAndKeepContent();
          return;
        }
        cleanAttributes(el);
      },
    });
  const out = await rewrite(html, rewriter);
  return out.replace(/^\s*<!doctype[^>]*>/i, '').trim();
}

/** Plain-text rendering of (already sanitized) HTML. */
export async function htmlToText(html: string): Promise<string> {
  const parts: string[] = [];
  const rewriter = new HTMLRewriter()
    .onDocument({
      // Document-level text handler also sees text that is not inside any element.
      text(t) {
        parts.push(t.text);
      },
    })
    .on('*', {
      element(el) {
        const tag = el.tagName;
        if (tag === 'br') parts.push('\n');
        if (tag === 'li') parts.push('\n• ');
        else if (BLOCK_TAGS.has(tag)) parts.push('\n');
        if (BLOCK_TAGS.has(tag) && tag !== 'li' && tag !== 'hr' && !el.removed) {
          try {
            el.onEndTag(() => {
              parts.push('\n');
            });
          } catch {
            /* void elements have no end tag */
          }
        }
      },
    });
  await rewrite(html, rewriter);
  return decodeEntities(parts.join(''))
    .replace(/ /g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface PreparedBody {
  body: string;
  bodyText: string;
}

/** Sanitizes an incoming body. `format: "text"` escapes the input and keeps newlines. */
export async function prepareBody(input: string, format: 'html' | 'text'): Promise<PreparedBody> {
  const body = format === 'text' ? textToHtml(input) : await sanitizeHtml(input);
  const bodyText = format === 'text' ? input.trim() : await htmlToText(body);
  return { body, bodyText };
}
