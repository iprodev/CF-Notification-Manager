/** Notification templates with {{variables}}. */
import type { JsonObject, NotificationType } from './types';

export const TEMPLATES_SCHEMA = `
CREATE TABLE IF NOT EXISTS templates (
  name TEXT PRIMARY KEY,
  description TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  format TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT,
  data TEXT,
  ttl INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const MAX_TEMPLATES = 200;
export const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** {{name}} or {{name|fallback}}; spaces around the name are allowed. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*(?:\|([^{}]*))?\}\}/g;

export type TemplateVars = Record<string, string | number | boolean>;

export interface TemplateInput {
  description?: string | null;
  title: string;
  body: string;
  format: 'html' | 'text';
  type: NotificationType;
  url?: string | null;
  data?: JsonObject | null;
  ttl?: number | null;
}

export interface Template extends Required<TemplateInput> {
  name: string;
  /** Variables used in title, body and url; `required` is false when every use has a fallback. */
  variables: { name: string; required: boolean }[];
  createdAt: number;
  updatedAt: number;
}

export function templateVariables(...texts: (string | null | undefined)[]): Template['variables'] {
  const found = new Map<string, boolean>();
  for (const text of texts) {
    for (const m of (text ?? '').matchAll(PLACEHOLDER)) {
      const required = m[2] === undefined;
      found.set(m[1]!, (found.get(m[1]!) ?? false) || required);
    }
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, required]) => ({ name, required }));
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Replaces placeholders. Values pass through `encode` (HTML escaping for HTML bodies,
 * URL encoding for links); fallbacks are part of the template and are inserted as written.
 */
export function renderText(
  text: string,
  vars: TemplateVars,
  encode: (value: string) => string = (v) => v,
): { text: string; missing: string[] } {
  const missing: string[] = [];
  const out = text.replace(PLACEHOLDER, (_all, name: string, fallback: string | undefined) => {
    if (Object.prototype.hasOwnProperty.call(vars, name)) return encode(String(vars[name]));
    if (fallback !== undefined) return fallback.trim();
    missing.push(name);
    return '';
  });
  return { text: out, missing };
}
