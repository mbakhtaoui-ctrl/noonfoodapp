'use strict';

/** OAuth2 client-credentials tokens, cached and shared across concurrent requests. */
class OAuthClient {
  constructor({ tokenUrl, clientId, clientSecret, scope, fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 10000, now = Date.now }) {
    const url = new URL(tokenUrl);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new TypeError('tokenUrl must be an HTTPS URL without embedded credentials');
    }
    if (!clientId || !clientSecret) throw new TypeError('OAuth client credentials are required');
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid timeoutMs');
    this.url = url.href;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.scope = scope;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.token = null;
    this.expiresAt = 0;
    this.pending = null;
  }

  invalidate(token) {
    if (this.token === token) {
      this.token = null;
      this.expiresAt = 0;
    }
  }

  async getAccessToken() {
    if (this.token && this.now() < this.expiresAt) return this.token;
    if (!this.pending) {
      this.pending = this.requestToken().finally(() => { this.pending = null; });
    }
    return this.pending;
  }

  async requestToken() {
    const body = new URLSearchParams({ grant_type: 'client_credentials',
      client_id: this.clientId, client_secret: this.clientSecret });
    if (this.scope) body.set('scope', this.scope);
    let response;
    let data;
    try {
      response = await this.fetch(this.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      if (!response.ok) throw new Error('Rejected token request');
      data = await response.json();
    } catch {
      // Do not leak credentials, response bodies, or fetch errors containing URLs.
      throw new Error(`OAuth token request failed${response ? ` (HTTP ${response.status})` : ''}`);
    }
    if (!data || typeof data.access_token !== 'string' || !data.access_token.trim()
      || /[\r\n]/.test(data.access_token)
      || (data.token_type && String(data.token_type).toLowerCase() !== 'bearer')
      || typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in)
      || data.expires_in <= 0) {
      throw new Error('Invalid OAuth token response');
    }
    this.token = data.access_token;
    const lifetime = data.expires_in * 1000;
    this.expiresAt = this.now() + lifetime - Math.min(30000, lifetime / 10);
    return this.token;
  }
}

module.exports = { OAuthClient };
