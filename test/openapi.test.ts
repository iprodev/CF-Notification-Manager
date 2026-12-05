import { describe, expect, it } from 'vitest';
import { spec } from '../docs/openapi.mjs';
import { ROUTES } from '../src/index';

const toOpenApiPath = (path: string) => path.replace(/:([A-Za-z]+)/g, '{$1}');

describe('OpenAPI spec', () => {
  const documented = new Set<string>();
  for (const [path, item] of Object.entries(spec.paths as Record<string, Record<string, { security?: unknown[] }>>)) {
    for (const method of Object.keys(item)) documented.add(`${method.toUpperCase()} ${path}`);
  }

  it('documents every route the Worker serves', () => {
    for (const r of ROUTES)
      expect(documented, `${r.method} ${r.path}`).toContain(`${r.method} ${toOpenApiPath(r.path)}`);
  });

  it('documents no routes that do not exist', () => {
    const served = new Set(ROUTES.map((r) => `${r.method} ${toOpenApiPath(r.path)}`));
    for (const d of documented) expect(served, d).toContain(d);
  });

  it('documents the credentials each route needs', () => {
    const paths = spec.paths as Record<
      string,
      Record<string, { security?: Record<string, unknown>[]; 'x-scope'?: string }>
    >;
    for (const r of ROUTES) {
      const op = paths[toOpenApiPath(r.path)]![r.method.toLowerCase()]!;
      const label = `${r.method} ${r.path}`;
      const security = op.security ?? [];
      const anonymous = security.some((s) => Object.keys(s).length === 0);
      if (r.auth === 'none') {
        expect(security, label).toHaveLength(0);
      } else if (r.auth === 'optional') {
        expect(anonymous && security.length > 1, label).toBe(true);
        expect(op['x-scope'], label).toBeUndefined();
      } else {
        expect(security.length > 0 && !anonymous, label).toBe(true);
        expect(op['x-scope'], label).toBe(r.auth);
      }
    }
  });
});
