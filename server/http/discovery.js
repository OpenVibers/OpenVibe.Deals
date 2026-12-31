'use strict';

/**
 * Crawl and machine-readability artifacts (roadmap §32.4/§32.5):
 *
 *   GET /robots.txt             sitemap location + explicit automated-consumer policy
 *   GET /llms.txt               orientation for language models
 *   GET /llms-full.txt          the same header plus a short summary of every indexable deal (never
 *                               the full source text)
 *   GET /sitemap.xml            sitemap index over the children below, each at most SITEMAP_CHILD_MAX URLs
 *   GET /sitemap-pages.xml      the front page and the lists: hot, new, ending soon, picks, every category and shop,
 *                               crowdfunding (an empty list is noindex and left out)
 *   GET /sitemap-<n>.xml        the catalog, split in SITEMAP_CHILD_MAX-URL chunks in one stable order: offers the gate
 *                               calls indexable RIGHT NOW (fresh observation, not expired, reviewed where review is
 *                               needed; lastmod = the latest observation or edit, never "now"), then product pages with
 *                               at least one fresh offer. A chunk number past the last chunk is 404.
 *
 * Built from the database, never from the viewer (the offer and product lists at most once per
 * config.sitemapTtlMs, shared by concurrent readers). Stale, expired, disabled, merged and unreviewed
 * offers never appear.
 */
const express = require('express');
const seo = require('openvibe-publishing/seo');
const sharedSeo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const { SITE_SUMMARY } = require('../render/layout');
const { ENDING_WINDOW_MS } = require('../domain/listings');

// Offers or products whose page view a list build reads at once (the pool has a handful of connections for everyone).
const VIEWS_PARALLEL = 8;

// URLs in one sitemap file. The catalog keeps growing, so the index names one child per chunk instead of serving one
// unbounded <urlset> that would eventually pass a crawler's limit.
const SITEMAP_CHILD_MAX = 10000;

/** entries in their given order, SITEMAP_CHILD_MAX at a time; an empty catalog still has one (empty) chunk. */
function chunks(entries) {
    if (!entries.length) return [[]];
    const out = [];
    for (let i = 0; i < entries.length; i += SITEMAP_CHILD_MAX) out.push(entries.slice(i, i + SITEMAP_CHILD_MAX));
    return out;
}

/** fn over items, `limit` at a time; results in the items' order. */
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

// The sitemap cache keeps a summary for at most this many indexable offers. /llms-full.txt truncates at 512 KB of
// text (about 3,500 entries), so the rest would never be printed; a 50,000-offer catalog kept 10 MB of summaries
// it could not use.
const LLMS_SUMMARIES_MAX = 10000;

/**
 * One build at a time, shared by the readers that ask while it runs, reused for ttlMs (0: the next read rebuilds).
 * With a ttl, an expired build is still served at once while the next one is made behind it: a cold build of every
 * offer's view takes more than a minute, so the reader who found it expired (a crawler, mostly) waited past nginx's
 * timeout and got the "Back in a moment" page (11-03). Only the first build of the process is waited for.
 */
function shared(build, ttlMs, now) {
    let value = null; let at = 0; let running = null;
    const rebuild = () => {
        if (!running) running = build().then((v) => { value = v; at = now(); return v; }).finally(() => { running = null; });
        return running;
    };
    const get = async () => {
        if (value && now() - at < ttlMs) return value;
        if (value && ttlMs > 0) { rebuild().catch(() => { /* the last good list stays; the next read tries again */ }); return value; }
        return await rebuild();
    };
    get.warm = () => rebuild();
    return get;
}

function createDiscoveryRoutes({ config, store, publication, listings }) {
    const router = express.Router();
    const abs = (p) => seo.canonicalUrl(config.baseUrl, p);
    const xml = (res, body) => res.type('application/xml').set('Cache-Control', cache.htmlHeaders({ maxAge: 300 })).send(body);

    // Every offer's and product's index entry, for the sitemaps and /llms-full.txt: built VIEWS_PARALLEL at a time,
    // once for concurrent readers, reused for config.sitemapTtlMs. All at once, each /sitemap.xml queued thousands of
    // queries on the pool for a minute (2026-10-23), and every page waited behind them.
    //
    // The cache holds compact entries (url, lastmod, decision, and a summary for the first LLMS_SUMMARIES_MAX
    // indexable offers), never the page views: full views cost ~6.7 KB an offer, so a 50,000-offer catalog held
    // ~340 MB and rebuilding it held another copy (667 MB resident, 2 GB peak, 2026-11-07). An entry measured ~0.6 KB,
    // and the cache is bounded by the listings' own 50,000-offer and 50,000-product caps.
    const ttl = Number(config.sitemapTtlMs) || 0;
    const offerEntries = shared(async () => {
        const entries = await publication.indexEntries(await listings.indexable());
        let kept = 0;
        for (const e of entries) {
            if (e.decision.indexable && ++kept <= LLMS_SUMMARIES_MAX) continue;
            delete e.text; delete e.title;
        }
        return entries;
    }, ttl, store.now);
    const productEntries = shared(async () => mapLimit(await listings.products(), VIEWS_PARALLEL, (p) => publication.productIndexEntry(p)), ttl, store.now);
    // The first build of the process, made before any reader asks (DEALS_SITEMAP_WARM_MS after start; production 30 s):
    // after it, every read is served at once (shared above).
    const warmMs = Number(config.sitemapWarmMs) || 0;
    if (warmMs > 0) {
        const t = setTimeout(() => { offerEntries.warm().then(() => productEntries.warm()).catch(() => { /* a reader builds it then */ }); }, warmMs);
        if (t.unref) t.unref();
    }

    /** The lists a person browses (all indexable while they have something to show); lastmod = their newest deal. */
    async function pageEntries() {
        const decide = (path, empty) => seo.evaluate({ state: 'published', visibility: 'public', canonicalUrl: abs(path), wordCount: 0, noindex: empty }, { policy: { minWords: 0 }, now: store.now() });
        const newest = (await listings.newest(1, 0))[0];
        const active = await listings.countActive();
        const now = store.now();
        const lists = [
            { path: '/', empty: active === 0, lastmod: newest && newest.created_at },
            { path: '/hot', empty: active === 0, lastmod: newest && newest.created_at },
            { path: '/new', empty: active === 0, lastmod: newest && newest.created_at },
            { path: '/ending', empty: (await listings.countEnding(now, now + ENDING_WINDOW_MS)) === 0 },
            { path: '/picks', empty: (await listings.countPicks(now)) === 0 },
            { path: '/crowdfunding', empty: false },
            { path: '/glossary', empty: false },
        ];
        const categories = await listings.categories();
        const sellers = await listings.sellers();
        lists.push({ path: '/c', empty: categories.length === 0 }, ...categories.map((c) => ({ path: `/c/${c.slug}`, empty: c.count === 0, lastmod: c.latest })));
        lists.push({ path: '/at', empty: sellers.length === 0 }, ...sellers.map((x) => ({ path: `/at/${x.slug}`, empty: x.count === 0, lastmod: x.latest == null ? null : Number(x.latest) })));
        return lists.map((l) => ({ loc: abs(l.path), lastmod: l.lastmod || null, decision: decide(l.path, l.empty) }));
    }

    /** The catalog the chunks split: every indexable offer, then every indexable product — the order the site has used. */
    async function catalogEntries() {
        const indexable = (list) => list.filter((e) => e.decision.indexable);
        return [...indexable(await offerEntries()), ...indexable(await productEntries())];
    }

    /** The newest lastmod among entries, as the index's own date for that child; none is invented when there is none. */
    const newestLastmod = (entries) => {
        let newest = 0;
        for (const e of entries) {
            const t = e.lastmod ? new Date(e.lastmod).getTime() : 0;
            if (t > newest) newest = t;
        }
        return newest ? { lastmod: new Date(newest).toISOString() } : {};
    };

    router.get('/robots.txt', (_req, res) => {
        const body = [
            '# openvibe.deals automated-consumer policy: search engines and AI crawlers are welcome to read',
            '# public deal, product and store pages, feeds and sitemaps. Prices are observations with times;',
            '# read the "as of" time and the JSON twin (<deal URL>.json) rather than assuming a price is current.',
            '# Agent manifest: https://openvibe.deals/.well-known/agent.json; every public page has a .md twin.',
            '# Forms, sign-in, moderation and the API are not for crawling. Pages decide their own',
            '# indexability (meta robots / X-Robots-Tag): stale or expired deals are noindex. A Disallow is not a noindex.',
            sharedSeo.robotsTxt({ sitemaps: [abs('/sitemap.xml')], disallow: ['/submit', '/watches', '/mod', '/search', '/auth/', '/api/', '/internal/'] }),
        ].join('\n');
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(body);
    });

    // The curl + jq recipes and agent links for /llms.txt and /llms-full.txt (plan-seo-agents section 2, command line).
    function commandLineBlock() {
        return [
            '## Command line', '',
            'Public deals, crowdfunding and API metadata with curl and jq:', '',
            '```sh',
            `curl -fsS "${abs('/openapi.json')}" | jq '.paths | keys | length'`,
            `curl -fsS "${abs('/crowdfunding.json')}" | jq '{platforms: (.platforms | length), campaigns: .total}'`,
            `curl -fsS "${abs('/feed.xml')}" | head -5`,
            `curl -fsS "${abs('/llms.txt')}" | grep -A 20 '^## Command line'`,
            '```', '',
            `Agent descriptor: ${abs('/.well-known/agent.json')}`,
            `MCP servers: ${abs('/.well-known/mcp.json')}`,
            'MCP server: https://openvibe.services/mcp',
            `OpenAPI: ${abs('/openapi.json')}`,
            'Agent front door: https://openvibe.network/agents',
            'The whole network for agents: https://openvibe.network/llms.txt',
            '', '',
        ].join('\n');
    }

    router.get('/llms.txt', (_req, res) => {
        const block = commandLineBlock();
        const txt = sharedSeo.llmsTxt({
            name: 'OpenVibe.Deals',
            summary: SITE_SUMMARY,
            details: 'A price on this site is an observation: it has a source and an observed_at time, and it is only claimed "as of" that time. Offers whose latest observation is older than the freshness window are marked stale and are noindex; expired offers are noindex; a price nobody stated is shown as "not stated" and omitted from structured data (never 0). Every deal page has a JSON twin at <deal URL>.json with the full observation history, sources, votes and indexability reasons. Imported and AI-assisted text is noindex until a person reviews it.',
            markdown: true,
            base: config.baseUrl,
            sections: [
                { title: 'Start here', links: [
                    { title: 'Front page', url: abs('/'), note: 'editors\' picks, newest, ending soon, under $20, categories, shops and crowdfunding' },
                    { title: 'Hot deals', url: abs('/hot'), note: 'active deals ranked by signed vote score adjusted for the deal\'s age (hot@1); vote recency adds no bonus' }, { title: 'New deals', url: abs('/new') }, { title: 'Ending soon', url: abs('/ending'), note: 'active deals whose source states an end in the next seven days, soonest first, with or without a stated price or code' },
                    { title: 'Editors\' picks', url: abs('/picks'), note: 'deals the editors picked, seen in the last three days, newest first' }, { title: 'Categories', url: abs('/c') }, { title: 'Shops', url: abs('/at') },
                    { title: 'Glossary', url: abs('/glossary'), note: 'the public definitions and approved OpenVibe links' },
                    { title: 'Crowdfunding', url: abs('/crowdfunding'), note: 'one search across Kickstarter, Indiegogo, GoFundMe, Open Collective and more, and open-source campaigns with what they raised (/crowdfunding.json)', html: true },
                ] },
                { title: 'API', links: [{ title: 'OpenAPI document', url: abs('/openapi.json'), note: 'every public /api/v1 route' }] },
            ],
            optional: [
                { title: 'Sitemap', url: abs('/sitemap.xml') },
                { title: 'Feeds', url: abs('/feed.xml'), note: `RSS and Atom (${abs('/feed.atom')}) for new deals` },
                { title: 'RSS', url: abs('/feed.xml') },
                { title: 'Atom', url: abs('/feed.atom') },
                { title: 'JSON Feed', url: abs('/feed.json'), note: 'any deal or product as JSON: append .json to its URL (/d/<slug>.json, /p/<slug>.json); product pages are in the sitemap' },
                { title: 'Full text for language models', url: abs('/llms-full.txt') },
            ],
        });
        const optionalAt = txt.indexOf('\n## Optional\n');
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }))
            .send(optionalAt >= 0 ? txt.slice(0, optionalAt + 1) + block + txt.slice(optionalAt + 1) : txt + '\n' + block);
    });

    router.get('/llms-full.txt', async (_req, res) => {
        // The sitemap's gate (indexable RIGHT NOW), each entry as a short summary — the full source
        // text behind an imported deal is never included, and neither is an observation we cannot state.
        // The Command line block is added after generation, so its bytes are reserved from the cap up front.
        const block = commandLineBlock();
        const entries = await offerEntries();
        const pages = [];
        for (const e of entries) {
            if (!e.decision.indexable) continue;
            pages.push({ title: e.title, url: e.loc, text: e.text });
        }
        const full = sharedSeo.llmsFull({
            site: 'OpenVibe.Deals',
            summary: SITE_SUMMARY,
            base: config.baseUrl,
            maxBytes: 512 * 1024 - Buffer.byteLength(block),
            sections: [
                { title: 'Glossary', pages: [{ title: 'OpenVibe glossary', url: abs('/glossary'), text: 'Public definitions and approved OpenVibe links. Read the glossary for the current registry.' }] },
                { title: 'Deals', pages },
            ],
        });
        const first = full.indexOf('\n## ');
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }))
            .send(first >= 0 ? full.slice(0, first + 1) + block + full.slice(first + 1) : block + full);
    });

    router.get('/sitemap.xml', async (_req, res) => {
        const pages = (await pageEntries()).filter((e) => e.decision.indexable);
        const catalog = chunks(await catalogEntries());
        const children = [
            { loc: abs('/sitemap-pages.xml'), ...newestLastmod(pages) },
            ...catalog.map((part, i) => ({ loc: abs(`/sitemap-${i}.xml`), ...newestLastmod(part) })),
        ];
        xml(res, sharedSeo.sitemapIndexXml(children));
    });

    router.get('/sitemap-pages.xml', async (_req, res) => xml(res, seo.sitemap(await pageEntries()).files[0]));

    // /sitemap-<n>.xml: the nth chunk of the catalog. Past the last chunk the number does not exist, so 404.
    router.get(/^\/sitemap-(0|[1-9]\d{0,5})\.xml$/, async (req, res, next) => {
        const part = chunks(await catalogEntries())[Number(req.params[0])];
        if (!part) return next();
        xml(res, seo.sitemap(part).files[0]);
    });

    return router;
}

module.exports = { createDiscoveryRoutes, shared };
