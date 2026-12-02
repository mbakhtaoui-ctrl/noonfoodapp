'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CatalogConnector, CatalogError, LOCALES } = require('..');
const json = (body, status = 200, headers) => new Response(JSON.stringify(body), { status, headers });
const collect = async iterable => { const result = []; for await (const item of iterable) result.push(item); return result; };
const create = options => new CatalogConnector({ baseUrl: 'https://catalog.example/api/',
  tokenProvider: { getAccessToken: async () => 'token' }, ...options });

test('streams pages lazily and preserves delta filters, opaque cursors, and product fields', async () => {
  const urls = [];
  const connector = create({ fetch: async (url, options) => {
    urls.push(new URL(url));
    assert.equal(options.headers.Authorization, 'Bearer token');
    assert.equal(options.redirect, 'error');
    return urls.length === 1
      ? json({ products: [{ sku: '1', extra: { name: 'Crème' } }], nextCursor: 'a+/=&?' })
      : json({ products: [{ sku: '2', deleted: true }], nextCursor: null });
  } });
  const feed = connector.products({ locale: 'FR', updatedSince: '2026-01-01T00:00:00Z' });
  assert.equal(urls.length, 0);
  assert.deepEqual((await feed.next()).value, { sku: '1', extra: { name: 'Crème' } });
  assert.equal(urls.length, 1);
  assert.deepEqual((await feed.next()).value, { sku: '2', deleted: true });
  assert.equal((await feed.next()).done, true);
  assert.equal(urls[0].pathname, '/api/v3/products');
  assert.equal(urls[0].searchParams.get('limit'), '1000');
  assert.equal(urls[1].searchParams.get('cursor'), 'a+/=&?');
  for (const url of urls) {
    assert.equal(url.searchParams.get('locale'), 'FR');
    assert.equal(url.searchParams.get('updatedSince'), '2026-01-01T00:00:00.000Z');
  }
});

test('supports all six locales and a vendor-specific page mapping', async () => {
  const connector = create({ productsPath: '/custom/v3/feed',
    mapPage: body => ({ products: body.items, nextCursor: body.after }),
    fetch: async url => {
      assert.equal(new URL(url).pathname, '/custom/v3/feed');
      return json({ items: [{ locale: new URL(url).searchParams.get('locale') }] });
    } });
  for (const locale of LOCALES) {
    assert.deepEqual(await collect(connector.products({ locale })), [{ locale }]);
  }
});

test('sync applies backpressure and returns its start watermark only after processing all pages', async () => {
  const calls = [];
  const connector = create({ now: () => Date.parse('2026-01-02T03:04:05Z'), fetch: async () => {
    calls.push('fetch');
    return json(calls.length === 1 ? { products: [{ sku: 'a' }], nextCursor: 'b' } : { products: [] });
  } });
  const result = await connector.sync({ locale: 'DE', onProducts: async () => { calls.push('consume'); } });
  assert.deepEqual(calls, ['fetch', 'consume', 'fetch', 'consume']);
  assert.deepEqual(result, { count: 1, watermark: '2026-01-02T03:04:05.000Z' });
  await assert.rejects(connector.sync({ locale: 'DE', onProducts: async () => { throw new Error('storage'); } }), /storage/);
});

test('retries transient HTTP/network failures with bounded backoff and Retry-After', async () => {
  const waits = [];
  let calls = 0;
  const connector = create({ sleep: async ms => waits.push(ms), fetch: async () => {
    calls++;
    if (calls === 1) throw new Error('network');
    if (calls === 2) return json({}, 429, { 'Retry-After': '2' });
    if (calls === 3) return json({}, 503);
    return json({ products: [] });
  } });
  assert.deepEqual(await collect(connector.products({ locale: 'IT' })), []);
  assert.deepEqual(waits, [250, 2000, 1000]);
  assert.equal(calls, 4);
});

test('honors HTTP-date Retry-After and rejects delays beyond the configured bound', async () => {
  const waits = [];
  let calls = 0;
  const connector = create({ now: () => 0, sleep: async ms => waits.push(ms), fetch: async () => ++calls === 1
    ? json({}, 503, { 'Retry-After': new Date(5000).toUTCString() }) : json({ products: [] }) });
  await collect(connector.pages({ locale: 'PL' }));
  assert.deepEqual(waits, [5000]);
  const limited = create({ fetch: async () => json({}, 429, { 'Retry-After': '600' }) });
  await assert.rejects(collect(limited.pages({ locale: 'PL' })), /delay exceeds/);
});

test('refreshes a rejected token once and bounds authentication failures', async () => {
  let token = 'old';
  let calls = 0;
  const connector = create({ tokenProvider: { getAccessToken: async () => token,
    invalidate: rejected => { assert.equal(rejected, 'old'); token = 'new'; } },
    fetch: async (url, options) => {
      calls++;
      return options.headers.Authorization === 'Bearer old' ? json({}, 401) : json({ products: [] });
    } });
  await collect(connector.pages({ locale: 'ES' }));
  assert.equal(calls, 2);
  let failures = 0;
  const denied = create({ tokenProvider: { getAccessToken: async () => 'bad', invalidate() {} },
    fetch: async () => { failures++; return json({}, 401); } });
  await assert.rejects(collect(denied.pages({ locale: 'ES' })), { status: 401 });
  assert.equal(failures, 2);
});

test('does not retry permanent HTTP errors or malformed successful JSON', async () => {
  for (const response of [() => json({}, 403), () => new Response('invalid json')]) {
    let calls = 0;
    const connector = create({ fetch: async () => { calls++; return response(); } });
    await assert.rejects(collect(connector.pages({ locale: 'UK' })), CatalogError);
    assert.equal(calls, 1);
  }
  let calls = 0;
  const connector = create({ maxRetries: 2, sleep: async () => {}, fetch: async () => { calls++; throw new Error('secret'); } });
  await assert.rejects(collect(connector.pages({ locale: 'UK' })), { message: 'Catalog request failed' });
  assert.equal(calls, 3);
});

test('rejects invalid envelopes, cursor loops, locale, timestamps, and unsafe configuration', async () => {
  for (const body of [null, {}, { products: [null] }, { products: [2] }, { products: [], nextCursor: 1 },
    { products: [], nextCursor: '' }]) {
    const connector = create({ fetch: async () => json(body) });
    await assert.rejects(collect(connector.pages({ locale: 'FR' })), /Invalid catalog page/);
  }
  const connector = create({ fetch: async () => json({ products: [], nextCursor: 'repeat' }) });
  await assert.rejects(collect(connector.pages({ locale: 'FR' })), /Repeated/);
  await assert.rejects(collect(connector.pages({ locale: 'US' })), /locale/);
  await assert.rejects(collect(connector.pages({ locale: 'FR', updatedSince: 'bad' })), /updatedSince/);
  await assert.rejects(collect(connector.pages({ locale: 'FR', updatedSince: null })), /updatedSince/);
  for (const options of [{ baseUrl: 'http://example.com' }, { productsPath: 'https://evil.example/feed' },
    { pageSize: 0 }, { timeoutMs: -1 }, { maxRetries: -1 }]) assert.throws(() => create(options), TypeError);
});

test('request timeouts are retried and bounded', async () => {
  let calls = 0;
  const connector = create({ timeoutMs: 5, maxRetries: 1, sleep: async () => {},
    fetch: async (url, { signal }) => {
      calls++;
      return new Promise((resolve, reject) => {
        // Keep the event loop alive while AbortSignal.timeout uses an unref timer.
        const timer = setTimeout(() => reject(new Error('timeout did not fire')), 1000);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    } });
  await assert.rejects(collect(connector.pages({ locale: 'FR' })), /Catalog request failed/);
  assert.equal(calls, 2);
});

test('streams a 450K-product feed page by page without accumulating products', async () => {
  let consumed = 0;
  let requested = 0;
  const connector = create({ fetch: async url => {
    assert.equal(consumed, requested * 1000);
    const page = Number(new URL(url).searchParams.get('cursor') || 0);
    requested++;
    return json({ products: Array.from({ length: 1000 }, (_, i) => ({ sku: String(page * 1000 + i) })),
      nextCursor: page < 449 ? String(page + 1) : null });
  } });
  const result = await connector.sync({ locale: 'FR', onProducts: async products => { consumed += products.length; } });
  assert.equal(result.count, 450000);
  assert.equal(requested, 450);
});

test('cancellation prevents requests and interrupts retry delays', async () => {
  const controller = new AbortController();
  controller.abort();
  const connector = create({ fetch: async () => assert.fail('must not fetch') });
  await assert.rejects(collect(connector.pages({ locale: 'FR', signal: controller.signal })), { name: 'AbortError' });
  const active = new AbortController();
  const retrying = create({ fetch: async () => { active.abort(); return json({}, 503); } });
  await assert.rejects(collect(retrying.pages({ locale: 'FR', signal: active.signal })), { name: 'AbortError' });
});
