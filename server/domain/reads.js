'use strict';

/**
 * Read-side queries over offers and their merge groups.
 *
 * Merging never moves rows. Offer B merged into A only sets B.merged_into = A; A's group is A plus
 * every offer whose merged_into chain ends at A. Everything shown for A — observations, sources,
 * votes — is read across the group, and unmerging (clearing the pointer) gives B back exactly what
 * it had. A vote a person cast on both A and B counts once: their most recent row in the group.
 */
const { ApiError } = require('./values');

function createReads({ store }) {
    const { db } = store;
    const q = {
        byId: db.prepare('SELECT * FROM deal_offers WHERE id = ?'),
        bySlug: db.prepare('SELECT * FROM deal_offers WHERE slug = ?'),
        group: db.prepare(`WITH RECURSIVE g(id, depth) AS (SELECT ?::text COLLATE "C", 0 UNION SELECT o.id, g.depth + 1 FROM deal_offers o JOIN g ON o.merged_into = g.id WHERE g.depth < 50)
                           SELECT id FROM g`),
        observations: db.prepare(`SELECT o.*, s.kind AS source_kind, s.ref_service, s.ref_type, s.ref_id, s.ref_revision, s.source_key,
                                         s.url AS source_url, s.label AS source_label, s.license_note, s.removed_at AS source_removed_at
                                    FROM deal_price_observations o JOIN deal_offer_sources s ON s.id = o.source_id
                                   WHERE o.offer_id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))
                                   ORDER BY o.observed_at DESC, o.seq DESC`),
        // Current observation per active source (newest per source). A folded product-variant deal displays the lowest
        // stated eligible variant price in one comparable currency; ordinary offers keep their newest observation.
        latest: db.prepare(`WITH current AS (
                                 SELECT DISTINCT ON (o.source_id) o.id, o.source_id, o.price_num, o.currency, o.availability, o.observed_at, o.seq, s.variant_size
                                   FROM deal_price_observations o JOIN deal_offer_sources s ON s.id = o.source_id
                                  WHERE o.offer_id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) AND s.removed_at IS NULL
                                  ORDER BY o.source_id, o.observed_at DESC, o.seq DESC
                             ), flagged AS (
                                 SELECT c.*, MAX(CASE WHEN c.variant_size IS NOT NULL THEN 1 ELSE 0 END) OVER () AS has_variant,
                                        CASE WHEN c.availability IS NULL OR c.availability NOT IN ('out_of_stock','discontinued','sold_out') THEN 1 ELSE 0 END AS eligible
                                   FROM current c
                             ), ref AS (
                                 SELECT MAX(f.has_variant) AS has_variant,
                                        COALESCE(
                                            (SELECT r.currency FROM flagged r WHERE r.has_variant = 1 AND r.variant_size IS NOT NULL AND r.price_num IS NOT NULL AND r.currency IS NOT NULL AND r.eligible = 1 ORDER BY r.observed_at DESC, r.seq DESC LIMIT 1),
                                            (SELECT r.currency FROM flagged r WHERE r.has_variant = 1 AND r.variant_size IS NOT NULL AND r.price_num IS NOT NULL AND r.currency IS NOT NULL ORDER BY r.observed_at DESC, r.seq DESC LIMIT 1)
                                        ) AS currency
                                   FROM flagged f
                             ), picked AS (
                                 SELECT f.id FROM flagged f CROSS JOIN ref r ORDER BY
                                     CASE WHEN r.has_variant = 1 THEN
                                         CASE WHEN f.variant_size IS NOT NULL AND f.price_num IS NOT NULL AND f.eligible = 1 AND f.currency = r.currency THEN 0
                                              WHEN f.variant_size IS NOT NULL AND f.price_num IS NOT NULL AND f.eligible = 1 THEN 1
                                              WHEN f.variant_size IS NOT NULL AND f.price_num IS NOT NULL AND f.currency = r.currency THEN 2
                                              WHEN f.variant_size IS NOT NULL THEN 3
                                              ELSE 4 END
                                     ELSE 0 END,
                                     CASE WHEN r.has_variant = 1 AND f.variant_size IS NOT NULL AND f.price_num IS NOT NULL AND (f.eligible = 1 OR f.currency = r.currency) THEN f.price_num END ASC NULLS LAST,
                                     f.observed_at DESC, f.seq DESC LIMIT 1
                             )
                             SELECT o.*, s.kind AS source_kind, s.ref_service, s.ref_id, s.source_key, s.url AS source_url, s.label AS source_label
                               FROM picked p JOIN deal_price_observations o ON o.id = p.id JOIN deal_offer_sources s ON s.id = o.source_id`),
        sources: db.prepare(`SELECT * FROM deal_offer_sources WHERE offer_id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) ORDER BY created_at, seq`),
        votes: db.prepare(`SELECT offer_id, subject, value, weight, ip_hash, updated_at, seq FROM deal_votes
                            WHERE offer_id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) ORDER BY updated_at, seq`),
        members: db.prepare('SELECT * FROM deal_offers WHERE merged_into = ? ORDER BY merged_at'),
        lastSnapshot: db.prepare('SELECT * FROM deal_hotness_snapshots WHERE offer_id = ? ORDER BY id DESC LIMIT 1'),
        // The batched forms: one statement for every offer of a page instead of one per offer.
        latestByOffer: db.prepare(`WITH current AS (
                                      SELECT DISTINCT ON (o.offer_id, o.source_id) o.id, o.offer_id, o.source_id, o.price_num, o.currency, o.availability, o.observed_at, o.seq, s.variant_size
                                        FROM deal_price_observations o JOIN deal_offer_sources s ON s.id = o.source_id
                                       WHERE o.offer_id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) AND s.removed_at IS NULL
                                       ORDER BY o.offer_id, o.source_id, o.observed_at DESC, o.seq DESC
                                  ), flagged AS (
                                      SELECT c.*, MAX(CASE WHEN c.variant_size IS NOT NULL THEN 1 ELSE 0 END) OVER (PARTITION BY c.offer_id) AS has_variant,
                                             CASE WHEN c.availability IS NULL OR c.availability NOT IN ('out_of_stock','discontinued','sold_out') THEN 1 ELSE 0 END AS eligible
                                        FROM current c
                                  ), ref AS (
                                      SELECT f.offer_id, MAX(f.has_variant) AS has_variant,
                                             COALESCE(
                                                 (SELECT r.currency FROM flagged r WHERE r.offer_id = f.offer_id AND r.has_variant = 1 AND r.variant_size IS NOT NULL AND r.price_num IS NOT NULL AND r.currency IS NOT NULL AND r.eligible = 1 ORDER BY r.observed_at DESC, r.seq DESC LIMIT 1),
                                                 (SELECT r.currency FROM flagged r WHERE r.offer_id = f.offer_id AND r.has_variant = 1 AND r.variant_size IS NOT NULL AND r.price_num IS NOT NULL AND r.currency IS NOT NULL ORDER BY r.observed_at DESC, r.seq DESC LIMIT 1)
                                             ) AS currency
                                        FROM flagged f GROUP BY f.offer_id
                                  ), picked AS (
                                      SELECT DISTINCT ON (f.offer_id) f.offer_id, f.id FROM flagged f JOIN ref r ON r.offer_id = f.offer_id
                                       ORDER BY f.offer_id,
                                           CASE WHEN r.has_variant = 1 THEN
                                               CASE WHEN f.variant_size IS NOT NULL AND f.price_num IS NOT NULL AND f.eligible = 1 AND f.currency = r.currency THEN 0
                                                    WHEN f.variant_size IS NOT NULL AND f.price_num IS NOT NULL AND f.eligible = 1 THEN 1
                                                    WHEN f.variant_size IS NOT NULL AND f.price_num IS NOT NULL AND f.currency = r.currency THEN 2
                                                    WHEN f.variant_size IS NOT NULL THEN 3
                                                    ELSE 4 END
                                           ELSE 0 END,
                                           CASE WHEN r.has_variant = 1 AND f.variant_size IS NOT NULL AND f.price_num IS NOT NULL AND (f.eligible = 1 OR f.currency = r.currency) THEN f.price_num END ASC NULLS LAST,
                                           f.observed_at DESC, f.seq DESC
                                  )
                                  SELECT o.*, s.kind AS source_kind, s.ref_service, s.ref_id, s.source_key, s.url AS source_url, s.label AS source_label
                                    FROM picked p JOIN deal_price_observations o ON o.id = p.id JOIN deal_offer_sources s ON s.id = o.source_id
                                   ORDER BY p.offer_id`),
        lastSnapshots: db.prepare(`SELECT DISTINCT ON (offer_id) * FROM deal_hotness_snapshots
                                    WHERE offer_id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))
                                    ORDER BY offer_id, id DESC`),
    };

    const get = async (id) => (id ? await q.byId.get(String(id)) : null);

    /** By id (dof_…) or slug. */
    async function find(idOrSlug) {
        const s = String(idOrSlug || '');
        return s.startsWith('dof_') ? await get(s) : await q.bySlug.get(s) || null;
    }

    async function mustFind(idOrSlug) {
        const o = await find(idOrSlug);
        if (!o) throw new ApiError(404, 'offer.not_found', 'No such offer');
        return o;
    }

    /** The canonical offer a (possibly merged) offer resolves to. */
    async function root(offer) {
        let cur = offer;
        for (let i = 0; cur && cur.merged_into && i < 50; i++) cur = await get(cur.merged_into);
        return cur;
    }

    const groupIds = async (rootId) => (await q.group.all(rootId)).map((r) => r.id);
    const J = (list) => JSON.stringify(list);

    /** Each subject's effective vote in a group: their most recent row (0 = removed). */
    async function effectiveVotes(ids) {
        const bySubject = new Map();
        for (const v of await q.votes.all(J(ids))) bySubject.set(v.subject, v);
        return bySubject;
    }

    /**
     * The latest observation of each offer in one query, then the group's newest of those (the old LIMIT 1 read, one
     * query per offer). `lists` is one merge group per page entry; the answer is aligned with it.
     */
    const pickLatest = (ids, byOffer) => {
        let best = null;
        for (const id of ids) {
            const o = byOffer.get(id);
            if (o && (!best || o.observed_at > best.observed_at || (o.observed_at === best.observed_at && o.seq > best.seq))) best = o;
        }
        return best || null;
    };
    async function latestObservations(lists) {
        const ids = [...new Set(lists.flat())];
        if (!ids.length) return lists.map(() => null);
        const byOffer = new Map((await q.latestByOffer.all(J(ids))).map((o) => [o.offer_id, o]));
        return lists.map((list) => pickLatest(list, byOffer));
    }

    /** Each root's latest snapshot in one query, keyed by offer id. */
    async function lastSnapshots(ids) {
        const unique = [...new Set(ids)];
        if (!unique.length) return new Map();
        return new Map((await q.lastSnapshots.all(J(unique))).map((s) => [s.offer_id, s]));
    }

    async function tally(ids) {
        let up = 0, down = 0, upW = 0, downW = 0;
        for (const v of (await effectiveVotes(ids)).values()) {
            if (v.value === 1) { up++; upW += v.weight; } else if (v.value === -1) { down++; downW += v.weight; }
        }
        const r4 = (x) => Math.round(x * 10000) / 10000;
        return { up, down, upWeight: r4(upW), downWeight: r4(downW) };
    }

    return {
        get,
        find,
        mustFind,
        root,
        groupIds,
        observations: async (ids) => await q.observations.all(J(ids)),
        sources: async (ids) => await q.sources.all(J(ids)),
        effectiveVotes,
        tally,
        mergedMembers: async (id) => await q.members.all(id),
        latestObservation: async (ids) => await q.latest.get(J(ids)) || null,
        latestObservations,
        lastSnapshot: async (id) => await q.lastSnapshot.get(id) || null,
        lastSnapshots,
    };
}

module.exports = { createReads };
