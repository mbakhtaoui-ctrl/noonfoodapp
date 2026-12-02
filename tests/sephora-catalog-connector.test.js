'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SephoraCatalogConnector, CatalogError, LOCALES } = require('..');
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const token = () => json({ access_token: 'secret-token', token_type: 'Bearer', expires_in: 3600 });
function setup(responses, options = {}) {
  const calls = [];
  const connector = new SephoraCatalogConnector({
    baseUrl: 'https://catalog.example', tokenUrl: 'https://auth.example/token',
    clientId: 'client', clientSecret: 'client-secret', retryBaseMs: 1,
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), ...init });
      assert.equal(init.redirect, 'error');
      const response = responses.shift();
      if (typeof response === 'function') return response(url, init);
      assert.ok(response, 'Unexpected HTTP request');
      return response;
    }, ...options,
  });
  return { connector, calls };
}
async function collect(iterator) {
  const result = [];
  for await (const value of iterator) result.push(value);
  return result;
}

test('streams lazily, authenticates and encodes opaque cursor', async () => {
  const cursor = 'a+/=&?';
  const { connector, calls } = setup([token(),
    json({ products: [{ sku: '1' }], nextCursor: cursor }),
    json({ products: [{ sku: '2', deleted: true }], nextCursor: null }),
  ]);
  const pages = connector.pages({ locale: 'FR' });
  assert.equal(calls.length, 0);
  assert.deepEqual((await pages.next()).value.products, [{ sku: '1' }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'POST');
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('client_secret'), 'client-secret');
  assert.equal(calls[1].url.pathname, '/v3/products');
  assert.equal(calls[1].url.searchParams.get('locale'), 'FR');
  assert.equal(calls[1].url.searchParams.get('limit'), '1000');
  assert.equal(calls[1].headers.Authorization, 'Bearer secret-token');
  assert.equal(calls[1].url.href.includes('secret'), false);
  assert.deepEqual((await pages.next()).value.products, [{ sku: '2', deleted: true }]);
  assert.equal(calls[2].url.searchParams.get('cursor'), cursor);
  assert.equal((await pages.next()).done, true);
});

for (const locale of LOCALES) {
  test(`supports ${locale} delta feed and reuses token`, async () => {
    const { connector, calls } = setup([token(), json({ products: [] }), json({ products: [] })]);
    await collect(connector.products({ locale, updatedSince: '2026-10-01T10:00:00Z' }));
    await collect(connector.products({ locale }));
    assert.equal(calls.length, 3);
    assert.equal(calls[1].url.searchParams.get('updatedSince'), '2026-10-01T10:00:00.000Z');
    assert.equal(calls[2].url.searchParams.has('updatedSince'), false);
  });
}

test('refreshes expiring token and retries unauthorized page once', async () => {
  let now = 0;
  const { connector, calls } = setup([token(), json({ products: [] }), token(),
    json({}, 401), token(), json({ products: [{ sku: 'ok' }] }),
  ], { now: () => now });
  await collect(connector.products({ locale: 'DE' }));
  now = 3600000;
  assert.deepEqual(await collect(connector.products({ locale: 'DE' })), [{ sku: 'ok' }]);
  assert.equal(calls.filter(call => call.method === 'POST').length, 3);
});

test('retries transient HTTP and network errors', async () => {
  const { connector, calls } = setup([token(), json({}, 429, { 'Retry-After': '0' }),
    () => { throw new TypeError('network secret'); }, json({}, 503), json({ products: [] })]);
  await collect(connector.products({ locale: 'IT' }));
  assert.equal(calls.length, 5);
});

test('bounds retries, fails permanent errors and redacts response bodies', async () => {
  for (const status of [400, 403, 404, 500]) {
    const { connector, calls } = setup([token(), json({ secret: 'private' }, status), json({}, status)],
      { maxRetries: 1 });
    await assert.rejects(collect(connector.products({ locale: 'FR' })), error => {
      assert.ok(error instanceof CatalogError);
      assert.equal(error.status, status);
      assert.equal(error.message.includes('private'), false);
      return true;
    });
    assert.equal(calls.length, status === 500 ? 3 : 2);
  }
});

test('rejects repeated unauthorized response', async () => {
  const { connector, calls } = setup([token(), json({}, 401), token(), json({}, 401)]);
  await assert.rejects(collect(connector.products({ locale: 'PL' })), { status: 401 });
  assert.equal(calls.length, 4);
});

test('follows empty pages and detects cursor cycles', async () => {
  const { connector } = setup([token(), json({ products: [], nextCursor: 'a' }),
    json({ products: [], nextCursor: 'b' }), json({ products: [], nextCursor: 'a' })]);
  await assert.rejects(collect(connector.products({ locale: 'ES' })), /cursor repeated/);
});

test('validates input before requests', async () => {
  const { connector, calls } = setup([]);
  await assert.rejects(collect(connector.products({ locale: 'US' })), /Unsupported locale/);
  await assert.rejects(collect(connector.products({ locale: 'FR', updatedSince: 'invalid' })), /updatedSince/);
  assert.equal(calls.length, 0);
  for (const options of [{ baseUrl: 'http://example.com' }, { pageSize: 0 },
    { productsUrl: 'https://evil.example/products' }, { clientSecret: '' },
    { queryNames: { cursor: 'locale' } }, { maxRetries: -1 }]) {
    assert.throws(() => setup([], options));
  }
});

test('rejects malformed JSON, page schema and token response', async () => {
  for (const response of [new Response('not json'), json(null), json({ products: {} }),
    json({ products: [null] }), json({ products: [], nextCursor: 3 })]) {
    const { connector } = setup([token(), response]);
    await assert.rejects(collect(connector.products({ locale: 'UK' })), CatalogError);
  }
  const { connector } = setup([json({ access_token: 'secret', expires_in: 0 })]);
  await assert.rejects(collect(connector.products({ locale: 'UK' })), /Invalid OAuth/);
});

test('adapts endpoint, query names and response schema', async () => {
  const { connector, calls } = setup([token(), json({ items: [{ id: '1' }], next: null })], {
    productsUrl: 'https://catalog.example/feed/v3?cursor=stale&channel=retail',
    queryNames: { limit: 'pageSize' },
    decodePage: body => ({ products: body.items, nextCursor: body.next }),
  });
  assert.deepEqual(await collect(connector.products({ locale: 'FR' })), [{ id: '1' }]);
  assert.equal(calls[1].url.searchParams.has('cursor'), false);
  assert.equal(calls[1].url.searchParams.get('pageSize'), '1000');
  assert.equal(calls[1].url.searchParams.get('channel'), 'retail');
});

test('shares concurrent token acquisition across market feeds', async () => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const { connector, calls } = setup([
    async () => { await ready; return token(); },
    json({ products: [] }), json({ products: [] }),
  ]);
  const first = collect(connector.products({ locale: 'FR' }));
  const second = collect(connector.products({ locale: 'DE' }));
  release();
  await Promise.all([first, second]);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('enforces timeout on in-flight requests and redacts transport errors', async () => {
  const { connector, calls } = setup([token(), (_url, init) => new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout signal missing')), 100);
    init.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(init.signal.reason);
    }, { once: true });
  })], { timeoutMs: 5, maxRetries: 0 });
  await assert.rejects(collect(connector.products({ locale: 'FR' })), /failed or timed out/);
  assert.equal(calls.length, 2);
});

test('does not retry earlier than a server retry budget allows', async () => {
  for (const retryAfter of ['60', 'Thu, 01 Jan 1970 00:01:00 GMT']) {
    const { connector, calls } = setup([token(), json({}, 429, { 'Retry-After': retryAfter })],
      { now: () => 0, maxRetryDelayMs: 100 });
    await assert.rejects(collect(connector.products({ locale: 'FR' })), /retry delay exceeds/);
    assert.equal(calls.length, 2);
  }
});

test('rejects invalid OAuth token types safely', async () => {
  const { connector } = setup([json({ access_token: 'secret', expires_in: 60, token_type: 42 })]);
  await assert.rejects(collect(connector.products({ locale: 'UK' })), /Invalid OAuth/);
});

test('consumer early exit stops requests', async () => {
  const { connector, calls } = setup([token(), json({ products: [{ sku: '1' }], nextCursor: 'more' })]);
  for await (const product of connector.products({ locale: 'FR' })) {
    assert.equal(product.sku, '1');
    break;
  }
  assert.equal(calls.length, 2);
});

test('supports cancellation before requests and during retry waits', async () => {
  const controller = new AbortController();
  controller.abort();
  const { connector, calls } = setup([]);
  await assert.rejects(collect(connector.products({ locale: 'FR', signal: controller.signal })), { name: 'AbortError' });
  assert.equal(calls.length, 0);
  const active = new AbortController();
  const retrying = setup([token(), () => { active.abort(); return json({}, 503); }]);
  await assert.rejects(collect(retrying.connector.products({ locale: 'FR', signal: active.signal })), { name: 'AbortError' });
});
