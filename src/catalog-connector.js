'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { OAuthClient } = require('./oauth-client');
const LOCALES = Object.freeze(['FR', 'DE', 'IT', 'ES', 'UK', 'PL']);
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

class CatalogError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'CatalogError';
    if (status !== undefined) this.status = status;
  }
}

/** Default wire contract: { products: object[], nextCursor?: string | null }. */
function parsePage(body) {
  return { products: body?.products, nextCursor: body?.nextCursor };
}

class CatalogConnector {
  constructor({ baseUrl, productsPath = 'v3/products', oauth, tokenProvider,
    fetch: fetchImpl = globalThis.fetch, pageSize = 1000, timeoutMs = 10000,
    maxRetries = 3, retryBaseMs = 250, maxRetryDelayMs = 30000,
    mapPage = parsePage, now = Date.now,
    sleep = (ms, signal) => delay(ms, undefined, { signal }) } = {}) {
    const base = new URL(baseUrl);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
      throw new TypeError('baseUrl must be an HTTPS URL without credentials, query, or fragment');
    }
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    const endpoint = new URL(productsPath, base);
    if (endpoint.origin !== base.origin || endpoint.username || endpoint.password
      || endpoint.search || endpoint.hash) throw new TypeError('Invalid productsPath');
    for (const [name, value, min] of [['pageSize', pageSize, 1], ['timeoutMs', timeoutMs, 1],
      ['maxRetries', maxRetries, 0], ['retryBaseMs', retryBaseMs, 0],
      ['maxRetryDelayMs', maxRetryDelayMs, 0]]) {
      if (!Number.isSafeInteger(value) || value < min) throw new TypeError(`Invalid ${name}`);
    }
    if (typeof mapPage !== 'function') throw new TypeError('mapPage must be a function');
    this.endpoint = endpoint;
    this.fetch = fetchImpl;
    this.tokens = tokenProvider || new OAuthClient({ ...oauth, fetch: fetchImpl, timeoutMs, now });
    if (typeof this.tokens.getAccessToken !== 'function') throw new TypeError('Invalid tokenProvider');
    Object.assign(this, { pageSize, timeoutMs, maxRetries, retryBaseMs, maxRetryDelayMs,
      mapPage, now, sleep });
  }

  async request(url, signal) {
    let retries = 0;
    let refreshed = false;
    while (true) {
      signal?.throwIfAborted();
      const token = await this.tokens.getAccessToken();
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response;
      let body;
      try {
        response = await this.fetch(url.href, { method: 'GET', redirect: 'error',
          headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
          signal: requestSignal });
        if (response.ok) body = await response.json();
        else await response.body?.cancel();
      } catch {
        signal?.throwIfAborted();
        if (response?.ok && !requestSignal.aborted) throw new CatalogError('Invalid catalog JSON');
        if (retries >= this.maxRetries) throw new CatalogError('Catalog request failed');
        await this.sleep(this.backoff(retries++), signal);
        continue;
      }
      if (response.ok) return body;
      if (response.status === 401 && !refreshed && typeof this.tokens.invalidate === 'function') {
        this.tokens.invalidate(token);
        refreshed = true;
        continue;
      }
      if (!RETRYABLE.has(response.status) || retries >= this.maxRetries) {
        throw new CatalogError(`Catalog request failed (HTTP ${response.status})`, response.status);
      }
      const retryAfter = response.headers.get('retry-after');
      let wait = this.backoff(retries++);
      if (retryAfter !== null) {
        const seconds = Number(retryAfter);
        const parsed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - this.now();
        if (Number.isFinite(parsed)) wait = Math.max(wait, parsed, 0);
      }
      // Do not retry earlier than a server's Retry-After or wait without a bound.
      if (wait > this.maxRetryDelayMs) {
        throw new CatalogError('Catalog retry delay exceeds configured limit', response.status);
      }
      await this.sleep(wait, signal);
    }
  }

  backoff(attempt) {
    return Math.min(this.maxRetryDelayMs, this.retryBaseMs * 2 ** attempt);
  }

  /** Lazily request one page at a time; unknown product fields and tombstones are preserved. */
  async *pages({ locale, updatedSince, signal } = {}) {
    if (!LOCALES.includes(locale)) throw new TypeError(`locale must be one of ${LOCALES.join(', ')}`);
    let since;
    if (updatedSince !== undefined) {
      if (!(updatedSince instanceof Date) && typeof updatedSince !== 'string') {
        throw new TypeError('updatedSince must be a date or timestamp string');
      }
      const date = new Date(updatedSince);
      if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid updatedSince');
      since = date.toISOString();
    }
    const seen = new Set();
    let cursor;
    do {
      const url = new URL(this.endpoint);
      url.searchParams.set('locale', locale);
      url.searchParams.set('limit', String(this.pageSize));
      if (since) url.searchParams.set('updatedSince', since);
      if (cursor !== undefined) url.searchParams.set('cursor', cursor);
      const body = await this.request(url, signal);
      const page = this.mapPage(body);
      if (!page || !Array.isArray(page.products)
        || page.products.some(product => !product || typeof product !== 'object' || Array.isArray(product))
        || (page.nextCursor != null && (typeof page.nextCursor !== 'string' || !page.nextCursor))) {
        throw new CatalogError('Invalid catalog page');
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (seen.has(cursor)) throw new CatalogError('Repeated catalog pagination cursor');
        seen.add(cursor);
      }
      yield page.products;
    } while (cursor !== undefined);
  }

  async *products(options) {
    for await (const page of this.pages(options)) yield* page;
  }

  /** Persist the returned watermark only after this method succeeds; consumers must be idempotent. */
  async sync({ onProducts, ...options } = {}) {
    if (typeof onProducts !== 'function') throw new TypeError('onProducts must be a function');
    // Start time, not completion time, avoids missing updates made while reading the feed.
    const watermark = new Date(this.now()).toISOString();
    let count = 0;
    for await (const products of this.pages(options)) {
      await onProducts(products, { locale: options.locale });
      count += products.length;
    }
    return { count, watermark };
  }
}

module.exports = { CatalogConnector, CatalogError, LOCALES };
