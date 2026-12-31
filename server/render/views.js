'use strict';

/**
 * Page bodies. Every value goes through openvibe-publishing/ssr's auto-escaping `html` template;
 * only this file's own markup is raw(). Pages work without JavaScript: every action is a form.
 *
 * Wording rules: a price is always "as of <time>"; a stale one says it may no longer be available;
 * an unknown one says "not stated". Nothing here calls a price "current".
 */
const { html, raw, renderMarkdown, paginationHtml, breadcrumbsHtml } = require('openvibe-publishing/ssr');
const ovServe = require('openvibe-shared/serve');

/** Save (plan 10.1): a deal goes to the person's Saved on every OpenVibe site (openvibe-shared ov-save.js). */
function saveButton(r, shareUrl) {
    let site = '';
    try { site = new URL(shareUrl).hostname.replace(/^www\./, ''); } catch { return ''; }
    return String(html` <button data-ov-save data-site="${site}" data-kind="deal" data-id="${String(r.id)}" data-title="${r.title}" data-url="${shareUrl}" hidden></button><script src="${ovServe.url('ov-save.js')}" defer></script>`);
}
const kit = require('openvibe-shared/kit');
const { AVAILABILITY_LABEL, CONDITIONS, AVAILABILITY } = require('../domain/values');
const { savingOf } = require('../domain/price-trend');
const { remindLink } = require('./remind');
const { respace } = require('../domain/respace');
const { viewAttr, viewCount } = require('./view-ref');

const pad = (n) => String(n).padStart(2, '0');

/**
 * The spaces an imported description lost when it was scraped (the owner's screenshot, 12-08: "wear.Soft",
 * "comfortDropped", "Care100%"): a sentence end glued to the next sentence, a long word glued to the next capitalised
 * one, a word glued to a number. Brand names with inner capitals (OpenVibe, PlayStation, LinkedIn) keep theirs: the
 * word before the capital must be four letters or more, and the word after it three or more.
 */

function when(ms) {
    if (ms == null) return '';
    const d = new Date(ms);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}
function ago(ms, now) {
    const s = Math.max(0, Math.round((now - ms) / 1000));
    if (s < 90) return 'just now';
    const m = Math.round(s / 60);
    if (m < 90) return `${m} minutes ago`;
    const h = Math.round(m / 60);
    if (h < 36) return `${h} hours ago`;
    return `${Math.round(h / 24)} days ago`;
}
/** Only http(s) links are ever rendered as links (source URLs come from other services). */
const safeHref = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null);
/** A known shoe detail link, never a name-derived URL or a search page. Multiple different pages are ambiguous. */
function shoePageLink(name, candidates) {
    if (!name) return '';
    const pages = new Set();
    for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        try {
            const u = new URL(candidate);
            if (u.origin === 'https://open.shoes' && !u.username && !u.password && /^\/shoe\/[a-z0-9-]+\/?$/i.test(u.pathname)) pages.add(u.origin + u.pathname.replace(/\/$/, ''));
        } catch { /* no page */ }
    }
    if (pages.size !== 1) return '';
    const href = [...pages][0];
    return html`<p class="shoe-page-link"><span>${name}</span><a data-ov-site href="${href}" aria-label="${name} on OpenVibe.Shoes">OpenVibe.Shoes</a></p>`;
}
const timeEl = (ms) => (ms == null ? '' : html`<time datetime="${new Date(ms).toISOString()}">${when(ms)}</time>`);

/**
 * A collection's starting price keeps its "From" (12-16, UI note #1346: Amazon's Holiday Sale card said "From $22" in its
 * title and "22.00 USD" as its price, which reads as one item's fixed price). Only when the title's own number is the price.
 */
function startsFrom(o, title) {
    const m = /\b(?:from|starting at|as low as)\s*(?:[$€£]|USD|EUR|GBP)?\s*([\d.,]+)/i.exec(String(title || (o && o.title) || ''));
    return !!m && Number(m[1].replace(/,/g, '')) === Number(o.price);
}
/**
 * A price that is the spend a deal needs, not what something costs (12-16, UI note #1388: "Spend $20 on Grocery Items …
 * $10 off $20" showed "20.00 USD" and "1 price on record"): the title's "spend $20" or "off $20" is the price.
 */
function spendThreshold(o, title) {
    const t = String(title || (o && o.title) || '');
    const m = /\bspend\s*(?:[$€£])?\s*([\d.,]+)/i.exec(t) || /\boff\s+(?:a\s+|your\s+)?(?:[$€£])\s*([\d.,]+)/i.exec(t);
    return !!m && o && o.price != null && Number(m[1].replace(/,/g, '')) === Number(o.price);
}
/**
 * The amount a deal takes off, as its title says it ("$100 to $500 off"), when the source's price is that amount (12-16,
 * UI note #1480: Taylor's "$100 to $500 off + free shipping" showed "100.00 USD", read as a guitar's price).
 */
function discountOf(o, title) {
    const m = /[$€£]\s*([\d.,]+)(?:\s*(?:to|-|–)\s*[$€£]?\s*([\d.,]+))?\s+off\b/i.exec(String(title || (o && o.title) || ''));
    return m && o && o.price != null && Number(m[1].replace(/,/g, '')) === Number(o.price) ? m[0].replace(/\s+/g, ' ') : '';
}
/** The unit a title prices by ("$14/sq. ft.", "$9.99 per month"), when it is the source's price (UI note #1481). */
function unitOf(o, title) {
    const m = /[$€£]\s*([\d.,]+)\s*(?:\/|per\s+)\s*(sq\.?\s*ft\.?|square\s+(?:foot|feet)|sq\.?\s*m\b|lb|kg|oz|month|mo|year|yr|day|night|hour|hr|week|person|each|piece|box|tile|gallon)/i.exec(String(title || (o && o.title) || ''));
    return m && o && o.price != null && Number(m[1].replace(/,/g, '')) === Number(o.price) ? m[2].replace(/\s+/g, ' ') : '';
}
/** The price in words; `title` is the offer's own (the observation carries none). */
function priceText(o, title = '') {
    if (!o || o.price == null) return 'Price not stated';
    if (Number(o.price) === 0 && /(?:qualifying|qualified)\s+plan/i.test(String(title || ''))) return 'Free with a qualifying plan';
    const off = discountOf(o, title);
    if (off) return off;
    const lead = spendThreshold(o, title) ? 'Spend ' : startsFrom(o, title) ? 'From ' : '';
    const unit = unitOf(o, title);
    return o.currency ? `${lead}${o.price} ${o.currency}${unit ? ` / ${unit}` : ''}` : `${lead}${o.price} (currency not stated)${unit ? ` / ${unit}` : ''}`;
}
function shippingText(o) {
    if (!o) return '';
    if (o.shipping != null) return `+ ${o.shipping} ${o.currency || ''} shipping`.trim();
    return o.shipping_note || '';
}

/** The stated list price and the saving, only beside the price they belong to (no styling: the site's CSS does that). */
function listPriceLine(o) {
    if (!o || o.list_price == null || o.list_price_num == null) return '';
    const saving = savingOf(o);
    if (saving.pct == null) return '';
    return html` <s class="dl-list" data-list-price="${o.list_price}">${o.list_price}${o.currency ? ` ${o.currency}` : ''}</s> <span class="dl-saving">−${saving.pct}%</span>`;
}

function freshnessBadge(f, now) {
    if (f.state === 'fresh') return html`<span class="badge fresh" data-freshness="fresh">Fresh · observed ${ago(Date.parse(f.observed_at), now)}</span>`;
    if (f.state === 'stale') return html`<span class="badge stale" data-freshness="stale">Stale · last observed ${ago(Date.parse(f.observed_at), now)} — this may no longer be available</span>`;
    return html`<span class="badge stale" data-freshness="unobserved">No observation</span>`;
}

function statusBadge(root) {
    if (root.status === 'expired') return html`<span class="badge expired">Expired</span>`;
    if (root.status === 'disabled') return html`<span class="badge expired">Removed</span>`;
    return '';
}

const csrfField = (csrf) => html`<input type="hidden" name="csrf" value="${csrf}">`;

/**
 * The attribution line a source policy can require (e.g. DealNews' feed terms): "Deal via <source>"
 * linking to the source's site. Shown wherever the offer's content appears — cards, the offer page
 * and the product comparison. The link to the source never replaces or rewrites the offer's own link.
 */
function attributionLine(a) {
    if (!a) return '';
    return html`<p class="attribution">Deal via <a href="${safeHref(a.url)}" rel="nofollow noopener">${a.text}</a></p>`;
}

/** The one-line "latest observation" block used on cards and pages. */
function latestLine(v) {
    const o = v.latest;
    // A price nobody stated is said quietly: a headline-only source (DealNews' feed) states its price in the title.
    const stated = o && o.price != null;
    return html`<p class="price-line"><strong class="price${stated ? '' : ' price-none'}" data-price="${stated ? o.price : ''}">${priceText(o, v.root && v.root.title)}</strong>${listPriceLine(o)}
${o && shippingText(o) ? html` <span class="meta">${shippingText(o)}</span>` : ''}
${o && o.availability ? html` · <span class="meta">${AVAILABILITY_LABEL[o.availability]}</span>` : ''}
${o ? html` <span class="meta as-of">as of ${timeEl(o.observed_at)}</span>` : ''} ${freshnessBadge(v.freshness, v.now)}</p>`;
}

/**
 * The price over time as a line the size of a word (plan: market outcome 4): the stated prices of the offer's
 * currency, oldest to newest, its lowest point marked. Nothing when there is only one price.
 */
function sparkline(t) {
    if (!t || !Array.isArray(t.points) || t.points.length < 2) return '';
    const pts = t.points.slice(-24);
    const W = 104, H = 30, P = 3;
    const lo = Math.min(...pts.map((p) => p.num)), hi = Math.max(...pts.map((p) => p.num));
    const x = (i) => P + (i * (W - 2 * P)) / (pts.length - 1);
    const y = (n) => (hi === lo ? H / 2 : P + ((hi - n) * (H - 2 * P)) / (hi - lo));
    const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.num).toFixed(1)}`).join(' ');
    const li = pts.reduce((a, p, i) => (p.num < pts[a].num ? i : a), 0);
    const last = pts.length - 1;
    const label = `Price over ${t.count} observations: ${t.first.price} to ${t.latest.price}${t.currency ? ` ${t.currency}` : ''}, lowest ${t.lowest.price}`;
    return html`<figure class="dl-spark" data-points="${pts.length}"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${label}"><polyline points="${line}"/><circle class="lo" cx="${x(li).toFixed(1)}" cy="${y(pts[li].num).toFixed(1)}" r="2.4"/><circle class="now${t.atLowest ? ' at-low' : ''}" cx="${x(last).toFixed(1)}" cy="${y(pts[last].num).toFixed(1)}" r="2.6"/></svg>
<figcaption>${t.atLowest ? 'Lowest seen' : html`low ${t.lowest.price}`}</figcaption></figure>`;
}

/** What the people who voted said, and the band it puts the deal in (market outcome 5). */
function bandOf(v) {
    const r = v.root;
    // group_pick: a listing the source picked that was merged into this one (listings.js PICK_ROOTS); the pick is the group's.
    if (r.staff_pick || r.group_pick) return ['pick', 'Editors\' pick'];
    if (v.tally && v.tally.up >= 5) return ['popular', 'Popular'];
    if (r.created_at && v.now - Number(r.created_at) < 24 * 3_600_000) return ['new', 'New today'];
    return null;
}
function voteLine(v, href) {
    const t = v.tally || { up: 0, down: 0 };
    const band = bandOf(v);
    const said = t.up ? `${t.up} found this useful` : 'Be the first to rate it';
    return html`<p class="dl-vote"><a href="${href}#vote" class="dl-useful${t.up ? ' has' : ''}" title="${t.up} up, ${t.down} down"><span aria-hidden="true">▲</span> ${said}</a>${band ? html` <span class="dl-band dl-band--${band[0]}">${band[1]}</span>` : ''}</p>`;
}

/** The expiry a source stated, with how precise it was; never an assumed one (market outcome 3). */
function expiryLine(r, now) {
    if (r.status === 'expired') return '';
    if (r.expires_at == null) return html`<span class="dl-ends dl-ends--unknown">Expiry unknown</span>`;
    const at = Number(r.expires_at);
    const left = at - now;
    if (left <= 0) return html`<span class="dl-ends dl-ends--past">Stated to have ended ${timeEl(at)}</span>`;
    const soon = left < 48 * 3_600_000;
    const d = new Date(at);
    // A stated time at midnight UTC is a date, not a moment: say the day.
    const day = d.getUTCHours() === 0 && d.getUTCMinutes() === 0;
    const inWords = left < 90 * 60_000 ? `${Math.max(1, Math.round(left / 60_000))} minutes` : `${Math.round(left / 3_600_000)} hours`;
    return html`<span class="dl-ends${soon ? ' dl-ends--soon' : ''}">${soon ? `Ends in ${inWords}:` : 'Ends'} <time datetime="${d.toISOString()}">${day ? when(at).slice(0, 10) : when(at)}</time>${day ? ' (a date, no time stated)' : ''}</span>`;
}

/** When the price was seen and how much sits behind it (market outcome 2), in the card's own words. */
function seenLine(v) {
    const o = v.latest;
    if (!o) return html`<p class="dl-seen"><span class="badge stale" data-freshness="unobserved">No price seen yet</span></p>`;
    // Only observations with a price are prices on record; one without is the deal seen (12-16, UI note #1258: "Price
    // not stated" over "1 price on record").
    const priced = o.price != null;
    const n = v.trend ? v.trend.count : priced ? 1 : 0;
    const f = v.freshness || {};
    return html`<p class="dl-seen"><span class="dl-dot dl-dot--${f.state === 'fresh' ? 'fresh' : 'stale'}" data-freshness="${f.state || 'unobserved'}" aria-hidden="true"></span>${f.state === 'stale' ? 'Last seen' : priced ? 'Price seen' : 'Deal seen'} <time datetime="${new Date(Number(o.observed_at)).toISOString()}" title="${when(Number(o.observed_at))}">${ago(Number(o.observed_at), v.now)}</time>${f.state === 'stale' ? ' — it may be gone' : ''} ${spendThreshold(o, v.root && v.root.title) || discountOf(o, v.root && v.root.title) || !n ? '' : html`· ${n} price${n === 1 ? '' : 's'} on record`}${v.root.deal_reason === 'price_drop' ? ' · lowest so far' : ''}</p>`;
}

/** The price, the was-price struck through and the saving, shipping and stock (market outcome 1). */
function priceRow(v) {
    const o = v.latest;
    const stated = o && o.price != null;
    return html`<p class="price-line"><strong class="price${stated ? '' : ' price-none'}" data-price="${stated ? o.price : ''}">${priceText(o, v.root && v.root.title)}</strong>${listPriceLine(o)}
${o && shippingText(o) ? html` <span class="meta">${shippingText(o)}</span>` : ''}${o && o.availability ? html` <span class="meta">· ${AVAILABILITY_LABEL[o.availability]}</span>` : ''}</p>`;
}

function offerCard(v, urls) {
    const r = v.root;
    const href = urls.offerPath(r);
    // "Remind me" for the moment the deal ends (plan L48 R3): a quiet link beside the end the card states, only when
    // the end is stated and still ahead.
    const remind = remindLink(r, { now: v.now, shop: v.store ? (v.store.name || v.store.domain) : '', url: urls.abs ? urls.abs(href) : '' });
    return html`<li class="deal-item"${viewAttr(r)}>
<div class="deal-body">
<h2 class="deal-title"><a href="${href}">${r.title}</a> ${statusBadge(r)}</h2>
${priceRow(v)}
${seenLine(v)}
${r.status === 'expired' ? '' : html`<p class="dl-when">${expiryLine(r, v.now)}${remind ? raw(remind) : ''}</p>`}
${attributionLine(v.attribution)}
<p class="meta">${r.seller ? html`<a class="seller" href="${urls.sellerPath ? urls.sellerPath(r.seller) : '#'}">at ${r.seller}</a> · ` : ''}${v.store ? html`<a href="${urls.storePath(v.store)}">${v.store.name || v.store.domain}</a> · ` : ''}${v.product ? html`<a href="${urls.productPath(v.product)}">${v.product.name}</a> · ` : ''}posted ${timeEl(r.created_at)}${viewCount(r)}${r.origin === 'import' ? ' · imported from a source' : ''}</p>
</div>
<div class="deal-side">${sparkline(v.trend)}${voteLine(v, href)}</div></li>`;
}

function offerList({ heading, intro, explain, views, pager, urls, tabs, empty, lead }) {
    // Under the showcase the list's heading is an h2 above the sort tabs, so #deals lands on both.
    return html`${lead ? html`${raw(lead)}<h2 id="deals">${heading}</h2>` : ''}${tabs ? raw(tabs) : ''}
${lead ? '' : html`<h1>${heading}</h1>`}
${intro ? html`<p class="lede">${intro}</p>` : ''}
${explain ? html`<details class="dl-how"><summary>How the order is worked out</summary><p>${explain}</p></details>` : ''}
${views.length ? html`<ol class="deal-list">${views.map((v) => offerCard(v, urls))}</ol>` : html`<p class="empty">${empty || 'Nothing here yet.'}</p>`}
${raw(pager ? paginationHtml(pager) : '')}`;
}

function tabs(active) {
    const t = (href, label, key) => (key === active ? html`<span aria-current="page">${label}</span>` : html`<a href="${href}">${label}</a>`);
    return html`<nav class="tabs" aria-label="Sort">${t('/hot', 'Hot', 'hot')} ${t('/new', 'New', 'new')} ${t('/ending', 'Ending soon', 'ending')} ${t('/picks', 'Picks', 'picks')} <form class="inline search" action="/search" method="get" role="search"><label class="sr" for="q">Search deals</label><input id="q" name="q" type="search" placeholder="Search deals"><button type="submit">Search</button></form></nav>`.toString();
}

function observationTable(v, urls) {
    const rows = v.observations.map((o) => html`<tr${o.source_removed_at ? raw(' class="removed"') : ''}>
<td>${timeEl(o.observed_at)}</td>
<td>${o.price != null ? `${o.price} ${o.currency || '(currency not stated)'}` : html`<span class="meta">not stated</span>`}</td>
<td>${o.shipping != null ? `${o.shipping} ${o.currency || ''}` : o.shipping_note || html`<span class="meta">not stated</span>`}</td>
<td>${o.condition || html`<span class="meta">not stated</span>`}</td>
<td>${o.availability ? AVAILABILITY_LABEL[o.availability] : html`<span class="meta">not stated</span>`}</td>
<td>${sourceLabel(o)}${o.offer_id !== v.root.id ? html` <span class="meta">(merged listing)</span>` : ''}${o.source_removed_at ? html` <span class="meta">(source removed)</span>` : ''}</td>
</tr>`);
    return html`<table class="obs"><caption>Every observation, newest first. A price holds only as of its time.</caption>
<thead><tr><th scope="col">Observed</th><th scope="col">Price</th><th scope="col">Shipping</th><th scope="col">Condition</th><th scope="col">Availability</th><th scope="col">Source</th></tr></thead>
<tbody>${rows}</tbody></table>`;
}

const day = (ms) => when(ms).slice(0, 10);
const pct = (n, max) => Math.round((n / max) * 1000) / 10;

/**
 * The price over time (domain/price-trend.js) above the history table: four tiles (latest, lowest,
 * highest, change since first seen) and a step line, since a price holds until the next observation.
 * Drawn on the server, readable without JavaScript; each point names its price and time on hover,
 * and the table under it lists every observation.
 */
function priceChart(t) {
    if (!t || t.count < 2) return '';
    const cur = t.currency ? ` ${t.currency}` : '';
    const span = t.latest.at - t.first.at;
    const flat = t.highest.num === t.lowest.num;
    const x = (p, i) => (span > 0 ? (p.at - t.first.at) / span : i / (t.count - 1)) * 1000;
    const y = (n) => (flat ? 50 : 10 + ((t.highest.num - n) / (t.highest.num - t.lowest.num)) * 80);
    const pts = t.points.map((p, i) => ({ p, x: Math.round(x(p, i) * 10) / 10, y: Math.round(y(p.num) * 10) / 10 }));
    const d = pts.map((q, i) => (i === 0 ? `M${q.x} ${q.y}` : `H${q.x}V${q.y}`)).join('');
    const dot = (q, cls, label) => html`<span class="${cls}" style="left:${pct(q.x, 1000)}%;top:${q.y}%"${label ? html` title="${label}"` : ''}></span>`;
    const lowQ = pts.find((q) => q.p === t.lowest);
    const endQ = pts[pts.length - 1];
    // Hover targets name each point; past 60 points only the latest and the lowest do.
    const hits = pts.length <= 60 ? pts.map((q) => dot(q, 'pc-hit', `${q.p.price}${cur} · ${when(q.p.at)}`)) : [];
    const ch = t.change;
    const sign = ch.amount > 0 ? '+' : ch.amount < 0 ? '−' : '';
    const changeText = ch.amount === 0 ? 'No change' : `${sign}${Math.abs(ch.amount).toFixed(t.places)}${cur}`;
    const changeNote = `${ch.amount !== 0 && ch.percent != null ? `${sign}${Math.abs(ch.percent)}% ` : ''}from ${t.first.price}${cur} on ${day(t.first.at)}`;
    const summary = `Price over time${cur ? ` in${cur}` : ''}: ${t.first.price} on ${day(t.first.at)}, ${t.latest.price} on ${day(t.latest.at)}; lowest ${t.lowest.price} (${day(t.lowest.at)}), highest ${t.highest.price} (${day(t.highest.at)}), ${t.count} prices.`;
    const tile = (label, value, note, cls = '') => html`<div class="pc-tile${cls}"><dt>${label}</dt><dd><strong>${value}</strong><span class="meta">${note}</span></dd></div>`;
    return html`<figure class="pc" aria-label="Price over time">
<dl class="pc-tiles">
${tile('Latest', `${t.latest.price}${cur}`, day(t.latest.at))}
${tile('Lowest', `${t.lowest.price}${cur}`, t.atLowest ? 'the lowest we have seen' : day(t.lowest.at), t.atLowest ? ' pc-best' : '')}
${tile('Highest', `${t.highest.price}${cur}`, day(t.highest.at))}
${tile('Since first seen', changeText, changeNote)}
</dl>
<div class="pc-plot">
<div class="pc-y" aria-hidden="true">${flat ? html`<span style="top:50%">${t.latest.price}</span>` : html`<span style="top:10%">${t.highest.price}</span><span style="top:90%">${t.lowest.price}</span>`}</div>
<div class="pc-area" role="img" aria-label="${summary}">
<svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">${flat ? html`<line class="pc-grid" x1="0" x2="1000" y1="50" y2="50"/>` : html`<line class="pc-grid" x1="0" x2="1000" y1="10" y2="10"/><line class="pc-grid" x1="0" x2="1000" y1="90" y2="90"/>`}<path class="pc-line" d="${d}"/></svg>
${hits}${lowQ !== endQ && !flat ? dot(lowQ, 'pc-dot pc-low', '') : ''}${dot(endQ, 'pc-dot pc-end', '')}
</div>
<div class="pc-x" aria-hidden="true"><span>${day(t.first.at)}</span><span>${day(t.latest.at)}</span></div>
</div>
<figcaption class="meta">A price holds until the next observation, and only as of its time. ${t.currency ? `Prices in other currencies are not compared.` : ''}</figcaption>
</figure>`;
}

function sourceLabel(o) {
    if (o.source_kind === 'sources_item') return html`${o.source_key || 'source'}${safeHref(o.source_url) ? html` · <a href="${safeHref(o.source_url)}" rel="nofollow noopener">item</a>` : ''}`;
    if (o.origin === 'community' && o.source_kind === 'submission') return 'the submission';
    return 'a member';
}

const DESCRIPTION_BREAK = /\s+(?=(?:Material\s*&\s*Care|Fabric\s*&\s*Care|Size\s*&\s*Fit|Specifications?|Product\s+Details|Details|Features|Imported|Care\s+Instructions?|Shipping\s*&\s*Returns)\b)/i;
/** Imported details split into readable paragraphs and exact duplicate sentences dropped (#1764). */
function descriptionParagraphs(text) {
    const split = respace(text).replace(/\r\n?/g, '\n').trim();
    if (!split) return [];
    return split.split(/\n{2,}|\s+(?=(?:Material\s*&\s*Care|Fabric\s*&\s*Care|Size\s*&\s*Fit|Specifications?|Product\s+Details|Details|Features|Imported|Care\s+Instructions?|Shipping\s*&\s*Returns)\b)/i)
        .map((part) => {
            const seen = new Set();
            return part.split(/(?<=[.!?])\s+/).filter((sentence) => {
                const key = sentence.toLowerCase().replace(/\s+/g, ' ').trim();
                if (!key || seen.has(key)) return false;
                seen.add(key);
                return true;
            }).join(' ').trim();
        }).filter(Boolean);
}

function comments(c) {
    if (!c || c.state === 'off') return '';
    if (c.state === 'unavailable') return html`<p class="notice">Comments are unavailable right now.</p>`;
    const list = (c.comments || []).filter((x) => !x.deleted);
    return html`${list.length ? html`<ol class="comment-list">${list.map((x) => html`<li class="comment"><p class="meta">${x.display_name || 'A member'} · ${x.created_at ? timeEl(Date.parse(x.created_at)) : ''}</p><p>${x.message}</p></li>`)}</ol>` : html`<p class="empty">No comments yet.</p>`}`;
}

/** After a submit whose link was already posted: this is that deal, what was typed was not saved, and where a price goes now. */
function duplicateNotice(r, { signedIn, typed }) {
    const said = typed && typed.price ? html` (${typed.price} ${typed.currency})` : '';
    const lead = html`This link was already posted, so this is its deal. Your title and price${said} were not saved.`;
    if (!signedIn) return lead;
    if (r.status === 'expired') return html`${lead} The deal has expired: a price you report below is kept in its history, but only a moderator can bring the deal back. If it is on sale again, tell them with "Report a problem".`;
    return html`${lead} If the shop shows that price now, <a href="#report">report it below</a>.`;
}

function offerPage({ v, dto, viewer, csrf, myVote, comments: c, mergedComments, canEdit, isMod, notice, log, flags, urls, sourceLinks, observeValues, elsewhere = '' }) {
    const r = v.root;
    const signedIn = viewer.kind === 'user' && viewer.subject;
    const own = Boolean(signedIn && [r, ...v.members].some((o) => o.submitted_by === viewer.subject));
    const crumbs = [{ name: 'Deals', url: '/' }, ...(v.store ? [{ name: v.store.name || v.store.domain, url: urls.storePath(v.store) }] : []), { name: r.title }];
    // "Remind me" for the moment the deal ends (plan L48 R3), beside the page's other actions; only when the end is
    // stated and still ahead.
    const remind = remindLink(r, { now: v.now, shop: v.store ? (v.store.name || v.store.domain) : '', url: urls.abs ? urls.abs(urls.offerPath(r)) : '', action: true });
    const shareUrl = urls.abs ? urls.abs(urls.offerPath(r)) : urls.offerPath(r);
    const shareText = r.ai_summary || null;
    const voteForm = signedIn && r.status !== 'disabled' ? (own ? html`<p class="meta">You posted this deal.</p>` : html`<form class="inline vote" method="post" action="${urls.offerPath(r)}/vote">${csrfField(csrf)}
<button name="value" value="up"${myVote === 1 ? raw(' aria-pressed="true"') : ''}>▲ Hot</button>
<button name="value" value="down"${myVote === -1 ? raw(' aria-pressed="true"') : ''}>▼ Cold</button>
${myVote ? html`<button name="value" value="remove">Remove my vote</button>` : ''}</form>`) : html`<p class="meta"><a href="/auth/login?next=${encodeURIComponent(urls.offerPath(r))}">Sign in</a> to vote, report a price or comment.</p>`;
    return html`${raw(breadcrumbsHtml(crumbs))}
${notice ? html`<p class="notice${notice.error ? ' error' : ''}" role="status">${notice.duplicate ? duplicateNotice(r, { signedIn, typed: observeValues }) : notice.text}</p>` : ''}
<article class="deal" data-offer="${r.id}">
<h1>${r.title} ${statusBadge(r)}</h1>
${attributionLine(v.attribution)}
${shoePageLink(v.product && v.product.name, [r.url])}
${r.status === 'expired' ? html`<p class="notice">This deal expired${r.expired_at ? html` on ${timeEl(r.expired_at)}` : ''}${r.expired_reason === 'stated_expiry' ? ' (its stated end date passed)' : ''}.</p>` : ''}
<section class="latest" aria-label="Latest observation">
${latestLine(v)}
${v.freshness.state === 'stale' ? html`<p class="notice stale-notice">This price was last observed ${timeEl(v.latest.observed_at)}. Deals shows it as history, not as the price now. If you see the deal, report what the page says below.</p>` : ''}
<p class="deal-actions"><a class="button" href="${safeHref(r.url)}" rel="nofollow noopener ugc">Go to the deal at ${v.store ? v.store.name || v.store.domain : 'the store'}</a>${raw(kit.share({ title: r.title, url: shareUrl, text: shareText || '' }))}${raw(saveButton(r, shareUrl))}${remind ? raw(remind) : ''}</p>
${r.expires_at && r.status === 'active' ? html`<p class="meta">Stated end: ${timeEl(r.expires_at)}</p>` : html`<p class="meta">End date: not stated</p>`}
</section>
<section class="votes" aria-label="Votes">
<div class="vote-row"><p class="vote-score"><strong>${v.tally.up - v.tally.down > 0 ? '+' : ''}${v.tally.up - v.tally.down}</strong> <span class="meta">${v.tally.up} hot, ${v.tally.down} cold</span></p>
${voteForm}</div>
${v.hotness ? html`<details class="meta-more"><summary>How the score works</summary><p class="meta">Hotness ${v.hotness.hot}: the votes over the deal's age (formula ${v.hotness.formula}), computed ${timeEl(v.hotness.computed_at)}.</p></details>` : ''}
</section>
${r.description ? html`<section class="description">${r.text_origin === 'imported' ? raw(descriptionParagraphs(r.description).map((para) => renderMarkdown(para, { rel: 'nofollow ugc noopener' })).join('')) : raw(renderMarkdown(r.description, { rel: 'nofollow ugc noopener' }))}</section>` : ''}
${r.ai_summary ? html`<section class="disclosure"><p><strong>AI-assisted summary</strong>${r.review_state === 'reviewed' ? ' (reviewed by a person)' : ' (not yet reviewed by a person)'}</p><p>${r.ai_summary}</p></section>` : ''}
${r.review_state === 'pending' && r.text_origin === 'imported' ? html`<p class="disclosure">This deal was imported from a source and has not been reviewed by a person yet.</p>` : ''}
<dl class="facts">
${r.seller ? html`<dt>Sold by</dt><dd>${urls.sellerPath ? html`<a href="${urls.sellerPath(r.seller)}">${r.seller}</a>` : r.seller} <span class="meta">(as the source states it)</span></dd>` : ''}
<dt>${r.seller ? 'Link goes to' : 'Store'}</dt><dd>${v.store ? html`<a href="${urls.storePath(v.store)}">${v.store.name || v.store.domain}</a>` : 'not stated'}</dd>
<dt>Product</dt><dd>${v.product ? html`<a href="${urls.productPath(v.product)}">${v.product.name}</a>` : 'not linked'}</dd>
<dt>Posted</dt><dd>${timeEl(r.created_at)} ${r.origin === 'import' ? '(imported)' : '(by a member)'}${viewCount(r, { standalone: true })}</dd>
</dl>
<h2 id="history">Price history</h2>
${priceChart(v.trend)}
${observationTable(v, urls)}
<h2 id="sources">Sources</h2>
<ul class="sources">${v.sources.map((s) => html`<li>${s.kind === 'sources_item' ? html`From ${v.store ? (v.store.name || v.store.domain) : 'a store page'}${safeHref(s.url) ? html` (<a href="${safeHref(s.url)}" rel="nofollow noopener">the original page</a>)` : ''}${s.retrieved_at ? html`, read ${timeEl(s.retrieved_at)}` : ''}<details class="meta-more"><summary>Source details</summary><p class="meta">OpenVibe.Sources item <code>${s.ref_id}</code> from <code>${s.source_key || 'a source'}</code>${s.license_note ? html` · ${s.license_note}` : ''}</p></details>` : s.kind === 'submission' ? html`Submitted by a member ${timeEl(s.created_at)}` : html`Observations reported by a member`}${s.removed_at ? html` <span class="badge expired">removed: ${s.removed_reason}</span>` : ''}${s.offer_id !== r.id ? html` <span class="meta">(merged listing)</span>` : ''}</li>`)}</ul>
${v.members.length ? html`<h2>Merged listings</h2><ul>${v.members.map((m) => html`<li>${m.title} <span class="meta">(<code>${m.slug}</code>, merged ${timeEl(m.merged_at)})</span></li>`)}</ul>` : ''}
${signedIn && r.status !== 'disabled' ? html`<details class="card" id="report"${observeValues ? raw(' open') : ''}><summary>Report what the deal page says now</summary>
<form method="post" action="${urls.offerPath(r)}/observe">${csrfField(csrf)}
<label for="o-price">Price</label><input id="o-price" name="price" inputmode="decimal" placeholder="19.99" value="${(observeValues && observeValues.price) || ''}">
<label for="o-currency">Currency</label><input id="o-currency" name="currency" maxlength="3" placeholder="USD" value="${(observeValues && observeValues.currency) || ''}">
<label for="o-shipping">Shipping</label><input id="o-shipping" name="shipping" inputmode="decimal">
<label for="o-avail">Availability</label><select id="o-avail" name="availability"><option value="">not stated</option>${AVAILABILITY.map((a) => html`<option value="${a}">${AVAILABILITY_LABEL[a]}</option>`)}</select>
<label for="o-cond">Condition</label><select id="o-cond" name="condition"><option value="">not stated</option>${CONDITIONS.map((c2) => html`<option>${c2}</option>`)}</select>
<button type="submit">Record observation</button></form></details>
<details class="card"><summary>Report a problem</summary>
<form method="post" action="${urls.offerPath(r)}/flag">${csrfField(csrf)}
<label for="f-kind">Problem</label><select id="f-kind" name="kind"><option value="expired">Expired</option><option value="price_wrong">Price is wrong</option><option value="duplicate">Duplicate</option><option value="spam">Spam</option><option value="other">Other</option></select>
<label for="f-dup">Duplicate of (link or slug, for duplicates)</label><input id="f-dup" name="duplicate_of">
<label for="f-reason">Details</label><input id="f-reason" name="reason" maxlength="500">
<button type="submit">Send report</button></form></details>` : ''}
${canEdit && r.status === 'active' ? html`<form method="post" action="${urls.offerPath(r)}/expire">${csrfField(csrf)}<button type="submit">Mark expired</button></form>` : ''}
${isMod ? html`<details class="card mod"><summary>Moderation</summary>
<form method="post" action="/mod/offers/${r.slug}/merge">${csrfField(csrf)}<label for="m-into">Merge this listing into (slug or id)</label><input id="m-into" name="into" required><label for="m-r">Reason</label><input id="m-r" name="reason"><button type="submit">Merge</button></form>
${r.status !== 'disabled' ? html`<form method="post" action="/mod/offers/${r.slug}/disable">${csrfField(csrf)}<label for="d-r">Disable (reason)</label><input id="d-r" name="reason" required minlength="3"><button class="danger" type="submit">Disable</button></form>` : html`<form method="post" action="/mod/offers/${r.slug}/enable">${csrfField(csrf)}<button type="submit">Enable</button></form>`}
${r.status === 'expired' ? html`<form method="post" action="/mod/offers/${r.slug}/enable">${csrfField(csrf)}<button type="submit">Re-activate</button></form>` : ''}
${r.review_state === 'pending' ? html`<form method="post" action="/mod/offers/${r.slug}/review">${csrfField(csrf)}<button type="submit">Mark text reviewed</button></form>` : ''}
${v.members.map((m) => html`<form method="post" action="/mod/offers/${m.slug}/unmerge">${csrfField(csrf)}<button type="submit">Unmerge ${m.slug}</button></form>`)}
${flags && flags.length ? html`<h3>Flags</h3><ul>${flags.map((f) => html`<li>${f.kind} (${f.origin}, ${f.status})${f.reason ? `: ${f.reason}` : ''}</li>`)}</ul>` : ''}
${log && log.length ? html`<h3>Moderation log</h3><ol>${log.map((l) => html`<li>${timeEl(l.at)} ${l.action} ${l.offer_id} ${l.target_id ? ` on ${l.target_id}` : ''} by ${l.actor}${l.reason ? `: ${l.reason}` : ''}</li>`)}</ol>` : ''}
</details>` : ''}
<section class="comments" id="comments"><h2>Discussion</h2>
${comments(c)}
${c && c.state === 'ok' && signedIn ? html`<form method="post" action="${urls.offerPath(r)}/comments">${csrfField(csrf)}<label for="c-msg">Comment</label><textarea id="c-msg" name="message" rows="3" maxlength="4000" required></textarea><button type="submit">Comment</button></form>` : ''}
${(mergedComments || []).map((mc) => html`<h3>Discussion from the merged listing “${mc.title}”</h3>${comments(mc.comments)}`)}
</section>
${r.title ? (elsewhere ? raw(elsewhere) : html`<section class="dl-related" data-ov-related data-q="${r.title}" data-site="openvibe.deals" data-limit="6"></section>`) : ''}
<p class="meta"><a href="${urls.offerPath(r)}.json">This deal as JSON</a> · indexability: ${dto.indexability.robots}${dto.indexability.reasons.length ? ` (${dto.indexability.reasons.map((x) => x.code).join(', ')})` : ''}${sourceLinks || ''}</p>
</article>`;
}

function productPage({ pv, urls, elsewhere = '' }) {
    const p = pv.product;
    // The same public-offer rule and one ref as the cards. Shared fills the count, eye and its spoken views label.
    const rows = pv.offers.map((v) => html`<tr role="row"${viewAttr(v.root)}>
<td class="compare-offer" role="cell"><a href="${urls.offerPath(v.root)}">${v.root.title}</a> ${statusBadge(v.root)}${attributionLine(v.attribution)}</td>
<td class="compare-store" role="cell"><span class="compare-label" aria-hidden="true">Store</span>${v.root.seller || (v.store ? v.store.name || v.store.domain : 'not stated')}</td>
<td class="compare-views" role="cell">${viewCount(v.root, { sep: '' })}</td>
<td class="compare-price" role="cell" data-price="${v.latest && v.latest.price != null ? v.latest.price : ''}"><span class="compare-label" aria-hidden="true">Latest price</span>${priceText(v.latest)}${v.latest && shippingText(v.latest) ? html` <span class="meta">${shippingText(v.latest)}</span>` : ''}</td>
<td class="compare-observed" role="cell"><span class="compare-label" aria-hidden="true">Observed</span>${v.latest ? timeEl(v.latest.observed_at) : html`<span class="meta">never observed</span>`}</td>
<td class="compare-freshness" role="cell">${freshnessBadge(v.freshness, v.now)}</td>
</tr>`);
    return html`${raw(breadcrumbsHtml([{ name: 'Deals', url: '/' }, { name: p.name }]))}
<h1>${p.name}</h1>
${p.brand ? html`<p class="lede">${p.brand}</p>` : ''}
${shoePageLink(p.name, [...pv.aliases.filter((a) => a.kind === 'url').map((a) => a.value), ...pv.offers.map((v) => v.root.url)])}
${p.description ? html`<p>${p.description}</p>` : ''}
<h2>Price comparison</h2>
${pv.offers.length ? html`<table class="compare" role="table"><caption>Each price is the latest observation of that offer, with its time. Fresh prices with a stated amount come first; stale, unknown and expired ones follow and are never ranked as if they were current.</caption>
<thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader" class="compare-offer">Offer</th><th scope="col" role="columnheader" class="compare-store">Store</th><th scope="col" role="columnheader" class="compare-views" aria-label="Times seen">Views</th><th scope="col" role="columnheader" class="compare-price">Latest price</th><th scope="col" role="columnheader" class="compare-observed">Observed</th><th scope="col" role="columnheader" class="compare-freshness">Freshness</th></tr></thead><tbody role="rowgroup">${rows}</tbody></table>` : html`<p class="empty">No offers for this product yet.</p>`}
${pv.aliases.length ? html`<h2>Also known as</h2><ul class="aliases">${pv.aliases.map((a) => html`<li>${a.kind}: <code>${a.value}</code></li>`)}</ul>` : ''}
${p.name ? (elsewhere ? raw(elsewhere) : html`<section class="dl-related" data-ov-related data-q="${p.name}" data-site="openvibe.deals" data-limit="6"></section>`) : ''}
<p class="meta"><a href="${urls.productPath(p)}.json">This product as JSON</a></p>`;
}

/** Where a filled-in field came from, under its input: its status, its pages, and what other pages say. */
function fillNote(name, f) {
    if (!f) return '';
    const links = (list) => list.map((x, i) => html`${i ? ', ' : ''}<a href="${safeHref(x.url)}" rel="nofollow noopener" target="_blank">${x.title}</a>`);
    const who = f.sources.length ? html`${f.status === 'confirmed' ? 'Confirmed by' : 'Said by'} ${links(f.sources)}` : 'Named by OpenVibe Find, with no page to show';
    const others = f.others.length ? html` Other pages say ${f.others.map((o, i) => html`${i ? '; ' : ''}${o.value}${o.sources.length ? html` (${links(o.sources)})` : ''}`)}.` : '';
    return html`<p class="meta fill-src" id="src-${name}">Filled in. ${who}.${others}</p>`;
}

function fillBox({ csrf, fill }) {
    const r = fill.result;
    const count = r ? Object.keys(r.fields).length : 0;
    return html`<form method="post" action="/submit/fill" enctype="multipart/form-data" class="card" aria-labelledby="fill-h">${csrfField(csrf)}
<h2 id="fill-h">Fill it in from a link or photo</h2>
<p class="meta">Paste the deal's link, choose a photo from your device, or paste a photo link. OpenVibe Find reads it and fills in the form below, with where each part came from. Nothing is posted until you check it and press Submit deal.</p>
<label for="f-url">Link to the deal</label><input id="f-url" name="url" type="url" value="${fill.input.url || ''}">
<label for="f-photo">Link to a photo (optional)</label><input id="f-photo" name="image_url" type="url" value="${fill.input.image_url || ''}">
<label for="f-file">Photo from your device (optional)</label><input id="f-file" name="image_file" type="file" accept="image/jpeg,image/png,image/webp" aria-describedby="f-file-help">
<p id="f-file-help" class="meta">JPEG, PNG or WebP, up to 2 MB. Choose a file or a photo link, not both. Your file is used for this private read and is not saved by Deals.</p>
<button type="submit">Fill in</button>
</form>
${fill.error ? html`<p class="notice error" role="alert">${fill.error}</p>` : ''}
${r ? html`<div class="notice" role="status"><p>${count ? `Filled in ${count} ${count === 1 ? 'field' : 'fields'}. Check each one against the store's page.` : 'Nothing was filled in.'}${r.gaps.length ? html` ${r.gaps.join(' ')}` : ''}</p>
${r.shoes ? html`<p>This is a shoe: <a href="${r.shoes}">its page on OpenVibe.Shoes</a>.</p>` : ''}</div>` : ''}`;
}

function submitForm({ csrf, values = {}, error, fill = null, product = null }) {
    const val = (k) => (values[k] == null ? '' : values[k]);
    const r = fill && fill.result;
    const matched = (r && r.product) || product;
    const note = (k) => fillNote(k, r && r.fields[k]);
    const desc = (k) => (r && r.fields[k] ? raw(` aria-describedby="src-${k}"`) : '');
    return html`<h1>Submit a deal</h1>
<p class="lede">${fill ? 'Link to the offer and say what you see on the page now. Anything filled in from a link says where it came from: check it against the page before you post.' : 'Link to the offer and say what you see on the page now. Leave anything you did not see empty — Deals never fills in a price, currency, shipping or availability for you.'}</p>
${fill ? fillBox({ csrf, fill }) : ''}
${error ? html`<p class="notice error" role="alert">${error}</p>` : ''}
<form method="post" action="/submit" class="card">${csrfField(csrf)}
<label for="s-url">Link to the offer</label><input id="s-url" name="url" type="url" required value="${val('url')}"${desc('url')}>${note('url')}
<label for="s-title">Title</label><input id="s-title" name="title" required minlength="3" maxlength="200" value="${val('title')}"${desc('title')}>${note('title')}
<label for="s-price">Price you see now</label><input id="s-price" name="price" inputmode="decimal" placeholder="19.99" value="${val('price')}"${desc('price')}>${note('price')}
<label for="s-currency">Currency (ISO code)</label><input id="s-currency" name="currency" maxlength="3" placeholder="USD" value="${val('currency')}"${desc('currency')}>${note('currency')}
<label for="s-ship">Shipping cost</label><input id="s-ship" name="shipping" inputmode="decimal" value="${val('shipping')}">
<label for="s-shipnote">Shipping note</label><input id="s-shipnote" name="shipping_note" maxlength="200" placeholder="free over 35" value="${val('shipping_note')}">
<label for="s-cond">Condition</label><select id="s-cond" name="condition"><option value="">not stated</option>${CONDITIONS.map((c) => html`<option${val('condition') === c ? raw(' selected') : ''}>${c}</option>`)}</select>
<label for="s-avail">Availability</label><select id="s-avail" name="availability"><option value="">not stated</option>${AVAILABILITY.map((a) => html`<option value="${a}"${val('availability') === a ? raw(' selected') : ''}>${AVAILABILITY_LABEL[a]}</option>`)}</select>
<label for="s-exp">Ends, in UTC (only if the store states it)</label><input id="s-exp" name="expires_at" type="datetime-local" value="${val('expires_at')}"${desc('expires_at')}>${note('expires_at')}
<label for="s-store">Store name (optional)</label><input id="s-store" name="store_name" maxlength="120" value="${val('store_name')}"${desc('store_name')}>${note('store_name')}
<label for="s-prod">Product name (optional, links price comparison)</label><input id="s-prod" name="product_name" maxlength="200" value="${val('product_name')}"${desc('product_name')}>${note('product_name')}
${matched ? html`<label><input type="checkbox" name="product_slug" value="${matched.slug}" checked> Link it to <a href="${matched.url}">${matched.name}</a>, already on OpenVibe.Deals</label>` : ''}
<label for="s-gtin">Product barcode / GTIN (optional)</label><input id="s-gtin" name="product_gtin" inputmode="numeric" value="${val('product_gtin')}"${desc('product_gtin')}>${note('product_gtin')}
<label for="s-desc">Description (Markdown)</label><textarea id="s-desc" name="description" rows="5" maxlength="4000"${desc('description')}>${val('description')}</textarea>${note('description')}
<button type="submit">Submit deal</button>
</form>`;
}

function watchesPage({ csrf, watches, error, notice, urls, values = {}, defaultAudience = 'private' }) {
    // Arriving from a shop's "Alert me" (/watches?kind=keyword&query=zappos.com): the form says so, filled in.
    const kindOpt = (k, label) => html`<option value="${k}"${values.kind === k ? raw(' selected') : ''}>${label}</option>`;
    const audienceText = { private: 'Only me', people: 'Specific people', link: 'Anyone with the link', public: 'Everyone' };
    // A default that could not be read is not known: the page says so, preselects nothing and asks for a choice, so
    // it never shows "Only me" (or any setting) that was not confirmed.
    const known = Object.prototype.hasOwnProperty.call(audienceText, defaultAudience);
    const defaultOptions = [
        known ? '' : html`<option value="" selected disabled>Not known right now: choose one</option>`,
        ...['private', 'people', 'link']
            .map((a) => html`<option value="${a}"${a === defaultAudience ? raw(' selected') : ''}>${audienceText[a]}</option>`),
    ];
    // 12-12 (UI note #644, Codex at 390 px: the privacy defaults filled the first screen and the Add form began below the
    // fold): what people come for first (Add), then their watches, then who can open new ones, folded.
    const listed = watches.length ? html`<ul class="watches">${watches.map((w) => html`<li><strong><a href="/watches/${w.id}">${w.kind === 'search' ? 'Saved search' : w.kind === 'price_below' ? 'Price below' : w.kind === 'product' ? 'Product' : 'Keywords'}</a></strong>:
${w.query ? html` “${w.query}”` : ''}${w.product ? html` <a href="${w.product.url}">${w.product.name}</a>` : ''}${w.max_price ? html` under ${w.max_price} ${w.currency}` : ''}
${w.kind === 'search' ? html` · <a href="/search?q=${encodeURIComponent(w.query)}">run</a>` : html` · ${w.notifications} notifications`}
<button type="button" class="btn btn-quiet" data-ov-share-sheet data-kind="watch" data-id="${w.id}" data-title="${w.kind === 'search' ? 'Saved search' : 'Watch'}">Share</button>
<form class="inline" method="post" action="/watches/${w.id}/delete">${csrfField(csrf)}<button type="submit">Delete</button></form></li>`)}</ul>` : html`<p class="empty">No watches yet: add one above.</p>`;
    return html`<h1>Watches and saved searches</h1>
<p class="lede">A watch tells you once when a new deal matches it. A saved search keeps the search, with no alerts.</p>
${error ? html`<p class="notice error" role="alert">${error}</p>` : ''}
${notice ? html`<p class="notice" role="status">${notice}</p>` : ''}
<form method="post" action="/watches" class="card" aria-labelledby="add-watch-h">${csrfField(csrf)}
<h2 id="add-watch-h">${values.query ? html`Alert me about “${values.query}”` : 'Add a watch'}</h2>
<label for="w-kind">Kind</label><select id="w-kind" name="kind">${kindOpt('keyword', 'Keywords (notify)')}${kindOpt('price_below', 'Price below (notify)')}${kindOpt('product', 'Product (notify)')}${kindOpt('search', 'Saved search (no notifications)')}</select>
<label for="w-q">Keywords</label><input id="w-q" name="query" maxlength="200" value="${values.query || ''}">
<label for="w-p">Product (slug, for product and price watches)</label><input id="w-p" name="product" value="${values.product || ''}">
<label for="w-max">Price below</label><input id="w-max" name="max_price" inputmode="decimal" value="${values.max_price || ''}">
<label for="w-cur">Currency</label><input id="w-cur" name="currency" maxlength="3" placeholder="USD" value="${values.currency || ''}">
<button type="submit">Save</button>
</form>
<section aria-labelledby="your-watches-h"><h2 id="your-watches-h">Your watches</h2>
${listed}</section>
<details class="card watch-defaults"><summary><h2 id="new-watch-h">Who can open a new watch: ${known ? audienceText[defaultAudience] : 'not known right now'}</h2></summary>
<form method="post" action="/watches/defaults" class="inline">${csrfField(csrf)}
<label>Who can open a new watch <select name="audience"${known ? '' : raw(' required')}>${defaultOptions}</select></label>
<label><input type="checkbox" name="apply_all" value="1"> Apply to all my existing watches</label>
<button type="submit">Save</button></form>
<p class="muted">A watch's Share button changes just that one. Your watches are never listed; a shared watch is readable only by whoever holds the link or the people you add.</p></details>
<p class="muted">Alerts come through your OpenVibe notifications; Deals never emails.</p>`;
}

// ── One watch (its owner's, or a shared one) ────────────────────────────────

const WATCH_AUDIENCES = { public: 'Everyone', link: 'Anyone with the link', people: 'Specific people', private: 'Only me' };

function watchSummary(w) {
    return html`<strong>${w.kind === 'search' ? 'Saved search' : w.kind === 'price_below' ? 'Price below' : w.kind === 'product' ? 'Product' : 'Keywords'}</strong>:
${w.query ? html` “${w.query}”` : ''}${w.product ? html` <a href="${w.product.url}">${w.product.name}</a>` : ''}${w.max_price ? html` under ${w.max_price} ${w.currency}` : ''}`;
}

function watchPage({ watch, mine = false, audience = 'private', csrf, urls, notice }) {
    const who = WATCH_AUDIENCES[audience] || 'Only me';
    return html`<h1>${watch.kind === 'search' ? 'Saved search' : 'Watch'}</h1>
<p class="muted"><span class="badge">${who}</span>${mine ? '' : ' · you are reading a shared watch'}</p>
${notice ? html`<p class="notice" role="status">${notice}</p>` : ''}
${mine ? html`<p><button type="button" class="btn" data-ov-share-sheet data-kind="watch" data-id="${watch.id}" data-title="${watch.kind === 'search' ? 'Saved search' : 'Watch'}">Share</button></p>` : ''}
<p>${watchSummary(watch)}</p>
<p class="muted">${watch.kind === 'search' ? html`A saved search never notifies. <a href="/search?q=${encodeURIComponent(watch.query)}">Run it</a>.` : html`${watch.notifications} notification${watch.notifications === 1 ? '' : 's'} so far.`} Made ${when(watch.created_at)}.</p>
${mine ? html`<form class="inline" method="post" action="/watches/${watch.id}/delete">${csrfField(csrf)}<button type="submit">Delete this watch</button></form>` : ''}
<p class="muted"><a href="/watches">Your watches</a> · Notifications are delivered by the OpenVibe network; Deals never emails.</p>`;
}

/**
 * The page a person not on a Specific-people watch's list sees: the audience, never what the watch looks for.
 * openvibe-shared draws the card from this markup (no inline script).
 */
function watchGate({ id, signedInAs = '', signInUrl = '/auth/login' }) {
    return html`<h1>A watch shared with specific people</h1>
<p>Sign in with the OpenVibe account it was shared with, or ask its owner for access.</p>
<div id="watch-share-gate" data-ov-share-gate data-kind="watch" data-id="${id}" data-signed-in-as="${signedInAs}" data-sign-in-url="${signInUrl}">This is shared with specific people. Sign in with the OpenVibe account it was shared with, or ask its owner for access.</div>`;
}

function searchPage({ q, results, pager, urls, csrf, signedIn }) {
    return html`<h1>Search deals</h1>
<form action="/search" method="get" role="search"><label for="sq">Words</label><input id="sq" name="q" type="search" value="${q || ''}"><button type="submit">Search</button></form>
${q && signedIn ? html`<form method="post" action="/watches" class="inline">${csrfField(csrf)}<input type="hidden" name="kind" value="search"><input type="hidden" name="query" value="${q}"><button type="submit">Save this search</button></form>
<form method="post" action="/watches" class="inline">${csrfField(csrf)}<input type="hidden" name="kind" value="keyword"><input type="hidden" name="query" value="${q}"><button type="submit">Watch these words</button></form>` : ''}
${q ? (results.length ? html`<ol class="deal-list">${results.map((v) => offerCard(v, urls))}</ol>` : html`<p class="empty">No active deals match.</p>`) : ''}
${raw(pager ? paginationHtml(pager) : '')}`;
}

function modPage({ csrf, flags, pending, duplicates, urls }) {
    return html`<h1>Moderation</h1>
<h2>Open flags</h2>
${flags.length ? html`<ul class="flags">${flags.map((f) => html`<li><strong>${f.kind}</strong> (${f.origin}) ${f.offer ? html`<a href="${urls.offerPath(f.offer)}">${f.offer.title}</a>` : ''}${f.reason ? `: ${f.reason}` : ''}
${f.kind === 'vote_ring' ? html` <span class="meta">${f.details.signal}: ${(f.details.voters || []).join(', ')}</span>` : ''}
<form class="inline" method="post" action="/mod/flags/${f.id}/resolve">${csrfField(csrf)}<button type="submit">Resolved</button></form>
<form class="inline" method="post" action="/mod/flags/${f.id}/dismiss">${csrfField(csrf)}<button type="submit">Dismiss</button></form></li>`)}</ul>` : html`<p class="empty">No open flags.</p>`}
<h2>Waiting for a person's review (noindex until reviewed)</h2>
${pending.length ? html`<ul>${pending.map((o) => html`<li><a href="${urls.offerPath(o)}">${o.title}</a> (${o.text_origin}) <form class="inline" method="post" action="/mod/offers/${o.slug}/review">${csrfField(csrf)}<button type="submit">Mark reviewed</button></form></li>`)}</ul>` : html`<p class="empty">Nothing to review.</p>`}
<h2>Possible duplicates</h2>
${duplicates.length ? html`<ul>${duplicates.map((d) => html`<li><a href="${urls.offerPath(d.a)}">${d.a.title}</a> and <a href="${urls.offerPath(d.b)}">${d.b.title}</a>
<form class="inline" method="post" action="/mod/offers/${d.b.slug}/merge">${csrfField(csrf)}<input type="hidden" name="into" value="${d.a.slug}"><button type="submit">Merge the newer into the older</button></form></li>`)}</ul>` : html`<p class="empty">None found.</p>`}`;
}

function storePage({ st, views, pager, urls, stats = null }) {
    const n = (x) => Number(x || 0).toLocaleString('en-US');
    return html`${raw(breadcrumbsHtml([{ name: 'Deals', url: '/' }, { name: st.name || st.domain }]))}
<header class="dl-shop"><span class="dl-shop-mark" aria-hidden="true">${String(st.name || st.domain).replace(/^www\./, '').slice(0, 1).toUpperCase()}</span>
<div class="dl-shop-t"><h1>${st.name || st.domain}</h1><p class="lede"><a href="https://${st.domain}" rel="nofollow noopener">${st.domain}</a>${stats ? html` · ${n(stats.active)} active deal${Number(stats.active) === 1 ? '' : 's'} · prices seen ${n(stats.seen24)} time${Number(stats.seen24) === 1 ? '' : 's'} in 24 hours` : ''}</p></div>
<a class="dl-alert" href="/watches?kind=keyword&amp;query=${encodeURIComponent(st.domain)}">Alert me about deals here</a></header>
${views.length ? html`<ol class="deal-list">${views.map((v) => offerCard(v, urls))}</ol>` : html`<p class="empty">No deals from this store.</p>`}
${raw(pager ? paginationHtml(pager) : '')}`;
}

/** /at/:seller: deals at one shop, as their sources name it. */
function sellerPage({ seller, views: list, pager, urls, total }) {
    return html`${raw(breadcrumbsHtml([{ name: 'Deals', url: '/' }, { name: 'Shops', url: '/at' }, { name: seller }]))}
<h1>Deals at ${seller}</h1>
<p class="lede">${total} deal${total === 1 ? '' : 's'} at ${seller}, as the deal sources name the shop, newest first.</p>
${list.length ? html`<ol class="deal-list">${list.map((v) => offerCard(v, urls))}</ol>` : html`<p class="empty">No deals at this shop right now.</p>`}
${raw(pager ? paginationHtml(pager) : '')}`;
}

/** /at: every shop with deals here, most deals first. */
function sellersPage({ sellers }) {
    return html`${raw(breadcrumbsHtml([{ name: 'Deals', url: '/' }, { name: 'Shops' }]))}
<h1>Deals by shop</h1>
<p class="lede">Every shop with a deal here, as the deal sources name it, the most deals first. Run a shop? <a href="/stores">List your store's deals</a>.</p>
${sellers.length ? html`<ul class="seller-list">${sellers.map((x) => html`<li><a href="/at/${x.slug}">${x.seller}</a> <span class="meta">${x.count} deal${x.count === 1 ? '' : 's'}</span></li>`)}</ul>` : html`<p class="empty">No shops yet.</p>`}`;
}

/**
 * /stores: how a shop lists its own deals here (open item 140, DEALS-LP). The claim lives on OpenVibe.Sources'
 * merchant opt-in (a domain, a proof, a feed or sitemap); its items reach Deals through the ordinary Sources import.
 */
function storesPage({ merchantUrl }) {
    return html`${raw(breadcrumbsHtml([{ name: 'Deals', url: '/' }, { name: 'Shops', url: '/at' }, { name: 'For stores' }]))}
<h1>List your store's deals</h1>
<p class="lede">If you run a shop, your own product pages can be a deal source here. No fee, no ads, and no change to your prices: Deals shows what your pages state.</p>
<ol class="steps">
<li><b>Claim your domain</b> on OpenVibe.Sources' merchant page, signed in with your OpenVibe account.</li>
<li><b>Prove it is yours</b> with a DNS TXT record (<code>_openvibe-sources.&lt;your domain&gt;</code>) or a meta tag on your home page. Sources checks again every few minutes, or when you press "Check now".</li>
<li><b>Name your product feed or sitemap.</b> Sources reads it politely: robots.txt on every request, spaced requests, nothing your robots.txt forbids.</li>
<li><b>Your offers appear here</b> from the structured data on your product pages (schema.org Offer: price, currency, availability, and a list price when your page states one). A person reviews each new offer before search engines see it.</li>
</ol>
<p><a class="button" href="${merchantUrl}">Claim your store on OpenVibe.Sources</a></p>
<h2>What we never do</h2>
<ul class="plain">
<li>Change your links to add a referral code, or guess a price your page does not state.</li>
<li>Keep listing you after you withdraw: withdrawing on Sources stops the reading, and offers that have no source left are taken down.</li>
<li>Rank you by payment: the order on Deals is the deals' own, by heat, by ending and by when they were seen.</li>
</ul>`;
}

/** /c/:category: active deals in one category, as their sources name it. */
function categoryPage({ category, views: list, pager, urls, total }) {
    return html`${raw(breadcrumbsHtml([{ name: 'Deals', url: '/' }, { name: 'Categories', url: '/c' }, { name: category }]))}
<h1>${category} deals</h1>
<p class="lede">${total} active deal${total === 1 ? '' : 's'} in ${category}, as the deal sources file them, newest first. Every price shows when it was seen.</p>
${list.length ? html`<ol class="deal-list">${list.map((v) => offerCard(v, urls))}</ol>` : html`<p class="empty">No active deals in this category right now.</p>`}
${raw(pager ? paginationHtml(pager) : '')}`;
}

/** /c: every category with active deals, most deals first. */
function categoriesPage({ categories }) {
    return html`${raw(breadcrumbsHtml([{ name: 'Deals', url: '/' }, { name: 'Categories' }]))}
<h1>Deals by category</h1>
<p class="lede">Every category with an active deal, as the deal sources name it, the most deals first.</p>
${categories.length ? html`<ul class="seller-list">${categories.map((x) => html`<li><a href="/c/${x.slug}">${x.category}</a> <span class="meta">${x.count} deal${x.count === 1 ? '' : 's'}</span></li>`)}</ul>` : html`<p class="empty">No deal has a category yet.</p>`}`;
}

/** /mine: the deals you submitted (UI note #256, 12-08: after Submit there was no place to find your own). */
function mineList({ list }) {
    const STATE = { active: '', expired: 'expired', disabled: 'taken down by a moderator', merged: 'merged into another post' };
    const day = (ms) => { try { return new Date(ms).toISOString().slice(0, 10); } catch { return ''; } };
    return html`<section class="dl-mine"><h1>Your deals</h1>
${list.length ? html`<p class="lede">Every deal you submitted, the newest first. Open one to see or edit it.</p>
<ul class="dl-mine-list">${list.map((d) => html`<li><a href="/d/${encodeURIComponent(d.slug)}">${d.title}</a> <time datetime="${new Date(d.at).toISOString()}">${day(d.at)}</time>${STATE[d.state] ? html` <span class="dl-tag">${STATE[d.state]}</span>` : ''}</li>`)}</ul>`
        : html`<p class="lede">You have not submitted a deal yet.</p><p><a class="button" href="/submit">Submit a deal</a></p>`}
</section>`;
}

function message({ heading, text, action }) {
    // The next step is a button, not a bare link (a signed-out /submit or /watches offered "Sign in" as text; 2026-11-01).
    return html`<h1>${heading}</h1><p>${text}</p>${action ? html`<p><a class="button" href="${action.href}">${action.label}</a></p>` : ''}`;
}

module.exports = { priceText, respace, descriptionParagraphs, storesPage, offerList, tabs, offerPage, productPage, submitForm, watchesPage, watchPage, watchGate, searchPage, modPage, storePage, sellerPage, sellersPage, categoryPage, categoriesPage, message, mineList, priceText, when, ago };
