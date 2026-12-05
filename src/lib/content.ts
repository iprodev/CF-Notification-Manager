/** Turns request fields (possibly a template plus variables) into notification content. */
import { hub, type AppContext } from '../context';
import { escapeHtml, renderText, type Template } from '../templates';
import type { NotificationType } from '../types';
import { ApiError } from './http';
import { MAX_BODY, MAX_DATA_BYTES, MAX_TITLE, type ContentFields } from './schemas';

export interface ContentInput {
  title: string;
  body: string;
  format: 'html' | 'text';
  type: NotificationType;
  url?: string;
  data?: Record<string, unknown>;
  ttl?: number;
}

/** Templates are cached per isolate for a short time; edits reach every isolate within this. */
const TEMPLATE_CACHE_MS = 30_000;
const cache = new Map<string, { template: Template | null; at: number }>();

export function forgetTemplate(name: string): void {
  cache.delete(name);
}

export function clearTemplateCache(): void {
  cache.clear();
}

async function loadTemplate(c: AppContext, name: string): Promise<Template | null> {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < TEMPLATE_CACHE_MS) return hit.template;
  const template = await hub(c.env).getTemplate(name);
  if (cache.size > 500) cache.clear();
  cache.set(name, { template, at: Date.now() });
  return template;
}

function invalid(details: { path: string; message: string }[]): ApiError {
  return new ApiError(400, 'INVALID_BODY', details.map((d) => `${d.path}: ${d.message}`).join('; '), details);
}

export async function resolveContent(c: AppContext, input: ContentFields): Promise<ContentInput> {
  let template: Template | null = null;
  if (input.template) {
    template = await loadTemplate(c, input.template);
    if (!template) throw invalid([{ path: 'template', message: `template '${input.template}' not found` }]);
  }

  const format = input.format ?? template?.format ?? 'html';
  let title = input.title ?? template?.title ?? '';
  let body = input.body ?? template?.body ?? '';
  let url = input.url ?? template?.url ?? undefined;
  const data = template?.data || input.data ? { ...(template?.data ?? {}), ...(input.data ?? {}) } : undefined;

  if (template || input.vars) {
    const vars = input.vars ?? {};
    const t = renderText(title, vars);
    const b = renderText(body, vars, format === 'html' ? escapeHtml : undefined);
    const u = url ? renderText(url, vars, encodeURIComponent) : null;
    const missing = [...new Set([...t.missing, ...b.missing, ...(u?.missing ?? [])])];
    if (missing.length) {
      throw invalid(missing.map((name) => ({ path: `vars.${name}`, message: 'missing (used by the template)' })));
    }
    title = t.text.trim();
    body = b.text;
    url = u?.text;

    const problems: { path: string; message: string }[] = [];
    if (!title || title.length > MAX_TITLE)
      problems.push({ path: 'title', message: `must be 1-${MAX_TITLE} characters after filling in variables` });
    if (!body.trim() || body.length > MAX_BODY)
      problems.push({ path: 'body', message: `must be 1-${MAX_BODY} characters after filling in variables` });
    if (url !== undefined) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
      } catch {
        problems.push({ path: 'url', message: 'is not an absolute http(s) URL after filling in variables' });
      }
    }
    if (data && new TextEncoder().encode(JSON.stringify(data)).byteLength > MAX_DATA_BYTES) {
      problems.push({ path: 'data', message: `must be at most ${MAX_DATA_BYTES} bytes when serialized as JSON` });
    }
    if (problems.length) throw invalid(problems);
  }

  const out: ContentInput = { title, body, format, type: input.type ?? template?.type ?? 'info' };
  if (url !== undefined) out.url = url;
  if (data !== undefined) out.data = data;
  const ttl = input.ttl ?? template?.ttl ?? undefined;
  if (ttl !== undefined) out.ttl = ttl;
  return out;
}
