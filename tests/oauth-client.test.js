'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OAuthClient } = require('..');
const credentials = { tokenUrl: 'https://auth.example/token', clientId: 'client', clientSecret: 'secret' };
const json = body => new Response(JSON.stringify(body));

test('OAuth sends client credentials, shares concurrent requests, and refreshes before expiry', async () => {
  let now = 0;
  let calls = 0;
  const client = new OAuthClient({ ...credentials, scope: 'catalog:read', now: () => now,
    fetch: async (url, options) => {
      calls++;
      assert.equal(url, credentials.tokenUrl);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body.get('grant_type'), 'client_credentials');
      assert.equal(options.body.get('client_secret'), 'secret');
      assert.equal(options.body.get('scope'), 'catalog:read');
      return json({ access_token: `token-${calls}`, expires_in: 100, token_type: 'Bearer' });
    } });
  assert.deepEqual(await Promise.all([client.getAccessToken(), client.getAccessToken()]), ['token-1', 'token-1']);
  now = 89999;
  assert.equal(await client.getAccessToken(), 'token-1');
  now = 90000;
  assert.equal(await client.getAccessToken(), 'token-2');
  client.invalidate('token-1');
  assert.equal(await client.getAccessToken(), 'token-2');
  client.invalidate('token-2');
  assert.equal(await client.getAccessToken(), 'token-3');
});

test('OAuth failures are sanitized and do not poison future attempts', async () => {
  let calls = 0;
  const client = new OAuthClient({ ...credentials, fetch: async () => {
    if (++calls === 1) throw new Error('secret');
    return json({ access_token: 'ok', expires_in: 10 });
  } });
  await assert.rejects(client.getAccessToken(), { message: 'OAuth token request failed' });
  assert.equal(await client.getAccessToken(), 'ok');
});

test('OAuth validates token responses and HTTPS configuration', async () => {
  for (const body of [null, {}, { access_token: 'x', expires_in: -1 },
    { access_token: 'x', expires_in: '60' }, { access_token: 'x\r\ny', expires_in: 60 },
    { access_token: 'x', expires_in: 60, token_type: 'Basic' }]) {
    const client = new OAuthClient({ ...credentials, fetch: async () => json(body) });
    await assert.rejects(client.getAccessToken(), /Invalid OAuth token response/);
  }
  assert.throws(() => new OAuthClient({ ...credentials, tokenUrl: 'http://auth.example' }), /HTTPS/);
  const client = new OAuthClient({ ...credentials, fetch: async () => new Response('secret', { status: 401 }) });
  await assert.rejects(client.getAccessToken(), { message: 'OAuth token request failed (HTTP 401)' });
});
