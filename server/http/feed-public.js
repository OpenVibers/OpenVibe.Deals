'use strict';

/**
 * The deals Deals publishes for the one feed: GET /api/v1/feed/public through openvibe-shared/feed-source (plan feed
 * coverage v2; carried over from the unfinished draft #538). Network's site-feeds.js reads that address on every open
 * site, Deals among them, and answered 404 here until now.
 *
 * Only what everyone may see, newest first: the canonical offers listings.newestPublic gives (active; never merged or
 * disabled) whose text a person or the import checks passed (view-ref.js offerCounted: an import still pending review
 * may hold the adult terms the checks refuse, so the network feed does not show it before Deals does). The rows
 * are read through listings.newestPublic, which leaves offers still pending review out in the query itself, so a
 * run of imports cannot take their places and empty the list; feedRow still checks each row it is handed.
 *
 * Each row is the offer as Network already keys it: type offer, id the canonical offer id — the id Network's
 * /api/v1/offers reader and the deals.offer.* events use — so the readers update one card, never two; view_ref is
 * deals:offer:<id>, the ref its page and cards count views under. The link is its page (/d/<slug>), the picture the
 * one the listing stated (none when it stated none; none is ever made up), the time its first posting. A source whose
 * terms require attribution (DealNews) is named in the text, as /feed.xml does. No price: a feed item has no
 * "as of" time to show it with, and a price here is never shown without one.
 *
 * A source whose terms forbid its content inside a browser extension never enters this list, whatever the caller
 * sends: Network polls with no Origin, stores what it gets and serves the stored feed to extension callers too, so
 * origin-filtering here could not keep DealNews deals out of that stored feed. Deals pages and the API still carry
 * such a deal (with attribution) to everyone allowed to see it there; this list, made only for Network to store,
 * does not. Those offers are left out in the query itself (listings.newestPublic), before the page is cut:
 * filtered only after the read, a run of newer DealNews deals would take every place and older eligible deals would
 * wait behind them. The row check in feedRow stays as the second guard.
 */
const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');
const { viewRef } = require('../render/view-ref');

/** One offer view → the row the shared module reads, or null for an offer that is not for everyone. */
function feedRow(publication, v) {
    const ref = viewRef(v.root);
    if (!ref || v.root.status !== 'active' || v.extensionExcluded) return null;
    const dto = publication.offerDto(v);
    const text = String(dto.ai_summary || dto.description || '').trim();
    const via = v.attribution ? `Deal via ${v.attribution.text}.` : '';
    return {
        id: dto.id, type: 'offer', kind: 'deal', title: dto.title,
        text: [via, text].filter(Boolean).join(' ') || undefined,
        url: dto.url, picture: (dto.feed.media && dto.feed.media.thumb) || undefined,
        view_ref: ref, at: dto.created_at,
    };
}

/** list({ limit }) for createFeedSource: the newest public offers, at most limit of them. */
function createFeedList({ listings, publication }) {
    return async ({ limit }) => {
        const offers = await listings.newestPublic(limit, 0);
        const views = await publication.offerViews(offers);
        const rows = [];
        for (const v of views) {
            const row = feedRow(publication, v);
            if (row && rows.length < limit) rows.push(row);
        }
        return rows;
    };
}

/** Mount the list on the app (before the API router, which answers its own 404 for paths it does not know). */
function mountFeedPublic(app, { config, listings, publication, log }, ...before) {
    app.get(FEED_PATH, ...before, createFeedSource({
        site: 'deals', siteName: 'Deals', origin: config.baseUrl, log,
        list: createFeedList({ listings, publication }),
    }));
}

module.exports = { createFeedList, feedRow, mountFeedPublic };
