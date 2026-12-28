'use strict';

/**
 * Page shell. Every page is server-rendered through openvibe-publishing/layout (openvibe-shared/shell
 * page()) and is complete without JavaScript:
 *   - <head>: title, description, canonical and robots from the indexability gate's decision
 *     (there is no default that makes a page indexable), Open Graph/Twitter, JSON-LD, prev/next,
 *     feed links, the shared app icon, the site stylesheet and the boost marker
 *   - the OpenVibe Frame: theme-loader, web runtime, navbar and footer from the Network
 *     (progressive), a <noscript> navigation bar and the server-rendered shared footer
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const layout = require('openvibe-publishing/layout');
const frame = require('openvibe-shared/frame');
const { foldBlock } = require('./short');

/**
 * The page's JSON-LD in one script: every node in one @graph, so a page carries exactly one JSON-LD script.
 * The nodes keep their own fields; only their own @context goes, because the graph carries it once.
 */
const oneGraph = (nodes) => {
    const graph = nodes.filter(Boolean).map((n) => { const c = { ...n }; delete c['@context']; return c; });
    return [{ '@context': 'https://schema.org', '@graph': graph }];
};

const NETWORK_URL = 'https://openvibe.network';
const SITE_NAME = 'OpenVibe.Deals';
// One site summary, shared by /llms.txt, /llms-full.txt and the home page's ai-summary.
const SITE_SUMMARY = 'Deals from DealNews and the OpenVibe community, by shop, category and end date, with price watches and crowdfunding search; every price has its source and the time it was seen.';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
// The product's own places: the main ones carry an icon (phones get them as the bottom tab bar), the rest fold
// into the navbar's More (Shared 4.22). Search is the navbar's magnifier; What shipped is the footer's.
const NAV_LINKS = [
    { label: 'Hot', href: '/hot', icon: 'zap' },
    { label: 'New', href: '/new', icon: 'clock' },
    { label: 'Categories', href: '/c', icon: 'tag' },
    { label: 'Shops', href: '/at', icon: 'wallet' },
    { label: 'Submit', href: '/submit', icon: 'plus' },
    { label: 'Crowdfunding', href: '/crowdfunding', icon: 'heart', more: true },
    { label: 'Watches', href: '/watches', icon: 'bell', more: true },
    { label: 'Your deals', href: '/mine', icon: 'list', more: true },
];

const hashes = new Map();
function assetVersion(rel) {
    if (hashes.has(rel)) return hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing asset */ }
    hashes.set(rel, v);
    return v;
}
const asset = (rel) => `/${rel}?v=${assetVersion(rel)}`;

// The deployed release (app.js sets it from openvibe-shared/release): openvibe-shared/boost swaps a page in place only
// between pages of the same release, and does a normal load across a deploy.
let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

/**
 * The page title as served (<title>, og:title, twitter:title and the Markdown twin's title). It is measured as the shell
 * prints it: whitespace collapsed and trimmed (seo.clip does that before its 60-character cut), so "Search: a  b" does
 * not lose the suffix for a space the page never shows. A title that already names the site is not suffixed again
 * ("What shipped on OpenVibe.Deals · OpenVibe.Deals"); a long deal or product title keeps its full text instead of a
 * clipped suffix when the suffix cannot fit.
 */
const TITLE_MAX = 60;
const TITLE_SUFFIX = ` · ${SITE_NAME}`;
function pageTitle(raw) {
    const title = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (!title) return SITE_NAME;
    return title.includes(SITE_NAME) || title.length + TITLE_SUFFIX.length > TITLE_MAX ? title : `${title}${TITLE_SUFFIX}`;
}

/**
 * o: title, description, decision (required), canonical, type ('website'|'article'), image,
 *    jsonLd [], feeds [{ type, href, title }], body (HTML), viewer, config, prev, next, bodyClass,
 *    summary (one-line AI summary → ai-summary meta + WebPage JSON-LD), facts, updated, url,
 *    viewOpen ("service:kind:id" of the one public item the page shows: data-ov-view-open on its <main>, openvibe-shared 4.532.0+)
 */
function renderPage(o) {
    if (!o.decision) throw new TypeError('renderPage needs the gate decision');
    const viewer = o.viewer || { kind: 'anonymous' };
    const signedIn = viewer.kind === 'user';
    const loginNext = encodeURIComponent(o.path || '/');
    const nav = {
        service: 'deals',
        apiBase: NETWORK_URL,
        links: NAV_LINKS,
        appBar: true,   // phones: the places with icons as the bottom tab bar (Shared 4.20)
        history: { type: 'page', title: o.title || SITE_NAME },
        silentLogin: `${o.config.baseUrl}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        loginUrl: '/auth/login?next={path}',           // filled from the current page (boost moves between pages)
        logoutUrl: '/auth/logout?next={path}',   // Sign out in the shared navbar ends this site's session too
        notificationsRealtime: true,   // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
    };
    // This site's own account links live in the shared navbar's account menu (the page's account
    // bar below is only for visitors without JavaScript).
    if (signedIn) nav.menu = { before: (viewer.staff ? [{ label: 'Moderation', href: '/mod', icon: 'shield' }] : []) };
    const footer = { service: 'deals', variant: 'auto', path: o.path, mount: '#ov-footer', brandName: SITE_NAME, updates: '/updates' };   // full on the front page only (Shared 4.19)
    const account = signedIn
        ? `${viewer.staff ? '<a href="/mod">Moderation</a> · ' : ''}<a href="/watches">Watches</a> · <a href="/auth/logout?next=${loginNext}">Sign out</a>`
        : `<a href="/auth/login?next=${loginNext}">Sign in with OpenVibe</a>`;
    // A page with a Markdown twin (o.agent) advertises it in the head; the twin itself is server/agent-pages.js.
    const agentHead = o.agent && o.canonical
        ? require('openvibe-shared/agent-layer').linkHeaderTags(o.canonical, `${o.config.baseUrl.replace(/\/+$/, '')}/llms.txt`).head
        : '';
    const document = layout.renderDocument({
        // The head names the page's own Markdown twin, and carries the rules that show the picked pane of a pick
        // block (there is one per pane, written for the page).
        head: [o.feedLinks, o.head, agentHead, o.path === '/' ? '' : `<link rel="stylesheet" href="${asset('css/deal-cards.css')}">`, ...(o.inlineStyles || []).map((css) => `<style>${css}</style>`), signedIn ? '' : `<script src="${asset('js/passkey-signin.js')}" defer></script>`].filter(Boolean).join('\n'),
        site: 'deals',
        siteName: SITE_NAME,
        lang: o.lang,
        title: pageTitle(o.title),
        description: o.description || 'Today\'s best deals, coupons and price drops — every price with its source and the time it was seen.',
        canonical: o.canonical,
        decision: o.decision,
        summary: o.summary,
        facts: o.facts,
        updated: o.updated,
        url: o.url,
        type: o.type || 'website',
        image: o.image,
        jsonLd: o.jsonLd,
        feeds: o.feeds,
        prev: o.prev,
        next: o.next,
        navbar: nav,
        footer,
        navLinks: NAV_LINKS.map(({ label, href }) => ({ label, href })),
        home: '/',
        css: asset('css/deals.css'),
        styles: o.styles,   // openvibe-shared stylesheet names (the home page's showcase.css)
        release: RELEASE,
        account,
        body: o.body,
        // The shipped list is a part a reader rarely needs: a fold on a phone, the section it was where there is room.
        shipped: o.path === '/' ? foldBlock({
            id: 'hm-shipped',
            head: `<h2 id="h-shipped">Recently shipped on ${SITE_NAME}</h2>`,
            html: frame.shipped({ service: 'deals', title: `Recently shipped on ${SITE_NAME}` }),
        }) : '',
        bodyClass: o.bodyClass,
    });
    // The finished bar is in the first paint (openvibe-shared 4.548.0+ frame.finishDocument; the pin is 4.556.0): the mark, the places and
    // their icons drawn, ready to hydrate, with the no-JavaScript list beside it. No silent fallback to the old text bar.
    const printed = frame.finishDocument(document, { name: SITE_NAME, service: 'deals', home: '/', url: o.canonical || o.config.baseUrl + (o.path || '/'), navbar: nav });
    return withViewOpen(printed, o.viewOpen);
}

/**
 * The page's <main> says which public item it shows: data-ov-view-open="service:kind:id" (the owner, 12-25; openvibe-shared
 * 4.532.0+ opens it once, also after a boost swap, and stops it when the page is left). The publishing layout writes the
 * <main> tag and takes no attributes for it, so the first <main> of the body gets it here; everything before it is the
 * head and the frame, where page text is escaped. A ref that is not service:kind:id is not written.
 */
function withViewOpen(doc, ref) {
    if (typeof ref !== 'string' || !/^[a-z][a-z0-9-]*:[a-z][a-z0-9_-]*:[A-Za-z0-9_.-]+$/.test(ref)) return doc;
    const body = doc.search(/<body\b/i);
    const at = body < 0 ? -1 : doc.indexOf('<main ', body);
    const end = at < 0 ? -1 : doc.indexOf('>', at);
    if (end < 0) return doc;
    return `${doc.slice(0, end)} data-ov-view-open="${ref}"${doc.slice(end)}`;
}

module.exports = { renderPage, asset, assetVersion, setRelease, SITE_NAME, SITE_SUMMARY, NETWORK_URL, oneGraph };
