import { describe, expect, it } from 'vitest';
import { renderText, templateVariables } from '../src/templates';
import { call, uniq } from './helpers';

async function key(scopes: string[], channels: string[]) {
  return (await call('POST', '/keys', { body: { name: 'k', scopes, channels } })).json.data.token as string;
}

const shipped = {
  description: 'Order shipped',
  title: 'Order {{orderId}} shipped',
  body: '<p>Hi {{name|there}}, your order <b>{{orderId}}</b> is on its way.</p>',
  type: 'success',
  url: 'https://shop.example/orders/{{orderId}}',
  data: { kind: 'order' },
};

describe('template rendering', () => {
  it('fills in values, fallbacks and reports missing variables', () => {
    expect(renderText('A {{x}} {{ y | dflt }} {{z}}', { x: 1, z: true })).toEqual({
      text: 'A 1 dflt true',
      missing: [],
    });
    expect(renderText('{{a}}{{b}}', { a: '<i>' }, (v) => v.replace('<', '&lt;'))).toEqual({
      text: '&lt;i>',
      missing: ['b'],
    });
    expect(templateVariables('{{a}} {{b|x}}', '{{b}} {{c|y}}')).toEqual([
      { name: 'a', required: true },
      { name: 'b', required: true },
      { name: 'c', required: false },
    ]);
  });
});

describe('templates API', () => {
  it('needs the master key, a session or a manage key for every channel to change templates', async () => {
    const name = uniq('tpl');
    expect(
      (await call('PUT', `/templates/${name}`, { token: await key(['publish'], ['*']), body: shipped })).status,
    ).toBe(403);
    expect(
      (await call('PUT', `/templates/${name}`, { token: await key(['manage'], ['shop-*']), body: shipped })).status,
    ).toBe(403);
    const created = await call('PUT', `/templates/${name}`, { token: await key(['manage'], ['*']), body: shipped });
    expect(created.status).toBe(201);
    expect(created.json.data.variables).toEqual([
      { name: 'name', required: false },
      { name: 'orderId', required: true },
    ]);
    const replaced = await call('PUT', `/templates/${name}`, { body: { ...shipped, type: 'info' } });
    expect(replaced.status).toBe(200);
    expect(replaced.json.meta.created).toBe(false);

    const reader = await key(['publish'], ['x']);
    expect(
      (await call('GET', '/templates', { token: reader })).json.data.some((t: { name: string }) => t.name === name),
    ).toBe(true);
    expect((await call('GET', `/templates/${name}`, { token: reader })).json.data.type).toBe('info');
    expect((await call('GET', '/templates', { token: await key(['read'], ['*']) })).status).toBe(403);

    expect((await call('DELETE', `/templates/${name}`)).status).toBe(200);
    expect((await call('DELETE', `/templates/${name}`)).status).toBe(404);
    expect((await call('GET', `/templates/${name}`)).status).toBe(404);
  });

  it('validates templates', async () => {
    const name = uniq('tplbad');
    for (const body of [
      { title: '', body: 'x' },
      { title: 't', body: 'x', url: 'ftp://x' },
      { title: 't', body: 'x', format: 'markdown' },
      { title: 't', body: 'x', extra: 1 },
    ]) {
      expect((await call('PUT', `/templates/${name}`, { body })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('PUT', '/templates/Bad_Name', { body: { title: 't', body: 'b' } })).status).toBe(404);
  });
});

describe('sending with templates', () => {
  it('fills in a template, escaping values for HTML and URLs', async () => {
    const name = uniq('tplsend');
    await call('PUT', `/templates/${name}`, { body: shipped });
    const ch = uniq('ts');
    const res = await call('POST', '/notify', {
      body: { channel: ch, template: name, vars: { orderId: 'A/1 <2>' }, data: { extra: 1 } },
    });
    expect(res.status).toBe(201);
    expect(res.json.data).toMatchObject({
      title: 'Order A/1 <2> shipped',
      type: 'success',
      url: 'https://shop.example/orders/A%2F1%20%3C2%3E',
      data: { kind: 'order', extra: 1 },
      bodyText: 'Hi there, your order A/1 <2> is on its way.',
    });
    expect(res.json.data.body).toContain('<b>A/1 &lt;2&gt;</b>');

    // Fields in the request override the template.
    const override = await call('POST', '/notify', {
      body: { channel: ch, template: name, vars: { orderId: 7, name: 'Hemn' }, title: 'Custom', type: 'warning' },
    });
    expect(override.json.data).toMatchObject({
      title: 'Custom',
      type: 'warning',
      bodyText: 'Hi Hemn, your order 7 is on its way.',
    });

    const broadcast = await call('POST', '/broadcast', {
      body: { channels: [ch, uniq('ts')], template: name, vars: { orderId: 9 } },
    });
    expect(broadcast.json.data.sent).toBe(2);
  });

  it('reports missing variables and unknown templates', async () => {
    const name = uniq('tplmiss');
    await call('PUT', `/templates/${name}`, { body: shipped });
    const missing = await call('POST', '/notify', { body: { channel: 'x', template: name } });
    expect(missing.status).toBe(400);
    expect(missing.json.error.details).toEqual([{ path: 'vars.orderId', message: 'missing (used by the template)' }]);
    const unknown = await call('POST', '/notify', { body: { channel: 'x', template: uniq('none') } });
    expect(unknown.json.error.details[0].path).toBe('template');
    const noContent = await call('POST', '/notify', { body: { channel: 'x' } });
    expect(noContent.json.error.details.map((d: { path: string }) => d.path)).toEqual(['title', 'body']);
  });

  it('fills in variables without a template, and uses edits right away', async () => {
    const ch = uniq('tv');
    const plain = await call('POST', '/notify', {
      body: { channel: ch, title: 'Hello {{who}}', body: 'Count: {{n}}', format: 'text', vars: { who: 'world', n: 3 } },
    });
    expect(plain.json.data).toMatchObject({ title: 'Hello world', bodyText: 'Count: 3' });
    const literal = await call('POST', '/notify', { body: { channel: ch, title: 'Keep {{this}}', body: 'b' } });
    expect(literal.json.data.title).toBe('Keep {{this}}');

    const name = uniq('tpledit');
    await call('PUT', `/templates/${name}`, { body: { title: 'v1', body: 'b', format: 'text' } });
    expect((await call('POST', '/notify', { body: { channel: ch, template: name } })).json.data.title).toBe('v1');
    await call('PUT', `/templates/${name}`, { body: { title: 'v2', body: 'b', format: 'text' } });
    expect((await call('POST', '/notify', { body: { channel: ch, template: name } })).json.data.title).toBe('v2');
  });
});
