'use strict';

/**
 * Views on every deal (the owner, 12-25: "add the views feature to everything else"), through the one shared system:
 * openvibe-shared ov-views.js (4.531.0+) counts a card's impression (data-ov-view, once a second on screen), fills a
 * <span data-ov-view-count> with the eye and Media's number (it asks Media; a number it could not read is left out,
 * never a 0), and a deal page says which deal it shows with data-ov-view-open="deals:offer:<id>" on its <main>
 * (4.532.0+: layout.js writes it from pages.js's viewOpen). Shared opens it once, also when the page came by a boost swap,
 * and stops it when the page is left, so Deals writes no script of its own that calls OpenVibeViews.open. Deals keeps no
 * counter of its own and does not know Media's number, so it writes no data-ov-views.
 *
 * One deal has one ref everywhere: deals:offer:<id> of its canonical offer (Community's EntityRef and the index
 * document name the same id). A listing merged into another, a removed (disabled) deal and a deal whose text nobody
 * and no import check has passed yet (review pending: it may hold the adult terms the import check refuses) are not
 * counted and say nothing. An unknown status or review state counts as not public.
 */
const { html } = require('openvibe-publishing/ssr');

const PUBLIC_STATUS = new Set(['active', 'expired']);
const PASSED_REVIEW = new Set(['not_required', 'reviewed', 'auto_approved']);

/** Whether everyone may see this deal, so that it is counted and its number shown. */
function offerCounted(r) {
    return !!r && typeof r.id === 'string' && r.id !== '' && !r.merged_into
        && PUBLIC_STATUS.has(r.status) && PASSED_REVIEW.has(r.review_state);
}

/** "deals:offer:<id>", or null for a deal that is not counted. */
function viewRef(r) {
    return offerCounted(r) ? `deals:offer:${r.id}` : null;
}

/** ` data-ov-view="deals:offer:<id>"` for a card's root element, or nothing. */
function viewAttr(r) {
    const ref = viewRef(r);
    return ref ? html` data-ov-view="${ref}"` : '';
}

/**
 * The place in a meta line where the number stands, after `sep` (" · "). An empty place and its separator take no
 * room (deals.css), so a card whose number is not known looks as it did. `standalone` names the deal itself, for a
 * page that is not a card.
 */
function viewCount(r, { sep = ' · ', standalone = false } = {}) {
    const ref = viewRef(r);
    if (!ref) return '';
    return standalone
        ? html`<span class="dl-views">${sep}<span data-ov-view-count="${ref}"></span></span>`
        : html`<span class="dl-views">${sep}<span data-ov-view-count></span></span>`;
}

module.exports = { offerCounted, viewRef, viewAttr, viewCount };
