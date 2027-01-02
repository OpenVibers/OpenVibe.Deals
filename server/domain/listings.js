'use strict';

/**
 * Lists of canonical offers (merged listings never appear on their own; disabled ones never appear).
 *
 *   hot      active offers by their latest hotness snapshot (hot@1), newest first on ties
 *   newest   active offers by first posting time
 *   search   active (or all non-disabled, with expired) offers whose title/description contain every word, the best
 *            title matches first (searchRank), newest first among equals
 *   store    a store's offers, expired ones included and marked
 *   category active offers in one category as their source states it (migration 0007), newest first
 *   ending   active offers whose STATED end falls in a window, soonest first (an unknown end is never assumed)
 *   picks    active offers whose merge group holds a source's editors' pick (staff_pick) and was seen in the last
 *            PICK_SEEN_MS, newest first
 *   upvoted  active offers whose latest hotness is above zero (people voted them up), hottest first
 *   under    active offers whose latest observation states a price at or below a limit in one currency
 */
const { tokens } = require('./values');
const { UNDER_OLD, UNDER_LATEST, UNDER_NEWEST_OLD, UNDER_NEWEST_LATEST, PENDING_OFFERS } = require('./latest-prices');
const { ttlCache } = require('../http/ttl-cache');
const { POLICIES } = require('./source-policy');

/** Search bounds: a search runs a LIKE scan per word, so a caller cannot grow the work without limit. */
const SEARCH_QUERY_MAX = 100;   // characters kept from the raw query
const SEARCH_WORDS_MAX = 5;     // words matched (every word must match, so extras only narrow); extras ignored
const SEARCH_RESULTS_MAX = 100; // rows per query, whatever the caller asks

/**
 * 12-23 (plan card 87, PRODUCT-02; UI note #1076): a search answered newest first, so a racing wheel and a coffee
 * maker whose descriptions held "desk" and "lamp" came before the LED Desk Lamp, on /search, on /api/v1/search and so
 * on Markets. Order by how well the TITLE matches: the exact title, then the words as a phrase (desk lamp, then desk
 * lamps), then each word as a whole title word, then as the start of one (lamp → lamps). A description-only match
 * comes last, newest first, as before.
 *
 * The title is folded like tokens() splits the query: lower case (as the match itself lowers it), every run of other
 * characters one space. Not by [:alnum:]: deal_offers.title is COLLATE "C", where that class is ASCII only, so "Büro"
 * folded to "b ro" and "デスクランプ" to nothing, and every title match outside ASCII ranked as description-only. So a
 * letter or digit is named by code point (ASCII ones, the Latin-1 letters, U+0100–U+1FFF, the CJK, kana, hangul and
 * fullwidth letters); the punctuation, symbol and space blocks between them separate words. No collation is assumed:
 * the database's own locale and encoding are not this file's to know. (NFKC is not applied, as the match does not.)
 */
const TITLE_SEPARATORS = '[^0-9a-z\\u00aa\\u00b5\\u00ba\\u00c0-\\u00d6\\u00d8-\\u00f6\\u00f8-\\u1fff\\u2c00-\\u2dff\\u2e80-\\u2fff'
    + '\\u3005-\\u3007\\u3021-\\u3029\\u3031-\\u3035\\u3038-\\u303c\\u3041-\\ufdff\\ufe70-\\ufefe\\uff10-\\uff19\\uff21-\\uff3a\\uff41-\\uff5a'
    + '\\uff66-\\uffef\\U00020000-\\U0003ffff]+';

/**
 * The folded title, ' word word ', computed ONCE per row: the rank's 3 + 2-per-word terms each folded it again (13
 * regexp_replace a row for five words; 100,000 matching offers took 34 s instead of 0.7 s on PGlite). A title that
 * holds none of the words (@w…, the match's own patterns) cannot rank, so it is not folded at all.
 */
function foldedTitle(words) {
    const holds = words.map((_, i) => `lower(o.title) LIKE @w${i} ESCAPE '\\'`).join(' OR ');
    return `CASE WHEN ${holds} THEN ' ' || regexp_replace(lower(o.title), '${TITLE_SEPARATORS}', ' ', 'g') || ' ' ELSE '' END`;
}

/** → { sql, params } for the rank of the folded title `t` (foldedTitle), highest first. */
function searchRank(words, t) {
    const like = (v) => v.replace(/[%_\\]/g, (c) => `\\${c}`);
    const phrase = words.join(' ');
    const params = { rk_exact: phrase, rk_phrase: `% ${like(phrase)} %`, rk_start: `% ${like(phrase)}%` };
    const terms = [`CASE WHEN trim(${t}) = @rk_exact THEN 1000 ELSE 0 END`, `CASE WHEN ${t} LIKE @rk_phrase ESCAPE '\\' THEN 100 ELSE 0 END`,
        // The phrase with its last word longer ("desk lamps") is still the phrase.
        `CASE WHEN ${t} LIKE @rk_start ESCAPE '\\' THEN 50 ELSE 0 END`];
    words.forEach((w, i) => {
        params[`rk_w${i}`] = `% ${like(w)} %`;
        terms.push(`CASE WHEN ${t} LIKE @rk_w${i} ESCAPE '\\' THEN 10 ELSE 0 END`);
        // A short word is too often the start of another (an "ear" in "earth"); from three letters it counts.
        if (w.length > 2) {
            params[`rk_p${i}`] = `% ${like(w)}%`;
            terms.push(`CASE WHEN ${t} LIKE @rk_p${i} ESCAPE '\\' THEN 1 ELSE 0 END`);
        }
    });
    return { sql: `(${terms.join(' + ')})`, params };
}

const DAY = 86_400_000;

/** The front page's "Ending soon" window: a stated end in the next seven days (pages.js, /ending). */
const ENDING_WINDOW_MS = 7 * DAY;
/** The front page's "Under $20" limit: the most common currency's round limit (pages.js; a card shows a fresh stated price). */
const UNDER_LIMIT = Object.freeze({ amount: 20, currency: 'USD' });
/** The limit as the page prints it ("$20"); null when it cannot be formatted. */
const underAmount = (limit = UNDER_LIMIT) => {
    try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: limit.currency, maximumFractionDigits: 0 }).format(limit.amount); }
    catch { return null; }
};
/** The freshness window a caller that names none means (config.js's own default, never a second copy of it). */
const DEFAULT_FRESHNESS_MS = require('../config').load({}).freshnessMs;

/**
 * The roots of the groups that hold an editors' pick. A merge moves nothing, so the statement stays on the listing the
 * source named and the deal is listed under the offer its group resolves to — an editors' pick merged into a duplicate
 * used to vanish from /picks and the front page, because the list asked only for rows that were picks themselves.
 * Walking up from the picks (a handful of rows, one key lookup a step, the same 50 steps reads.js walks) costs far less
 * than walking down from every root. A removed listing lends nothing: a moderator's removal is not undone by a merge.
 * The roots are the rows whose pointer is empty, so the list's own `merged_into IS NULL` only repeats what is known here
 * — it is kept because it lets the planner use migration 0024's partial index. An id and the pointer are both
 * `COLLATE "C"` (migration 0001), so each step is a "C"-to-"C" lookup the key index serves, whatever the database's own
 * collation is.
 */
const PICK_ROOTS = `WITH RECURSIVE up(id, parent, depth) AS (
            SELECT id, merged_into, 0 FROM deal_offers WHERE staff_pick = true AND status <> 'disabled'
            UNION ALL
            SELECT u.parent, o.merged_into, u.depth + 1 FROM up u JOIN deal_offers o ON o.id = u.parent WHERE u.parent IS NOT NULL AND u.depth < 50
        ) SELECT id FROM up WHERE parent IS NULL`;

/**
 * 12-31 (owner, plan follow-up): an editors' pick shows only when it was SEEN in the last three days: the newest
 * observation its card can show is newer than that. An older pick is not shown at all, on the front page or /picks, so
 * the section has fewer cards or none rather than last week's. The card reads the whole merge group (every offer whose
 * merged_into chain ends at the pick, reads.js q.group, also two merges deep) and only observations from sources that
 * are not removed (reads.js q.latest: a withdrawn Sources item's price is not shown), so "seen" is asked of exactly those
 * observations, not of the per-offer projection (which counts removed sources and only one offer).
 */
const PICK_SEEN_MS = 3 * DAY;
/** When the pick o was last seen (epoch ms, null: never), by the rule above; the list, its count and the health line share it. */
const groupSeenAt = (o) => `(WITH RECURSIVE g(id, depth) AS (SELECT ${o}.id, 0
        UNION SELECT m.id, g.depth + 1 FROM deal_offers m JOIN g ON m.merged_into = g.id WHERE g.depth < 50)
    SELECT MAX(p.observed_at) FROM deal_price_observations p JOIN deal_offer_sources s ON s.id = p.source_id
     WHERE p.offer_id IN (SELECT id FROM g) AND s.removed_at IS NULL)`;
/**
 * The listed picks: the active roots of the groups that hold a pick (PICK_ROOTS), each with group_pick (the card's band,
 * views.js bandOf) and when its group was last seen. The seen-at is asked of the root's whole group, so a pick merged
 * into the root is judged on the same observations the root's card shows.
 */
const PICK_ROWS = `SELECT o.*, true AS group_pick, ${groupSeenAt('o')} AS pick_seen_at FROM deal_offers o
    WHERE o.status = 'active' AND o.merged_into IS NULL AND o.id IN (${PICK_ROOTS})`;
/**
 * Listed picks carry pick_seen_at: a pick leaves the section at pick_seen_at + PICK_SEEN_MS, so a cached page that shows
 * it is reused or kept by a browser no longer than that.
 */
const PICKS = `SELECT * FROM (${PICK_ROWS}) o WHERE o.pick_seen_at > @seen`;
/** Ending soon's own rows: active canonical offers whose STATED end falls in the window the page passes (from, to). */
const ENDING_ROWS = `status = 'active' AND merged_into IS NULL AND expires_at > ? AND expires_at <= ?`;
/** Hot right now's own rows: active canonical offers whose latest hotness is above zero (people voted them up). */
const HOT_ROWS = `o.status = 'active' AND o.merged_into IS NULL AND o.hot_latest > 0`;
/**
 * When each front-page section's newest entry came into it (null: the section has none); the health line reads it.
 * Every section is dated by its own clock, over exactly the rows its own list reads:
 *   picks   the newest pick seen (PICK_ROWS: the observation its card shows)
 *   newest  the newest deal posted
 *   ending  the latest time a deal came into the seven-day window: posted into it, or its stated end came within it
 *   hot     the newest up-vote on a deal in the section (its merge group's votes are what make a deal hot)
 * Under $20 is asked separately (UNDER_NEWEST_*): its rows come from the projection or, while that is filling, its
 * fallback. Parameters: the ending window (from, to), as q.ending reads it.
 */
const SECTION_NEWEST = `WITH RECURSIVE hot_groups(id, depth) AS (SELECT o.id, 0 FROM deal_offers o WHERE ${HOT_ROWS}
        UNION SELECT m.id, hot_groups.depth + 1 FROM deal_offers m JOIN hot_groups ON m.merged_into = hot_groups.id WHERE hot_groups.depth < 50)
    SELECT (SELECT MAX(pick_seen_at) FROM (${PICK_ROWS}) o) AS picks,
        (SELECT MAX(created_at) FROM deal_offers WHERE status = 'active' AND merged_into IS NULL) AS newest,
        (SELECT MAX(GREATEST(created_at, expires_at - ${ENDING_WINDOW_MS})) FROM deal_offers WHERE ${ENDING_ROWS}) AS ending,
        (SELECT MAX(v.updated_at) FROM deal_votes v WHERE v.value = 1 AND v.offer_id IN (SELECT id FROM hot_groups)) AS hot`;

/**
 * The newest list's key: "<created_at>.<seq>" of the last row a reader saw. The next page is the rows after it in
 * the list's own order, read from migration 0024's index, instead of every row before it again (OFFSET).
 */
const newestKey = (row) => `${Number(row.created_at)}.${Number(row.seq)}`;
function parseNewestKey(text) {
    const m = /^(\d{1,16})\.(\d{1,16})$/.exec(String(text == null ? '' : text));
    if (!m) return null;
    const createdAt = Number(m[1]); const seq = Number(m[2]);
    return Number.isSafeInteger(createdAt) && Number.isSafeInteger(seq) ? { createdAt, seq } : null;
}

/** The source keys whose policy keeps their content out of a browser extension, as the JSON list SQL reads. */
const NO_EXTENSION_KEYS = JSON.stringify(Object.keys(POLICIES).filter((k) => POLICIES[k].noExtension));

/**
 * countTtlMs: how long the active count that decorates a page ("N deals") is remembered (config.countTtlMs; 0 = every
 * read counts). One count runs at a time and its readers share it; a count that failed is not remembered, so a reader
 * gets the error, never a zero.
 */
function createListings({ store, countTtlMs = 0 }) {
    const { db } = store;
    const clock = store.now || Date.now;
    const q = {
        // An offer's latest hotness is on the offer (hot_latest, kept by hotness.js; migration 0010's index matches this order).
        hot: db.prepare(`SELECT o.*, o.hot_latest AS hot FROM deal_offers o
                         WHERE o.status = 'active' AND o.merged_into IS NULL ORDER BY COALESCE(o.hot_latest, 0) DESC, o.created_at DESC, o.seq DESC LIMIT ? OFFSET ?`),
        newest: db.prepare(`SELECT o.* FROM deal_offers o WHERE o.status = 'active' AND o.merged_into IS NULL ORDER BY o.created_at DESC, o.seq DESC LIMIT ? OFFSET ?`),
        newestAfter: db.prepare(`SELECT o.* FROM deal_offers o WHERE o.status = 'active' AND o.merged_into IS NULL AND (o.created_at, o.seq) < (?, ?)
                                 ORDER BY o.created_at DESC, o.seq DESC LIMIT ?`),
        // The newest list without a group any of whose sources forbids browser extensions (source-policy.js noExtension,
        // DealNews): barred walks each such source's offer up its merged_into chain to the canonical offer, so the
        // LIMIT counts only offers the one feed may carry and a run of newer DealNews imports cannot push them out.
        newestExtensionSafe: db.prepare(`WITH RECURSIVE barred(id) AS (
                                             SELECT s.offer_id FROM deal_offer_sources s
                                              WHERE s.source_key IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))
                                             UNION
                                             SELECT o.merged_into FROM deal_offers o JOIN barred b ON o.id = b.id WHERE o.merged_into IS NOT NULL)
                                         SELECT o.* FROM deal_offers o WHERE o.status = 'active' AND o.merged_into IS NULL
                                            AND NOT EXISTS (SELECT 1 FROM barred b WHERE b.id = o.id)
                                          ORDER BY o.created_at DESC, o.seq DESC LIMIT ? OFFSET ?`),
        countActive: db.prepare("SELECT COUNT(*) AS n FROM deal_offers WHERE status = 'active' AND merged_into IS NULL"),
        byStore: db.prepare(`SELECT * FROM deal_offers WHERE store_id = ? AND merged_into IS NULL AND status <> 'disabled' ORDER BY status = 'active' DESC, created_at DESC LIMIT ? OFFSET ?`),
        countStore: db.prepare(`SELECT COUNT(*) AS n FROM deal_offers WHERE store_id = ? AND merged_into IS NULL AND status <> 'disabled'`),
        // A shop's own line (market outcome 6): how many deals are active, and how often its prices were seen today.
        storeStats: db.prepare(`SELECT (SELECT COUNT(*) FROM deal_offers WHERE store_id = ? AND merged_into IS NULL AND status = 'active') AS active,
                                       (SELECT COUNT(*) FROM deal_price_observations p JOIN deal_offers o ON o.id = p.offer_id
                                         WHERE o.store_id = ? AND p.observed_at >= ?) AS seen24`),
        // Sellers: the shop a source names (migration 0006), as stated; a seller page lists by that exact name.
        sellers: db.prepare(`SELECT seller, COUNT(*) AS n, MAX(created_at) AS latest FROM deal_offers WHERE seller IS NOT NULL AND merged_into IS NULL AND status <> 'disabled' GROUP BY seller ORDER BY n DESC, seller LIMIT 2000`),
        bySeller: db.prepare(`SELECT * FROM deal_offers WHERE seller = ? AND merged_into IS NULL AND status <> 'disabled' ORDER BY status = 'active' DESC, created_at DESC LIMIT ? OFFSET ?`),
        countSeller: db.prepare(`SELECT COUNT(*) AS n FROM deal_offers WHERE seller = ? AND merged_into IS NULL AND status <> 'disabled'`),
        // The store's name and domain come along: an index entry needs its label, and one join is cheaper than a
        // lookup per offer (a 50,000-offer sitemap build was 50,000 extra queries).
        indexable: db.prepare(`SELECT o.*, s.name AS store_name, s.domain AS store_domain
                                 FROM deal_offers o LEFT JOIN deal_stores s ON s.id = o.store_id
                                WHERE o.merged_into IS NULL AND o.status <> 'disabled'
                                ORDER BY o.created_at DESC LIMIT 50000`),
        // The canonical offers with an observation that came of age (freshnessMs) in a window: their freshness, and so
        // their index document, may have changed with time alone. A superset is fine: an unchanged document sends nothing.
        agedInto: db.prepare(`SELECT r.* FROM deal_offers r WHERE r.merged_into IS NULL AND r.status <> 'disabled' AND r.id IN (
            SELECT COALESCE(o.merged_into, o.id) FROM deal_price_observations p JOIN deal_offers o ON o.id = p.offer_id
             WHERE p.observed_at > ? AND p.observed_at <= ?) LIMIT 50000`),
        products: db.prepare(`SELECT DISTINCT p.* FROM deal_products p JOIN deal_offers o ON o.product_id = p.id WHERE o.merged_into IS NULL AND o.status <> 'disabled' LIMIT 50000`),
        duplicates: db.prepare(`SELECT a.id AS a, b.id AS b FROM deal_offers a JOIN deal_offers b
                                  ON b.store_id = a.store_id AND b.id > a.id
                                 AND ((a.product_id IS NOT NULL AND b.product_id = a.product_id) OR lower(b.title) = lower(a.title))
                               WHERE a.merged_into IS NULL AND b.merged_into IS NULL AND a.status <> 'disabled' AND b.status <> 'disabled'
                               ORDER BY b.created_at DESC LIMIT ?`),
        categories: db.prepare(`SELECT category, COUNT(*) AS n, MAX(created_at) AS latest FROM deal_offers WHERE category IS NOT NULL AND status = 'active' AND merged_into IS NULL GROUP BY category ORDER BY n DESC, category LIMIT 1000`),
        byCategory: db.prepare(`SELECT * FROM deal_offers WHERE category = ? AND status = 'active' AND merged_into IS NULL ORDER BY created_at DESC, seq DESC LIMIT ? OFFSET ?`),
        countCategory: db.prepare(`SELECT COUNT(*) AS n FROM deal_offers WHERE category = ? AND status = 'active' AND merged_into IS NULL`),
        ending: db.prepare(`SELECT * FROM deal_offers WHERE ${ENDING_ROWS} ORDER BY expires_at, seq LIMIT ? OFFSET ?`),
        countEnding: db.prepare(`SELECT COUNT(*) AS n FROM deal_offers WHERE ${ENDING_ROWS}`),
        picks: db.prepare(`${PICKS} ORDER BY o.created_at DESC, o.seq DESC LIMIT @limit OFFSET @offset`),
        countPicks: db.prepare(`SELECT COUNT(*) AS n FROM (${PICKS}) c`),
        sectionNewest: db.prepare(SECTION_NEWEST),
        sectionUnder: db.prepare(UNDER_NEWEST_LATEST),
        sectionUnderOld: db.prepare(UNDER_NEWEST_OLD),
        upvoted: db.prepare(`SELECT o.*, o.hot_latest AS hot FROM deal_offers o
                             WHERE ${HOT_ROWS} ORDER BY o.hot_latest DESC, o.created_at DESC, o.seq DESC LIMIT ?`),
        // The latest observation of each offer (the one a card shows), when it states a price in this currency at or below the limit.
        under: db.prepare(UNDER_LATEST),
        underOld: db.prepare(UNDER_OLD),
        pricePending: db.prepare(PENDING_OFFERS),
        seenSince: db.prepare('SELECT COUNT(*) AS n FROM deal_price_observations WHERE observed_at > ?'),
        pendingReview: db.prepare(`SELECT * FROM deal_offers WHERE review_state = 'pending' AND merged_into IS NULL AND status <> 'disabled' ORDER BY created_at DESC LIMIT ?`),
    };

    async function search(query, { limit = 20, offset = 0, includeExpired = false } = {}) {
        const words = [...new Set(tokens(String(query || '').slice(0, SEARCH_QUERY_MAX)))].slice(0, SEARCH_WORDS_MAX);
        if (!words.length) return { total: 0, rows: [] };
        const take = Math.min(Math.max(1, Math.trunc(limit) || 20), SEARCH_RESULTS_MAX);
        const skip = Math.max(0, Math.trunc(offset) || 0);
        const where = words.map((_, i) => `(' ' || lower(o.title) || ' ' || lower(COALESCE(o.description, '')) || ' ') LIKE @w${i}`).join(' AND ');
        const params = Object.fromEntries(words.map((w, i) => [`w${i}`, `%${w.replace(/[%_\\]/g, (c) => `\\${c}`)}%`]));
        const status = includeExpired ? "o.status <> 'disabled'" : "o.status = 'active'";
        const base = `FROM deal_offers o WHERE o.merged_into IS NULL AND ${status} AND ${where.replace(/LIKE (@w\d+)/g, "LIKE $1 ESCAPE '\\'")}`;
        const total = (await db.prepare(`SELECT COUNT(*) AS n ${base}`).get(params)).n;
        // OFFSET 0 keeps the folding subquery whole: inlined, the planner would copy the fold into every rank term again.
        const rank = searchRank(words, 'f.t');
        const rows = await db.prepare(`SELECT o.* FROM deal_offers o JOIN (SELECT f.seq, ${rank.sql} AS rk FROM (SELECT o.seq, ${foldedTitle(words)} AS t ${base} OFFSET 0) f) r ON r.seq = o.seq
                                        ORDER BY r.rk DESC, o.created_at DESC, o.seq DESC LIMIT @limit OFFSET @offset`)
            .all({ ...params, ...rank.params, limit: take, offset: skip });
        return { total, rows, words };
    }

    // Wrapped in an object: ttlCache keeps only a truthy value, and an empty site's 0 is a count to remember too.
    const activeCount = ttlCache(async () => ({ n: Number((await q.countActive.get()).n) }), { ttlMs: countTtlMs, now: store.now || Date.now });

    return {
        hot: async (limit, offset) => await q.hot.all(limit, offset),
        newest: async (limit, offset) => await q.newest.all(limit, offset),
        /** The newest canonical offers none of whose sources forbids its content in a browser extension. */
        newestExtensionSafe: async (limit, offset) => await q.newestExtensionSafe.all(NO_EXTENSION_KEYS, limit, offset),
        /** The rows after `after` (parseNewestKey) in the newest order. */
        newestAfter: async (after, limit) => await q.newestAfter.all(after.createdAt, after.seq, limit),
        countActive: async () => (await activeCount()).n,
        byStore: async (storeId, limit, offset) => await q.byStore.all(storeId, limit, offset),
        countStore: async (storeId) => (await q.countStore.get(storeId)).n,
        storeStats: async (storeId, now = Date.now()) => {
            const r = await q.storeStats.get(storeId, storeId, now - 24 * 3_600_000);
            return { active: Number(r.active) || 0, seen24: Number(r.seen24) || 0 };
        },
        sellers: async () => (await q.sellers.all()).map((r) => ({ seller: r.seller, slug: sellerSlug(r.seller), count: Number(r.n), latest: r.latest })),
        bySeller: async (seller, limit, offset) => await q.bySeller.all(seller, limit, offset),
        countSeller: async (seller) => (await q.countSeller.get(seller)).n,
        indexable: async () => await q.indexable.all(),
        /** Offers whose freshness may have turned between `since` and `now` (an observation crossed freshnessMs). */
        agedInto: async (since, now, freshnessMs) => await q.agedInto.all(since - freshnessMs, now - freshnessMs),
        products: async () => await q.products.all(),
        possibleDuplicates: async (limit = 50) => await q.duplicates.all(limit),
        pendingReview: async (limit = 50) => await q.pendingReview.all(limit),
        categories: async () => (await q.categories.all()).map((r) => ({ category: r.category, slug: sellerSlug(r.category), count: Number(r.n), latest: r.latest == null ? null : Number(r.latest) })),
        byCategory: async (category, limit, offset) => await q.byCategory.all(category, limit, offset),
        countCategory: async (category) => Number((await q.countCategory.get(category)).n),
        endingSoon: async (from, to, limit, offset = 0) => await q.ending.all(from, to, limit, offset),
        countEnding: async (from, to) => Number((await q.countEnding.get(from, to)).n),
        /**
         * The picks seen after now - PICK_SEEN_MS (now: the store's clock), each with pick_seen_at (epoch ms). A page that
         * counts and lists passes one now to both, so the count and the rows use the same cutoff.
         */
        picks: async (limit, offset = 0, now = clock()) => (await q.picks.all({ seen: now - PICK_SEEN_MS, limit, offset }))
            .map((r) => ({ ...r, pick_seen_at: r.pick_seen_at == null ? null : Number(r.pick_seen_at) })),
        countPicks: async (now = clock()) => Number((await q.countPicks.get({ seen: now - PICK_SEEN_MS })).n),
        /**
         * { picks, newest, ending, hot, under }: when each front-page section's newest entry came into it (epoch ms,
         * null when the section has none). `now` is the page's own time and `freshnessMs` its freshness window
         * (config.freshnessMs), so the health line dates exactly the rows the page lists.
         */
        sectionNewest: async ({ now = clock(), freshnessMs = DEFAULT_FRESHNESS_MS } = {}) => {
            const r = await q.sectionNewest.get(now, now + ENDING_WINDOW_MS);
            const pending = (await q.pricePending.get()).pending;
            const under = await (pending ? q.sectionUnderOld : q.sectionUnder).get(UNDER_LIMIT.amount, UNDER_LIMIT.currency, now - freshnessMs);
            const at = (v) => (v == null ? null : Number(v));
            return { picks: at(r.picks), newest: at(r.newest), ending: at(r.ending), hot: at(r.hot), under: at(under.seen_at) };
        },
        upvoted: async (limit) => await q.upvoted.all(limit),
        under: async (max, currency, observedAfter, limit) => {
            const query = (await q.pricePending.get()).pending ? q.underOld : q.under;
            return await query.all(max, currency, observedAfter, limit);
        },
        seenSince: async (t) => Number((await q.seenSince.get(t)).n),
        search,
    };
}

/** "Best Buy" → "best-buy", "Target.com" → "target-com": a seller's address under /at/ (and a category's under /c/). */
const sellerSlug = (name) => String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

module.exports = { createListings, sellerSlug, newestKey, parseNewestKey, PICK_SEEN_MS, ENDING_WINDOW_MS, UNDER_LIMIT, underAmount };
