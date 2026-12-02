'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

const LOCALES = Object.freeze(['FR', 'DE', 'IT', 'ES', 'UK', 'PL']);
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

class CatalogError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'CatalogError';
    if (status !== undefined) this.status = status;
  }
}

function positiveInteger(value, name, minimum = 1) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${name} must be an integer >= ${minimum}`);
  }
  return value;
}

function secureUrl(value, name) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new TypeError(`${name} must be an HTTPS URL without credentials or fragment`);
  }
  return url;
}

/**
 * Example wire contract: GET /v3/products?locale=FR&limit=1000&cursor=...
 * &updatedSince=<ISO date> -> { products: [...], nextCursor: string|null }.
 * The upstream schema is not published in the work item. Override productsUrl,
 * queryNames and decodePage to match the confirmed provider contract.
 * Records (including deletion/tombstone records) are deliberately not remapped.
 */
class SephoraCatalogConnector {
  constructor({ baseUrl, productsUrl = new URL('/v3/products', baseUrl).href,
    tokenUrl, clientId, clientSecret, scope, pageSize = 1000,
    timeoutMs = 30000, maxRetries = 3, retryBaseMs = 250, maxRetryDelayMs = 30000,
    fetchImpl = globalThis.fetch, now = Date.now,
    queryNames = {}, decodePage = body => ({ products: body.products, nextCursor: body.nextCursor }),
  } = {}) {
    const base = secureUrl(baseUrl, 'baseUrl');
    this.productsUrl = secureUrl(productsUrl, 'productsUrl');
    if (this.productsUrl.origin !== base.origin) {
      throw new TypeError('productsUrl must use the baseUrl origin');
    }
    this.tokenUrl = secureUrl(tokenUrl, 'tokenUrl');
    if (typeof clientId !== 'string' || !clientId.trim() ||
        typeof clientSecret !== 'string' || !clientSecret) {
      throw new TypeError('OAuth clientId and clientSecret are required');
    }
    if (typeof fetchImpl !== 'function' || typeof decodePage !== 'function' || typeof now !== 'function') {
      throw new TypeError('fetchImpl, decodePage and now must be functions');
    }
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.scope = scope;
    this.pageSize = positiveInteger(pageSize, 'pageSize');
    this.timeoutMs = positiveInteger(timeoutMs, 'timeoutMs');
    this.maxRetries = positiveInteger(maxRetries, 'maxRetries', 0);
    this.retryBaseMs = positiveInteger(retryBaseMs, 'retryBaseMs');
    this.maxRetryDelayMs = positiveInteger(maxRetryDelayMs, 'maxRetryDelayMs');
    this.fetch = fetchImpl;
    this.now = now;
    this.decodePage = decodePage;
    this.queryNames = { locale: 'locale', limit: 'limit', cursor: 'cursor',
      updatedSince: 'updatedSince', ...queryNames };
    const names = Object.values(this.queryNames);
    if (names.some(name => typeof name !== 'string' || !name.trim()) ||
        new Set(names).size !== names.length) {
      throw new TypeError('Query parameter names must be distinct nonempty strings');
    }
    this.token = null;
    this.tokenRequest = null;
  }

  /** Lazily fetch pages with backpressure; never accumulate the full catalog. */
  async *pages({ locale, updatedSince, signal } = {}) {
    if (!LOCALES.includes(locale)) throw new TypeError(`Unsupported locale: ${locale}`);
    let since;
    if (updatedSince !== undefined) {
      const date = updatedSince instanceof Date ? updatedSince : new Date(updatedSince);
      if ((typeof updatedSince !== 'string' && !(updatedSince instanceof Date)) ||
          !Number.isFinite(date.getTime())) throw new TypeError('updatedSince must be an ISO date or Date');
      since = date.toISOString();
    }
    let cursor;
    const seen = new Set();
    do {
      signal?.throwIfAborted();
      const url = new URL(this.productsUrl);
      const names = this.queryNames;
      // Remove reserved parameters from configured URLs before building a request.
      for (const name of Object.values(names)) url.searchParams.delete(name);
      url.searchParams.set(names.locale, locale);
      url.searchParams.set(names.limit, String(this.pageSize));
      if (since !== undefined) url.searchParams.set(names.updatedSince, since);
      if (cursor !== undefined) url.searchParams.set(names.cursor, cursor);
      let body;
      for (let authAttempt = 0; ; authAttempt++) {
        const token = await this._accessToken(signal);
        try {
          body = await this._json(url, { method: 'GET', headers: {
            Accept: 'application/json', Authorization: `Bearer ${token}`,
          } }, signal);
          break;
        } catch (error) {
          if (error.status !== 401 || authAttempt === 1) throw error;
          if (this.token?.value === token) this.token = null;
        }
      }
      let page;
      try {
        page = this.decodePage(body);
      } catch {
        throw new CatalogError('Unable to decode catalog page');
      }
      if (!page || !Array.isArray(page.products) ||
          page.products.some(product => !product || typeof product !== 'object' || Array.isArray(product)) ||
          (page.nextCursor != null && (typeof page.nextCursor !== 'string' || !page.nextCursor))) {
        throw new CatalogError('Invalid catalog page');
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (seen.has(cursor)) throw new CatalogError('Catalog pagination cursor repeated');
        seen.add(cursor);
      }
      yield { products: page.products, nextCursor: cursor ?? null };
    } while (cursor !== undefined);
  }

  /** Iterate raw localized product/tombstone records for a full or delta feed. */
  async *products(options) {
    for await (const page of this.pages(options)) yield* page.products;
  }

  async _json(url, options, signal) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let retryAfter;
      try {
        const response = await this.fetch(url, { ...options, redirect: 'error', signal: requestSignal });
        if (response.ok) {
          try {
            return await response.json();
          } catch {
            signal?.throwIfAborted();
            if (timeout.aborted) throw new CatalogError('Catalog request timed out');
            throw new CatalogError('API returned invalid JSON');
          }
        }
        // Do not include URLs, response bodies, or fetch errors in exceptions:
        // they may contain credentials, tokens, or proprietary catalog records.
        retryAfter = response.headers.get('retry-after');
        await response.body?.cancel();
        if (!RETRYABLE.has(response.status) || attempt >= this.maxRetries) {
          throw new CatalogError(`API request failed (HTTP ${response.status})`, response.status);
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof CatalogError) throw error;
        if (attempt >= this.maxRetries) throw new CatalogError('API request failed or timed out');
      }
      let delay = Math.min(this.maxRetryDelayMs, this.retryBaseMs * 2 ** attempt);
      if (retryAfter !== null && retryAfter !== undefined) {
        const seconds = Number(retryAfter);
        const requested = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - this.now();
        if (Number.isFinite(requested)) {
          if (requested > this.maxRetryDelayMs) {
            throw new CatalogError('Server retry delay exceeds configured retry budget');
          }
          delay = Math.max(delay, requested);
        }
      }
      await sleep(delay, undefined, { signal });
    }
  }

  async _accessToken(signal) {
    if (this.token && this.token.expiresAt > this.now()) return this.token.value;
    if (this.tokenRequest) {
      // A caller's cancellation must not cancel another caller's token request.
      await this.tokenRequest.catch(() => {});
      signal?.throwIfAborted();
      return this._accessToken(signal);
    }
    const request = (async () => {
      const form = new URLSearchParams({ grant_type: 'client_credentials',
        client_id: this.clientId, client_secret: this.clientSecret });
      if (this.scope) form.set('scope', this.scope);
      const startedAt = this.now();
      const body = await this._json(this.tokenUrl, { method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString() }, signal);
      if (!body || typeof body.access_token !== 'string' || !body.access_token ||
          /[\r\n]/.test(body.access_token) || !Number.isFinite(body.expires_in) || body.expires_in <= 0 ||
          (body.token_type !== undefined &&
            (typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer'))) {
        throw new CatalogError('Invalid OAuth token response');
      }
      const ttl = body.expires_in * 1000;
      this.token = { value: body.access_token,
        expiresAt: startedAt + ttl - Math.min(30000, ttl * 0.1) };
      return this.token.value;
    })();
    this.tokenRequest = request;
    try {
      return await request;
    } finally {
      if (this.tokenRequest === request) this.tokenRequest = null;
    }
  }
}

module.exports = { SephoraCatalogConnector, CatalogError, LOCALES };
