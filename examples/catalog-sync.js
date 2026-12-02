'use strict';

const { CatalogConnector, LOCALES } = require('..');

// Contract assumptions (the work item does not specify a vendor schema):
// GET <baseUrl>/v3/products?locale=FR&limit=1000&updatedSince=<ISO>&cursor=<opaque>
// returns { products: [<unmodified product objects>], nextCursor: <string|null> }.
// Override productsPath and mapPage to adapt a different vendor response envelope.
// OAuth uses HTTPS client_credentials with credentials in the form body.
// Required token response: { access_token, token_type: 'Bearer', expires_in: <seconds> }.
// Node 22+ is required; no third-party packages are needed.
//
// Call from an external scheduler more often than every five minutes. This connector
// does not own scheduling or Redis caching. Actual latency depends on the upstream
// API, page size, and consumer throughput and must be measured against the real API.
// Store a separate watermark for each locale. Retry failed syncs with the previous
// watermark; upsert/tombstone handling in consumePage must be idempotent. Persist
// the new watermark only after all pages have been durably processed. A stable
// upstream cursor/snapshot and inclusive updatedSince filtering are assumed.
async function syncCatalog({ loadWatermark, saveWatermark, consumePage, signal }) {
  const connector = new CatalogConnector({
    baseUrl: process.env.CATALOG_BASE_URL,
    oauth: {
      tokenUrl: process.env.CATALOG_TOKEN_URL,
      clientId: process.env.CATALOG_CLIENT_ID,
      clientSecret: process.env.CATALOG_CLIENT_SECRET,
      scope: process.env.CATALOG_SCOPE,
    },
  });
  for (const locale of LOCALES) {
    const result = await connector.sync({
      locale,
      updatedSince: await loadWatermark(locale),
      signal,
      onProducts: products => consumePage(locale, products),
    });
    await saveWatermark(locale, result.watermark);
  }
}

module.exports = { syncCatalog };
