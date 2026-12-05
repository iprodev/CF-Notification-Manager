import { Hono } from 'hono';
import { hub, type AppEnv } from '../context';
import { assertScope, requireAuth } from '../lib/auth';
import { clearTemplateCache, forgetTemplate } from '../lib/content';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { templateName, templateSchema } from '../lib/schemas';
import { MAX_TEMPLATES } from '../templates';

export const templateRoutes = new Hono<AppEnv>();

function parseName(raw: string | undefined): string {
  const parsed = templateName.safeParse(raw);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Template not found');
  return parsed.data;
}

templateRoutes.get('/templates', requireAuth('publish'), async (c) => {
  return ok(c, await hub(c.env).listTemplates());
});

templateRoutes.get('/templates/:name', requireAuth('publish'), async (c) => {
  const template = await hub(c.env).getTemplate(parseName(c.req.param('name')));
  if (!template) throw new ApiError(404, 'NOT_FOUND', 'Template not found');
  return ok(c, template);
});

/** Templates are shared by every channel, so changing them needs the master key, a session or a manage key for "*". */
templateRoutes.put('/templates/:name', requireAuth('manage'), async (c) => {
  assertScope(c.get('principal'), 'manage', '*');
  const name = parseName(c.req.param('name'));
  const parsed = templateSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const { data, ...rest } = parsed.data;
  const result = await hub(c.env).putTemplate(name, { ...rest, data: (data as never) ?? null });
  if (!result.ok) throw new ApiError(400, 'INVALID_BODY', `At most ${MAX_TEMPLATES} templates`);
  forgetTemplate(name);
  return ok(c, result.template, result.created ? 201 : 200, { created: result.created });
});

templateRoutes.delete('/templates/:name', requireAuth('manage'), async (c) => {
  assertScope(c.get('principal'), 'manage', '*');
  const name = parseName(c.req.param('name'));
  if (!(await hub(c.env).deleteTemplate(name))) throw new ApiError(404, 'NOT_FOUND', 'Template not found');
  forgetTemplate(name);
  return ok(c, { deleted: true });
});

export { clearTemplateCache };
