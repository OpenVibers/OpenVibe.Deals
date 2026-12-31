'use strict';

/** Exact N-1 queries stay as rollout fallbacks and comparison oracles. Under intentionally uses
 * the root's own observations, not the merged group's display variant; source refresh retains
 * ref_id grouping and its removal/status filters. Both refresh queries skip an item asked about
 * since the second bound (refresh_checked_at, migration 0023) and ask the never-asked, then the
 * longest-unasked, first. Don't change membership in a performance fix. */
/** The rows "under a price" lists, by each reader: the exact N-1 lookup, then the projection. One membership each, so the
 *  list and the health line's newest entry (UNDER_NEWEST_*) can never drift apart. */
const UNDER_OLD_FROM = `deal_offers o JOIN deal_price_observations p ON p.id = (SELECT id FROM deal_price_observations WHERE offer_id = o.id ORDER BY observed_at DESC, seq DESC LIMIT 1)`;
const UNDER_OLD_ROWS = `o.status = 'active' AND o.merged_into IS NULL AND p.price_num IS NOT NULL AND p.price_num <= ? AND p.currency = ? AND p.observed_at > ?`;
const UNDER_LATEST_ROWS = `o.status = 'active' AND o.merged_into IS NULL AND o.latest_price_ready AND o.latest_price_num IS NOT NULL
      AND o.latest_price_num <= ? AND o.latest_currency = ? AND o.latest_observed_at > ?`;
const UNDER_OLD = `SELECT o.* FROM ${UNDER_OLD_FROM}
    WHERE ${UNDER_OLD_ROWS}
    ORDER BY o.created_at DESC, o.seq DESC LIMIT ?`;
const UNDER_LATEST = `SELECT o.* FROM deal_offers o
    WHERE ${UNDER_LATEST_ROWS}
    ORDER BY o.created_at DESC, o.seq DESC LIMIT ?`;
/** When the newest of exactly those rows was seen (the health line's "newest seen" for the section). */
const UNDER_NEWEST_OLD = `SELECT MAX(p.observed_at) AS seen_at FROM ${UNDER_OLD_FROM} WHERE ${UNDER_OLD_ROWS}`;
const UNDER_NEWEST_LATEST = `SELECT MAX(o.latest_observed_at) AS seen_at FROM deal_offers o WHERE ${UNDER_LATEST_ROWS}`;
const REFRESH_OLD = `SELECT s.ref_id, MAX(o.observed_at) AS last FROM deal_offer_sources s
    JOIN deal_offers f ON f.id = s.offer_id JOIN deal_price_observations o ON o.source_id = s.id
    WHERE s.kind = 'sources_item' AND s.removed_at IS NULL AND f.status = 'active'
    GROUP BY s.ref_id HAVING MAX(o.observed_at) < ? AND MAX(COALESCE(s.refresh_checked_at, 0)) < ?
    ORDER BY MAX(COALESCE(s.refresh_checked_at, 0)), last, s.ref_id LIMIT ?`;
const REFRESH_LATEST = `SELECT s.ref_id, MAX(s.latest_observed_at) AS last FROM deal_offer_sources s
    JOIN deal_offers f ON f.id = s.offer_id
    WHERE s.kind = 'sources_item' AND s.removed_at IS NULL AND f.status = 'active'
      AND s.latest_price_ready AND s.latest_observed_at IS NOT NULL
    GROUP BY s.ref_id HAVING MAX(s.latest_observed_at) < ? AND MAX(COALESCE(s.refresh_checked_at, 0)) < ?
    ORDER BY MAX(COALESCE(s.refresh_checked_at, 0)), last, s.ref_id LIMIT ?`;
const PENDING_OFFERS = 'SELECT EXISTS (SELECT 1 FROM deal_offers WHERE NOT latest_price_ready) AS pending';
const PENDING_SOURCES = 'SELECT EXISTS (SELECT 1 FROM deal_offer_sources WHERE NOT latest_price_ready) AS pending';
const DAY = 86_400_000;
const BATCH = 500;
const SAMPLE = 100;

function createLatestPrices({ store, log = console }) {
    const { db } = store;
    const pendingOffers = db.prepare(PENDING_OFFERS);
    const pendingSources = db.prepare(PENDING_SOURCES);
    const lockOffers = db.prepare('SELECT id FROM deal_offers WHERE NOT latest_price_ready ORDER BY id LIMIT ? FOR NO KEY UPDATE SKIP LOCKED');
    const lockSources = db.prepare('SELECT id FROM deal_offer_sources WHERE NOT latest_price_ready ORDER BY id LIMIT ? FOR NO KEY UPDATE SKIP LOCKED');
    const fillOffers = db.prepare(`UPDATE deal_offers o SET latest_price_id = p.id, latest_price_seq = p.seq,
        latest_price = p.price, latest_price_num = p.price_num, latest_currency = p.currency,
        latest_observed_at = p.observed_at, latest_price_ready = true
        FROM (SELECT ids.v AS offer_id, latest.* FROM jsonb_array_elements_text(?::jsonb) AS ids(v)
              LEFT JOIN LATERAL (SELECT id, seq, price, price_num, currency, observed_at
                FROM deal_price_observations WHERE offer_id = ids.v ORDER BY observed_at DESC, seq DESC LIMIT 1) latest ON true) p
        WHERE o.id = p.offer_id`);
    const fillSources = db.prepare(`UPDATE deal_offer_sources s SET latest_observed_at = p.observed_at, latest_price_ready = true
        FROM (SELECT ids.v AS source_id, latest.observed_at FROM jsonb_array_elements_text(?::jsonb) AS ids(v)
              LEFT JOIN LATERAL (SELECT observed_at FROM deal_price_observations WHERE source_id = ids.v
                ORDER BY observed_at DESC LIMIT 1) latest ON true) p WHERE s.id = p.source_id`);
    const maxOfferSeq = db.prepare('SELECT MAX(seq) AS n FROM deal_offers');
    const maxSourceSeq = db.prepare('SELECT MAX(seq) AS n FROM deal_offer_sources');
    const offerSample = db.prepare(`WITH sample AS (SELECT * FROM deal_offers WHERE latest_price_ready AND seq >= ?
            ORDER BY seq LIMIT ?)
        SELECT COUNT(*) AS checked, COUNT(*) FILTER (WHERE
            (o.latest_price_id,o.latest_price_seq,o.latest_price,o.latest_price_num,o.latest_currency,o.latest_observed_at)
            IS DISTINCT FROM (p.id,p.seq,p.price,p.price_num,p.currency,p.observed_at)) AS mismatches
        FROM sample o LEFT JOIN LATERAL (SELECT id,seq,price,price_num,currency,observed_at
            FROM deal_price_observations WHERE offer_id=o.id ORDER BY observed_at DESC,seq DESC LIMIT 1) p ON true`);
    const sourceSample = db.prepare(`WITH sample AS (SELECT * FROM deal_offer_sources WHERE latest_price_ready AND seq >= ?
            ORDER BY seq LIMIT ?)
        SELECT COUNT(*) AS checked, COUNT(*) FILTER (WHERE s.latest_observed_at IS DISTINCT FROM p.observed_at) AS mismatches
        FROM sample s LEFT JOIN LATERAL (SELECT observed_at FROM deal_price_observations WHERE source_id=s.id
            ORDER BY observed_at DESC LIMIT 1) p ON true`);
    let lastCheck = null;
    let filling = null;
    let lastError = null;

    async function batch(lock, fill, limit) {
        return store.tx(async () => {
            const rows = await lock.all(limit);
            if (rows.length) await fill.run(JSON.stringify(rows.map(r => r.id)));
            return rows.length;
        });
    }

    // Each batch commits on its own, locks only the picked parents, and yields to current writers.
    // Keep serving the exact old query until every parent has been checked, including known-empty ones.
    async function backfill({ batchSize = BATCH, batches = 20, stopping = () => false } = {}) {
        const started = Date.now();
        let offers = 0, sources = 0;
        for (let i = 0; i < batches && !stopping(); i++) {
            const a = await batch(lockOffers, fillOffers, batchSize);
            const b = stopping() ? 0 : await batch(lockSources, fillSources, batchSize);
            offers += a; sources += b;
            if ((!a && !b) || Date.now() - started > 5000) break;
        }
        filling = { offers_pending: (await pendingOffers.get()).pending, sources_pending: (await pendingSources.get()).pending };
        return { offers, sources, ...filling };
    }

    // Walk a rotating slice of each sequence; wrap to the start if it is sparse.
    async function checkSample(at = store.now(), size = SAMPLE) {
        async function sample(maxQuery, query) {
            const max = Number((await maxQuery.get()).n) || 0;
            const start = max ? (Math.floor(at / DAY) * size % max) + 1 : 1;
            let row = await query.get(start, size);
            if (!Number(row.checked) && start !== 1) row = await query.get(1, size);
            return { checked: Number(row.checked), mismatches: Number(row.mismatches) };
        }
        const offers = await sample(maxOfferSeq, offerSample);
        const sources = await sample(maxSourceSeq, sourceSample);
        lastCheck = { checked_at: new Date(at).toISOString(), offers, sources };
        if (offers.mismatches || sources.mismatches)
            log.warn('[Deals] latest-price projection disagrees with observations', lastCheck);
        return lastCheck;
    }

    async function tick(stopping = () => false) {
        try {
            const wasPending = filling && (filling.offers_pending || filling.sources_pending);
            const result = await backfill({ stopping });
            const finished = wasPending && !result.offers_pending && !result.sources_pending;
            if (!stopping() && (finished || !lastCheck || store.now() - Date.parse(lastCheck.checked_at) >= DAY))
                result.check = await checkSample();
            lastError = null;
            return result;
        } catch (err) {
            // The old-query fallback remains available. A projection check must not stop
            // expiry, refresh, indexing or other established worker work on this tick.
            lastError = 'latest-price maintenance failed';
            log.warn('[Deals] latest-price maintenance failed:', err.code || err.name);
            return { error: lastError };
        }
    }
    return { backfill, checkSample, tick, status: () => ({ ...filling, sample: lastCheck, error: lastError }) };
}

module.exports = { createLatestPrices, UNDER_OLD, UNDER_LATEST, UNDER_NEWEST_OLD, UNDER_NEWEST_LATEST, REFRESH_OLD, REFRESH_LATEST, PENDING_OFFERS, PENDING_SOURCES };
