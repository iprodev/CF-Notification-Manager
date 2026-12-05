import { describe, expect, it } from 'vitest';
import { spec } from '../docs/openapi.mjs';
import { ROUTES } from '../src/index';

const toOpenApiPath = (path: string) => path.replace(/:([a-z]+)/g, '{$1}');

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

  it('marks exactly the authenticated routes as secured', () => {
    const paths = spec.paths as Record<string, Record<string, { security?: unknown[] }>>;
    for (const r of ROUTES) {
      const op = paths[toOpenApiPath(r.path)]![r.method.toLowerCase()]!;
      expect(Boolean(op.security?.length), `${r.method} ${r.path}`).toBe(r.auth);
    }
  });
});
