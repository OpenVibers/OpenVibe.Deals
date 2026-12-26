'use strict';

/**
 * Views on every deal (the owner, 12-25: "add the views feature to everything else"), through the one shared system:
 * openvibe-shared ov-views.js (4.531.0+) counts a card's impression (data-ov-view, once a second on screen), fills a
 * <span data-ov-view-count> with the eye and Media's number (it asks Media; a number it could not read is left out,
 * never a 0), and OpenVibeViews.open(ref) counts a deal page that was opened. Deals keeps no counter of its own and
 * does not know Media's number, so it writes no data-ov-views.
 *
 * One deal has one ref everywhere: deals:offer:<id> of its canonical offer (Community's EntityRef and the index
 * document name the same id). A listing merged into another, a removed (disabled) deal and a deal whose text nobody
 * and no import check has passed yet (review pending: it may hold the adult terms the import check refuses) are not
 * counted and say nothing. An unknown status or review state counts as not public.
 */
const { html, raw } = require('openvibe-publishing/ssr');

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

/**
 * The deal page's open (OpenVibeViews.open): ov-views.js, then one open. The open counts visible time (at 5 s, 60 s) and
 * only pagehide ends it: ov-views.js 4.531 gives no handle to stop it. So a counted deal page is never swapped in place by
 * boost.js (pages.js gives it boostScope = its ref, and its boost marker names that scope): from deal A to deal B, or to
 * any other page, the move is a real page load, A's open ends on pagehide with the time it was seen, and B opens on its
 * own load (DOMContentLoaded, after the deferred script). The one swap left is to the same deal (the same marker): A is
 * still what is shown, so its open runs on and the inline script does not open it a second time in this document.
 * Nothing when the deal is not counted.
 */
function viewOpen(r, scriptUrl) {
    if (!viewRef(r)) return '';
    const ref = JSON.stringify({ service: 'deals', kind: 'offer', id: r.id }).replace(/</g, '\\u003c');
    const key = JSON.stringify(viewRef(r)).replace(/</g, '\\u003c');
    return raw(`<script src="${String(scriptUrl).replace(/"/g, '&quot;')}" defer></script>
<script>(function () { function go() { var V = window.OpenVibeViews, o = window.__dealsOpened || (window.__dealsOpened = {}); if (!V || !V.open || o[${key}]) return; o[${key}] = 1; V.open(${ref}); } if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true }); else go(); })();</script>`);
}

module.exports = { offerCounted, viewRef, viewAttr, viewCount, viewOpen };
