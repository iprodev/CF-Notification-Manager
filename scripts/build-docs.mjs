// Builds the online documentation from docs/guide.md and docs/openapi.mjs:
//   public/docs/index.html   human-readable docs
//   public/llms.txt          short guide for AI agents
//   public/llms-full.txt     full docs as Markdown (guide + generated API reference)
//   public/openapi.json      OpenAPI 3.1 spec
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import { spec } from '../docs/openapi.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const write = (p, content) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), content);
};

// ─── API reference generated from the OpenAPI spec ────────────────────────────

const resolve = (schema) => {
  if (!schema?.$ref) return schema ?? {};
  const name = schema.$ref.split('/').pop();
  return resolve(spec.components.schemas[name] ?? spec.components.responses[name]);
};

const typeOf = (schema) => {
  const s = resolve(schema);
  if (s.const !== undefined) return `\`${JSON.stringify(s.const)}\``;
  if (s.enum) return s.enum.map((v) => `\`${v}\``).join(' \\| ');
  if (Array.isArray(s.type)) return s.type.join(' \\| ');
  if (s.type === 'array') return `array of ${typeOf(s.items)}`;
  return s.type ?? 'object';
};

const cell = (text) =>
  String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, ' ');

function constraints(schema) {
  const s = resolve(schema);
  const parts = [];
  if (s.minLength !== undefined || s.maxLength !== undefined)
    parts.push(`length ${s.minLength ?? 0}–${s.maxLength ?? '∞'}`);
  if (s.minimum !== undefined || s.maximum !== undefined) parts.push(`${s.minimum ?? '…'}–${s.maximum ?? '…'}`);
  if (s.minItems !== undefined || s.maxItems !== undefined) parts.push(`${s.minItems ?? 0}–${s.maxItems ?? '∞'} items`);
  if (s.default !== undefined) parts.push(`default \`${s.default}\``);
  if (s.pattern) parts.push(`pattern \`${s.pattern}\``);
  return parts.join(', ');
}

function fieldsTable(schema) {
  const s = resolve(schema);
  const props = Object.entries(s.properties ?? {});
  if (props.length === 0) return '';
  const required = new Set(s.required ?? []);
  const rows = props.map(
    ([name, prop]) =>
      `| \`${name}\` | ${typeOf(prop)} | ${required.has(name) ? 'yes' : 'no'} | ${cell(
        [resolve(prop).description, constraints(prop)].filter(Boolean).join(' — '),
      )} |`,
  );
  return ['| Field | Type | Required | Notes |', '|---|---|---|---|', ...rows].join('\n');
}

function referenceMarkdown() {
  const out = ['## API reference', '', 'Generated from [`/openapi.json`](/openapi.json).', ''];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(item)) {
      const auth = op.security?.length ? '🔒 Requires `Authorization: Bearer <token>`' : 'Public — no token needed';
      out.push(`### ${method.toUpperCase()} ${path}`, '', `**${op.summary}.** ${auth}.`, '');
      if (op.description) out.push(op.description, '');

      const params = op.parameters ?? [];
      if (params.length) {
        out.push('| Parameter | In | Required | Type | Notes |', '|---|---|---|---|---|');
        for (const p of params) {
          out.push(
            `| \`${p.name}\` | ${p.in} | ${p.required ? 'yes' : 'no'} | ${typeOf(p.schema)} | ${cell(
              [p.description, constraints(p.schema)].filter(Boolean).join(' — '),
            )} |`,
          );
        }
        out.push('');
      }

      const body = op.requestBody?.content?.['application/json'];
      if (body) {
        out.push('**Request body** (`application/json`):', '', fieldsTable(body.schema), '');
        if (body.example) out.push('```json', JSON.stringify(body.example, null, 2), '```', '');
      }

      const responses = Object.entries(op.responses ?? {})
        .map(([code, r]) => `\`${code}\` ${resolve(r).description ?? ''}`.trim())
        .join(' · ');
      out.push(`**Responses:** ${responses}`, '');
    }
  }
  return out.join('\n');
}

// ─── Markdown → HTML ──────────────────────────────────────────────────────────

const slugify = (text) =>
  text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z]+;/g, '')
    .replace(/[^a-z0-9\s{}/-]/g, '')
    .trim()
    .replace(/[\s/{}]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

function renderHtml(markdown) {
  const toc = [];
  const used = new Map();
  const md = new Marked({ gfm: true });
  md.use({
    renderer: {
      heading({ tokens, depth, text }) {
        const html = this.parser.parseInline(tokens);
        let id = slugify(text);
        const n = used.get(id) ?? 0;
        used.set(id, n + 1);
        if (n) id = `${id}-${n}`;
        if (depth === 2 || depth === 3) toc.push({ depth, id, html });
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${html}</h${depth}>\n`;
      },
    },
  });
  const body = md
    .parse(markdown)
    .replace(/<table>/g, '<div class="table-wrap"><table>')
    .replace(/<\/table>/g, '</table></div>');
  return { body, toc };
}

const CSS = `
:root { color-scheme: light dark; --fg:#111827; --muted:#6b7280; --bg:#ffffff; --side:#f9fafb; --line:#e5e7eb; --code:#f3f4f6; --accent:#4f46e5; }
@media (prefers-color-scheme: dark) { :root { --fg:#e5e7eb; --muted:#9ca3af; --bg:#0f1115; --side:#151821; --line:#2a2f3a; --code:#1b1f29; --accent:#a5b4fc; } }
* { box-sizing: border-box; }
html { scroll-padding-top: 72px; }
body { margin:0; font:16px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,"Vazirmatn",sans-serif; color:var(--fg); background:var(--bg); }
header { position:sticky; top:0; z-index:5; display:flex; align-items:center; gap:16px; padding:12px 20px; background:var(--bg); border-bottom:1px solid var(--line); }
header .brand { display:flex; align-items:center; gap:10px; font-weight:650; color:inherit; text-decoration:none; }
header .logo { width:28px; height:28px; border-radius:8px; background:var(--accent); color:#fff; display:grid; place-items:center; font-size:14px; }
header nav { margin-left:auto; display:flex; gap:14px; flex-wrap:wrap; font-size:14px; }
header nav a { color:var(--muted); text-decoration:none; } header nav a:hover { color:var(--accent); }
.layout { display:grid; grid-template-columns:270px minmax(0,1fr); max-width:1280px; margin:0 auto; }
aside { position:sticky; top:57px; align-self:start; max-height:calc(100vh - 57px); overflow:auto; padding:20px 16px 40px; border-right:1px solid var(--line); background:var(--side); font-size:14px; }
aside a { display:block; padding:3px 8px; border-radius:6px; color:var(--muted); text-decoration:none; }
aside a:hover { color:var(--fg); background:var(--code); }
aside a.h3 { padding-left:22px; font-size:13px; }
aside a.h3 code { font-size:12px; }
main { padding:24px 40px 80px; min-width:0; }
main h1 { font-size:32px; letter-spacing:-0.02em; margin:8px 0 12px; }
main h2 { font-size:24px; margin:48px 0 12px; padding-top:12px; border-top:1px solid var(--line); }
main h3 { font-size:18px; margin:32px 0 8px; }
.anchor { float:left; margin-left:-20px; padding-right:4px; color:var(--line); text-decoration:none; visibility:hidden; }
h2:hover .anchor, h3:hover .anchor { visibility:visible; }
a { color:var(--accent); }
code { font:13.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; background:var(--code); padding:1px 5px; border-radius:5px; }
pre { position:relative; background:var(--code); border:1px solid var(--line); border-radius:10px; padding:14px 16px; overflow:auto; }
pre code { background:none; padding:0; font-size:13px; }
pre button.copy { position:absolute; top:8px; right:8px; font-size:12px; padding:3px 8px; border-radius:6px; border:1px solid var(--line); background:var(--bg); color:var(--muted); cursor:pointer; }
.table-wrap { overflow-x:auto; margin:12px 0; }
table { border-collapse:collapse; width:100%; font-size:14px; }
th, td { border:1px solid var(--line); padding:6px 10px; text-align:left; vertical-align:top; }
th { background:var(--side); }
blockquote { margin:16px 0; padding:8px 16px; border-left:4px solid var(--accent); background:var(--side); border-radius:0 8px 8px 0; }
footer { margin-top:64px; color:var(--muted); font-size:13px; }
details.mobile-toc { display:none; }
@media (max-width: 900px) {
  .layout { display:block; } aside { display:none; }
  main { padding:16px 18px 64px; }
  details.mobile-toc { display:block; margin:8px 0 16px; padding:10px 14px; border:1px solid var(--line); border-radius:10px; background:var(--side); font-size:14px; }
  details.mobile-toc a { display:block; padding:2px 0; color:var(--muted); text-decoration:none; }
  details.mobile-toc a.h3 { display:none; }
  header { position:static; padding:10px 16px; gap:10px; }
  header .name { font-size:15px; }
  header nav { font-size:13px; gap:12px; }
  header nav a.gh { display:none; }
  main h1 { font-size:26px; }
  main h2 { font-size:21px; }
}
`;

function page({ body, toc }) {
  const links = toc.map((t) => `<a class="h${t.depth}" href="#${t.id}">${t.html}</a>`).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Notification Manager API — Documentation</title>
<meta name="description" content="How to connect to the Notification Manager API and use it efficiently: quick start, incremental sync, limits and full reference." />
<link rel="alternate" type="text/markdown" href="/llms-full.txt" title="Documentation as Markdown" />
<link rel="alternate" type="application/json" href="/openapi.json" title="OpenAPI 3.1" />
<style>${CSS}</style>
</head>
<body>
<header>
  <a class="brand" href="/docs/"><span class="logo">N</span><span class="name">Notification Manager API</span></a>
  <nav>
    <a href="/openapi.json">OpenAPI</a>
    <a href="/llms.txt">llms.txt</a>
    <a href="/admin/">Admin</a>
    <a class="gh" href="https://github.com/iprodev/CF-Notification-Manager">GitHub</a>
  </nav>
</header>
<div class="layout">
  <aside aria-label="Table of contents">${links}</aside>
  <main>
    <details class="mobile-toc"><summary>Contents</summary>${links}</details>
    ${body}
    <footer>Version ${spec.info.version} · © 2026 Hemin Chawroka Yekshava · MIT License</footer>
  </main>
</div>
<script src="/docs/docs.js"></script>
</body>
</html>
`;
}

// ─── Build ────────────────────────────────────────────────────────────────────

const guide = read('docs/guide.md');
const full = `${guide.trim()}\n\n${referenceMarkdown()}\n`;

write('public/openapi.json', `${JSON.stringify(spec, null, 2)}\n`);
write('public/llms.txt', read('docs/llms.txt'));
write('public/llms-full.txt', `<!-- {BASE_URL} means the origin you fetched this file from. -->\n\n${full}`);
write('public/docs/index.html', page(renderHtml(full)));
console.log('docs: built public/docs/index.html, public/llms.txt, public/llms-full.txt, public/openapi.json');
