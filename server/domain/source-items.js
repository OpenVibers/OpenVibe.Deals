'use strict';

/**
 * Imports deals-category items from OpenVibe.Sources.
 *
 * The truth is Sources' change feed (the chassis' pullChanges: GET /api/v1/items in change order from
 * the cursor in deals_ingest_cursor): the importer keeps its cursor there and pages through it.
 * sources.item.* events delivered to /internal/events only wake the pull early (they carry no prices),
 * so a lost or repeated event changes nothing.
 *
 * The chassis (openvibe-publishing/ingest) owns the Sources client, the change cursor and the pull
 * loop (one transaction per page, one savepoint per item); this module keeps Deals' domain half: what
 * a Sources item becomes in Deals' tables (the mapping below, its stated-value parsing and its
 * observations).
 *
 * Item → offer mapping (values exactly as the source stated them; missing = null):
 *   kind offer    one offer: fields.price + fields.currency, availability / condition (schema.org
 *                 terms mapped to Deals' enums, unknown terms → null), valid_until → stated expiry,
 *                 seller → store name, and list_price when the page states one above the price in the
 *                 same currency (jsonld@2's ListPrice/StrikethroughPrice/MSRP/SRP specification)
 *   kind product  a product (resolved by gtin / mpn / sku / name) and one offer per stated offer;
 *                 each offer's own list_price is kept with its price (jsonld@2)
 *   kind article  (RSS/Atom) one offer with the title and link; the price is NOT parsed out of the
 *                 headline — it stays "not stated" until a structured source or a person states it. A deal
 *                 feed's own offer elements (Sources feed@2: DealNews' price, currency, retailer and end date)
 *                 are such a statement and map like an offer's fields.
 *   seller        the shop the item names (fields.seller) is the offer's `seller`. It names the link's store
 *                 too, except for a source whose links are kept verbatim (an aggregator linking its own pages:
 *                 the store is the aggregator's domain, and the retailer must not become that store's name).
 *   category      the item's first stated category (fields.categories[0], e.g. DealNews' "TVs") is the offer's
 *                 category, as stated; staff_pick (fields.staff_pick, true/false) says whether the source's
 *                 editors picked it (migration 0007). Neither is ever guessed.
 *   other kinds   skipped
 *
 * A source policy (server/domain/source-policy.js) may require a source's links kept verbatim and
 * name an attribution (DealNews' feed terms); such a source's links are stored and shown exactly as
 * received, its title is used as stated, and the attribution is shown with every offer it touches.
 *
 * observed_at = the item's provenance.retrieved_at (when Sources saw it). An item Deals already
 * imported produces a new observation only when its revision or its retrieved_at advanced, so
 * replays are no-ops. Two items (or a submission and an item) with the same link attach to the same
 * offer as separate sources. A removed item (takedown, licence) removes its source; an imported
 * offer left with no source is disabled.
 *
 * Imported text is third-party: review_state = pending, so the page is noindex until a person
 * reviews it.
 */
const { createChangeCursor, pullChanges } = require('openvibe-publishing/ingest');
const {
    normalizeUrl, verbatimUrl, urlKey, domainOf, pictureUrl, parseAmount, SCHEMA_AVAILABILITY, SCHEMA_CONDITION, iso,
} = require('./values');
const { keepsLinksVerbatim } = require('./source-policy');
const { isDeal } = require('./price-trend');
const { REFRESH_OLD, REFRESH_LATEST, PENDING_SOURCES } = require('./latest-prices');

const CURSOR = 'sources.deals.after';
const SIZE_SUFFIX = /^(.*?)\s*[-–—|:]\s*Size\s*:?\s*([A-Za-z0-9]+(?:\.[0-9]+)?)\s*$/i;
const SIZES_LINE = /(?:^|\n\n)Sizes: [^\n]*$/;
const PART_DROPPED_REASON = 'no longer stated by the source item';
const escapeLike = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

/** A product variant's size and the base product title/handle/URL it belongs to (size variants of one deal). */
function variantOf(title, rawUrl, linkOf) {
    if (!rawUrl) return null;
    let size = null;
    let baseUrl = null;
    try {
        const u = new URL(String(rawUrl));
        for (const k of [...u.searchParams.keys()]) {
            if (k.toLowerCase() !== 'size') continue;
            const v = u.searchParams.get(k);
            if (size == null && v && String(v).trim()) size = String(v).trim();
            u.searchParams.delete(k);
        }
        baseUrl = linkOf(u.toString());
    } catch { return null; }
    let baseTitle = String(title || '').trim();
    const m = SIZE_SUFFIX.exec(baseTitle);
    if (m) {
        baseTitle = m[1].trim();
        if (size == null) size = m[2];
    }
    if (!size || !baseTitle || !baseUrl) return null;
    return { size, baseTitle, baseUrl };
}

/** The displayed size of an imported variant source row (persisted on the source first, then URL/ref part or label). */
function sourceSize(s) {
    if (s && s.variant_size) return String(s.variant_size);
    for (const raw of [s && s.ref_part, s && s.url]) {
        if (!raw) continue;
        const str = String(raw);
        const m = /[?&]size=([^&#]+)/i.exec(str);
        if (m) { try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch { return m[1]; } }
    }
    const m = /(?:[-–—|:]\s*Size\s*:?\s*|\(\s*Size\s*:?\s*)([A-Za-z0-9]+(?:\.[0-9]+)?)\s*\)?\s*$/i.exec(String((s && s.label) || ''));
    return m ? m[1] : null;
}
function sortedSizes(list) {
    const unique = [...new Set(list.filter(Boolean).map(String))];
    return unique.sort((a, b) => {
        const na = Number(a), nb = Number(b);
        if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
        return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
    });
}
function stripSizes(description) { return String(description || '').replace(SIZES_LINE, '').trimEnd(); }
function withSizes(description, sizes) {
    const line = `Sizes: ${sortedSizes(sizes).join(', ')}`;
    const base = stripSizes(description);
    return base ? `${base}\n\n${line}` : line;
}
/** The verified product URL identity with its size selector stripped (non-verbatim normalisation). */
function baseKeyOfUrl(raw) {
    try {
        const u = new URL(String(raw));
        for (const k of [...u.searchParams.keys()]) if (k.toLowerCase() === 'size') u.searchParams.delete(k);
        const base = normalizeUrl(u.toString());
        return base ? urlKey(base) : null;
    } catch { return null; }
}

/** importItem's tag(s) → the chassis' three pull outcomes ('applied' | 'hold' | 'removed'). */
function pullOutcomeFor(out) {
    const tags = String(out).split(',');
    if (tags.includes('removed') || tags.includes('removed:unknown')) return 'removed';
    if (tags.every((t) => t.startsWith('skipped'))) return 'hold';
    return 'applied';
}

function createImporter({ config, store, reads, catalog, offers, indexing, sources, log = console }) {
    const { db } = store;
    const cursor = createChangeCursor(db, { prefix: 'deals', now: store.now });
    const q = {
        sourceRow: db.prepare("SELECT * FROM deal_offer_sources WHERE kind = 'sources_item' AND ref_service = 'sources' AND ref_id = ? AND ref_part = ?"),
        itemRows: db.prepare("SELECT * FROM deal_offer_sources WHERE kind = 'sources_item' AND ref_service = 'sources' AND ref_id = ? AND removed_at IS NULL"),
        itemAllRows: db.prepare("SELECT * FROM deal_offer_sources WHERE kind = 'sources_item' AND ref_service = 'sources' AND ref_id = ? ORDER BY created_at, seq"),
        lockItem: db.prepare("SELECT pg_advisory_xact_lock(hashtext('deals.source_item'), hashtext(?))"),
        bumpSource: db.prepare('UPDATE deal_offer_sources SET ref_revision = ?, retrieved_at = ?, label = ?, url = ?, variant_size = ?, removed_at = NULL, removed_reason = NULL, updated_at = ? WHERE id = ? AND COALESCE(ref_revision, 0) <= ?'),
        removeSource: db.prepare(`UPDATE deal_offer_sources SET removed_at = ?, removed_reason = ?, updated_at = ?,
            ref_revision = CASE WHEN ?::bigint IS NULL THEN ref_revision ELSE GREATEST(COALESCE(ref_revision, 0), ?::bigint) END
            WHERE id = ? AND (?::bigint IS NULL OR COALESCE(ref_revision, 0) <= ?::bigint)`),
        liveSources: db.prepare('SELECT COUNT(*) AS n FROM deal_offer_sources WHERE offer_id = ? AND removed_at IS NULL'),
        offerSourcesLive: db.prepare('SELECT * FROM deal_offer_sources WHERE offer_id = ? AND removed_at IS NULL ORDER BY created_at, seq'),
        offerSourceKeys: db.prepare('SELECT DISTINCT source_key FROM deal_offer_sources WHERE offer_id = ?'),
        // Variant groups are matched by the verified product URL path + seller in the same store; titles alone never group
        // distinct products. The exact common-product URL wins over legacy size-SKU URLs in the same group.
        variantOffers: db.prepare(`SELECT o.* FROM deal_offers o JOIN deal_stores st ON st.id = o.store_id
            WHERE o.merged_into IS NULL AND o.status <> 'disabled' AND st.domain = ?
              AND o.seller IS NOT DISTINCT FROM ?
              AND (lower(o.url_norm) = ? OR lower(o.url_norm) LIKE ? ESCAPE '\\')
            ORDER BY o.seq`),
        otherByUrl: db.prepare('SELECT id FROM deal_offers WHERE url_norm = ? AND id <> ? LIMIT 1'),
        anyByUrl: db.prepare('SELECT id FROM deal_offers WHERE url_norm = ? LIMIT 1'),
        setOfferText: db.prepare('UPDATE deal_offers SET title = ?, description = ?, updated_at = ? WHERE id = ?'),
        refreshDue: db.prepare(REFRESH_LATEST),
        refreshDueOld: db.prepare(REFRESH_OLD),
        sourcePricePending: db.prepare(PENDING_SOURCES),
        markChecked: db.prepare("UPDATE deal_offer_sources SET refresh_checked_at = ? WHERE kind = 'sources_item' AND ref_service = 'sources' AND ref_id = ?"),
    };
    let lastError = null;
    let lastRunAt = null;
    let running = null;
    let kickTimer = null;

    // The chassis client knows it is configured from the secret + URL; Deals' own switch (DEALS_IMPORT)
    // is beside it.
    const enabled = () => Boolean(sources.enabled && config.sources.enabled);
    const cursorNow = async () => await cursor.get(CURSOR);

    /**
     * The picture the source stated for the listing, kept on the offer (the one feed lists a deal with
     * its picture). It is stored as stated and never fetched; a listing without one keeps none.
     */
    async function applyImage(offerId, image) {
        if (!image) return false;
        const row = await db.prepare('SELECT image_url FROM deal_offers WHERE id = ?').get(offerId);
        if (!row || row.image_url === image) return false;
        await db.prepare('UPDATE deal_offers SET image_url = ?, updated_at = ? WHERE id = ?').run(image, store.now(), offerId);
        return true;
    }

    function amount(v) { try { return parseAmount(v, 'price'); } catch { return null; } }
    function currencyOf(v) { return typeof v === 'string' && /^[A-Z]{3}$/.test(v) ? v : null; }

    /** Stated fields → observation fields. A malformed value is null, never repaired or guessed. */
    function obsFields(f = {}) {
        const price = amount(f.price);
        const currency = currencyOf(f.currency);
        const list = amount(f.list_price);
        // Sources' jsonld@2 already drops a list price in another currency; Deals keeps its own rule
        // too, for any source that states one. list_price_currency is only present when a source makes
        // it explicit; otherwise the list price is in the offer's own currency.
        const listCurrency = f.list_price_currency === undefined ? currency : currencyOf(f.list_price_currency);
        const listOk = Boolean(list && price && currency && listCurrency === currency && list.num > price.num);
        return {
            price: price ? price.text : null, price_num: price ? price.num : null, currency,
            list_price: listOk ? list.text : null, list_price_num: listOk ? list.num : null,
            shipping: null, shipping_num: null, shipping_note: null,
            condition: SCHEMA_CONDITION[f.condition] || null,
            availability: SCHEMA_AVAILABILITY[f.availability] || null,
        };
    }

    function candidates(item) {
        const f = item.fields || {};
        const stated = (t) => { const ms = t ? Date.parse(t) : NaN; return Number.isFinite(ms) ? ms : null; };
        // A source policy may require its links to be kept exactly as received (DealNews' feed
        // terms); every other source keeps today's normalisation.
        const verbatim = keepsLinksVerbatim(item.source_key);
        const linkOf = (raw) => (verbatim ? verbatimUrl(raw) : normalizeUrl(raw));
        const sellerOf = (raw) => {
            const seller = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 120) : null;
            return { seller, store_name: verbatim ? null : seller };
        };
        // The source's own labels for the item, as stated (feed@3): its first category and its editors' pick.
        const first = Array.isArray(f.categories) ? f.categories.find((c) => typeof c === 'string' && c.trim()) : null;
        const labels = { category: first ? first.trim().replace(/\s+/g, ' ').slice(0, 60) : null, staff_pick: typeof f.staff_pick === 'boolean' ? f.staff_pick : null };
        if (item.kind === 'offer') {
            const rawUrl = f.url || item.canonical_url;
            const url = linkOf(rawUrl);
            if (!url || !item.title) return [];
            // A verbatim source's title and link are kept exactly as stated, never folded/rewritten.
            const variant = verbatim ? null : variantOf(item.title, rawUrl, linkOf);
            // The picture the source stated for the listing, when it stated one (the feed lists it).
            return [{
                part: '', url: variant ? variant.baseUrl : url, sourceUrl: url, title: variant ? variant.baseTitle : item.title,
                description: item.summary, obs: obsFields(f), expires_at: stated(f.valid_until), image: pictureUrl(f.image),
                ...sellerOf(f.seller), ...labels, variant,
            }];
        }
        if (item.kind === 'product') {
            if (!item.title) return [];
            const seen = new Set();
            const out = [];
            for (const o of (Array.isArray(f.offers) ? f.offers : []).slice(0, 20)) {
                const rawUrl = o.url || item.canonical_url;
                const url = linkOf(rawUrl);
                if (!url || seen.has(urlKey(url))) continue;
                seen.add(urlKey(url));
                const variant = verbatim ? null : variantOf(item.title, rawUrl, linkOf);
                const baseTitle = variant ? variant.baseTitle : item.title;
                out.push({
                    // A verbatim source's title is used as stated, with no added words.
                    part: urlKey(url), url: variant ? variant.baseUrl : url, sourceUrl: url,
                    title: !verbatim && o.seller ? `${baseTitle} — ${o.seller}` : baseTitle, description: item.summary,
                    obs: obsFields(o), expires_at: stated(o.valid_until), image: pictureUrl(f.image || o.image),
                    ...sellerOf(o.seller), ...labels,
                    product: { name: baseTitle, brand: f.brand, gtin: f.gtin, mpn: f.mpn, sku: f.sku },
                    variant,
                });
            }
            return out;
        }
        if (item.kind === 'article' || item.kind === 'record') {
            const url = linkOf(item.canonical_url);
            if (!url || !item.title) return [];
            return [{ part: '', url, title: item.title, description: item.summary, obs: obsFields(f), expires_at: stated(f.valid_until), ...sellerOf(f.seller), ...labels }];
        }
        return [];
    }

    /** One transaction-scoped advisory lock per Sources item: every snapshot, refresh and deletion writer checks and
     * writes the revision under the same atomic guard, so a pull and a refresh cannot both pass a stale check. */
    async function guardItem(itemId) {
        await q.lockItem.get(String(itemId));
    }

    function revisionOf(value) {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }

    async function removeItem(item) {
        const allRows = await q.itemAllRows.all(item.id);
        const maxRevision = allRows.reduce((m, s) => Math.max(m, Number(s.ref_revision) || 0), 0);
        const itemRev = revisionOf(item.revision);
        const stale = itemRev == null ? maxRevision > 0 : itemRev < maxRevision;
        if (stale) return 'unchanged';
        const reason = (item.removed && item.removed.reason) || 'removed at the source';
        const rows = allRows.filter((s) => !s.removed_at);
        for (const s of rows) {
            const out = await q.removeSource.run(store.now(), reason, store.now(), itemRev, itemRev, s.id, itemRev, itemRev);
            if (!out || !out.changes) continue;
        }
        const touched = [...new Set(rows.map((s) => s.offer_id))];
        for (const id of touched) {
            const offer = await reads.get(id);
            if (offer.origin === 'import' && offer.status !== 'disabled' && (await q.liveSources.get(id)).n === 0) {
                const now = store.now();
                await db.prepare("UPDATE deal_offers SET status = 'disabled', disabled_at = ?, disabled_reason = ?, disabled_by = 'svc:deals', updated_at = ? WHERE id = ?")
                    .run(now, `source item removed: ${reason}`, now, id);
                await offers.logAction('disable', { offerId: id, actor: 'svc:deals', reason: `source item removed: ${reason}`, before: { status: offer.status }, after: { status: 'disabled' } });
            }
            await refreshOfferSizes(await reads.get(id));
            await offers.recomputeDealReason(id);
            const after = await reads.get(id);
            const changed = ['sources'];
            if (offer.description !== after.description) changed.push('description');
            await indexing.emitOffer('deals.offer.updated', after, { actor: 'svc:deals', extra: { changed, source_removed: item.id } });
            await indexing.reindex(after);
        }
        return touched.length ? 'removed' : 'removed:unknown';
    }

    /** A source's stated category / editors' pick onto an offer, when they differ. → the names of what changed. */
    async function applyLabels(offer, c) {
        const category = c.category && c.category !== offer.category ? c.category : null;
        const pick = c.staff_pick != null && c.staff_pick !== offer.staff_pick ? c.staff_pick : null;
        if (category == null && pick == null) return [];
        await db.prepare('UPDATE deal_offers SET category = COALESCE(?, category), staff_pick = COALESCE(?, staff_pick), updated_at = ? WHERE id = ?').run(category, pick, store.now(), offer.id);
        return [...(category != null ? ['category'] : []), ...(pick != null ? ['staff_pick'] : [])];
    }

    /** True when any source on the offer has a verbatim-link policy (its listing text/link must never be rewritten). */
    async function isProtectedOffer(offerId) {
        const rows = await q.offerSourceKeys.all(offerId);
        return rows.some((r) => keepsLinksVerbatim(r.source_key));
    }

    /** Keep a folded product variant deal titled by its base product and listing every active variant size. */
    async function updateVariantText(offer, c) {
        if (!offer || offer.origin !== 'import' || await isProtectedOffer(offer.id)) return [];
        const active = await q.offerSourcesLive.all(offer.id);
        const sizes = sortedSizes(active.map(sourceSize));
        let description = offer.description;
        if (sizes.length) description = withSizes(stripSizes(offer.description || c.description || ''), sizes);
        else if (SIZES_LINE.test(String(offer.description || ''))) description = stripSizes(offer.description) || null;
        const title = c.variant ? String(c.title || offer.title).slice(0, 200) : offer.title;
        const changed = [];
        if (title && title !== offer.title) changed.push('title');
        if ((description || null) !== (offer.description || null)) changed.push('description');
        if (changed.length) await q.setOfferText.run(title, description, store.now(), offer.id);
        return changed;
    }

    /** Recompute a folded deal's listed sizes from its active sources after a refresh or removal. */
    async function refreshOfferSizes(offer) {
        if (!offer || offer.origin !== 'import' || await isProtectedOffer(offer.id)) return [];
        const active = await q.offerSourcesLive.all(offer.id);
        const sizes = sortedSizes(active.map(sourceSize));
        let description = offer.description;
        if (sizes.length) description = withSizes(stripSizes(offer.description || ''), sizes);
        else if (SIZES_LINE.test(String(offer.description || ''))) description = stripSizes(offer.description) || null;
        if ((description || null) === (offer.description || null)) return [];
        await q.setOfferText.run(offer.title, description, store.now(), offer.id);
        return ['description'];
    }

    /** The one folded deal for this verified product URL + seller + store, preferring an exact common-product URL. */
    async function findVariantDeal(c) {
        if (!c.variant) return null;
        const baseKey = urlKey(c.variant.baseUrl);
        const pathKey = baseKey.split('?')[0].toLowerCase();
        const rows = await q.variantOffers.all(domainOf(c.variant.baseUrl), c.seller || null, pathKey, escapeLike(pathKey) + '?%');
        const matches = [];
        for (const o of rows) {
            if (baseKeyOfUrl(o.url || o.url_norm) !== baseKey) continue;
            if (await isProtectedOffer(o.id)) continue;
            // An existing SKU link can move to the common product URL only while that URL is free. When a base-URL
            // collision would leave the SKU link under another variant's price, do not fold into that row.
            if (o.url_norm !== baseKey && (o.origin !== 'import' || await q.otherByUrl.get(baseKey, o.id))) continue;
            matches.push(o);
        }
        return matches.find((o) => o.url_norm === baseKey) || matches[0] || null;
    }

    /** Reconcile offers of items removed by a new revision: disable empty ones and refresh their sizes. */
    async function reconcileDroppedOffers(offerIds, reason) {
        for (const id of offerIds) {
            const offer = await reads.get(id);
            if (!offer) continue;
            const changed = [];
            if (offer.origin === 'import' && offer.status !== 'disabled' && (await q.liveSources.get(id)).n === 0) {
                const now = store.now();
                await db.prepare("UPDATE deal_offers SET status = 'disabled', disabled_at = ?, disabled_reason = ?, disabled_by = 'svc:deals', updated_at = ? WHERE id = ?")
                    .run(now, `source item changed: ${reason}`, now, id);
                await offers.logAction('disable', { offerId: id, actor: 'svc:deals', reason: `source item changed: ${reason}`, before: { status: offer.status }, after: { status: 'disabled' } });
                changed.push('status');
            }
            for (const k of await refreshOfferSizes(await reads.get(id))) if (!changed.includes(k)) changed.push(k);
            await offers.recomputeDealReason(id);
            const after = await reads.get(id);
            if (changed.length || offer.description !== after.description) {
                const keys = changed.length ? changed : ['description'];
                await indexing.emitOffer('deals.offer.updated', after, { actor: 'svc:deals', extra: { changed: keys, source_parts_reconciled: true } });
                await indexing.reindex(after);
            }
        }
    }

    /** One item, inside the caller's transaction (the chassis' per-item savepoint). */
    async function importItem(item) {
        if (!item || item.category !== 'deals') return 'skipped:category';
        if (!item.id) return 'skipped:category';
        await guardItem(item.id);
        if (item.removed) return await removeItem(item);
        const retrievedAt = Date.parse(item.provenance && item.provenance.retrieved_at);
        if (!Number.isFinite(retrievedAt)) return 'skipped:no_observation_time';
        const list = candidates(item);
        if (!list.length) return `skipped:${item.kind}`;
        const incomingVerbatim = keepsLinksVerbatim(item.source_key);
        const allRows = await q.itemAllRows.all(item.id);
        const maxRevision = allRows.reduce((m, s) => Math.max(m, Number(s.ref_revision) || 0), 0);
        const itemRev = revisionOf(item.revision);
        const newerRevision = itemRev != null && itemRev > maxRevision;
        const staleRevision = itemRev != null && itemRev < maxRevision;
        const wantedParts = new Set(list.map((c) => c.part));
        const droppedOffers = new Set();
        // Reconcile dropped parts only from a strictly newer complete revision: a stale replay must never remove a
        // current size, and independently removed sources (takedown, moderation) keep their removal.
        if (newerRevision) for (const s of allRows) {
            if (s.removed_at || wantedParts.has(s.ref_part || '')) continue;
            await q.removeSource.run(store.now(), PART_DROPPED_REASON, store.now(), itemRev, itemRev, s.id, itemRev, itemRev);
            droppedOffers.add(s.offer_id);
        }
        const outcomes = [];
        for (const c of list) {
            if (staleRevision) { outcomes.push('unchanged'); continue; }
            const src = {
                kind: 'sources_item', ref_service: 'sources', ref_type: 'item', ref_id: item.id, ref_part: c.part, ref_revision: item.revision,
                source_key: item.source_key, url: c.sourceUrl || item.canonical_url, label: item.title,
                license_note: item.provenance.license_note || null, retrieved_at: retrievedAt,
                variant_size: c.variant ? String(c.variant.size).slice(0, 80) : null,
            };
            const existing = await q.sourceRow.get(item.id, c.part);
            if (existing) {
                const restorable = !!existing.removed_at && existing.removed_reason === PART_DROPPED_REASON
                    && newerRevision;
                if (existing.removed_at && !restorable) { outcomes.push('unchanged'); continue; }
                const advanced = (itemRev != null && itemRev > (existing.ref_revision || 0)) || retrievedAt > (existing.retrieved_at || 0);
                if (!advanced) { outcomes.push('unchanged'); continue; }
                const origin = itemRev != null && itemRev > (existing.ref_revision || 0) ? 'import' : 'import_refresh';
                const offer = await reads.get(existing.offer_id);
                if (restorable && offer && offer.origin === 'import' && offer.status === 'disabled'
                    && offer.disabled_by === 'svc:deals' && String(offer.disabled_reason || '').startsWith('source item changed:')) {
                    const now = store.now();
                    await db.prepare("UPDATE deal_offers SET status = 'active', disabled_at = NULL, disabled_reason = NULL, disabled_by = NULL, updated_at = ? WHERE id = ?").run(now, offer.id);
                    await offers.logAction('enable', { offerId: offer.id, actor: 'svc:deals', reason: 'source item restated a dropped part', before: { status: offer.status }, after: { status: 'active' } });
                    offer.status = 'active'; offer.disabled_at = null; offer.disabled_reason = null; offer.disabled_by = null;
                }
                const offerProtected = offer ? await isProtectedOffer(offer.id) : false;
                // A protected (verbatim) deal keeps its exact link and text; an ordinary source may only add its
                // observation and never refresh its variant text, sizes or URL. A verbatim source may refresh its own
                // non-variant fields (seller, expiry, labels) as before.
                const canMutateListing = !offerProtected || (incomingVerbatim && keepsLinksVerbatim(existing.source_key));
                const nextSize = canMutateListing ? (c.variant ? String(c.variant.size).slice(0, 80) : null) : existing.variant_size;
                const nextUrl = canMutateListing ? src.url : existing.url;
                const nextRevision = Math.max(itemRev == null ? 0 : itemRev, existing.ref_revision || 0);
                const bumped = await q.bumpSource.run(nextRevision, Math.max(retrievedAt, existing.retrieved_at || 0), item.title,
                    nextUrl, nextSize, store.now(), existing.id, itemRev == null ? nextRevision : itemRev);
                if (!bumped || !bumped.changes) { outcomes.push('unchanged'); continue; }
                const obs = await offers.recordObservation(existing.offer_id, existing.id, c.obs, { origin, observedAt: retrievedAt, sourceRevision: item.revision });
                const changed = ['observation'];
                if (canMutateListing) {
                    if (await applyImage(existing.offer_id, c.image)) changed.push('image');
                    if (origin === 'import' && c.seller && offer.origin === 'import' && c.seller !== offer.seller) {
                        await db.prepare('UPDATE deal_offers SET seller = ?, updated_at = ? WHERE id = ?').run(c.seller, store.now(), offer.id);
                        changed.push('seller');
                    }
                    if (origin === 'import' && c.expires_at && offer.status === 'active' && offer.origin === 'import' && c.expires_at !== offer.expires_at) {
                        await db.prepare('UPDATE deal_offers SET expires_at = ?, updated_at = ? WHERE id = ?').run(c.expires_at, store.now(), offer.id);
                        changed.push('expires_at');
                    }
                    if (origin === 'import' && offer.origin === 'import') changed.push(...await applyLabels(offer, c));
                    for (const k of await updateVariantText(offer, c)) if (!changed.includes(k)) changed.push(k);
                }
                // Anything else the observation moved on the offer (price, product) is named too, so consumers never miss a field.
                const after = await reads.get(offer.id);
                for (const k of ['product_id', 'title', 'status']) if (after && offer && after[k] !== offer[k] && !changed.includes(k)) changed.push(k);
                await indexing.emitOffer('deals.offer.updated', after, { actor: 'svc:deals', extra: { changed, observation_id: obs.id } });
                await indexing.reindex(await reads.get(offer.id));
                outcomes.push(origin === 'import' ? 'updated' : 'refreshed');
                continue;
            }
            let productId = null;
            if (c.product) {
                try { productId = (await catalog.resolve(c.product, { source: 'import', actor: 'svc:deals' })).product.id; } catch { productId = null; }
            }
            let dup = c.variant ? await findVariantDeal(c) : await offers.findByUrl(c.url);
            if (dup) {
                const dupProtected = await isProtectedOffer(dup.id);
                // Enforce source policy on the target too: ordinary variants never fold into a verbatim deal, and a
                // verbatim source never folds into an ordinary deal. Two verbatim sources share only an exact statement.
                const sameProtected = dupProtected && incomingVerbatim
                    && dup.url === (c.sourceUrl || item.canonical_url) && dup.title === String(c.title).slice(0, 200);
                if (dupProtected ? !sameProtected : incomingVerbatim) dup = null;
                if (dup && c.variant) {
                    const baseKey = urlKey(c.variant.baseUrl);
                    if (dup.url_norm !== baseKey && (dup.origin !== 'import' || await q.otherByUrl.get(baseKey, dup.id))) dup = null;
                }
            }
            if (dup) {
                const s = await offers.ensureSource(dup.id, src);
                const obs = await offers.recordObservation(dup.id, s.id, c.obs, { origin: 'import', observedAt: retrievedAt, sourceRevision: item.revision });
                if (productId && !dup.product_id) await db.prepare('UPDATE deal_offers SET product_id = ?, updated_at = ? WHERE id = ?').run(productId, store.now(), dup.id);
                if (c.seller && !dup.seller) await db.prepare('UPDATE deal_offers SET seller = ?, updated_at = ? WHERE id = ?').run(c.seller, store.now(), dup.id);
                await applyImage(dup.id, c.image);
                if (!dup.category || dup.staff_pick == null) await applyLabels(dup, { category: dup.category ? null : c.category, staff_pick: dup.staff_pick == null ? c.staff_pick : null });
                const changed = ['sources', 'observation'];
                if (c.variant) {
                    const baseKey = urlKey(c.variant.baseUrl);
                    if (dup.url_norm !== baseKey && dup.origin === 'import' && !(await q.otherByUrl.get(baseKey, dup.id))) {
                        // Link the common product URL, never an older SKU link under another variant's price.
                        await db.prepare('UPDATE deal_offers SET url = ?, url_norm = ?, updated_at = ? WHERE id = ?').run(c.variant.baseUrl, baseKey, store.now(), dup.id);
                        changed.push('url');
                    }
                }
                for (const k of await updateVariantText(await reads.get(dup.id), c)) if (!changed.includes(k)) changed.push(k);
                const after = await reads.get(dup.id);
                await indexing.emitOffer('deals.offer.updated', after, { actor: 'svc:deals', extra: { changed, observation_id: obs.id } });
                await indexing.reindex(after);
                outcomes.push('attached');
                continue;
            }
            // A base-URL collision means a folded row cannot own the common product link: create it on its own
            // priced source link instead so the URL shown always matches the price's source.
            let createUrl = c.url;
            if (c.variant) {
                const baseKey = urlKey(c.variant.baseUrl);
                if (await q.anyByUrl.get(baseKey)) createUrl = c.sourceUrl || c.url;
            }
            const made = await offers.createImported({
                url: createUrl, title: String(c.title).slice(0, 200),
                description: c.variant ? withSizes(c.description, [c.variant.size]) : c.description,
                product_id: productId, category: c.category,
                store_name: c.store_name, seller: c.seller, expires_at: c.expires_at != null && c.expires_at > store.now() ? c.expires_at : null,
            }, src, c.obs, { observedAt: retrievedAt, sourceRevision: item.revision });
            await applyImage(made.id, c.image);
            if (c.staff_pick != null) await applyLabels(made, { staff_pick: c.staff_pick });
            outcomes.push('created');
        }
        if (droppedOffers.size) await reconcileDroppedOffers(droppedOffers, 'part no longer stated');
        return outcomes.join(',');
    }

    /**
     * Pull the change feed from the cursor. The chassis reads pages, runs each item in its own
     * savepoint and moves the cursor only past applied pages; the cursor is never reset to zero. This
     * module tallies its own domain outcome tags and never throws (the cursor stays put on a failure).
     */
    async function pull() {
        if (!enabled()) return { skipped: 'import off' };
        if (running) return running;
        running = (async () => {
            const summary = { pages: 0, items: 0, outcomes: {} };
            try {
                const res = await pullChanges({
                    db, cursor, source: sources, name: CURSOR,
                    maxPages: config.sources.maxPages, pageSize: config.sources.pageSize,
                    apply: async (item) => {
                        const out = await importItem(item);
                        for (const o of String(out).split(',')) summary.outcomes[o] = (summary.outcomes[o] || 0) + 1;
                        return pullOutcomeFor(out);
                    },
                    onItem: (item, err, outcome) => {
                        summary.items++;
                        if (outcome === 'failed') {
                            summary.outcomes.failed = (summary.outcomes.failed || 0) + 1;
                            log.warn(`[Deals] import of ${item && item.id} failed: ${err && err.message ? err.message : 'error'}`);
                        }
                    },
                });
                summary.pages = res.pages;
                lastError = null;
            } catch (err) {
                lastError = err.message;
                log.warn('[Deals] Sources import failed (will retry):', err.message);
            } finally {
                lastRunAt = store.now();
                running = null;
            }
            return summary;
        })();
        return running;
    }

    /**
     * Re-confirm imported offers whose latest observation is getting old: when Sources has fetched
     * the item again (retrieved_at advanced) the unchanged item is a new observation at that time.
     * A source that has not been fetched successfully simply lets the offer go stale.
     * Each item asked about is marked (refresh_checked_at), whatever the answer, and is not asked again
     * for half the freshness window: unchanged items no longer take every batch from the rest. A failed
     * call or import marks nothing, so that item is asked again next time.
     */
    async function refresh() {
        if (!enabled()) return { skipped: 'import off' };
        const dueQuery = (await q.sourcePricePending.get()).pending ? q.refreshDueOld : q.refreshDue;
        const half = store.now() - config.freshnessMs / 2;
        const due = await dueQuery.all(half, half, config.sources.refreshBatch);
        const out = { checked: 0, outcomes: {} };
        for (const { ref_id: id } of due) {
            try {
                let data;
                try { data = await sources.getItem(id); } catch (err) {
                    if (err.status !== 404) throw err;
                    // Sources no longer has it: asked and answered, so it waits its turn like the rest.
                    await q.markChecked.run(store.now(), id);
                    out.outcomes.not_found = (out.outcomes.not_found || 0) + 1;
                    continue;
                }
                out.checked++;
                const o = await store.tx(async () => {
                    const outcome = await importItem(data.item);
                    await q.markChecked.run(store.now(), id);
                    return outcome;
                });
                for (const x of String(o).split(',')) out.outcomes[x] = (out.outcomes[x] || 0) + 1;
            } catch (err) {
                lastError = err.message;
                break;
            }
        }
        return out;
    }

    function kick(delayMs = 1000) {
        if (kickTimer) return;
        kickTimer = setTimeout(() => { kickTimer = null; pull().catch(() => {}); }, delayMs);
        kickTimer.unref();
    }

    return {
        pull, refresh, kick, importItem, cursor: cursorNow,
        status: async () => ({ enabled: enabled(), cursor: await cursorNow(), last_error: lastError, last_run_at: iso(lastRunAt) }),
    };
}

module.exports = { createImporter, CURSOR, isDeal };
