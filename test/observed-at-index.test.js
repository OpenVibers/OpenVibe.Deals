'use strict';
/**
 * The home page's "prices seen today" count, the worker's aged-into-stale pass and a shop's "seen today"
 * line filter price observations by time alone. Migration 0022 indexes observed_at, so each reads the
 * window it asks for instead of the whole table; the answers stay the same.
 */
const assert = require('assert');
const { testDb } = require('./helpers/db');
const { createListings } = require('../server/domain/listings');

(async () => {
    const { db } = await testDb();
    try {
        const indexes = await db.prepare(`SELECT indexname FROM pg_indexes
            WHERE schemaname = current_schema() AND tablename = 'deal_price_observations'`).all();
        assert.ok(indexes.some((r) => r.indexname === 'deal_observations_observed_at'), 'migration 0022 created the index');

        await db.query(`INSERT INTO deal_stores (id, domain, created_at, updated_at) VALUES ('st1', 'lamps.example', 0, 0)`);
        await db.query(`INSERT INTO deal_offers (id, slug, title, url, url_norm, origin, store_id, created_at, updated_at)
            SELECT 'o'||i, 'o'||i, 'Offer '||i, 'https://lamps.example/'||i, 'https://lamps.example/'||i, 'import', 'st1', 0, 0 FROM generate_series(1, 40) i`);
        await db.query(`INSERT INTO deal_offer_sources (id, offer_id, kind, ref_service, ref_type, ref_id, created_at, updated_at)
            SELECT 's'||i, 'o'||i, 'sources_item', 'sources', 'item', 'item'||i, 0, 0 FROM generate_series(1, 40) i`);
        await db.query(`INSERT INTO deal_price_observations (id, offer_id, source_id, observed_at, recorded_at, price, price_num, currency, origin)
            SELECT 'p'||i, 'o'||i, 's'||i, i * 1000, i * 1000, '1', 1, 'USD', 'import' FROM generate_series(1, 40) i`);
        const listings = createListings({ store: { db } });
        assert.strictEqual(await listings.seenSince(30_000), 10, 'observations after the time, counted as before');
        assert.deepStrictEqual((await listings.agedInto(20_000, 25_000, 0)).map((r) => r.id).sort(), ['o21', 'o22', 'o23', 'o24', 'o25']);
        assert.deepStrictEqual(await listings.storeStats('st1', 30_000 + 24 * 3_600_000), { active: 40, seen24: 11 });

        await db.query('SET enable_seqscan = off');
        const plan = async (sql, args) => (await db.prepare(`EXPLAIN ${sql}`).all(...args)).map((r) => r['QUERY PLAN']).join('\n');
        assert.match(await plan('SELECT COUNT(*) AS n FROM deal_price_observations WHERE observed_at > ?', [30_000]), /deal_observations_observed_at/);
        assert.match(await plan(`SELECT COALESCE(o.merged_into, o.id) FROM deal_price_observations p JOIN deal_offers o ON o.id = p.offer_id
             WHERE p.observed_at > ? AND p.observed_at <= ?`, [20_000, 25_000]), /deal_observations_observed_at/);
    } finally {
        await db.close();
    }
    console.log('ok - time-only observation reads use deal_observations_observed_at');
})().catch((err) => { console.error(err); process.exit(1); });
