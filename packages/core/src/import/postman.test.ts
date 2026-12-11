import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPostmanCollection, postmanToCollection } from './postman.ts';

const data = JSON.parse(readFileSync(join(import.meta.dirname, '../../../mock-api/fixtures/shop.postman_collection.json'), 'utf8'));

describe('Postman import', () => {
  it('detects and converts folders, requests, auth, bodies, params and variables', () => {
    expect(isPostmanCollection(data)).toBe(true);
    expect(isPostmanCollection({ format: 'postguy-collection' })).toBe(false);
    const { collection: c } = postmanToCollection(data);
    expect(c).toMatchObject({ name: 'Shop (Postman)', description: 'Exported from Postman', auth: { type: 'bearer', token: '{{token}}' } });
    expect(c.variables).toEqual([
      { key: 'baseUrl', value: 'http://localhost:4780', isSecret: false },
      { key: 'token', value: '', isSecret: true },
    ]);
    const login = c.folders[0]!.requests[0]!;
    expect(login).toMatchObject({ name: 'Login', method: 'POST', url: '{{baseUrl}}/auth/login', auth: { type: 'none' }, body: { mode: 'json' } });
    expect(login.scripts.post).toContain("pm.test('ok', () => pm.response.to.have.status(200));");
    expect(login.scripts.post).not.toContain("// pm.test");
    const orders = c.requests[0]!;
    expect(orders.url).toBe('{{baseUrl}}/users/:id/orders');
    expect(orders.auth).toEqual({ type: 'inherit' });
    expect(orders.params.map((p) => [p.key, p.value, p.enabled])).toEqual([['status', 'paid', true], ['limit', '10', false]]);
    expect(orders.pathParams[0]).toMatchObject({ key: 'id', value: '1001', description: 'User id' });
    expect(orders.headers[0]).toMatchObject({ key: 'X-Debug', enabled: false });
    const form = c.requests[1]!;
    expect(form).toMatchObject({ url: '{{baseUrl}}/orders', auth: { type: 'apikey', key: 'X-Key', value: 'abc', in: 'header' }, body: { mode: 'urlencoded' } });
    expect(form.params).toMatchObject([{ key: 'dry', value: '1' }]);
  });

  it('keeps file fields and file bodies', () => {
    const out = postmanToCollection({
      info: { name: 'Files', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [
        {
          name: 'up',
          request: {
            method: 'POST',
            url: 'https://x.test/up',
            body: { mode: 'formdata', formdata: [{ key: 'name', value: 'paul', type: 'text' }, { key: 'avatar', type: 'file', src: '/tmp/me.png' }, { key: 'none', type: 'file', src: [] }] },
          },
        },
        { name: 'bin', request: { method: 'PUT', url: 'https://x.test/bin', body: { mode: 'file', file: { src: '/tmp/a.zip' } } } },
      ],
    }).collection;
    expect(out.requests[0]!.body.form).toMatchObject([
      { key: 'name', value: 'paul' },
      { key: 'avatar', value: '', type: 'file', src: '/tmp/me.png' },
      { key: 'none', type: 'file', src: '' },
    ]);
    expect(out.requests[0]!.body.form![0]!.type).toBeUndefined();
    expect(out.requests[1]!.body).toEqual({ mode: 'binary', src: '/tmp/a.zip' });
  });

  it('reads query parameters from the raw URL when there is no query list', () => {
    const out = postmanToCollection({
      info: { name: 'Q', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [
        { name: 'raw only', request: { method: 'GET', url: { raw: '{{baseUrl}}/lists?limit=10&q={{term}}&flag' } } },
        { name: 'with list', request: { method: 'GET', url: { raw: '{{baseUrl}}/lists?limit=10', query: [{ key: 'limit', value: '5', disabled: true }] } } },
      ],
    }).collection;
    expect(out.requests[0]!.url).toBe('{{baseUrl}}/lists');
    expect(out.requests[0]!.params.map((p) => [p.key, p.value])).toEqual([
      ['limit', '10'],
      ['q', '{{term}}'],
      ['flag', ''],
    ]);
    expect(out.requests[1]!.params).toMatchObject([{ key: 'limit', value: '5', enabled: false }]);
  });
});

describe('Postman GraphQL bodies', () => {
  it('imports them as GraphQL with their variables', () => {
    const c = postmanToCollection({
      info: { name: 'G', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [{ name: 'Me', request: { method: 'POST', url: 'https://api.x/graphql', body: { mode: 'graphql', graphql: { query: 'query { me { id } }', variables: '{"a":1}' } } } }],
    }).collection;
    expect(c.requests[0]!.body).toEqual({ mode: 'graphql', raw: 'query { me { id } }', variables: '{"a":1}' });
  });
});
