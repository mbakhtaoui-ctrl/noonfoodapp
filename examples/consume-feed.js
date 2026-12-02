'use strict';

const { SephoraCatalogConnector, LOCALES } = require('..');

// Contract assumptions: /v3/products, locale/limit/cursor/updatedSince query
// parameters, { products, nextCursor } pages, OAuth2 client_credentials with
// credentials in the form body. Confirm these with Sephora before deployment;
// productsUrl, queryNames, and decodePage allow adapting the wire contract.
const connector = new SephoraCatalogConnector({
  baseUrl: process.env.SEPHORA_BASE_URL,
  tokenUrl: process.env.SEPHORA_TOKEN_URL,
  clientId: process.env.SEPHORA_CLIENT_ID,
  clientSecret: process.env.SEPHORA_CLIENT_SECRET,
  scope: process.env.SEPHORA_SCOPE,
});

/**
 * The host application supplies durable storage and schedules delta runs at
 * intervals below five minutes. Persist a per-market checkpoint only after
 * every record has been successfully consumed. Use idempotent upserts/deletes
 * and a lookback window for clock skew, boundary semantics and late updates.
 * Redis caching and scheduling are intentionally outside this REST connector.
 * No ingestion-throughput or freshness SLA is implied without live benchmarks.
 */
async function consumeFeed({ saveProduct, loadCheckpoint, saveCheckpoint, signal }) {
  for (const locale of LOCALES) {
    const updatedSince = await loadCheckpoint(locale);
    const startedAt = new Date().toISOString();
    for await (const product of connector.products({ locale, updatedSince, signal })) {
      await saveProduct(locale, product);
    }
    await saveCheckpoint(locale, startedAt);
  }
}

module.exports = { consumeFeed };
