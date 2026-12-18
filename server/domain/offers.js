'use strict';

/**
 * Offer writes: submission, edits, observations, expiry, moderation (disable / enable / review) and
 * duplicate resolution (merge / unmerge). Every write is one PostgreSQL transaction that also writes its
 * events (outbox), its Search documents and, for observations, its watch notifications.
 *
 * Prices are never edited in place. A price, shipping cost, condition or availability is an
 * observation row (deal_price_observations) with its source and observed_at; "the price" of an
 * offer is always "the latest observation, as of its time".
 *
 * Merge B into A: B.merged_into = A. Nothing is copied, moved or deleted, so votes, observations,
 * sources and comments all stay where they were written; A's pages read across the group. Unmerge
 * clears the pointer. Both are moderator actions, recorded in moderation_log with the vote tallies
 * before and after.
 */
const {
    ApiError, newId, normalizeUrl, urlKey, domainOf, slugify, parseAmount, parseCurrency, parseEnum, parseInstant,
    text, longText, CONDITIONS, AVAILABILITY, isEligibleAvailability,
} = require('./values');
const { isDeal } = require('./price-trend');
const { evaluateImport, retailerDomainsFor } = require('./import-review');

/** The reviewer of an imported offer that passed the automatic checks (server/domain/import-review.js). */
const AUTO_REVIEWER = 'system:import-checks';

const FUTURE_SKEW_MS = 5 * 60 * 1000;

function actorOf(viewer) {
    if (!viewer) return null;
    if (viewer.kind === 'service') return viewer.subject || viewer.service;
    return viewer.subject || null;
}

function createOffers(deps) {
    const { config, store, reads, catalog, publication, indexing, hotness, watches, limits, access, community = null, outbox = null } = deps;
    const { db } = store;
    const q = {
        // Your deals (UI note #256): what one person submitted, newest first, whatever became of each.
        bySubmitter: db.prepare('SELECT id, slug, title, status, merged_into, created_at FROM deal_offers WHERE submitted_by = ? ORDER BY created_at DESC LIMIT ?'),
        byUrl: db.prepare("SELECT * FROM deal_offers WHERE url_norm = ? AND status <> 'disabled' ORDER BY created_at LIMIT 1"),
        insertOffer: db.prepare(`INSERT INTO deal_offers (id, slug, title, description, url, url_norm, store_id, product_id, category, origin, submitted_by,
                                     text_origin, review_state, ai_summary, status, expires_at, seller, created_at, updated_at)
                                 VALUES (@id, @slug, @title, @description, @url, @url_norm, @store_id, @product_id, @category, @origin, @submitted_by,
                                     @text_origin, @review_state, @ai_summary, 'active', @expires_at, @seller, @now, @now)`),
        insertSource: db.prepare(`INSERT INTO deal_offer_sources (id, offer_id, kind, ref_service, ref_type, ref_id, ref_part, ref_revision, source_key, url, label,
                                      license_note, submitted_by, retrieved_at, variant_size, created_at, updated_at)
                                  VALUES (@id, @offer_id, @kind, @ref_service, @ref_type, @ref_id, @ref_part, @ref_revision, @source_key, @url, @label,
                                      @license_note, @submitted_by, @retrieved_at, @variant_size, @now, @now)`),
        sourceByRef: db.prepare('SELECT * FROM deal_offer_sources WHERE kind = ? AND ref_service = ? AND ref_id = ? AND ref_part = ?'),
        insertObs: db.prepare(`INSERT INTO deal_price_observations (id, offer_id, source_id, observed_at, recorded_at, price, price_num, list_price, list_price_num,
                                   currency, shipping, shipping_num, shipping_note, condition, availability, origin, observed_by, source_revision, note)
                               VALUES (@id, @offer_id, @source_id, @observed_at, @recorded_at, @price, @price_num, @list_price, @list_price_num,
                                   @currency, @shipping, @shipping_num, @shipping_note, @condition, @availability, @origin, @observed_by, @source_revision, @note)`),
        obs: db.prepare('SELECT * FROM deal_price_observations WHERE id = ?'),
        log: db.prepare('INSERT INTO moderation_log (action, offer_id, target_id, actor, reason, before, after, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
        logFor: db.prepare(`SELECT * FROM moderation_log WHERE offer_id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) OR target_id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) ORDER BY id`),
        dueExpiry: db.prepare("SELECT * FROM deal_offers WHERE status = 'active' AND merged_into IS NULL AND expires_at IS NOT NULL AND expires_at <= ?"),
    };

    // ── helpers ─────────────────────────────────────────────

    /** Stated observation fields. A price needs its currency; nothing is defaulted. */
    function parseObservation(input = {}) {
        const price = parseAmount(input.price, 'price');
        const shipping = parseAmount(input.shipping, 'shipping');
        const currency = parseCurrency(input.currency);
        if ((price || shipping) && !currency) throw new ApiError(422, 'request.invalid', 'a price or shipping cost needs its currency (e.g. USD); Deals never assumes one');
        return {
            price: price ? price.text : null, price_num: price ? price.num : null,
            // A person's report states no list price (only a crawled source does, migration 0008).
            list_price: null, list_price_num: null,
            currency,
            shipping: shipping ? shipping.text : null, shipping_num: shipping ? shipping.num : null,
            shipping_note: text(input.shipping_note, { field: 'shipping_note', max: 200 }),
            condition: parseEnum(input.condition, CONDITIONS, 'condition'),
            availability: parseEnum(input.availability, AVAILABILITY, 'availability'),
            note: text(input.note, { field: 'note', max: 300 }),
        };
    }

    /**
     * A moderator acting on an offer someone else submitted (or an import) is moderation: it also goes
     * to Network's moderation audit log (ADR-022), in the caller's transaction. The submitter (or a
     * service acting for them) acting on their own offer, and AI text deliveries, are not.
     */
    async function moderated(viewer, root, action, { reason = null, details = {}, traceparent } = {}) {
        if (!outbox || !viewer || (viewer.kind === 'service' && viewer.origin === 'ai')) return null;
        if (viewer.subject && viewer.subject === root.submitted_by) return null;
        const person = viewer.subject && /^usr_/.test(viewer.subject) ? viewer.subject : null;
        return await outbox.moderationAction({ action, target: { type: 'offer', id: root.id, owner_subject: root.submitted_by || null }, actorSubject: person, reason, details }, { traceparent });
    }

    async function logAction(action, { offerId = null, targetId = null, actor, reason = null, before = null, after = null }) {
        await q.log.run(action, offerId, targetId, actor || 'svc:deals', reason, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, store.now());
    }

    async function ensureSource(offerId, s) {
        const part = s.ref_part || '';
        const existing = await q.sourceByRef.get(s.kind, s.ref_service, s.ref_id, part);
        if (existing) return existing;
        const row = {
            id: newId('dos'), offer_id: offerId, kind: s.kind, ref_service: s.ref_service, ref_type: s.ref_type, ref_id: s.ref_id, ref_part: part,
            ref_revision: s.ref_revision == null ? null : s.ref_revision, source_key: s.source_key || null, url: s.url || null, label: s.label || null,
            license_note: s.license_note || null, submitted_by: s.submitted_by || null, retrieved_at: s.retrieved_at == null ? null : s.retrieved_at,
            variant_size: s.variant_size == null ? null : String(s.variant_size).slice(0, 80), now: store.now(),
        };
        await q.insertSource.run(row);
        return await q.sourceByRef.get(s.kind, s.ref_service, s.ref_id, part);
    }

    /** Insert one observation and run the watch matcher. Inside the caller's transaction. */
    async function recordObservation(offerId, sourceId, fields, { origin, observedBy = null, observedAt, sourceRevision = null }) {
        const now = store.now();
        if (!Number.isFinite(observedAt)) throw new ApiError(422, 'request.invalid', 'an observation needs the time it was observed');
        if (observedAt > now + FUTURE_SKEW_MS) throw new ApiError(422, 'request.invalid', 'observed_at is in the future');
        const row = {
            id: newId('dpo'), offer_id: offerId, source_id: sourceId, observed_at: Math.min(observedAt, now), recorded_at: now,
            price: fields.price, price_num: fields.price_num, list_price: fields.list_price == null ? null : fields.list_price, list_price_num: fields.list_price_num == null ? null : fields.list_price_num,
            currency: fields.currency, shipping: fields.shipping, shipping_num: fields.shipping_num,
            shipping_note: fields.shipping_note || null, condition: fields.condition || null, availability: fields.availability || null,
            origin, observed_by: observedBy, source_revision: sourceRevision, note: fields.note || null,
        };
        await q.insertObs.run(row);
        const obs = await q.obs.get(row.id);
        const watchEvents = await watches.onObservation(obs);
        // A crawled offer is selected as a deal by its latest observation (price-trend.js isDeal):
        // a stated list price, a price drop, or a person's matching price_below watch. The reason is
        // kept on the offer where its labels are (migration 0008); a person's own observation does not
        // select a crawled offer and leaves that decision alone.
        if (origin === 'import' || origin === 'import_refresh') await recomputeDealReason(offerId);
        return obs;
    }

    /**
     * Recompute the one deal-selection badge from the DISPLAYED variant/source: the same source supplies both its
     * eligible price history and whether its latest observation matches an active price_below watch. Another size's
     * refresh or removal never carries its badge or watch result across; used by recordObservation and every removal.
     */
    async function recomputeDealReason(offerId) {
        const root = await reads.root(await reads.get(offerId));
        const targetId = root ? root.id : offerId;
        const ids = root ? await reads.groupIds(root.id) : [offerId];
        const latest = await reads.latestObservation(ids);
        const displayedSourceId = latest && latest.source_id ? latest.source_id : null;
        let reason = null;
        // The selected observation must itself be eligible: when the last in-stock size disappears, a sold-out
        // fallback's older savings must never revive the deal badge.
        if (displayedSourceId && latest && isEligibleAvailability(latest.availability)) {
            const eligible = (await reads.observations(ids)).filter((o) => o.source_id === displayedSourceId
                && !o.source_removed_at && isEligibleAvailability(o.availability));
            const displayedObs = latest.id ? ((await q.obs.get(latest.id)) || latest) : latest;
            const watchHit = typeof watches.priceBelowMatches === 'function' ? Boolean(await watches.priceBelowMatches(displayedObs)) : false;
            reason = isDeal(eligible, watchHit);
        }
        const now = store.now();
        await db.prepare('UPDATE deal_offers SET deal_reason = ?, updated_at = ? WHERE id = ? AND deal_reason IS DISTINCT FROM ?').run(reason, now, targetId, reason);
        return reason;
    }

    async function insertOffer(f) {
        const id = newId('dof');
        await q.insertOffer.run({
            id, slug: slugify(f.title, id), title: f.title, description: f.description || null, url: f.url, url_norm: urlKey(f.url),
            store_id: f.store_id || null, product_id: f.product_id || null, category: f.category || null, origin: f.origin,
            submitted_by: f.submitted_by || null, text_origin: f.text_origin || 'human', review_state: f.review_state || 'not_required',
            ai_summary: f.ai_summary || null, expires_at: f.expires_at == null ? null : f.expires_at, seller: f.seller || null, now: store.now(),
        });
        return await reads.get(id);
    }

    const findByUrl = async (url) => { const hit = await q.byUrl.get(urlKey(url)); return hit ? await reads.root(hit) : null; };

    async function mustRoot(idOrSlug) { return await reads.root(await reads.mustFind(idOrSlug)); }

    async function tallies(root) { return await reads.tally(await reads.groupIds(root.id)); }

    // ── submission ──────────────────────────────────────────

    async function submit(viewer, input = {}, { ip = null, traceparent } = {}) {
        const subject = viewer && viewer.subject;
        if (!subject) throw new ApiError(401, 'auth.required', 'Sign in to submit a deal');
        const url = normalizeUrl(input.url);
        if (!url) throw new ApiError(422, 'request.invalid', 'url must be an http(s) link to the offer');
        const title = text(input.title, { field: 'title', min: 3, max: 200, required: true });
        const description = longText(input.description, 4000);
        const obs = parseObservation(input);
        const expiresAt = parseInstant(input.expires_at, 'expires_at');
        if (expiresAt != null && expiresAt <= store.now()) throw new ApiError(422, 'request.invalid', 'expires_at is already in the past');
        const ai = viewer.kind === 'service' && viewer.origin === 'ai';
        return await store.tx(async () => {
            await limits.check('submit', subject, config.abuse.submitPerDay, 24 * 3600 * 1000, 'submit.rate_limited');
            const dup = await findByUrl(url);
            if (dup) throw new ApiError(409, 'offer.duplicate', 'This link has already been posted', { existing: { id: dup.id, slug: dup.slug, url: publication.abs(publication.offerPath(dup)) } });
            const st = await catalog.ensureStore(domainOf(url), text(input.store_name, { max: 120 }));
            let product = null;
            const p = input.product && typeof input.product === 'object' ? input.product : null;
            if (input.product_slug) {
                product = await catalog.productBySlug(input.product_slug);
                if (!product) throw new ApiError(404, 'product.not_found', 'No such product');
            } else if (p && (p.name || p.gtin || p.mpn || p.sku)) {
                product = (await catalog.resolve(p, { source: 'community', actor: subject })).product;
            }
            const offer = await insertOffer({
                title, description, url, store_id: st ? st.id : null, product_id: product ? product.id : null,
                category: text(input.category, { max: 60 }), origin: 'community', submitted_by: subject,
                text_origin: ai ? 'ai' : 'human', review_state: ai ? 'pending' : 'not_required', expires_at: expiresAt,
            });
            const src = await ensureSource(offer.id, { kind: 'submission', ref_service: 'deals', ref_type: 'submission', ref_id: offer.id, url, submitted_by: subject });
            await limits.hit('submit', subject);
            if (ip) await limits.hit('submit_ip', ip);
            await hotness.snapshot(offer.id, 'create');
            await recordObservation(offer.id, src.id, obs, { origin: 'community', observedBy: subject, observedAt: store.now() });
            await indexing.emitOffer('deals.offer.created', offer, { actor: subject, traceparent });
            await indexing.reindex(await reads.get(offer.id));
            return { offer: await reads.get(offer.id), created: true };
        });
    }

    /**
     * The automatic review of an imported offer (server/domain/import-review.js). Only an offer from
     * a configured feed source is reviewed; it passes when its link is https and points at that
     * source's retailer domain, its title is present and short, its price is a positive number with
     * a currency, it has not expired and it states no blocked term. A pass publishes it (reviewed by
     * 'system:import-checks'); a fail stays pending with the failed check's name on the offer.
     */
    async function autoReview(offer, source, obsFields) {
        const cfg = config.importReview;
        if (!cfg || !cfg.enabled) return null;
        const domains = retailerDomainsFor(cfg, source && source.source_key);
        if (!domains) return null;
        const now = store.now();
        const result = evaluateImport({
            url: offer.url, title: offer.title, description: offer.description,
            price_num: obsFields ? obsFields.price_num : null, currency: obsFields ? obsFields.currency : null,
            expires_at: offer.expires_at, status: offer.status,
        }, { retailerDomains: domains, blockedTerms: cfg.blockedTerms, now });
        if (result.ok) {
            await db.prepare("UPDATE deal_offers SET review_state = 'auto_approved', reviewed_by = ?, reviewed_at = ?, review_failed_check = NULL, updated_at = ? WHERE id = ?")
                .run(AUTO_REVIEWER, now, now, offer.id);
            await logAction('auto_review', { offerId: offer.id, actor: AUTO_REVIEWER, reason: 'the import checks passed', before: { review_state: 'pending' }, after: { review_state: 'auto_approved' } });
        } else {
            await db.prepare("UPDATE deal_offers SET review_failed_check = ?, updated_at = ? WHERE id = ? AND review_state = 'pending'").run(result.failed, now, offer.id);
        }
        return result;
    }

    /** Created by the Sources importer (no person); text is third-party and waits for review. */
    async function createImported(f, source, obsFields, { observedAt, sourceRevision }) {
        const st = await catalog.ensureStore(domainOf(f.url), f.store_name || null);
        const offer = await insertOffer({
            title: f.title, description: f.description, url: f.url, store_id: st ? st.id : null, product_id: f.product_id || null,
            category: f.category || null, origin: 'import', submitted_by: null, text_origin: 'imported', review_state: 'pending',
            expires_at: f.expires_at == null ? null : f.expires_at, seller: f.seller || null,
        });
        const src = await ensureSource(offer.id, source);
        await hotness.snapshot(offer.id, 'create');
        await recordObservation(offer.id, src.id, obsFields, { origin: 'import', observedAt, sourceRevision });
        await autoReview(offer, source, obsFields);
        await indexing.emitOffer('deals.offer.created', offer, { actor: 'svc:deals', extra: { imported_from: { service: 'sources', type: 'item', id: source.ref_id } } });
        await indexing.reindex(await reads.get(offer.id));
        return await reads.get(offer.id);
    }

    // ── edits and observations ──────────────────────────────

    async function update(viewer, idOrSlug, input = {}, { traceparent } = {}) {
        const root = await mustRoot(idOrSlug);
        const actor = actorOf(viewer);
        if (!access.canEdit(viewer, root)) throw new ApiError(403, 'offer.forbidden', 'Only the person who submitted this deal or a moderator can edit it');
        if (root.status === 'disabled') throw new ApiError(409, 'offer.disabled', 'This deal was removed by moderators');
        const changes = {};
        if (input.title !== undefined) changes.title = text(input.title, { field: 'title', min: 3, max: 200, required: true });
        if (input.description !== undefined) changes.description = longText(input.description, 4000);
        if (input.category !== undefined) changes.category = text(input.category, { max: 60 });
        if (input.expires_at !== undefined) {
            const t = parseInstant(input.expires_at, 'expires_at');
            if (t != null && t <= store.now()) throw new ApiError(422, 'request.invalid', 'expires_at is already in the past (expire the deal instead)');
            changes.expires_at = t;
        }
        const ai = viewer.kind === 'service' && viewer.origin === 'ai';
        if (input.ai_summary !== undefined) {
            if (!ai) throw new ApiError(422, 'request.invalid', 'ai_summary is written only by OpenVibe.AI (X-OV-Origin: ai)');
            changes.ai_summary = longText(input.ai_summary, 2000);
            changes.review_state = 'pending';
        } else if (ai && (changes.title || changes.description)) {
            changes.text_origin = 'ai';
            changes.review_state = 'pending';
        }
        return await store.tx(async () => {
            if (input.product_slug !== undefined || input.product !== undefined) {
                if (!input.product_slug && !input.product) changes.product_id = null;
                else if (input.product_slug) {
                    const p = await catalog.productBySlug(input.product_slug);
                    if (!p) throw new ApiError(404, 'product.not_found', 'No such product');
                    changes.product_id = p.id;
                } else changes.product_id = (await catalog.resolve(input.product, { source: 'community', actor })).product.id;
            }
            const keys = Object.keys(changes);
            if (!keys.length) return { offer: root, changed: false };
            const oldProduct = root.product_id;
            await db.prepare(`UPDATE deal_offers SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @now WHERE id = @id`).run({ ...changes, now: store.now(), id: root.id });
            const after = await reads.get(root.id);
            await indexing.emitOffer('deals.offer.updated', after, { actor, extra: { changed: keys }, traceparent });
            await moderated(viewer, root, 'offer.edited', { details: { changed: keys }, traceparent });
            await indexing.reindex(after);
            if (oldProduct && oldProduct !== after.product_id) await indexing.indexProduct(await catalog.product(oldProduct));
            return { offer: after, changed: true };
        });
    }

    /** A person (or a service acting for one) reports what they see at the link right now. */
    async function observe(viewer, idOrSlug, input = {}, { ip = null, traceparent } = {}) {
        const subject = viewer && viewer.subject;
        if (!subject) throw new ApiError(401, 'auth.required', 'Sign in to report a price');
        const root = await mustRoot(idOrSlug);
        if (root.status === 'disabled') throw new ApiError(409, 'offer.disabled', 'This deal was removed by moderators');
        const fields = parseObservation(input);
        if (fields.price == null && fields.shipping == null && !fields.availability && !fields.condition) {
            throw new ApiError(422, 'request.invalid', 'state at least a price, shipping cost, availability or condition');
        }
        let observedAt = store.now();
        if (viewer.kind === 'service' && input.observed_at != null) observedAt = parseInstant(input.observed_at, 'observed_at');
        return await store.tx(async () => {
            await limits.check('observe', subject, config.abuse.observePerHour, 3600 * 1000, 'observe.rate_limited');
            const src = await ensureSource(root.id, { kind: 'community', ref_service: 'deals', ref_type: 'observer', ref_id: subject, ref_part: root.id, url: root.url, submitted_by: subject });
            const obs = await recordObservation(root.id, src.id, fields, { origin: 'community', observedBy: subject, observedAt });
            await limits.hit('observe', subject);
            if (ip) await limits.hit('observe_ip', ip);
            await db.prepare('UPDATE deal_offers SET updated_at = ? WHERE id = ?').run(store.now(), root.id);
            await indexing.emitOffer('deals.offer.updated', root, { actor: subject, extra: { changed: ['observation'], observation_id: obs.id }, traceparent });
            await indexing.reindex(await reads.get(root.id));
            return { offer: await reads.get(root.id), observation: obs };
        });
    }

    // ── expiry and moderation ───────────────────────────────

    async function expireRow(root, { actor, reason, traceparent }) {
        const now = store.now();
        await db.prepare("UPDATE deal_offers SET status = 'expired', expired_at = ?, expired_reason = ?, updated_at = ? WHERE id = ?").run(now, reason, now, root.id);
        await logAction('expire', { offerId: root.id, actor: actor || 'svc:deals', reason, before: { status: root.status }, after: { status: 'expired' } });
        const after = await reads.get(root.id);
        await indexing.emitOffer('deals.offer.expired', after, { actor, extra: { reason }, traceparent });
        await indexing.reindex(after);
        return after;
    }

    async function expire(viewer, idOrSlug, { reason } = {}, { traceparent } = {}) {
        const root = await mustRoot(idOrSlug);
        if (!access.canEdit(viewer, root)) throw new ApiError(403, 'offer.forbidden', 'Only the person who submitted this deal or a moderator can mark it expired');
        if (root.status !== 'active') throw new ApiError(409, 'offer.not_active', `This deal is ${root.status}`);
        const why = access.isStaff(viewer) ? `moderator${reason ? `: ${text(reason, { max: 200 })}` : ''}` : 'submitter';
        return await store.tx(async () => {
            const after = await expireRow(root, { actor: actorOf(viewer), reason: why, traceparent });
            await moderated(viewer, root, 'offer.expired', { reason: text(reason, { max: 200 }) || null, traceparent });
            return after;
        });
    }

    /** Worker: offers whose STATED expiry has passed. Unknown expiry is never assumed. */
    async function expireDue() {
        const due = await q.dueExpiry.all(store.now());
        await store.tx(async () => { for (const o of due) await expireRow(o, { actor: null, reason: 'stated_expiry' }); });
        return due.length;
    }

    function requireStaff(viewer, cap) {
        if (!access.isModerator(viewer, cap)) throw new ApiError(403, 'moderation.forbidden', 'Moderators only');
    }

    async function disable(viewer, idOrSlug, { reason } = {}, { traceparent } = {}) {
        requireStaff(viewer, 'deals.offer.moderate');
        const root = await mustRoot(idOrSlug);
        const why = text(reason, { field: 'reason', min: 3, max: 300, required: true });
        if (root.status === 'disabled') return { offer: root, changed: false };
        const out = await store.tx(async () => {
            const now = store.now();
            await db.prepare("UPDATE deal_offers SET status = 'disabled', disabled_at = ?, disabled_reason = ?, disabled_by = ?, updated_at = ? WHERE id = ?").run(now, why, actorOf(viewer), now, root.id);
            await logAction('disable', { offerId: root.id, actor: actorOf(viewer), reason: why, before: { status: root.status }, after: { status: 'disabled' } });
            await moderated(viewer, root, 'offer.disabled', { reason: why, details: { previous: root.status }, traceparent });
            const after = await reads.get(root.id);
            await indexing.emitOffer('deals.offer.updated', after, { actor: actorOf(viewer), extra: { changed: ['status'], moderation: 'disabled' }, traceparent });
            await indexing.reindex(after);
            return { offer: after, changed: true };
        });
        threadVisibility(out.offer, 'hidden');
        return out;
    }

    /** After commit, best effort: a disabled offer's Community thread is hidden, and shown again on enable. */
    function threadVisibility(offer, visibility) {
        if (community && community.enabled) community.setThreadVisibility(offer, visibility).catch(() => {});
    }

    async function enable(viewer, idOrSlug, { reason } = {}, { traceparent } = {}) {
        requireStaff(viewer, 'deals.offer.moderate');
        const root = await mustRoot(idOrSlug);
        if (root.status === 'active') return { offer: root, changed: false };
        const wasDisabled = root.status === 'disabled';
        const out = await store.tx(async () => {
            const now = store.now();
            const keepExpiry = root.expires_at != null && root.expires_at > now ? root.expires_at : null;
            await db.prepare(`UPDATE deal_offers SET status = 'active', disabled_at = NULL, disabled_reason = NULL, disabled_by = NULL,
                        expired_at = NULL, expired_reason = NULL, expires_at = ?, updated_at = ? WHERE id = ?`).run(keepExpiry, now, root.id);
            await logAction('enable', { offerId: root.id, actor: actorOf(viewer), reason: text(reason, { max: 300 }), before: { status: root.status, disabled_reason: root.disabled_reason, expired_reason: root.expired_reason, expires_at: root.expires_at }, after: { status: 'active', expires_at: keepExpiry } });
            await moderated(viewer, root, 'offer.enabled', { reason: text(reason, { max: 300 }) || null, details: { previous: root.status }, traceparent });
            const after = await reads.get(root.id);
            await indexing.emitOffer('deals.offer.updated', after, { actor: actorOf(viewer), extra: { changed: ['status'], moderation: 'enabled' }, traceparent });
            await indexing.reindex(after);
            return { offer: after, changed: true };
        });
        if (wasDisabled) threadVisibility(out.offer, 'public');
        return out;
    }

    /** A person confirms imported or AI-assisted text (only a usr_ subject can review). */
    async function review(viewer, idOrSlug, { note } = {}, { traceparent } = {}) {
        requireStaff(viewer, 'deals.offer.moderate');
        const reviewer = viewer.subject;
        if (!reviewer) throw new ApiError(403, 'review.person_required', 'A review is recorded for a person (usr_…), never for a service');
        const root = await mustRoot(idOrSlug);
        if (root.review_state !== 'pending') return { offer: root, changed: false };
        return await store.tx(async () => {
            const now = store.now();
            await db.prepare("UPDATE deal_offers SET review_state = 'reviewed', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?").run(reviewer, now, now, root.id);
            await logAction('review', { offerId: root.id, actor: reviewer, reason: text(note, { max: 300 }), before: { review_state: 'pending' }, after: { review_state: 'reviewed' } });
            await moderated(viewer, root, 'offer.reviewed', { reason: text(note, { max: 300 }) || null, traceparent });
            const after = await reads.get(root.id);
            await indexing.emitOffer('deals.offer.updated', after, { actor: reviewer, extra: { changed: ['review_state'] }, traceparent });
            await indexing.reindex(after);
            return { offer: after, changed: true };
        });
    }

    async function merge(viewer, idOrSlug, intoIdOrSlug, { reason } = {}, { traceparent } = {}) {
        requireStaff(viewer, 'deals.offer.merge');
        const dup = await reads.mustFind(idOrSlug);
        const target = await reads.root(await reads.mustFind(intoIdOrSlug));
        if (dup.merged_into) throw new ApiError(409, 'offer.already_merged', 'This offer is already merged; unmerge it first');
        if ((await reads.groupIds(dup.id)).includes(target.id)) throw new ApiError(409, 'offer.merge_cycle', 'Cannot merge an offer into itself or into an offer merged into it');
        const actor = actorOf(viewer);
        return await store.tx(async () => {
            const before = { target: await tallies(target), duplicate: await tallies(dup) };
            const now = store.now();
            await db.prepare('UPDATE deal_offers SET merged_into = ?, merged_at = ?, merged_by = ?, updated_at = ? WHERE id = ?').run(target.id, now, actor, now, dup.id);
            const after = { target: await tallies(target) };
            await logAction('merge', { offerId: dup.id, targetId: target.id, actor, reason: text(reason, { max: 300 }), before, after });
            await moderated(viewer, dup, 'offer.merged', { reason: text(reason, { max: 300 }) || null, details: { into: target.id }, traceparent });
            await hotness.snapshot(target.id, 'merge');
            await indexing.emitOffer('deals.offer.updated', target, { actor, extra: { changed: ['merged'], merged_offer_id: dup.id }, traceparent });
            await indexing.indexOffer(await reads.get(dup.id));
            await indexing.reindex(await reads.get(target.id));
            if (dup.product_id && dup.product_id !== target.product_id) await indexing.indexProduct(await catalog.product(dup.product_id));
            return { offer: await reads.get(target.id), merged: await reads.get(dup.id), before, after };
        });
    }

    async function unmerge(viewer, idOrSlug, { reason } = {}, { traceparent } = {}) {
        requireStaff(viewer, 'deals.offer.merge');
        const dup = await reads.mustFind(idOrSlug);
        if (!dup.merged_into) throw new ApiError(409, 'offer.not_merged', 'This offer is not merged');
        const parentRoot = await reads.root(dup);
        const actor = actorOf(viewer);
        return await store.tx(async () => {
            const before = { target: await tallies(parentRoot) };
            const now = store.now();
            await db.prepare('UPDATE deal_offers SET merged_into = NULL, merged_at = NULL, merged_by = NULL, updated_at = ? WHERE id = ?').run(now, dup.id);
            const restored = await reads.get(dup.id);
            const after = { target: await tallies(parentRoot), duplicate: await tallies(restored) };
            await logAction('unmerge', { offerId: dup.id, targetId: parentRoot.id, actor, reason: text(reason, { max: 300 }), before, after });
            await moderated(viewer, dup, 'offer.unmerged', { reason: text(reason, { max: 300 }) || null, details: { from: parentRoot.id }, traceparent });
            await hotness.snapshot(parentRoot.id, 'unmerge');
            await hotness.snapshot(restored.id, 'unmerge');
            await indexing.emitOffer('deals.offer.updated', parentRoot, { actor, extra: { changed: ['unmerged'], unmerged_offer_id: dup.id }, traceparent });
            await indexing.emitOffer('deals.offer.updated', restored, { actor, extra: { changed: ['unmerged'], unmerged_from: parentRoot.id }, traceparent });
            await indexing.reindex(await reads.get(parentRoot.id));
            await indexing.reindex(restored);
            return { offer: restored, from: await reads.get(parentRoot.id), before, after };
        });
    }

    async function moderationLog(root) {
        const ids = JSON.stringify(await reads.groupIds(root.id));
        return await q.logFor.all(ids, ids);
    }

    /** The deals one person submitted (Your deals, /mine): newest first, each with what became of it. */
    async function mine(subject, { limit = 200 } = {}) {
        if (!subject) return [];
        return (await q.bySubmitter.all(String(subject), limit)).map((r) => ({
            id: r.id, slug: r.slug, title: r.title, at: Number(r.created_at),
            state: r.merged_into ? 'merged' : r.status,   // active, expired, disabled, merged
        }));
    }

    return {
        mine, submit, createImported, update, observe, expire, expireDue, disable, enable, review, merge, unmerge,
        recordObservation, recomputeDealReason, ensureSource, parseObservation, findByUrl, moderationLog, logAction, actorOf,
    };
}

module.exports = { createOffers, actorOf };
